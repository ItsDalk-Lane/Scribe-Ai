/**
 * Run from the project root with node --expose-gc scripts/benchmark-stream.mjs [rounds].
 * Exercises the actual SDK, transport, coordinator and durable log using only loopback
 * and a private temporary directory. The endpoint emits synthetic fragments and usage. It never invokes a tool.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { decodedLines } from '../src/orchestration/storage/sharedContent.ts';
import { createAnthropicResourcesPlugin } from './anthropic-resources-plugin.mjs';
import { createMcpValidationPlugin } from './mcp-validation-plugin.mjs';
import { createNodeFetchPlugin } from './node-fetch-plugin.mjs';
import { createReactDomPlugin } from './react-dom-plugin.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function compileRuntime(directory, root = process.cwd()) {
	const outfile = path.join(directory, 'stream.cjs');
	await build({
		stdin: { resolveDir: root, loader: 'ts', contents: [
			"export { createModelService } from './src/communication/providers';",
			"export { nodeFetch } from './src/communication/nodeFetch';",
			"export { createModelCoordinator } from './src/runtime/modelCoordinator';",
			"export { createConversationStore } from './src/orchestration/storage/conversationStore';",
		].join('\n') },
		outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node22', loader: { '.png': 'dataurl' },
		define: { 'process.env.NODE_ENV': '"production"' }, external: ['obsidian', 'electron', ...builtinModules],
		plugins: [createNodeFetchPlugin(), createReactDomPlugin(), createMcpValidationPlugin(), createAnthropicResourcesPlugin()],
	});
	return createRequire(import.meta.url)(outfile);
}

export async function streamFixture(runtime, directory) {
	const { createModelService, nodeFetch, createModelCoordinator, createConversationStore } = runtime;
	const root = path.join(await realpath(directory), 'logs');
	const store = createConversationStore(root, undefined, root, undefined, true);
	let sample, serverEnd, sequence = 0;
	const server = http.createServer(async (req, res) => {
		req.resume();
		await once(req, 'end');
		const { chunks, spacing, kind } = sample;
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		const send = event => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
		send({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'local',
			content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } });
		const block = kind === 'tool-input' ? { type: 'tool_use', name: 'Read', id: 'toolu_1', input: {} }
			: kind === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { type: 'text', text: '' };
		send({ type: 'content_block_start', index: 0, content_block: block });
		for (const [i, text] of chunks.entries()) {
			if (spacing && i) await delay(spacing);
			const delta = kind === 'tool-input' ? { type: 'input_json_delta', partial_json: text }
				: kind === 'thinking' ? { type: 'thinking_delta', thinking: text } : { type: 'text_delta', text };
			send({ type: 'content_block_delta', index: 0, delta });
		}
		send({ type: 'content_block_stop', index: 0 });
		send({ type: 'message_delta', delta: { stop_reason: kind === 'tool-input' ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: chunks.length } });
		send({ type: 'message_stop' });
		res.end();
		serverEnd = performance.now();
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const base = 'http://127.0.0.1:' + server.address().port + '/anthropic';
	const key = async () => ({ type: 'api_key', key: 'loopback-only' });
	const service = createModelService({ read: key, readSecret: key, list: async () => [] }, {
		fetch: nodeFetch, configure() {}, logs: () => [],
	}, { baseUrls: () => ({ anthropic: base }) });
	const model = { providerId: 'anthropic', model: service.providers().find(p => p.id === 'anthropic').models[0].id };

	async function run(n, spacing, pieces = Array(n).fill('测量'), kind = 'text', measure) {
		assert.equal(pieces.length, n);
		assert.ok(['text', 'tool-input', 'thinking'].includes(kind));
		const chunks = kind === 'tool-input' ? pieces.map((part, i) =>
			(i ? '' : '{"file_path":"') + JSON.stringify(part).slice(1, -1) + (i + 1 === n ? '"}' : '')) : pieces;
		sample = { chunks, spacing, kind };
		const id = 'chat' + ++sequence, signal = new AbortController().signal;
		const input = { ...model, onTransmission: async url => assert.equal(new URL(url).origin, new URL(base).origin),
			system: '验证请求', messages: [{ role: 'user', content: '合成文字' }], tools: [], maxTokens: 2048, signal };
		const coordinator = createModelCoordinator(service, { build: async () => input });
		const entries = [], visible = [];
		let durable = 0, first, firstDurable, appends = 0, largestGroup = 0;
		async function recordMany(items) {
			const rows = items.map(item => ({ ...item, taskId: 't1' }));
			entries.push(...rows);
			await store.append(id, rows);
			appends++;
			largestGroup = Math.max(largestGroup, rows.length);
			for (const item of rows) if (item.batch?.deltas.length) {
				firstDurable ??= performance.now();
				durable += item.batch.deltas.length;
			}
		}
		const record = item => recordMany([item]);
		const observer = { onEvent(event) {
			if (event.type !== 'text-delta' && event.type !== 'thinking-delta') return;
			first ??= performance.now();
			visible.push(event.text);
			assert.ok(visible.length <= durable, 'UI received an uncommitted delta');
		} };
		const ctx = {
			model, task: { id: 't1', request: { conversationId: id } }, observer, readDelivery: { accept() {} }, signal,
			recordRequest: snapshot => record({ type: 'request', snapshot }),
			recordStream: batch => record({ type: 'stream', batch }),
			modelLogGroups: {
				prepared: (snapshot, audit) => recordMany([{ type: 'request', snapshot }, { type: 'audit', audit }]),
				fragments: batches => recordMany(batches.map(batch => ({ type: 'stream', batch }))),
				usage: audits => recordMany(audits.map(audit => ({ type: 'audit', audit }))),
			},
			recordAudit: audit => record({ type: 'audit', audit }),
		};
		global.gc?.();
		const initial = process.memoryUsage();
		let rss = initial.rss, heap = initial.heapUsed, combined = heap + initial.external;
		function sampleMemory() {
			const m = process.memoryUsage();
			rss = Math.max(rss, m.rss);
			heap = Math.max(heap, m.heapUsed);
			combined = Math.max(combined, m.heapUsed + m.external);
		}
		// Isolate the request from forced GC above and the verification reads below.
		const finish = measure?.();
		const timer = setInterval(sampleMemory, 10);
		const before = process.cpuUsage(), start = performance.now();
		let resources;
		const result = await coordinator.nextTurn({ messages: input.messages, taskId: 't1', turn: 1 }, ctx).finally(() => {
			clearInterval(timer);
			resources = finish?.();
		});
		const end = performance.now(), cpu = process.cpuUsage(before);
		sampleMemory();
		if (kind === 'tool-input') {
			assert.equal(result.toolCalls.length, 1);
			assert.equal(result.toolCalls[0].name, 'Read');
			assert.deepEqual(result.toolCalls[0].input, { file_path: pieces.join('') });
			assert.deepEqual(visible, []);
		} else {
			assert.equal(kind === 'text' ? result.content : result.thinking, pieces.join(''));
			assert.equal(visible.join(''), pieces.join(''));
		}
		assert.equal(result.reportedUsage.output, n);
		const file = await readFile(path.join(root, id, id + '.jsonl'));
		const rows = await Array.fromAsync(decodedLines(file), line => JSON.parse(line));
		assert.equal(rows[0].type, 'session');
		assert.equal(rows.length, entries.length + 1);
		for (const [i, item] of entries.entries()) {
			const { seq, at, rv, vis, sk, ...payload } = rows[i + 1];
			assert.equal(seq, i + 2);
			assert.deepEqual(payload, JSON.parse(JSON.stringify(item)));
		}
		const deltas = entries.flatMap(x => x.batch?.deltas ?? []).map(({ dt, ...d }) => d);
		assert.ok(deltas.every(d => d.kind === kind && d.contentIndex === 0));
		if (kind === 'thinking' && deltas.length === 1) assert.equal(deltas[0].text, chunks.join(''));
		else assert.deepEqual(deltas.map(d => d.text), chunks);
		const usage = entries.filter(x => x.audit?.kind === 'model-usage-checkpoint').map(x => x.audit.receipt);
		const ended = entries.find(x => x.audit?.phase === 'ended')?.audit.at;
		const stop = entries.find(x => x.batch?.end)?.batch.end;
		assert.equal(stop?.outcome, 'ok');
		assert.ok(ended && firstDurable && (first || kind === 'tool-input'));
		return { ...resources, n, spacing, kind, ms: end - start, first: (first ?? firstDurable) - start, firstDurable: firstDurable - start, afterServer: end - serverEnd, afterTransport: stop.at - ended,
			cpu: (cpu.user + cpu.system) / 1000, rss, heap, combined, heapGrowth: heap - initial.heapUsed, rssGrowth: rss - initial.rss,
			bytes: file.length, events: entries.length, appends, largestGroup, usage: usage.length, deltaHash: hash(deltas), usageHash: hash(usage) };
	}
	return { run, close: () => server.close() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const rounds = Number(process.argv[2] ?? 3);
	assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
	const directory = await mkdtemp(path.join(tmpdir(), 'scribe-loopback-'));
	let fixture;
	try {
		fixture = await streamFixture(await compileRuntime(directory), directory);
		await fixture.run(5, 0);
		for (let i = 0; i < rounds; i++) {
			for (const [count, interval, kind] of [[160, 0], [80, 10], [32, 40], [160, 0, 'tool-input']]) {
				console.log(JSON.stringify(await fixture.run(count, interval, undefined, kind)));
			}
		}
	} finally {
		fixture?.close();
		await rm(directory, { recursive: true, force: true });
	}
}
