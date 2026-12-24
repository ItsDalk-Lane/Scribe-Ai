import assert from 'node:assert/strict';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
	KnowledgeDatabase,
	KnowledgeError,
	chunkContentHash,
	documentInputFromParsed,
	loadNodeSqlite,
	openKnowledgeDatabase,
	parseDocument,
	titleContentHash,
	type ChunkLocator,
	type DocumentDescriptor,
	type KnowledgeDocumentInput,
	type KnowledgePointInput,
	type VectorInput,
} from '../index';
import { tempDir } from './helpers';

async function openReady(root: string, options: { disableFts5?: boolean } = {}): Promise<KnowledgeDatabase> {
	const opened = await openKnowledgeDatabase({ vaultRoot: root, ...options });
	if (opened.status !== 'ready') throw new Error(opened.diagnostic.message);
	assert.equal(opened.status, 'ready');
	return opened.database;
}

function simpleChunk(path: string, index: number, text: string) {
	return {
		index,
		text,
		contentHash: chunkContentHash(text),
		locator: { path, charStart: 0, charEnd: text.length } satisfies ChunkLocator,
		headingPath: [],
		blockIndexes: [index],
	};
}

function simpleDocument(path: string, title = '标题'): DocumentDescriptor {
	return {
		path,
		kind: path.endsWith('.md') ? 'markdown' : 'text',
		title,
		contentFingerprint: 'content-' + path,
		versionFingerprint: 'version-' + path,
		sourceSize: 10,
		charCount: 10,
		blockCount: 1,
		chunkCount: 1,
	};
}

function addSimpleDoc(db: KnowledgeDatabase, path: string, texts: string[], title = '标题'): void {
	const chunks = texts.map((text, index) => simpleChunk(path, index, text));
	db.replaceDocument({
		document: { ...simpleDocument(path, title), chunkCount: chunks.length },
		chunks,
	});
}

void test('数据库跨重启保留文档、分块、元数据、知识图谱、五类向量、构建记录与中文全文检索', async (t) => {
	const root = await tempDir(t, 'scribe-db-restart-');
	const db = await openReady(root);
	assert.equal(db.capabilities.schemaVersion, 1);
	assert.equal(db.capabilities.fts5, true);
	assert.ok(db.filePath.endsWith(join('.scribe-ai', 'knowledge', 'knowledge.sqlite')));
	const markdown = '---\ntitle: 知识库设计\n---\n# 知识库设计\n\n本地知识库支持中文关键词检索，使用 SQLite 持久化。';
	const parsed = await parseDocument({ path: 'notes/a.md', data: new TextEncoder().encode(markdown) });
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	const chunkHash = parsed.document.chunks[0]!.contentHash;
	const knowledgePoint: KnowledgePointInput = {
		key: 'kp-1', title: '知识库设计', summary: '中文关键词全文检索', category: '设计',
		keywords: ['中文', '检索', 'SQLite'], content: '本地知识库支持中文关键词检索。', chunkIndexes: [0],
		locator: { path: 'notes/a.md', lineStart: 1, lineEnd: 3 },
	};
	const entity = { key: 'entity-sqlite', name: 'SQLite', type: '技术', description: '本地嵌入式数据库', aliases: ['sqlite3'] };
	const relation = {
		key: 'rel-1', sourceKind: 'entity' as const, sourceKey: 'entity-sqlite',
		targetKind: 'knowledge' as const, targetKey: 'kp-1', type: 'supports', description: 'SQLite 支撑知识库持久化',
	};
	const vectors: VectorInput[] = [
		{ kind: 'original', ownerKey: chunkHash, model: 'test-model', vector: [0.5, -0.25, 0.75] },
		{ kind: 'title', ownerKey: 'kp-1', model: 'test-model', vector: [1, 0] },
		{ kind: 'knowledge', ownerKey: 'kp-1', model: 'test-model', vector: [0, 1, 0] },
		{ kind: 'entity', ownerKey: 'entity-sqlite', model: 'test-model', vector: [0.1, 0.2] },
		{ kind: 'relation', ownerKey: 'rel-1', model: 'test-model', vector: [0.3, 0.4] },
	];
	const input: KnowledgeDocumentInput = documentInputFromParsed(parsed.document, {
		knowledgePoints: [knowledgePoint],
		entities: [entity],
		relations: [relation],
		vectors,
	});
	const write = db.replaceDocument(input);
	assert.deepEqual(write, {
		status: 'replaced', path: 'notes/a.md', chunkCount: parsed.document.chunks.length, vectorCount: 5, reusedVectors: 0,
	});
	const job = db.createBuild({ total: 3, scope: { kind: 'directory', path: 'notes' } });
	assert.equal(job.status, 'running');
	db.updateBuild(job.id, { processed: 1, skipped: 1 });
	db.recordFailure({
		jobId: job.id, path: 'notes/scan.pdf', stage: 'parse',
		diagnostic: { code: 'no-extractable-text', message: 'PDF 没有可提取文字', path: 'notes/scan.pdf', details: { pages: 2 } },
	});
	db.recordFailure({ jobId: job.id, diagnostic: { code: 'file-too-large', message: '过大' } });
	db.recordUsage({ jobId: job.id, docId: 'notes/a.md', stage: 'embed', model: 'test-model', calls: 1, inputTokens: 120, metadata: { kind: 'original' } });
	db.recordUsage({ jobId: job.id, stage: 'extract', model: 'llm', calls: 2, inputTokens: 300, outputTokens: 50 });
	const finished = db.finishBuild(job.id, { status: 'completed', processed: 2, failed: 1 });
	assert.equal(finished.status, 'completed');
	assert.equal(finished.processed, 2);
	assert.equal(finished.failed, 1);
	assert.equal(finished.finishedAt !== null, true);
	assert.deepEqual(finished.usage, { calls: 3, inputTokens: 420, outputTokens: 50 });
	const hits = db.searchChunks('知识库');
	assert.equal(hits.length, 1);
	assert.equal(hits[0]!.documentPath, 'notes/a.md');
	assert.equal(hits[0]!.documentTitle, '知识库设计');
	assert.equal(hits[0]!.locator.headingPath?.[0], '知识库设计');
	assert.equal(db.searchChunks('中文').length, 1);
	assert.equal(db.searchChunks('SQLite').length, 1);
	assert.deepEqual(db.searchChunks('完全不存在'), []);
	assert.equal(db.searchChunks('知识库', { docPathPrefix: 'notes' }).length, 1);
	assert.equal(db.searchChunks('知识库', { docPathPrefix: 'other' }).length, 0);
	assert.equal(db.searchChunks('知识库', { docPaths: ['notes/a.md'] }).length, 1);
	assert.equal(db.searchChunks('知识库', { docPaths: ['other/x.md'] }).length, 0);
	assert.equal(db.searchChunks('知识库', { documentKind: 'markdown' }).length, 1);
	assert.equal(db.searchChunks('知识库', { documentKind: 'pdf' }).length, 0);
	assert.throws(() => db.searchChunks('知识库', { limit: 0 }), (error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-argument');
	assert.throws(() => db.searchChunks('知识库', { docPaths: ['../x.md'] }), (error: unknown) => error instanceof KnowledgeError);
	db.close();
	db.close();
	assert.throws(() => db.getDocument('notes/a.md'), (error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'database-unavailable');

	const reopened = await openReady(root);
	const document = reopened.getDocument('notes/a.md');
	assert.equal(document?.title, '知识库设计');
	assert.equal(document?.kind, 'markdown');
	assert.equal(document?.contentFingerprint, parsed.document.contentFingerprint);
	assert.equal(document?.chunkCount, parsed.document.chunks.length);
	assert.equal(reopened.getChunks('notes/a.md')[0]!.text, parsed.document.chunks[0]!.text);
	assert.equal(reopened.getChunks('notes/a.md')[0]!.locator.lineStart !== undefined, true);
	assert.equal(reopened.getChunk(reopened.getChunks('notes/a.md')[0]!.id)?.contentHash, chunkHash);
	const metadata = reopened.getObsidianMetadata('notes/a.md');
	assert.equal(metadata?.properties.title, '知识库设计');
	assert.equal(metadata?.headings[0]?.text, '知识库设计');
	const graph = reopened.getKnowledgeGraph('notes/a.md');
	assert.equal(graph.knowledgePoints[0]?.title, '知识库设计');
	assert.deepEqual(graph.knowledgePoints[0]?.keywords, ['中文', '检索', 'SQLite']);
	assert.equal(graph.entities[0]?.name, 'SQLite');
	assert.equal(graph.relations[0]?.description, 'SQLite 支撑知识库持久化');
	const storedVectors = reopened.getVectors('notes/a.md');
	assert.equal(storedVectors.length, 5);
	const original = reopened.getVectors('notes/a.md', { kind: 'original', model: 'test-model' })[0]!;
	assert.equal(original.ownerKey, chunkHash);
	assert.deepEqual([...original.vector], [0.5, -0.25, 0.75]);
	assert.equal(original.contentHash, chunkHash);
	const titleVector = reopened.getVectors('notes/a.md', { kind: 'title' })[0]!;
	assert.equal(titleVector.ownerKey, 'kp-1');
	assert.equal(titleVector.contentHash, titleContentHash('知识库设计'));
	assert.notEqual(titleVector.contentHash, titleContentHash('知识库设计文档'));
	assert.deepEqual([...titleVector.vector], [1, 0]);
	const storedJob = reopened.getBuild(job.id);
	assert.equal(storedJob?.usage.inputTokens, 420);
	assert.equal(reopened.listBuilds().length, 1);
	const failures = reopened.listFailures({ jobId: job.id });
	assert.equal(failures.length, 2);
	assert.equal(failures[0]?.code, 'no-extractable-text');
	assert.equal(failures[0]?.details.pages, 2);
	assert.equal(reopened.listUsage({ jobId: job.id }).length, 2);
	assert.equal(reopened.searchChunks('知识库').length, 1);
	assert.deepEqual(reopened.getStats(), {
		documents: 1, chunks: 1, knowledgePoints: 1, entities: 1, relations: 1, vectors: 5, searchMode: 'fts5', schemaVersion: 1,
	});
	reopened.close();
});

void test('旧库缺少可选源身份列时自动补列并保留既有文档', async (t) => {
	const root = await tempDir(t, 'scribe-db-source-identity-');
	const sqlite = await loadNodeSqlite();
	assert.ok(sqlite);
	const dataDir = join(root, '.scribe-ai');
	const knowledgeDir = join(dataDir, 'knowledge');
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	await mkdir(knowledgeDir, { recursive: true, mode: 0o700 });
	const raw = new sqlite.DatabaseSync(join(knowledgeDir, 'knowledge.sqlite'));
	try {
		raw.exec(`CREATE TABLE documents (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
			content_fingerprint TEXT NOT NULL, version_fingerprint TEXT NOT NULL,
			source_size INTEGER NOT NULL DEFAULT 0, mtime_ms REAL,
			char_count INTEGER NOT NULL DEFAULT 0, block_count INTEGER NOT NULL DEFAULT 0,
			chunk_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'indexed',
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, indexed_at INTEGER NOT NULL
		)`);
		raw.exec(`INSERT INTO documents (id, kind, title, content_fingerprint, version_fingerprint, source_size, mtime_ms, char_count, block_count, chunk_count, status, created_at, updated_at, indexed_at)
			VALUES ('notes/a.md', 'markdown', '旧文档', 'cf', 'vf', 12, 1, 2, 1, 1, 'indexed', 1, 2, 3)`);
	} finally {
		raw.close();
	}
	const db = await openReady(root);
	const old = db.getDocument('notes/a.md');
	assert.equal(old?.title, '旧文档');
	assert.equal(old?.sourceDev, null);
	assert.equal(old?.sourceIno, null);
	assert.equal(old?.sourceCtimeMs, null);
	assert.equal(db.updateDocumentSourceIdentity('notes/a.md', {
		sourceSize: 12, sourceDev: 7, sourceIno: 8, mtimeMs: 2, sourceCtimeMs: 3.5,
	}), true);
	const updated = db.getDocument('notes/a.md');
	assert.deepEqual([updated?.sourceDev, updated?.sourceIno, updated?.sourceCtimeMs], [7, 8, 3.5]);
	db.close();
});

void test('原子替换单文档并复用未变向量，支持指纹跳过与事务回滚', async (t) => {
	const root = await tempDir(t, 'scribe-db-replace-');
	const db = await openReady(root);
	const path = 'notes/a.md';
	const chunks1 = [simpleChunk(path, 0, '原文档一 alpha'), simpleChunk(path, 1, '原文档二 omega')];
	const descriptor1: DocumentDescriptor = {
		...simpleDocument(path, '旧标题'), contentFingerprint: 'content-1', versionFingerprint: 'v1', chunkCount: 2,
	};
	const graph1 = {
		knowledgePoints: [{ key: 'kp-1', title: '概念', summary: '旧摘要', keywords: ['A'] }],
		entities: [{ key: 'e-1', name: 'Alice', type: 'person', description: '旧描述' }],
		relations: [{ key: 'r-1', sourceKind: 'entity' as const, sourceKey: 'e-1', targetKind: 'knowledge' as const, targetKey: 'kp-1', type: 'defines', description: '旧关系' }],
	};
	const vectors1: VectorInput[] = [
		{ kind: 'original', ownerKey: chunks1[0]!.contentHash, model: 'm', vector: [1, 0] },
		{ kind: 'original', ownerKey: chunks1[1]!.contentHash, model: 'm', vector: [0, 1] },
		{ kind: 'title', ownerKey: 'kp-1', model: 'm', vector: [0.5, 0.5] },
		{ kind: 'knowledge', ownerKey: 'kp-1', model: 'm', vector: [0.25, 0.75] },
		{ kind: 'entity', ownerKey: 'e-1', model: 'm', vector: [0.33, 0.66] },
		{ kind: 'relation', ownerKey: 'r-1', model: 'm', vector: [0.8, 0.2] },
	];
	assert.equal(db.replaceDocument({ document: descriptor1, chunks: chunks1, ...graph1, vectors: vectors1 }).vectorCount, 6);
	assert.equal(db.searchChunks('omega').length, 1);

	const chunks2 = [chunks1[0]!, simpleChunk(path, 1, '原文档二 sigma')];
	const descriptor2: DocumentDescriptor = {
		...simpleDocument(path, '新标题'), contentFingerprint: 'content-2', versionFingerprint: 'v2', chunkCount: 2,
	};
	const graph2 = {
		knowledgePoints: [{ key: 'kp-1', title: '概念', summary: '旧摘要', keywords: ['A'] }],
		entities: [{ key: 'e-1', name: 'Alice', type: 'person', description: '新描述' }],
		relations: [{ key: 'r-1', sourceKind: 'entity' as const, sourceKey: 'e-1', targetKind: 'knowledge' as const, targetKey: 'kp-1', type: 'defines', description: '旧关系' }],
	};
	const replaced = db.replaceDocument({ document: descriptor2, chunks: chunks2, ...graph2 });
	assert.equal(replaced.status, 'replaced');
	assert.equal(replaced.reusedVectors, 4);
	assert.equal(replaced.vectorCount, 4);
	assert.equal(db.searchChunks('omega').length, 0);
	assert.equal(db.searchChunks('sigma').length, 1);
	assert.equal(db.searchChunks('alpha').length, 1);
	const keptOriginal = db.getVectors(path, { kind: 'original' });
	assert.deepEqual(keptOriginal.map((row) => row.ownerKey), [chunks1[0]!.contentHash]);
	const keptTitle = db.getVectors(path, { kind: 'title' });
	assert.equal(keptTitle.length, 1);
	assert.equal(keptTitle[0]!.ownerKey, 'kp-1');
	assert.equal(keptTitle[0]!.contentHash, titleContentHash('概念'));
	assert.equal(db.getVectors(path, { kind: 'entity' }).length, 0);
	assert.equal(db.getVectors(path, { kind: 'knowledge' }).length, 1);
	assert.equal(db.getVectors(path, { kind: 'relation' }).length, 1);
	const beforeSkip = db.getDocument(path)!;
	const skipped = db.replaceDocument({ document: descriptor2, chunks: chunks2, ...graph2 }, { skipIfUnchanged: true });
	assert.equal(skipped.status, 'skipped');
	assert.equal(db.getDocument(path)!.updatedAt, beforeSkip.updatedAt);
	assert.equal(db.shouldSkipDocument(path, { versionFingerprint: 'v2' }), true);
	assert.equal(db.shouldSkipDocument(path, { contentFingerprint: 'content-2' }), true);
	assert.equal(db.shouldSkipDocument(path, { versionFingerprint: 'v1' }), false);
	assert.equal(db.shouldSkipDocument(path, { versionFingerprint: 'v2', contentFingerprint: 'content-1' }), false);
	assert.throws(() => db.shouldSkipDocument(path, {}), (error: unknown) => error instanceof KnowledgeError);
	const newer = db.replaceDocument({
		document: { ...descriptor2, versionFingerprint: 'v3' }, chunks: chunks2, ...graph2,
	}, { skipIfUnchanged: true });
	assert.equal(newer.status, 'replaced');
	assert.equal(db.getDocument(path)!.createdAt, beforeSkip.createdAt);
	assert.equal(db.getDocument(path)!.updatedAt >= beforeSkip.updatedAt, true);

	db.saveVectors(path, [{ kind: 'entity', ownerKey: 'e-1', model: 'm', vector: [0.1, 0.2] }]);
	const nextGraph = {
		knowledgePoints: [
			{ key: 'kp-1', title: '概念', summary: '旧摘要', keywords: ['A'] },
			{ key: 'kp-2', title: '新概念', summary: '另摘要', keywords: [] },
		],
		entities: [
			{ key: 'e-1', name: 'Alice', type: 'person', description: '再次修改' },
			{ key: 'e-2', name: 'Bob', type: 'person' },
		],
		relations: [
			{ key: 'r-1', sourceKind: 'entity' as const, sourceKey: 'e-1', targetKind: 'knowledge' as const, targetKey: 'kp-1', type: 'defines', description: '旧关系' },
			{ key: 'r-2', sourceKind: 'entity' as const, sourceKey: 'e-2', targetKind: 'knowledge' as const, targetKey: 'kp-2', type: 'mentions' },
		],
	};
	const graphWrite = db.replaceKnowledgeGraph(path, nextGraph);
	assert.deepEqual(graphWrite, { knowledgePoints: 2, entities: 2, relations: 2, reusedVectors: 3 });
	assert.equal(db.getKnowledgeGraph(path).knowledgePoints.length, 2);
	assert.equal(db.getVectors(path, { kind: 'entity' }).length, 0);
	assert.equal(db.getVectors(path, { kind: 'title' }).length, 1);
	assert.equal(db.getVectors(path, { kind: 'knowledge' }).length, 1);
	assert.equal(db.getVectors(path, { kind: 'relation' }).length, 1);
	const brokenGraph = {
		...nextGraph,
		relations: [{ key: 'bad', sourceKind: 'entity' as const, sourceKey: 'missing', targetKind: 'knowledge' as const, targetKey: 'kp-1', type: 'x' }],
	};
	assert.throws(() => db.replaceKnowledgeGraph(path, brokenGraph), (error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-argument');
	assert.equal(db.getKnowledgeGraph(path).relations.length, 2);

	assert.equal(db.saveVectors(path, [{ kind: 'knowledge', ownerKey: 'kp-2', model: 'm', vector: [0.3, 0.7] }]), 1);
	assert.throws(
		() => db.saveVectors(path, [
			{ kind: 'entity', ownerKey: 'e-2', model: 'm2', vector: [1, 2] },
			{ kind: 'entity', ownerKey: 'e-2', model: 'm2', vector: [Number.NaN, 1] },
		]),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-vector',
	);
	assert.equal(db.getVectors(path, { kind: 'entity' }).length, 0);
	assert.throws(
		() => db.saveVectors(path, [{ kind: 'entity', ownerKey: 'none', model: 'm', vector: [1, 2] }]),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'missing-owner',
	);
	assert.throws(
		() => db.saveVectors(path, [{ kind: 'title', ownerKey: 'kp-2', model: 'm', vector: [] }]),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-vector',
	);
	assert.equal(db.deleteVectors(path, { kind: 'knowledge', model: 'm' }), 2);
	assert.equal(db.getVectors(path, { kind: 'knowledge' }).length, 0);

	assert.throws(
		() => db.replaceDocument({ document: descriptor2, chunks: [chunks1[0]!, chunks1[0]!] }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-argument',
	);
	assert.throws(
		() => db.replaceDocument({ document: { ...descriptor2, path: '../escape.md' }, chunks: [] }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-argument',
	);
	assert.throws(
		() => db.replaceDocument({ document: descriptor2, chunks: [{ ...chunks1[0]!, text: '' }] }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-argument',
	);
	assert.throws(
		() => db.replaceDocument({
			document: { ...descriptor2, versionFingerprint: 'v-bad' }, chunks: chunks2,
			vectors: [{ kind: 'title', ownerKey: 'kp-1', model: 'm', vector: [Number.POSITIVE_INFINITY] }],
		}),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'invalid-vector',
	);
	assert.equal(db.getDocument(path)!.versionFingerprint, 'v3');
	assert.equal(db.searchChunks('sigma').length, 1);
	const discarded = db.replaceDocument({ document: { ...descriptor2, versionFingerprint: 'v4' }, chunks: chunks2 }, { preserveVectors: false });
	assert.equal(discarded.reusedVectors, 0);
	assert.equal(db.getVectors(path).length, 0);
	db.replaceObsidianMetadata(path, { aliases: ['别名'], tags: ['标签'], properties: { a: 1 }, links: [], wikilinks: [], headings: [] });
	assert.deepEqual(db.getObsidianMetadata(path)?.aliases, ['别名']);
	assert.throws(
		() => db.replaceObsidianMetadata('notes/missing.md', { aliases: [], tags: [], properties: {}, links: [], wikilinks: [], headings: [] }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'missing-owner',
	);
	db.close();
});

void test('按文档、目录、范围移除与清空，列表过滤与统计保持一致', async (t) => {
	const root = await tempDir(t, 'scribe-db-remove-');
	const db = await openReady(root);
	addSimpleDoc(db, 'a/one.md', ['苹果 one']);
	addSimpleDoc(db, 'a/two.md', ['苹果 two']);
	addSimpleDoc(db, 'b/three.txt', ['香蕉 three']);
	addSimpleDoc(db, 'root.md', ['苹果 root']);
	assert.equal(db.searchChunks('苹果').length, 3);
	assert.equal(db.searchChunks('苹果', { docPathPrefix: 'a' }).length, 2);
	assert.equal(db.searchChunks('苹果', { docPaths: ['a/one.md', 'root.md'] }).length, 2);
	assert.equal(db.searchChunks('苹果', { docPaths: ['b/three.txt', 'root.md'] }).length, 1);
	assert.deepEqual(db.listDocuments().map((doc) => doc.path), ['a/one.md', 'a/two.md', 'b/three.txt', 'root.md']);
	assert.deepEqual(db.listDocuments({ prefix: 'a' }).map((doc) => doc.path), ['a/one.md', 'a/two.md']);
	assert.deepEqual(db.listDocuments({ kind: 'markdown' }).map((doc) => doc.path), ['a/one.md', 'a/two.md', 'root.md']);
	assert.equal(db.removeDocument('a/one.md'), true);
	assert.equal(db.removeDocument('a/one.md'), false);
	assert.equal(db.searchChunks('苹果').length, 2);
	assert.equal(db.removeDocumentsUnderDirectory('a'), 1);
	assert.equal(db.searchChunks('苹果').length, 1);
	assert.throws(() => db.removeDocumentsUnderDirectory('../bad'), (error: unknown) => error instanceof KnowledgeError);
	assert.equal(db.removeDocumentsInScope({ kind: 'directory', path: 'b' }), 1);
	assert.deepEqual(db.listDocuments().map((doc) => doc.path), ['root.md']);
	assert.equal(db.removeDocuments(['root.md', 'missing.md']), 1);
	assert.equal(db.getStats().documents, 0);

	addSimpleDoc(db, 'a/one.md', ['苹果 one']);
	addSimpleDoc(db, 'b/three.txt', ['香蕉 three']);
	const job = db.createBuild({ total: 1 });
	db.recordFailure({ jobId: job.id, diagnostic: { code: 'parse-failed', message: '坏文件' } });
	db.recordUsage({ jobId: job.id, stage: 'parse', calls: 1 });
	assert.equal(db.clear(), 2);
	assert.equal(db.getStats().documents, 0);
	assert.equal(db.getStats().chunks, 0);
	assert.equal(db.searchChunks('苹果').length, 0);
	assert.notEqual(db.getBuild(job.id), undefined);
	assert.equal(db.listFailures().length, 1);
	assert.equal(db.listUsage().length, 1);
	addSimpleDoc(db, 'c/note.md', ['文本']);
	assert.equal(db.clear({ includeHistory: true }), 1);
	assert.equal(db.getBuild(job.id), undefined);
	assert.deepEqual(db.listFailures(), []);
	assert.deepEqual(db.listUsage(), []);
	assert.equal(db.removeDocumentsInScope({ kind: 'vault' }), 0);
	db.close();
});

void test('缺少 FTS5 时降级到词项表仍支持中文检索，并跨重启保持降级模式', async (t) => {
	const root = await tempDir(t, 'scribe-db-fallback-');
	const db = await openReady(root, { disableFts5: true });
	assert.equal(db.capabilities.searchMode, 'terms');
	assert.equal(db.capabilities.fts5, false);
	addSimpleDoc(db, 'notes/a.md', ['本地知识库支持中文检索'], '知识库说明');
	assert.equal(db.searchChunks('知识库').length, 1);
	assert.equal(db.searchChunks('中文').length, 1);
	assert.equal(db.searchChunks('库').length, 1);
	assert.equal(db.searchChunks('english').length, 0);
	addSimpleDoc(db, 'notes/a.md', ['本地知识库支持中文检索与英文 english'], '知识库说明');
	assert.equal(db.searchChunks('english').length, 1);
	assert.equal(db.searchChunks('知识库').length, 1);
	db.removeDocument('notes/a.md');
	assert.equal(db.searchChunks('知识库').length, 0);
	addSimpleDoc(db, 'notes/b.md', ['新的中文内容']);
	db.close();
	const reopened = await openReady(root);
	assert.equal(reopened.capabilities.searchMode, 'terms');
	assert.equal(reopened.searchChunks('中文').length, 1);
	assert.equal(reopened.searchChunks('知识库').length, 0);
	addSimpleDoc(reopened, 'Docs/a.md', ['苹果 词项']);
	addSimpleDoc(reopened, 'docs/b.md', ['苹果 词项']);
	assert.deepEqual(reopened.searchChunks('苹果', { docPathPrefix: 'Docs' }).map((hit) => hit.documentPath), ['Docs/a.md']);
	assert.deepEqual(
		reopened.searchChunks('苹果', { docPathPrefix: 'docs' }).map((hit) => hit.documentPath),
		['docs/b.md'],
	);
	reopened.close();
});

void test('SQLite 不可用时返回明确不可用状态且不创建私有目录，新库自动创建私有数据库', async (t) => {
	const root = await tempDir(t, 'scribe-db-unavailable-');
	const missing = await openKnowledgeDatabase({ vaultRoot: root, loadSqlite: async () => undefined });
	assert.equal(missing.status, 'unavailable');
	if (missing.status === 'unavailable') {
		assert.equal(missing.diagnostic.code, 'database-unavailable');
		assert.match(missing.diagnostic.message, /node:sqlite/u);
	}
	await assert.rejects(() => access(join(root, '.scribe-ai', 'knowledge')));
	const throwing = await openKnowledgeDatabase({ vaultRoot: root, loadSqlite: async () => { throw new Error('boom'); } });
	assert.equal(throwing.status, 'unavailable');
	const malformed = await openKnowledgeDatabase({ vaultRoot: root, loadSqlite: async () => ({}) as never });
	assert.equal(malformed.status, 'unavailable');
	const module = await loadNodeSqlite();
	assert.equal(typeof module?.DatabaseSync, 'function');

	await assert.rejects(
		() => openKnowledgeDatabase({ vaultRoot: join(root, 'missing') }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'database-invalid-path',
	);
	await assert.rejects(
		() => openKnowledgeDatabase({ vaultRoot: 'relative/path' }),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'database-invalid-path',
	);
	const db = await openReady(root);
	const file = await access(db.filePath);
	assert.equal(file, undefined);
	assert.equal(db.getStats().documents, 0);
	db.close();
});

void test('标题向量只对应知识点键与各自标题，改名失效、未改复用、删除清理', async (t) => {
	const root = await tempDir(t, 'scribe-db-title-vectors-');
	const db = await openReady(root);
	const path = 'notes/points.md';
	const chunk = simpleChunk(path, 0, '知识点正文');
	const makeDescriptor = (version: string): DocumentDescriptor => ({
		...simpleDocument(path, '文档标题'), contentFingerprint: 'content-' + version, versionFingerprint: version, chunkCount: 1,
	});
	const points1: KnowledgePointInput[] = [
		{ key: 'kp-a', title: '知识点甲', summary: '摘要甲' },
		{ key: 'kp-b', title: '知识点乙', summary: '摘要乙' },
	];
	const written = db.replaceDocument({
		document: makeDescriptor('v1'),
		chunks: [chunk],
		knowledgePoints: points1,
		vectors: [
			{ kind: 'original', ownerKey: chunk.contentHash, model: 'm', vector: [0.1, 0.9] },
			{ kind: 'title', ownerKey: 'kp-a', model: 'm', vector: [1, 0] },
			{ kind: 'title', ownerKey: 'kp-b', model: 'm', vector: [0, 1] },
			{ kind: 'knowledge', ownerKey: 'kp-a', model: 'm', vector: [0.2, 0.8] },
			{ kind: 'knowledge', ownerKey: 'kp-b', model: 'm', vector: [0.3, 0.7] },
		],
	});
	assert.equal(written.vectorCount, 5);
	const titles = db.getVectors(path, { kind: 'title' });
	assert.deepEqual(titles.map((row) => row.ownerKey), ['kp-a', 'kp-b']);
	assert.deepEqual(titles.map((row) => row.contentHash), [titleContentHash('知识点甲'), titleContentHash('知识点乙')]);
	assert.equal(titles.every((row) => row.contentHash !== titleContentHash('文档标题')), true);

	// 不存在的知识点键或旧固定键都不能写入标题向量，失败时整次写入回滚。
	assert.throws(
		() => db.saveVectors(path, [{ kind: 'title', ownerKey: 'ghost', model: 'm', vector: [1, 2] }]),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'missing-owner',
	);
	assert.throws(
		() => db.saveVectors(path, [{ kind: 'title', ownerKey: 'title', model: 'm', vector: [1, 2] }]),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'missing-owner',
	);
	assert.throws(
		() => db.replaceDocument({
			document: makeDescriptor('bad'),
			chunks: [chunk],
			knowledgePoints: points1,
			vectors: [{ kind: 'title', ownerKey: 'ghost', model: 'm', vector: [1, 2] }],
		}),
		(error: unknown) => error instanceof KnowledgeError && error.diagnostic.code === 'missing-owner',
	);
	assert.equal(db.getDocument(path)?.versionFingerprint, 'v1');
	assert.equal(db.getVectors(path, { kind: 'title' }).length, 2);

	// 整文原子替换：kp-a 未改复用，kp-b 改名后旧标题向量失效，kp-c 新增不凭空产生向量。
	const replaced = db.replaceDocument({
		document: makeDescriptor('v2'),
		chunks: [chunk],
		knowledgePoints: [
			points1[0]!,
			{ key: 'kp-b', title: '知识点乙改', summary: '摘要乙' },
			{ key: 'kp-c', title: '知识点丙' },
		],
	});
	assert.equal(replaced.reusedVectors, 3);
	assert.equal(replaced.vectorCount, 3);
	const afterRename = db.getVectors(path, { kind: 'title' });
	assert.deepEqual(afterRename.map((row) => row.ownerKey), ['kp-a']);
	assert.equal(afterRename[0]!.contentHash, titleContentHash('知识点甲'));
	assert.deepEqual(db.getVectors(path, { kind: 'knowledge' }).map((row) => row.ownerKey), ['kp-a']);
	assert.equal(db.saveVectors(path, [{ kind: 'title', ownerKey: 'kp-b', model: 'm', vector: [0, 1] }]), 1);
	assert.equal(
		db.getVectors(path, { kind: 'title' }).find((row) => row.ownerKey === 'kp-b')?.contentHash,
		titleContentHash('知识点乙改'),
	);

	// 整文原子替换删除知识点：旧标题向量随之清理。
	const deleted = db.replaceDocument({
		document: makeDescriptor('v3'),
		chunks: [chunk],
		knowledgePoints: [points1[0]!, { key: 'kp-c', title: '知识点丙' }],
	});
	assert.equal(deleted.reusedVectors, 3);
	assert.deepEqual(db.getVectors(path, { kind: 'title' }).map((row) => row.ownerKey), ['kp-a']);

	// 知识图谱替换：未改复用、改名失效、删除清理。
	const graphRename = db.replaceKnowledgeGraph(path, {
		knowledgePoints: [
			{ key: 'kp-x', title: '标题X' },
			{ key: 'kp-y', title: '标题Y' },
		],
		entities: [],
		relations: [],
	});
	assert.equal(graphRename.reusedVectors, 0);
	assert.equal(db.saveVectors(path, [
		{ kind: 'title', ownerKey: 'kp-x', model: 'm', vector: [1, 0] },
		{ kind: 'title', ownerKey: 'kp-y', model: 'm', vector: [0, 1] },
	]), 2);
	const replacedGraph = db.replaceKnowledgeGraph(path, {
		knowledgePoints: [
			{ key: 'kp-x', title: '标题X' },
			{ key: 'kp-y', title: '标题Y改' },
			{ key: 'kp-z', title: '标题Z' },
		],
		entities: [],
		relations: [],
	});
	assert.equal(replacedGraph.reusedVectors, 1);
	assert.deepEqual(db.getVectors(path, { kind: 'title' }).map((row) => row.ownerKey), ['kp-x']);
	assert.equal(db.saveVectors(path, [
		{ kind: 'title', ownerKey: 'kp-y', model: 'm', vector: [0, 1] },
		{ kind: 'title', ownerKey: 'kp-z', model: 'm', vector: [0.5, 0.5] },
	]), 2);
	assert.equal(
		db.getVectors(path, { kind: 'title' }).find((row) => row.ownerKey === 'kp-y')?.contentHash,
		titleContentHash('标题Y改'),
	);
	const cleaned = db.replaceKnowledgeGraph(path, {
		knowledgePoints: [
			{ key: 'kp-x', title: '标题X' },
			{ key: 'kp-z', title: '标题Z' },
		],
		entities: [],
		relations: [],
	});
	assert.equal(cleaned.reusedVectors, 2);
	assert.deepEqual(db.getVectors(path, { kind: 'title' }).map((row) => row.ownerKey), ['kp-x', 'kp-z']);
	db.close();
});

void test('路径段前缀严格区分大小写，不同大小写目录互不串范围', async (t) => {
	const root = await tempDir(t, 'scribe-db-case-prefix-');
	const db = await openReady(root);
	addSimpleDoc(db, 'Docs/a.md', ['苹果 内容']);
	addSimpleDoc(db, 'docs/b.md', ['苹果 内容']);
	addSimpleDoc(db, 'docs/sub/c.md', ['苹果 内容']);
	addSimpleDoc(db, 'docs-old/d.md', ['苹果 内容']);
	addSimpleDoc(db, 'Case[1]_%/e.md', ['苹果 内容']);
	addSimpleDoc(db, 'Case[1]_%x/f.md', ['苹果 内容']);

	assert.deepEqual(db.listDocuments({ prefix: 'Docs' }).map((doc) => doc.path), ['Docs/a.md']);
	assert.deepEqual(db.listDocuments({ prefix: 'docs' }).map((doc) => doc.path), ['docs/b.md', 'docs/sub/c.md']);
	assert.deepEqual(
		db.searchChunks('苹果', { docPathPrefix: 'Docs' }).map((hit) => hit.documentPath),
		['Docs/a.md'],
	);
	assert.deepEqual(
		db.searchChunks('苹果', { docPathPrefix: 'docs' }).map((hit) => hit.documentPath).sort(),
		['docs/b.md', 'docs/sub/c.md'],
	);
	assert.deepEqual(
		db.searchChunks('苹果', { docPaths: ['Docs/a.md'] }).map((hit) => hit.documentPath),
		['Docs/a.md'],
	);
	assert.deepEqual(
		db.searchChunks('苹果', { docPathPrefix: 'Case[1]_%' }).map((hit) => hit.documentPath),
		['Case[1]_%/e.md'],
	);
	assert.equal(db.removeDocumentsUnderDirectory('Docs'), 1);
	assert.deepEqual(db.listDocuments().map((doc) => doc.path).includes('Docs/a.md'), false);
	assert.deepEqual(db.listDocuments({ prefix: 'docs' }).map((doc) => doc.path), ['docs/b.md', 'docs/sub/c.md']);
	assert.equal(db.removeDocumentsUnderDirectory('docs'), 2);
	assert.deepEqual(db.listDocuments().map((doc) => doc.path), ['Case[1]_%/e.md', 'Case[1]_%x/f.md', 'docs-old/d.md']);
	assert.equal(db.removeDocumentsInScope({ kind: 'directory', path: 'Case[1]_%' }), 1);
	assert.deepEqual(db.listDocuments().map((doc) => doc.path), ['Case[1]_%x/f.md', 'docs-old/d.md']);
	addSimpleDoc(db, 'Docs/z.md', ['苹果 内容']);
	addSimpleDoc(db, 'docs/z2.md', ['苹果 内容']);
	assert.equal(db.removeDocumentsInScope({ kind: 'directory', path: 'Docs' }), 1);
	assert.deepEqual(db.listDocuments().map((doc) => doc.path), ['Case[1]_%x/f.md', 'docs-old/d.md', 'docs/z2.md']);

	// 中文路径按字符数截取前缀也严格匹配。
	addSimpleDoc(db, '中文目录/甲.md', ['苹果 内容']);
	addSimpleDoc(db, '中文目录2/乙.md', ['苹果 内容']);
	assert.deepEqual(db.listDocuments({ prefix: '中文目录' }).map((doc) => doc.path), ['中文目录/甲.md']);
	assert.deepEqual(
		db.searchChunks('苹果', { docPathPrefix: '中文目录' }).map((hit) => hit.documentPath),
		['中文目录/甲.md'],
	);
	db.close();
});