import { realpath, readFile, readdir, rmdir } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { decodeArchive } from './conversationArchive';
import { decodedLines } from './sharedContent';
import { assetPaths, copyConversationAssets, loadAssetPaths, removeVerifiedSource, saveAssetPaths, structuredAssetPaths, verifiedCopy } from './conversationAssets';
import { ensurePrivateStoredDirectory, storageStat } from './jsonFile';
import { conversationDiagnosticName, conversationDirectory, conversationIdPattern, scribeDataPaths } from './paths';
import type { ConversationStore } from '../../types';

export function legacyConversationId(name: string): string | undefined {
	const id = /^([a-z0-9-]+)\.(?:(?:seg\d+\.)?jsonl(?:\.(?:gz|br))?|title|archived|(?:goal|compaction|shell-jobs|media-videos)\.json|plan\.[\w-]+\.md|[\w-]+\.progress\.json)$/iu.exec(name)?.[1];
	return id && conversationIdPattern.test(id) ? id : undefined;
}

async function list(path: string) {
	const stat = await storageStat(path);
	if (!stat) return [];
	if (!stat.isDirectory() || await realpath(path) !== path) throw new Error('旧对话数据目录无效。');
	return readdir(path, { withFileTypes: true });
}

async function* regularFiles(path: string): AsyncGenerator<string> {
	for (const entry of await list(path)) {
		const child = join(path, entry.name);
		if (entry.isDirectory()) yield* regularFiles(child);
		else if (entry.isFile()) yield child;
	}
}

export async function migrateConversationDirectories(vault: string, store: ConversationStore) {
	const paths = scribeDataPaths(vault);
	const entries = await list(paths.conversations);
	const flat = entries.filter((entry) => entry.isFile() && legacyConversationId(entry.name));
	const threads = join(paths.conversations, 'subagents');
	const threadFolders = (await list(threads)).filter((entry) => entry.isDirectory() && conversationIdPattern.test(entry.name));
	const caches = (await list(paths.cache)).filter((entry) => entry.isDirectory() && conversationIdPattern.test(entry.name));
	const backups = (await list(paths.backups)).filter((entry) => entry.isDirectory() && conversationIdPattern.test(entry.name));
	const logs = (await list(paths.logs)).filter((entry) => entry.isFile() && entry.name !== 'global.jsonl' && entry.name.endsWith('.jsonl'));
	if (!flat.length && !threadFolders.length && !caches.length && !backups.length && !logs.length) return;

	const ids = new Map<string, string>();
	const identify = (candidate: string) => {
		if (!conversationIdPattern.test(candidate)) return;
		const key = candidate.toLowerCase();
		if (!ids.has(key)) ids.set(key, candidate);
		return ids.get(key)!;
	};
	for (const entry of entries) if (entry.isDirectory() && entry.name !== 'subagents') identify(entry.name);
	const copied = new Map<string, string>();
	const transfer = async (source: string, target: string) => {
		const expected = await verifiedCopy(paths.conversations, source, target);
		copied.set(source, expected);
	};
	for (const { name } of flat) {
		const id = identify(legacyConversationId(name)!)!;
		await transfer(join(paths.conversations, name), join(conversationDirectory(paths.conversations, id), name));
	}
	for (const { name } of threadFolders) {
		const id = identify(name)!;
		const source = join(threads, name);
		for await (const file of regularFiles(source)) {
			await transfer(file, join(conversationDirectory(paths.conversations, id), 'subagents', relative(source, file)));
		}
	}
	for (const { name } of caches) {
		const id = identify(name)!;
		const source = join(paths.cache, name);
		for await (const file of regularFiles(source)) {
			await transfer(file, join(conversationDirectory(paths.conversations, id), 'cache', relative(source, file)));
		}
	}
	for (const { name } of logs) {
		const id = identify(name.slice(0, -6));
		if (id) await transfer(join(paths.logs, name), join(conversationDirectory(paths.conversations, id), conversationDiagnosticName(id)));
	}

	const backupTasks = new Set(backups.map(({ name }) => name));
	for (const id of ids.values()) {
		const directory = conversationDirectory(paths.conversations, id);
		if (!await storageStat(directory)) continue;
		await ensurePrivateStoredDirectory(directory);
		const refs = await loadAssetPaths(directory);
		const referenced = new Set<string>();
		const tasks = new Set<string>();
		const files = [...(await list(directory)).filter((entry) => entry.isFile()).map(({ name }) => join(directory, name))];
		for await (const file of regularFiles(join(directory, 'subagents'))) files.push(file);
		const diagnostics = join(directory, conversationDiagnosticName(id));
		for (const file of files) {
			if (!/\.(?:jsonl(?:\.(?:gz|br))?|json|md)$/u.test(file) || file.endsWith('asset-paths.json') || file === diagnostics) continue;
			const bytes = await readFile(file);
			const content = decodeArchive(file, bytes);
			const collect = (body: string) => {
				for (const path of assetPaths(body.replaceAll('\\\\', '\\'))) {
					if (path.startsWith(`.scribe-ai/cache/${id}/`) || path.startsWith(`.scribe-ai/conversations/${id}/`)) referenced.add(path);
				}
			};
			if (!/\.jsonl(?:\.(?:gz|br))?$/u.test(file)) {
				const body = content.toString('utf8');
				collect(body);
				if (file.endsWith('.json')) for (const path of structuredAssetPaths(JSON.parse(body))) referenced.add(path);
				continue;
			}
			for await (const line of decodedLines(content, true)) {
				collect(line);
				try {
					const item = JSON.parse(line) as { task?: { id?: string }; record?: { entry?: { task?: { id?: string } } } } | null;
					for (const path of structuredAssetPaths(item)) referenced.add(path);
					const task = item?.task?.id ?? item?.record?.entry?.task?.id;
					if (task && backupTasks.has(task)) tasks.add(task);
				} catch { /* The normal reader handles a torn last record. */ }
			}
		}
		for (const task of tasks) {
			for await (const file of regularFiles(join(paths.backups, task))) {
				referenced.add(relative(vault, file).split(sep).join('/'));
			}
		}
		const aliases = await copyConversationAssets(vault, id, referenced, refs);
		for (const [source, target] of aliases) {
			const file = join(vault, source);
			if (source.startsWith('.scribe-ai/backups/') && await storageStat(file)) {
				await transfer(file, join(vault, target));
			}
			refs.set(source, target);
		}
		await saveAssetPaths(directory, refs);
		const checked = await loadAssetPaths(directory);
		for (const [source, to] of aliases) if (!(await storageStat(join(vault, to)))?.isFile()
			|| checked.get(source) !== to) throw new Error('迁移的对话附件无法读取。');
		await store.load(id);
		await store.loadGoal(id);
		await store.mediaVideoHistory?.list(id);
		await store.shellJobHistory.list(id);
		for (const { name } of await list(join(directory, 'subagents'))) {
			const agent = /^([\w-]+)\.jsonl(?:\.(?:gz|br))?$/u.exec(name)?.[1];
			if (agent) await store.subagentThreads.read(id, agent);
		}
	}
	// Delete only sources for which the copied bytes and new readers were verified.
	for (const [source, expected] of copied) await removeVerifiedSource(source, expected);
	const roots = new Set([threads, paths.cache, paths.backups, paths.logs]);
	for (const source of copied.keys()) {
		for (let path = dirname(source); !roots.has(path) && path !== paths.conversations; path = dirname(path)) {
			if (path === vault || path === dirname(path)) break;
			if (basename(path) === '.scribe-ai') break;
			await rmdir(path).catch(() => {});
		}
	}
	for (const root of roots) await rmdir(root).catch(() => {});
}
