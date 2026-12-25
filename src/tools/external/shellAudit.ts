import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { lstat, opendir, readdir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { excludedProjectDirectory } from '../../orchestration/context/projectRules';
import { privateProjectPath, withinWorkspace } from '../../orchestration/workspace';
import { TextDecoder } from 'node:util';
import { SCRIBE_DATA_DIRECTORY, scribeConversationPaths, scribeDataRoot } from '../../orchestration/storage/paths';
import { openStoredFile } from '../../orchestration/storage/jsonFile';
import type { FileChangeReceipt, ShellOutputPreview, ToolContext } from '../../types';
import { captureNoteChange } from '../support/noteChange';
import { captureFileDiff, maxDiffBytes, privateDiffPath } from '../../fileDiff';
import { createSpillDirectory, SHELL_SPILL_PREFIX } from '../support/resultSpill';
import type { ShellOutputCapture } from './shellOutput';

interface FileState { bytes: number; hash: string; text?: string }
interface VaultState { files: Map<string, FileState | undefined>; incomplete: boolean; unreadableFolders: string[]; directory?: boolean }

async function inspectFile(path: string, keepText: boolean): Promise<FileState> {
	if (await realpath(path) !== path) throw new Error('File moved during verification.');
	const { file, stat } = await openStoredFile(path, true);
	try {
		const hash = createHash('sha256');
		const chunks: Buffer[] = [];
		let bytes = 0;
		const readText = keepText && stat.size <= maxDiffBytes;
		for await (const part of file.createReadStream({ autoClose: false })) {
			const chunk = part as Buffer;
			bytes += chunk.length;
			hash.update(chunk);
			if (readText && bytes <= maxDiffBytes) chunks.push(chunk);
		}
		const after = await file.stat();
		if (bytes !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('File changed during verification.');
		let text: string | undefined;
		if (readText) {
			try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
			catch { /* Binary data still has a byte count and fingerprint. */ }
		}
		return { bytes, hash: hash.digest('hex'), text };
	} finally { await file.close(); }
}

export async function snapshotShellVault(ctx: ToolContext, root = ctx.cwd, maxFiles = Number.POSITIVE_INFINITY): Promise<VaultState> {
	const generic = ctx.task?.request.workspace?.mode === 'directory';
	const actual = await realpath(root).catch((error: unknown) => {
		if (generic) return undefined;
		throw error;
	});
	if (!actual || (generic && actual !== root)) return { files: new Map(), incomplete: true, unreadableFolders: [''] };
	const base = actual;
	const deadline = performance.now() + 2_000;
	let bytesLeft = 64 * 1024 * 1024;
	let textBytesLeft = 16 * 1024 * 1024;
	let entriesLeft = 20_000;
	const protectedPaths = generic ? [join(ctx.vaultRoot ?? ctx.cwd, ctx.app.vault.configDir), scribeDataRoot(ctx.vaultRoot ?? ctx.cwd)] : [];
	const files: VaultState['files'] = new Map();
	const unreadableFolders: string[] = [];
	let incomplete = false;
	let stopped = false;
	// 先按遍历顺序占位，再限量并发校验。通用工作区依赖逐文件的字节和时间预算，保持串行。
	const limit = generic ? 1 : Math.min(8, Math.max(1, Math.floor(ctx.programmaticConcurrency ?? 1) || 1));
	const pending: Promise<void>[] = [];
	async function inspect(path: string, name: string) {
		try {
			if (!ctx.permissions.canRead(path) && !ctx.permissions.canRequestPath?.(path, 'read')) {
				incomplete = true;
				return;
			}
			const stat = await lstat(path);
			if (!stat.isFile() || stat.nlink !== 1) { incomplete = true; return; }
			const config = ctx.app.vault.configDir.toLowerCase();
			if (generic && (stat.size > bytesLeft || stat.size > 8 * 1024 * 1024)) { incomplete = true; return; }
			if (generic) bytesLeft -= stat.size;
			// 只在已授权工作区内暂留文本，外部命令目录和局部行授权仍只记录文件元数据。
			const note = !generic && name.toLowerCase().endsWith('.md');
			const keepText = root === ctx.cwd && !name.toLowerCase().startsWith(config + '/')
				&& !privateDiffPath(name) && ctx.permissions.canRead(path) && !ctx.permissions.readLines?.(path)
				&& stat.size <= maxDiffBytes && (note || stat.size <= textBytesLeft);
			if (keepText && !note) textBytesLeft -= stat.size;
			files.set(name, await inspectFile(path, keepText));
		} catch { incomplete = true; }
	}
	async function walk(folder: string, depth = 0) {
		if (stopped) return;
		try {
			if (await realpath(folder) !== folder) throw new Error('Directory moved during verification.');
			for await (const entry of generic ? await opendir(folder) : await readdir(folder, { withFileTypes: true })) {
				if (generic && (--entriesLeft < 0 || performance.now() > deadline || ctx.signal.aborted)) {
					incomplete = true; stopped = true; unreadableFolders.push(''); return;
				}
				if (generic && entriesLeft % 128 === 0) await setImmediate();
				// 库外目录可能极大；超预算就整体记为不确定，宁可不计也不误报删除。
				if (files.size > maxFiles) { incomplete = true; stopped = true; unreadableFolders.push(''); return; }
				if (folder === base && entry.name.toLowerCase() === SCRIBE_DATA_DIRECTORY) continue;
				const path = join(folder, entry.name);
				const name = relative(base, path).split(sep).join('/');
				if (generic && (protectedPaths.some(target => withinWorkspace(target, path))
					|| privateProjectPath(path))) continue;
				if (entry.isDirectory()) {
					if (generic && (depth >= 48 || excludedProjectDirectory(entry.name))) {
						incomplete = true;
						unreadableFolders.push(name);
						continue;
					}
					await walk(path, depth + 1);
					if (stopped) return;
					continue;
				}
				if (entry.isSymbolicLink()) { incomplete = true; files.set(name, undefined); continue; }
				if (!entry.isFile()) continue;
				files.set(name, undefined);
				pending.push(inspect(path, name));
				if (pending.length >= limit) await Promise.all(pending.splice(0));
			}
		} catch {
			incomplete = true;
			unreadableFolders.push(relative(base, folder).split(sep).join('/'));
		}
	}
	await walk(base);
	await Promise.all(pending);
	return { files, incomplete, unreadableFolders, ...(generic && { directory: true }) };
}

export function shellVaultChanges(before: VaultState, after: VaultState, tool: string, callId?: string, absoluteBase?: string): FileChangeReceipt[] {
	const changes: FileChangeReceipt[] = [];
	const uncertain = (state: VaultState, path: string) => state.files.has(path)
		|| state.unreadableFolders.some((folder) => !folder || path.startsWith(folder + '/'));
	for (const name of new Set([...before.files.keys(), ...after.files.keys()])) {
		const first = before.files.get(name);
		const last = after.files.get(name);
		if (first?.hash === last?.hash) continue;
		if ((!first && uncertain(before, name)) || (!last && uncertain(after, name))) continue;
		// 库外改动用绝对路径，和文件工具的库外回执口径一致；库内仍用相对路径。
		const path = absoluteBase ? join(absoluteBase, name) : name;
		const operation = !first ? 'created' : !last ? 'deleted' : 'modified';
		const hasText = !absoluteBase && (!first || first.text !== undefined) && (!last || last.text !== undefined)
			&& !first?.text?.includes('\0') && !last?.text?.includes('\0');
		const change = hasText && !before.directory && !after.directory ? captureNoteChange(path, first?.text, last?.text ?? '') : undefined;
		const diff = hasText && !change ? captureFileDiff(first?.text, last?.text ?? '') : undefined;
		changes.push({ path, operation, tool, callId, change,
			...(diff && { diff }),
			bytes: { before: first?.bytes, after: last?.bytes }, beforeHash: first?.hash, afterHash: last?.hash,
			...(diff ? { omittedReason: 'Only the changed lines and nearby context are saved.' }
				: !change || 'omitted' in change ? { omittedReason: 'Snapshots unsupported for this file scope, format or size.' } : {}),
		});
	}
	return changes;
}

export function saveShellStreams(ctx: ToolContext, output: ShellOutputCapture) {
	type Channel = keyof ShellOutputPreview;
	const cacheDirectory = scribeConversationPaths(ctx.vaultRoot ?? ctx.cwd).conversations;
	const descriptors: Partial<Record<Channel, number>> = {};
	const paths: Partial<Record<Channel, string>> = {};
	let directory: string | undefined;
	let failed = false;
	const stop = output.observe((channel, chunk) => {
		if (failed) return;
		try {
			directory ??= createSpillDirectory({ cacheDirectory, conversationId: ctx.task.request.conversationId, subagentId: ctx.subagentId }, SHELL_SPILL_PREFIX);
			if (!directory) throw new Error('Cannot save command output separately.');
			const file = join(directory, channel + '.log');
			const handle = descriptors[channel] ??= openSync(file, 'wx', 0o600);
			paths[channel] = file;
			for (let offset = 0; offset < chunk.length;) offset += writeSync(handle, chunk, offset, chunk.length - offset);
		} catch { failed = true; }
	});
	return () => {
		stop();
		for (const descriptor of Object.values(descriptors)) {
			try { fsyncSync(descriptor); } catch { failed = true; }
			try { closeSync(descriptor); } catch { failed = true; }
		}
		return { outputPaths: paths, spillFailed: failed };
	};
}
