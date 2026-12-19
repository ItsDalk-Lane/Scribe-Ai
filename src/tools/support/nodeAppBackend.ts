import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { hasMacShellSandbox, macSandboxExecutable } from '../external/macosShellSandbox';

const maxFrame = 24_000;
const maxCalls = 32;
const bootstrap = String.raw`
const readline = require('node:readline');
const reader = readline.createInterface({input:process.stdin, crlfDelay:Infinity});
const write = process.stdout.write.bind(process.stdout);
const encode = JSON.stringify;
const decode = JSON.parse;
const send = value => write(encode(value) + '\n');
const finish = (event, value) => {
  write(encode({event,value}) + '\n', () => process.exit(0));
};
const pending = new Map();
let seq = 0, started = false;
reader.on('line', async line => {
  const message = decode(line);
  if (started) {
    const done = pending.get(message.id);
    if (done) { pending.delete(message.id); done(message.value); }
    return;
  }
  started = true;
  try {
    const tools = Object.create(null);
    for (const name of message.tools) tools[name] = args => new Promise(resolve => {
      const id = ++seq;
      pending.set(id, resolve);
      send({event:'tool',id,name,args:args ?? {}});
    });
    const run = require(process.argv[1]);
    if (typeof run !== 'function') throw new Error('The Node backend must export a function.');
    const output = await run({input:message.input,tools:Object.freeze(tools)});
    if (pending.size) throw new Error('Wait for all tool calls to finish.');
    finish('result',output ?? null);
  } catch (error) {
    finish('error',String(error instanceof Error ? error.message : error).slice(0,600));
  }
});
`;

async function nodeBinary(): Promise<string> {
	if (!hasMacShellSandbox()) throw new Error('The desktop lacks process isolation required by the Scribe Node backend.');
	const paths = [...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin'].filter(path => isAbsolute(path));
	for (const path of new Set(paths)) {
		const binary = await realpath(join(path, 'node')).catch(() => undefined);
		if (binary && await access(binary, constants.X_OK).then(() => true, () => false)) return binary;
	}
	throw new Error('Cannot find Node.js for isolated execution.');
}

// The backend receives only the payload and capability bridge on inherited pipes.
const offlineProfile = `(version 1)
(deny default)
(allow process-exec (literal (param "NODE")))
(allow process-fork)
(allow signal (target same-sandbox))
(allow file-read-metadata)
(allow file-read* (literal "/") (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share")
	(subpath (param "NODE_DIR")) (subpath (param "APP_DIR")) (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/null"))
(allow sysctl-read)`;

function object(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export async function runNodeAppBackend(code: string, input: unknown, names: readonly string[],
	invoke: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>, parent: AbortSignal,
	stageRoot: string, checkAccess?: () => void): Promise<unknown> {
	const binary = await nodeBinary();
	const signal = AbortSignal.any([parent, AbortSignal.timeout(60_000)]);
	signal.throwIfAborted();
	const directory = await mkdtemp(join(await realpath(stageRoot), '.node-app-'));
	try {
		const entry = join(directory, 'backend.cjs');
		await writeFile(entry, code, { flag: 'wx', mode: 0o600 });
		signal.throwIfAborted();
		checkAccess?.();
		return await runIsolatedNodeApp(binary, directory, entry, input, names, invoke, signal);
	} finally { await rm(directory, { recursive: true, force: true }); }
}

async function runIsolatedNodeApp(binary: string, directory: string, entry: string, input: unknown, names: readonly string[],
	invoke: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>, signal: AbortSignal): Promise<unknown> {
	const child = spawn(macSandboxExecutable, ['-D', `NODE=${binary}`, '-D', `NODE_DIR=${dirname(binary)}`, '-D', `APP_DIR=${directory}`, '-p', offlineProfile,
		binary, '--permission', `--allow-fs-read=${directory}`, '--max-old-space-size=64', '-e', bootstrap, entry], { env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] });
	const exited = new Promise<number | null>((resolve) => {
		child.once('error', () => resolve(null));
		child.once('close', resolve);
	});
	const stop = () => { child.kill('SIGKILL'); };
	signal.addEventListener('abort', stop, { once: true });
	child.stdin.on('error', stop);
	const abortOnChildExit = new AbortController();
	void exited.then(() => abortOnChildExit.abort(new Error('Mini app backend process closed.')));
	const toolsSignal = AbortSignal.any([signal, abortOnChildExit.signal]);
	const send = (value: unknown) => {
		const frame = JSON.stringify(value);
		if (Buffer.byteLength(frame) > 48_000) throw new Error('Mini app process message too large.');
		child.stdin.write(frame + '\n');
	};
	let buffer = '', calls = 0;
	try {
		send({ input, tools: names });
		child.stdout.setEncoding('utf8');
		for await (const chunk of child.stdout as AsyncIterable<string>) {
			signal.throwIfAborted();
			buffer += chunk;
			let newline: number;
			while ((newline = buffer.indexOf('\n')) >= 0) {
				if (Buffer.byteLength(buffer.slice(0, newline)) > maxFrame) throw new Error('Mini app output too large.');
				const frame: unknown = JSON.parse(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				if (!object(frame)) throw new Error('Invalid mini app process message.');
				if (frame.event === 'error' && typeof frame.value === 'string') throw new Error(`Mini app backend: ${frame.value.slice(0, 600)}`);
				if (frame.event === 'result' && 'value' in frame) return frame.value;
				if (frame.event !== 'tool' || frame.id !== calls + 1 || typeof frame.name !== 'string'
					|| !names.includes(frame.name) || !object(frame.args) || ++calls > maxCalls) throw new Error('Mini app tool undeclared or call limit exceeded.');
				const value = await invoke(frame.name, frame.args, toolsSignal);
				toolsSignal.throwIfAborted();
				send({ id: frame.id, value });
			}
			if (Buffer.byteLength(buffer) > maxFrame) throw new Error('Mini app output too large.');
		}
		signal.throwIfAborted();
		const exit = await exited;
		throw new Error(`Mini app returned no result. Backend exit status: ${exit ?? 'unknown'}.`);
	} finally {
		signal.removeEventListener('abort', stop);
		stop();
		await exited;
	}
}
