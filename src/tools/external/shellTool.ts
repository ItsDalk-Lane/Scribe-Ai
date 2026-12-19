import { hostReceipt } from '../support/hostReceipt';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import type { ChildProcess, ChildProcessByStdio } from 'node:child_process';
import { accessSync, constants, watch, type FSWatcher, type Stats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import type { PreparedTool, ShellStatus, ToolCompletionIssue, ToolContext, ToolDefinition } from '../../types';
import { defineTool, objectSchema, omitUnsetOptions } from '../defineTool';
import { recordCompletion } from '../support/completion';
import { nonEmptyText } from '../support/toolInput';
import { commandResult } from './shellResults';
import { registerModule } from '../toolRegistry';
import { resolveToolPath } from '../support/pathUtils';
import { workspaceWording } from '../../orchestration/context/workspacePrompt';
import { hasMacShellSandbox, macSandboxExecutable, macShellSandboxArgs } from './macosShellSandbox';
import { saveShellStreams, shellVaultChanges, snapshotShellVault } from './shellAudit';
import { captureShellOutput } from './shellOutput';
import { FOREGROUND_WAIT_MS } from './shellJobs';
import type { ShellExecution, ShellJobs } from './shellJobs';
import type { ShellOutputCapture } from './shellOutput';

type ShellName = 'Bash' | 'PowerShell';

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;
// 库外工作目录可能极大（如依赖目录），超出就记为观测不完整，避免拖垮界面。
const EXTERNAL_FILE_LIMIT = 20_000;
const windows = process.platform === 'win32';

function executable(name: ShellName): string | undefined {
	let candidates: string[];
	if (process.platform === 'win32') {
		const programFiles = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
			.filter((directory): directory is string => directory !== undefined && isAbsolute(directory));
		const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
		candidates = name === 'Bash'
			? programFiles.map((directory) => join(directory, 'Git', 'bin', 'bash.exe'))
			: [
				...programFiles.map((directory) => join(directory, 'PowerShell', '7', 'pwsh.exe')),
				join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
			];
	} else {
		candidates = name === 'Bash'
			? ['/bin/bash', '/usr/bin/bash']
			: ['/usr/bin/pwsh', '/opt/microsoft/powershell/7/pwsh', '/usr/local/bin/pwsh', '/opt/homebrew/bin/pwsh'];
	}
	return candidates.find((candidate) => {
		if (!isAbsolute(candidate)) return false;
		try {
			accessSync(candidate, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}

function shellEnvironment(restricted = false): NodeJS.ProcessEnv {
	if (restricted) return { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
	const keep = [
		'PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'TERM', 'SystemRoot', 'windir',
		'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
	];
	const env = Object.fromEntries(keep.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
	if (!windows) {
		env.PATH = [...(env.PATH ?? '/usr/bin:/bin').split(delimiter), '/usr/local/bin', '/opt/homebrew/bin'].join(delimiter);
	}
	env.POWERSHELL_TELEMETRY_OPTOUT = '1';
	env.POWERSHELL_UPDATECHECK = 'Off';
	return env;
}

function shellArgs(name: ShellName, command: string): string[] {
	if (name === 'Bash') return ['--noprofile', '--norc', '-c', command];
	// 被重定向的 PowerShell 会把进度记录以 CLIXML 写进 stderr，输出被捕获时无需进度。
	const script = '$ProgressPreference = \'SilentlyContinue\';\n[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);\n' + command;
	return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function stopProcessTree(child: ChildProcess): void {
	if (!child.pid) return;
	if (windows) {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
		const fallback = () => { child.kill('SIGKILL'); };
		const terminator = spawn(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
			stdio: 'ignore', windowsHide: true, env: shellEnvironment(),
		});
		terminator.once('error', fallback);
		terminator.once('close', (code) => { if (code !== 0 && child.exitCode === null && child.signalCode === null) fallback(); });
	} else {
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		}
	}
}

function startFailure(error: unknown) {
	return { shellStatus: 'start-failed' as const, content: `Command failed to start.\n${error instanceof Error ? error.message : String(error)}` };
}

function runShell(
	name: ShellName,
	binary: string,
	command: string,
	signal: AbortSignal,
	cwd: string,
	timeout: number | undefined,
	output: ShellOutputCapture,
	sandboxArgs?: string[],
): ShellExecution {
	signal.throwIfAborted();
	const commandArgs = shellArgs(name, command);
	const env = shellEnvironment(Boolean(sandboxArgs));
	let child: ChildProcessByStdio<null, Readable, Readable>;
	try {
		child = spawn(sandboxArgs ? macSandboxExecutable : binary, sandboxArgs ? [...sandboxArgs, binary, ...commandArgs] : commandArgs, {
			cwd,
			detached: !windows,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
			windowsHide: true,
		});
	} catch (error) {
		return { result: Promise.resolve(startFailure(error)), isRunning: () => false };
	}
	let termination: 'timed-out' | 'stopped' | undefined;
	let settled = false;
	const result = new Promise<{ content: string; shellStatus: ShellStatus; exitCode?: number | null }>((resolve) => {
		let drain: ReturnType<typeof setTimeout> | undefined;
		const onAbort = () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			termination ??= signal.reason === 'timed-out' ? 'timed-out' : 'stopped';
			stopProcessTree(child);
		};
		const deadline = timeout === undefined ? undefined : setTimeout(() => {
			termination ??= 'timed-out';
			stopProcessTree(child);
		}, timeout);
		signal.addEventListener('abort', onAbort, { once: true });

		const cleanup = () => {
			settled = true;
			clearTimeout(deadline);
			clearTimeout(drain);
			output.stopReporting();
			signal.removeEventListener('abort', onAbort);
		};
		const finish = (shellStatus: ShellStatus, summary: string, exitCode?: number | null) => {
			cleanup();
			const { stdout, stderr } = output.text();
			const retry = shellStatus === 'failed' && sandboxArgs
				? 'Command ran in a restricted environment. Check completed steps first. Prefer file tools for vault edits. Request vault_write for necessary command writes or elevated for outside access or networking.'
				: '';
			const content = [summary, retry, stdout, stderr && `Standard error\n${stderr}`].filter(Boolean).join('\n');
			resolve({ content, shellStatus, exitCode });
		};
		child.stdout.on('data', output.addStdout);
		child.stderr.on('data', output.addStderr);
		child.once('error', (error) => {
			if (child.pid !== undefined) finish(termination ?? 'failed', error.message);
			else {
				cleanup();
				resolve(startFailure(error));
			}
		});
		child.once('exit', () => {
			clearTimeout(deadline);
			if (!windows) stopProcessTree(child);
			drain = setTimeout(() => {
				child.stdout.destroy();
				child.stderr.destroy();
			}, 1_000);
		});
		child.once('close', (code, exitSignal) => {
			const shellStatus = termination ?? (code === 0 ? 'success' : 'failed');
			const summary = shellStatus === 'timed-out' ? 'Command timed out.'
				: shellStatus === 'stopped' ? 'Command stopped.' : `Command exit status ${code ?? exitSignal ?? 'unknown'}.`;
			finish(shellStatus, summary, code);
		});
	});
	return {
		result,
		isRunning: () => !settled && !termination && child.pid !== undefined && child.exitCode === null && child.signalCode === null,
	};
}

function hidesCommandText(command: string): boolean {
	return /\r(?!\n)/.test(command) || Array.from(command).some((character) => {
		const code = character.charCodeAt(0);
		return (code < 32 && code !== 9 && code !== 10 && code !== 13)
			|| (code >= 0x7f && code <= 0x9f)
			|| code === 0x061c || code === 0x200e || code === 0x200f
			|| (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
	});
}

function monitorCommandWorkspace(ctx: ToolContext, original: Stats, lost: AbortController) {
	let pending: Promise<void> | undefined;
	let closed = false;
	function verify() {
		if (closed || lost.signal.aborted) return;
		return pending ??= (async () => {
			try {
				await ctx.checkWorkspace?.();
				const current = await stat(ctx.cwd);
				if (current.dev !== original.dev || current.ino !== original.ino) throw new Error();
			} catch {
				lost.abort();
			}
		})().finally(() => { pending = undefined; });
	}
	let watcher: FSWatcher | undefined;
	try {
		watcher = watch(ctx.cwd, { persistent: false }, event => { if (event === 'rename') void verify(); });
		watcher.on('error', () => { watcher?.close(); void verify(); });
	} catch { /* A periodic check also covers filesystems without native notifications. */ }
	const timer = setInterval(() => void verify(), 500).unref();
	void verify();
	return async () => {
		clearInterval(timer);
		watcher?.close();
		await verify();
		closed = true;
	};
}

const foreground = objectSchema({
	command: { type: 'string', description: 'Complete command to run.' },
	cwd: { type: 'string', description: 'Working directory. Omit or leave blank to use the vault root.' },
	vault_write: { type: 'boolean', description: 'Set true to write ordinary vault files in the offline sandbox. Ignored in full access mode.' },
	elevated: { type: 'boolean', description: 'Set true only for network access or files outside the vault. Ignored in full access mode.' },
	timeout: {
		type: 'integer', minimum: 1, maximum: MAX_TIMEOUT,
		description: `Foreground timeout in ms (default ${DEFAULT_TIMEOUT}, maximum ${MAX_TIMEOUT}). After up to ${FOREGROUND_WAIT_MS / 1000} seconds, a running command handed to the background is no longer subject to this timeout.`,
	},
}, ['command']);
const commandInput = objectSchema({
	...foreground.properties,
	run_in_background: {
		type: 'boolean', description: `Set true only if the user explicitly requests an immediate background run. Background jobs have no timeout. Otherwise wait up to ${FOREGROUND_WAIT_MS / 1000} seconds, then hand off the same running command and return its job ID if a slot is available.`,
	},
}, ['command']);

function shellTool(name: ShellName, jobs?: ShellJobs): ToolDefinition {
	const tool = defineTool({
		name,
		description() {
			const binary = process.platform === 'win32' && name === 'PowerShell' ? executable(name) : undefined;
			// Windows 只在 PowerShell 7 安装目录和系统自带的 5.1 目录中查找。
			const interpreter = binary ? (basename(binary) === 'pwsh.exe' ? 'PowerShell 7' : 'Windows PowerShell 5.1') : name;
			return `Run noninteractive local commands with ${interpreter}. In the two restricted modes, offline reads in the vault are allowed. Writes, external paths and network access follow the mode’s approval rules. Full access runs without a sandbox. Use dedicated file tools to edit or delete sensitive files.`;
		},
		isReadOnly: false,
		effects: ['subprocess', 'vault-write', 'outside-vault', 'network'],
		// 任意命令可能删除文件或改动库外内容，按不可逆对待。
		destructive: true,
		isAvailable: () => executable(name) !== undefined,
		maxResultSizeChars: 30_000,
		inputSchema: commandInput,
		// 不展示未启用的后台参数。旧调用传 false 仍有效，传 true 由准备阶段明确拒绝。
		modelInputSchema: jobs ? commandInput : foreground,
		reportUnknownFields: true,
		outputSchema: commandResult,
		asyncPreparation: true,
		adaptLegacyInput: omitUnsetOptions,
		resultError: 'command',
		fieldError(field) {
			if (field === 'timeout') return `timeout must be an integer from 1 to ${MAX_TIMEOUT} milliseconds.`;
			if (field === 'command' || field === 'cwd') return `${field} must be nonempty text.`;
			return `${field} must be a boolean.`;
		},
		async prepare(args, ctx) {
			const command = nonEmptyText(args.command, 'command');
			if (hidesCommandText(command)) throw new Error('Command contains invisible control characters that prevent confirmation.');
			const background = args.run_in_background === true ? jobs : undefined;
			if (args.run_in_background && !background) throw new Error('Background execution unavailable.');
			const timeout = args.timeout ?? DEFAULT_TIMEOUT;
			const binary = executable(name);
			if (!binary) throw new Error(`Cannot find the ${name} interpreter.`);
			const requestedCwd = args.cwd?.trim() ? args.cwd : ctx.cwd;
			const { permissions } = ctx;
			const mode = permissions.executionMode;
			const limited = mode === 'ask' || mode === 'auto-review';
			const cwdContext = limited ? {
				...ctx, permissions: {
					...permissions,
					canRead: (path: string) => permissions.canRead(path) || permissions.canRequestPath?.(path, 'read') === true,
				},
			} : ctx;
			const cwd = await resolveToolPath(cwdContext, requestedCwd, 'read');
			const generic = ctx.task.request.workspace?.mode === 'directory';
			if (await ctx.projectRules?.include(cwd.absolutePath, true)) {
				throw new Error('Project rules found for the command directory. Review the rules in the next request before resubmitting.');
			}
			if (!cwd.stat?.isDirectory()) throw new Error('Command working directory must be a folder.');
			const inVault = cwd.vaultPath !== undefined && permissions.canRead(cwd.requestedPath) && permissions.canRead(cwd.absolutePath);
			const restricted = limited && inVault && !args.elevated && name === 'Bash' && hasMacShellSandbox();
			const vaultWrite = mode !== 'full-access' && args.vault_write === true;
			if (vaultWrite && !restricted) throw new Error(generic ? 'Cannot restrict the command to the workspace. Use file tools or request elevated access separately.' : 'Cannot restrict the command to the vault. Use file tools or request elevated access separately.');
			const reason = restricted && vaultWrite ? 'Command can modify or delete vault notes. Execution is limited to the current vault with networking disabled.'
				: (!inVault || args.elevated
					? 'This command requests external files or network access.'
					: 'This system or shell cannot restrict execution to the vault. Confirm before running.');
			const beyondReadOnly = !restricted || vaultWrite;
			const permission: Pick<PreparedTool, 'approval' | 'independent'> = mode === 'full-access' || !beyondReadOnly
				? { independent: true }
				: { approval: { title: name, target: cwd.absolutePath, after: command, kind: restricted ? 'vault-shell' : 'shell',
					commandScope: { shell: name, binary, sandbox: restricted ? 'vault-write' : 'unrestricted',
						directoryId: JSON.stringify([cwd.stat.dev, cwd.stat.ino]), background: Boolean(background), timeout },
					...(generic && { workspace: ctx.cwd }),
					effects: restricted ? (vaultWrite ? ['subprocess', 'vault-write'] as const : ['subprocess'] as const)
						: ['subprocess', 'outside-vault', 'network'] as const,
					...(mode !== 'auto-review' && { humanRequired: true }), ...(background && { background: true }), reason: generic ? workspaceWording(reason) : reason,
				} };
			return {
				...permission,
				effects: restricted ? (vaultWrite ? ['subprocess', 'vault-write'] : ['subprocess'])
					: ['subprocess', 'vault-write', 'outside-vault', 'network'],
				...(permission.approval && { approvalIdentity: JSON.stringify(permission.approval.commandScope) }),
				async run() {
					const checkDirectory = async () => {
						const current = await resolveToolPath(cwdContext, requestedCwd, 'read');
						if (!current.stat?.isDirectory() || current.absolutePath !== cwd.absolutePath
							|| current.stat.ino !== cwd.stat?.ino || current.stat.dev !== cwd.stat?.dev
							|| (inVault && (!permissions.canRead(current.requestedPath) || !permissions.canRead(current.absolutePath)))) {
							throw new Error('Working directory changed. Confirm command again.');
						}
						return current;
					};
					const current = await checkDirectory();
					const sandboxArgs = restricted ? await macShellSandboxArgs(ctx, vaultWrite) : undefined;
					ctx.signal.throwIfAborted();
					const output = captureShellOutput(background ? undefined : ctx.onShellOutput);
					const readOnly = restricted && !vaultWrite;
					const observe = !readOnly && Boolean(ctx.recordFileChange);
					const workspaceDirectory = generic ? await stat(ctx.cwd) : undefined;
					// 命令在库外目录运行时，也对该目录做前后比对，库外改动用绝对路径计入。
					const externalBase = observe && current.vaultPath === undefined ? await realpath(current.absolutePath) : undefined;
					const before = observe ? await snapshotShellVault(ctx, ctx.cwd, generic ? EXTERNAL_FILE_LIMIT : undefined) : undefined;
					const beforeExt = externalBase ? await snapshotShellVault(ctx, externalBase, EXTERNAL_FILE_LIMIT) : undefined;
					ctx.signal.throwIfAborted();
					if (workspaceDirectory) {
						const checkedWorkspace = await stat(ctx.cwd);
						if (checkedWorkspace.dev !== workspaceDirectory.dev || checkedWorkspace.ino !== workspaceDirectory.ino) {
							throw new Error('Workspace or working directory changed. Confirm again.');
						}
					}
					// 重新解析原始路径，既检查链接改向，也检查原位置是否换了目录。
					await checkDirectory();
					const run = (signal: AbortSignal, deadline?: number) => {
						ctx.signal.throwIfAborted();
						ctx.checkAccess?.();
						if (executable(name) !== binary) throw new Error('Interpreter changed. Confirm again.');
						const startedAt = Date.now();
						const finishOutput = ctx.recordAudit ? saveShellStreams(ctx, output) : undefined;
						const lost = workspaceDirectory && new AbortController();
						const commandSignal = lost ? AbortSignal.any([signal, lost.signal]) : signal;
						const execution = runShell(name, binary, command, commandSignal, current.absolutePath, deadline, output, sandboxArgs);
						const stopMonitoring = workspaceDirectory && lost && monitorCommandWorkspace(ctx, workspaceDirectory, lost);
						return { ...execution, result: execution.result.then(async (result) => {
							const issues = new Set<ToolCompletionIssue>();
							if (stopMonitoring) await recordCompletion(issues, 'cleanup', stopMonitoring);
							const unavailable = lost?.signal.aborted;
							const status = unavailable ? 'stopped' : result.shellStatus;
							const external = finishOutput?.();
							const facts = { exitCode: result.exitCode ?? null, ...output.facts(), ...external, cwd: current.absolutePath,
								readOnly, destructive: !readOnly,
								sandbox: restricted ? (vaultWrite ? 'vault-write' : 'read-only') : mode === 'full-access' ? 'none' : 'unsandboxed' };
							const observeAfter = (root: string, limit?: number) => snapshotShellVault(ctx, root, limit).catch(() => {
								issues.add('command-observation');
								return undefined;
							});
							const after = !unavailable && before && await observeAfter(ctx.cwd, generic ? EXTERNAL_FILE_LIMIT : undefined);
							const afterExt = !unavailable && beforeExt && externalBase !== undefined
								? await observeAfter(externalBase, EXTERNAL_FILE_LIMIT) : undefined;
							const complete = Boolean(before && after && (!beforeExt || afterExt) && !before.incomplete && !after.incomplete && !beforeExt?.incomplete && !afterExt?.incomplete);
							const changes = [
								...(before && after ? shellVaultChanges(before, after, name, ctx.toolCallId) : []),
								...(beforeExt && afterExt && externalBase ? shellVaultChanges(beforeExt, afterExt, name, ctx.toolCallId, externalBase) : []),
							];
							const callId = ctx.toolCallId;
							if (callId) await recordCompletion(issues, 'command-audit', () => ctx.recordAudit?.({
								kind: 'command', callId, tool: name, command, startedAt, at: Date.now(),
								status, facts, changedPaths: changes.map(({ path }) => path),
								observation: readOnly && !unavailable ? 'read-only'
									: complete
										? 'compared' : 'incomplete',
							}));
							for (const change of changes) await recordCompletion(issues, 'file-change', () => ctx.recordFileChange?.(change));
							const content = unavailable ? `Original workspace unavailable. Command stopped. File change observations incomplete.\n${result.content}` : generic && !readOnly
								? result.content + '\n' + (complete
									? (changes.length ? `Observed ${changes.length} file changes.` : 'No file changes in the checked scope.')
									: `File change observations incomplete. Confirmed changes: ${changes.length}.`)
								: result.content;
							const execution = issues.size ? { ...facts, completionIssues: [...issues] } : facts;
							return { ...result, shellStatus: status, content, execution, ...(changes.length && { changedPaths: changes.map(({ path }) => path) }) };
						}) };
					};
					const owner = ctx.task.request.conversationId;
					const source = { taskId: ctx.task.id, callId: ctx.toolCallId };
					const result = background ? background.start(owner, name, output, (signal) => run(signal).result, command, ctx.subagentId, source)
						: jobs && timeout > FOREGROUND_WAIT_MS
							? await jobs.waitInForeground(owner, name, output, ctx.signal, run, command, timeout, ctx.subagentId, source)
							: await run(ctx.signal, timeout).result;
					if (typeof result !== 'string') {
						const { exitCode, ...rest } = result;
						return { ...rest, execution: { exitCode: exitCode ?? null, ...output.facts(), cwd: current.absolutePath,
							sandbox: restricted ? (vaultWrite ? 'vault-write' : 'read-only') : mode === 'full-access' ? 'none' : 'unsandboxed',
							...result.execution } };
					}
					return { jobId: result };
				},
			};
		},
		render(result) {
			if ('jobId' in result) return `Background job ID: ${result.jobId}. No runtime limit. Use ShellJobOutput for existing, new or final output and ShellJobStop to stop.`;
			return hostReceipt(result);
		},
	});
	return tool;
}

export function configuredShellTool(preference?: 'bash' | 'powershell'): ShellName {
	// 每个会话只注册一个命令行工具：非 Windows 用 Bash，Windows 按用户指定，否则按可用性挑。
	const order: ShellName[] = process.platform === 'win32' && preference !== 'bash'
		? ['PowerShell', 'Bash'] : ['Bash', 'PowerShell'];
	return order.find((name) => executable(name) !== undefined) ?? order[0]!;
}

export function commandExecutionAvailable(preference?: 'bash' | 'powershell'): boolean {
	return Boolean(executable(configuredShellTool(preference)));
}

export function shellTools(jobs?: ShellJobs, preference?: 'bash' | 'powershell'): ToolDefinition[] {
	return [shellTool(configuredShellTool(preference), jobs)];
}

export function shellModule(jobs?: ShellJobs, preference?: 'bash' | 'powershell') {
	return registerModule('shell', () => shellTools(jobs, preference), {
		accepts: name => name === 'Bash' || name === 'PowerShell',
	});
}
