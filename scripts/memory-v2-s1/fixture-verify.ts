// S1 第一阶段：验证空库夹具、旧会话夹具与旧库只读副本可加载，且读取前后字节不变。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { createConversationStore } from '../../src/orchestration/storage/conversationStore';
import { createLongTermMemoryService } from '../../src/orchestration/memory/runtime';
import { createConversationSourceRef, checkConversationSource } from '../../src/orchestration/memory/sources';
import { createMemoryVaultDrive, type MemoryVaultLike } from '../../src/orchestration/memory/drive';
import { createFileMemoryJournal } from '../../src/orchestration/memory/journal';
import { previewLegacyTopics } from '../../src/orchestration/memory/legacyImport';
import { createFileConsolidationStateStore } from '../../src/orchestration/memory/consolidationState';
import { createFileRetrospectiveStateStore } from '../../src/orchestration/memory/retrospectiveState';

const REPO = process.cwd();
const fixtureSource = resolve(process.argv[2] ?? join(REPO, 'docs/agent-memory-v2/s1-impl/fixtures/legacy-vault-readonly'));
const workRoot = resolve(process.argv[3] ?? join(REPO, 'docs/agent-memory-v2/s1-impl/.work'));
// 复验默认把证据写到隔离目录 .work，避免改写首次生成留存的公开证据。
const evidencePath = resolve(process.argv[4] ?? join(REPO, 'docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json'));
const ALPHA = '/虚构库/工作区/Alpha';
const BETA = '/虚构库/工作区/Beta';
const SCOPE = 'fixture-scope';

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function walk(root: string, base = root, files: string[] = [], dirs: string[] = []): Promise<{ files: string[]; dirs: string[] }> {
	for (const entry of await readdir(base, { withFileTypes: true })) {
		const absolute = join(base, entry.name);
		if (entry.isDirectory()) {
			dirs.push(absolute);
			await walk(root, absolute, files, dirs);
		} else if (entry.isFile()) {
			files.push(absolute);
		}
	}
	files.sort();
	dirs.sort();
	return { files, dirs };
}

async function manifest(root: string) {
	const { files } = await walk(root);
	const rows: Record<string, string> = {};
	for (const file of files) rows[relative(root, file).split(sep).join('/')] = sha256(await readFile(file));
	const aggregate = sha256(JSON.stringify([...Object.entries(rows)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
	return { count: files.length, aggregate, files: rows };
}

async function setReadonly(root: string) {
	const { files, dirs } = await walk(root);
	for (const file of files) await chmod(file, 0o444);
	for (const dir of dirs.reverse()) await chmod(dir, 0o555);
	await chmod(root, 0o555);
}

async function restoreWritable(root: string) {
	await chmod(root, 0o755).catch(() => {});
	const { files, dirs } = await walk(root).catch(() => ({ files: [], dirs: [] }));
	for (const dir of dirs) await chmod(dir, 0o755).catch(() => {});
	for (const file of files) await chmod(file, 0o644).catch(() => {});
}

function readonlyVault(root: string): MemoryVaultLike {
	const readOnly = async () => { throw new Error('只读夹具禁止写入'); };
	const collect = (base: string, rel = ''): string[] => {
		const found: string[] = [];
		for (const entry of readdirSync(base, { withFileTypes: true })) {
			const path = rel ? rel + '/' + entry.name : entry.name;
			if (entry.isDirectory()) found.push(...collect(join(base, entry.name), path));
			else if (entry.isFile()) found.push(path);
		}
		return found;
	};
	const files = () => new Map(collect(root).filter((path) => path.endsWith('.md')).map((path) => [path, { path, extension: 'md' }]));
	const folders = () => {
		const set = new Set<string>();
		for (const path of collect(root)) {
			const parts = path.split('/');
			for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join('/'));
		}
		return set;
	};
	return {
		configDir: '.obsidian',
		adapter: {
			getBasePath: () => root,
			remove: readOnly,
		},
		getMarkdownFiles: () => [...files().values()],
		getFileByPath: (path: string) => files().get(path) ?? null,
		getAbstractFileByPath: (path: string) => files().get(path) ?? (folders().has(path) ? { path } : null),
		read: async (file: { path: string }) => readFile(join(root, file.path), 'utf8'),
		create: readOnly,
		createFolder: readOnly,
		process: readOnly,
		rename: readOnly,
		trash: readOnly,
	} as unknown as MemoryVaultLike;
}

async function verifyEmpty(work: string) {
	const vault = join(work, 'empty-vault-' + process.pid);
	await rm(vault, { recursive: true, force: true });
	await mkdir(vault, { recursive: true });
	const before = await walk(vault);
	const conversations = createConversationStore(join(vault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
	const listed = await conversations.list();
	const enabled = () => true;
	const service = createLongTermMemoryService({ vaultRoot: vault, enabled });
	const run = service.createRun({ workspacePath: '/虚构库/空库', conversationId: 'empty-conv', taskId: 'empty-task' });
	const resident = await run.resident();
	const recall = await run.recall({ key: 'task:empty-task:initial', query: '虚构空库查询', conversationId: 'empty-conv', modelKey: 'fixture' });
	const token = await run.lookup('虚构空库查询');
	const projection = await run.project([{ role: 'tool', toolName: 'SearchMemory', toolCallId: 'call-empty', content: token }], 2000);
	const store = await service.storeFor('/虚构库/空库');
	const entries = await store.list();
	service.dispose();
	const after = await walk(vault);
	assert.equal(listed.length, 0);
	assert.equal(resident.text, undefined);
	assert.deepEqual(resident.refs, []);
	assert.deepEqual(recall, []);
	assert.deepEqual(entries, []);
	assert.equal(after.files.length, before.files.length);
	assert.equal(after.dirs.length, before.dirs.length);
	assert.match(projection.messages[0]?.content ?? '', /No authorized matching/i);
	await rm(vault, { recursive: true, force: true });
	return {
		vaultFilesBefore: before.files.length,
		vaultFilesAfter: after.files.length,
		conversationList: listed.length,
		residentEntries: resident.refs.length,
		recallEntries: recall.length,
		lookupResult: projection.messages[0]?.content ?? '',
		storeEntries: entries.length,
	};
}

async function verifyLegacy(work: string) {
	const copy = join(work, 'legacy-readonly-' + process.pid);
	await rm(copy, { recursive: true, force: true });
	await cp(fixtureSource, copy, { recursive: true });
	await setReadonly(copy);
	try {
		const before = await manifest(copy);
		const modeCheck = await stat(join(copy, 'Scribe 记忆', '偏好', 'fixture-pref-global.md'));
		const wasReadonly = (modeCheck.mode & 0o222) === 0;

		const conversations = createConversationStore(join(copy, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
		const listed = await conversations.list();
		const snapshot = await conversations.load('legacy-conv-alpha');
		const expSnapshot = await conversations.load('legacy-conv-exp');
		assert.equal(snapshot.runs.length, 1);
		assert.equal(snapshot.runs[0]!.request.instruction, '虚构旧会话：整理蓝色便签归档流程。');
		assert.equal(expSnapshot.runs.length, 1);

		const flatConversations = createConversationStore(join(copy, '.scribe-ai', 'conversations'));
		const flatSnapshot = await flatConversations.load('legacy-conv-flat');
		assert.equal(flatSnapshot.runs.length, 1);
		assert.equal(flatSnapshot.runs[0]!.request.instruction, '虚构无编号旧会话：核对旧格式。');

		const sourceConversation = await createConversationSourceRef(conversations, { conversationId: 'legacy-conv-alpha', kind: 'conversation' });
		const sourceTask = await createConversationSourceRef(conversations, { conversationId: 'legacy-conv-exp', kind: 'task', taskId: 'task-legacy-exp' });
		const checkConversation = await checkConversationSource(conversations, sourceConversation);
		const checkTask = await checkConversationSource(conversations, sourceTask);
		assert.equal(checkConversation.valid, true);
		assert.equal(checkTask.valid, true);

		const drive = createMemoryVaultDrive(readonlyVault(copy));
		const service = createLongTermMemoryService({
			vaultRoot: copy,
			drive,
			journal: (root) => createFileMemoryJournal(copy, root),
			enabled: () => true,
			conversationStore: conversations,
			authorizeSource: () => ({ allowed: true }),
		});
		const run = service.createRun({ workspacePath: ALPHA, conversationId: 'legacy-read-conversation', taskId: 'legacy-read-task' });
		const resident = await run.resident();
		const recalled = await run.recall({ key: 'task:legacy-read-task:initial', query: '虚构经验 蓝色便签 导出核对', conversationId: 'legacy-read-conversation', modelKey: 'fixture' });
		const token = await run.lookup('虚构决定 蓝色便签');
		const projection = await run.project([{ role: 'tool', toolName: 'SearchMemory', toolCallId: 'call-read', content: token }], 20_000);
		const alphaEntries = await (await service.storeFor(ALPHA)).list();
		const betaEntries = await (await service.storeFor(BETA)).list();
		const topics = await previewLegacyTopics(copy, SCOPE);
		const consolidation = await createFileConsolidationStateStore(copy).load();
		const retrospective = await createFileRetrospectiveStateStore(copy).load();
		service.dispose();

		const text = resident.text ?? '';
		assert.match(text, /虚构偏好：周报先写结论/u);
		assert.match(text, /虚构决定：Alpha 使用蓝色便签/u);
		assert.doesNotMatch(text, /Beta|绿色便签/u);
		assert.deepEqual(resident.refs.map((ref) => ref.id).sort(), ['fixture-dec-alpha', 'fixture-pref-global']);
		assert.deepEqual(alphaEntries.map((entry) => entry.id).sort(), ['fixture-dec-alpha', 'fixture-exp-alpha', 'fixture-pref-global']);
		assert.deepEqual(betaEntries.map((entry) => entry.id).sort(), ['fixture-dec-beta', 'fixture-pref-global']);
		assert.deepEqual(recalled.map((item) => item.entry.id), ['fixture-exp-alpha']);
		const projected = projection.messages[0]?.content ?? '';
		assert.match(projected, /fixture-dec-alpha|蓝色便签/u);
		assert.doesNotMatch(projected, /绿色便签|fixture-dec-beta/u);
		assert.equal(topics.topics.length, 1);
		assert.equal(topics.topics[0]!.topic, 'blue-note');
		assert.equal(topics.skipped, 1);
		assert.equal(consolidation?.version, 1);
		assert.equal(retrospective?.version, 1);

		const after = await manifest(copy);
		assert.deepEqual(after, before, '读取前后旧库只读副本的全部文件哈希必须一致');
		return {
			readonlyEnforced: wasReadonly,
			files: {
				before: before.count,
				after: after.count,
				aggregateBefore: before.aggregate,
				aggregateAfter: after.aggregate,
				unchanged: JSON.stringify(before) === JSON.stringify(after),
			},
			listedConversations: listed.map((row) => row.id).sort(),
			conversationLoad: {
				runs: snapshot.runs.length,
				instructionMatched: true,
				flatLegacyRuns: flatSnapshot.runs.length,
				sourceChecks: { conversation: checkConversation, task: checkTask },
			},
			memoryRead: {
				residentIds: resident.refs.map((ref) => ref.id).sort(),
				residentHasBeta: /Beta|绿色便签/u.test(text),
				alphaListIds: alphaEntries.map((entry) => entry.id).sort(),
				betaListIds: betaEntries.map((entry) => entry.id).sort(),
				recalledIds: recalled.map((item) => item.entry.id),
				projectionHasAlpha: /蓝色便签/u.test(projected),
				projectionHasBeta: /绿色便签/u.test(projected),
				legacyTopics: { topics: topics.topics.map((topic) => topic.topic), skipped: topics.skipped },
				consolidationVersion: consolidation?.version,
				retrospectiveVersion: retrospective?.version,
			},
			fileHashes: before.files,
		};
	} finally {
		await restoreWritable(copy);
		await rm(copy, { recursive: true, force: true });
	}
}

async function main() {
	await mkdir(workRoot, { recursive: true });
	await mkdir(resolve(evidencePath, '..'), { recursive: true });
	const empty = await verifyEmpty(workRoot);
	const legacy = await verifyLegacy(workRoot);
	const evidence = {
		generatedBy: 'scripts/memory-v2-s1/fixture-verify.ts',
		fixture: relative(REPO, fixtureSource).split(sep).join('/'),
		emptyVault: empty,
		legacyReadonlyCopy: legacy,
	};
	await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
	console.log(JSON.stringify({
		ok: true,
		emptyVaultFilesAfter: empty.vaultFilesAfter,
		legacyFiles: legacy.files,
		residentIds: legacy.memoryRead.residentIds,
		recalledIds: legacy.memoryRead.recalledIds,
		evidence: relative(REPO, evidencePath).split(sep).join('/'),
	}, null, 2));
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
