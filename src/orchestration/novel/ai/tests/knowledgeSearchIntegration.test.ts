import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import type { ModelService, ScribeServices } from '../../../../types';
import { createKnowledgeHost } from '../../../knowledgeHost';
import type { EmbeddingService } from '../../../semantic/backend';
import { normalizeSettings } from '../../../settings/defaults';
import {
	EMBED_MODEL,
	EXTRACT_MODEL,
	FakeKnowledgeGateway,
	TEST_DEVICE_ID,
	TEST_PROVIDER,
	basisVector,
	writeVaultFile,
} from '../../../knowledge/tests/serviceHelpers';
import { tempDir } from '../../../knowledge/tests/helpers';
import { createNovelNote, createNovelProject, novelNotePath, parseNovelBook } from '../../format';
import { searchNovel, type NovelRequest } from '..';

const LIMITS = { concurrency: 1, requestsPerMinute: 600, monthlyTokens: 5_000_000 };

function fixtureModels() {
	const settings = normalizeSettings(null);
	settings.communication.providerNames[TEST_PROVIDER] = 'Test provider';
	settings.providerModels[TEST_PROVIDER] = [EXTRACT_MODEL.model, EMBED_MODEL.model];
	const models = {
		providers: () => [{ id: TEST_PROVIDER, label: 'Test provider' }],
		modelType: () => 'text',
		modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://models.test.test/v1', source: 'configured' }),
	} as unknown as ModelService;
	return { settings, models, embeddings: {} as EmbeddingService };
}

void test('真实雪花模板与知识库 SQLite：章节标题和空白规整后的片段仍能核对原文，语义命中无字面重合', async (t) => {
	const root = await tempDir(t, 'scribe-novel-knowledge-');
	const gateway = new FakeKnowledgeGateway();
	const originalBinding = gateway.embeddingBinding.bind(gateway);
	Object.assign(gateway, {
		embeddingBinding: (ref: Parameters<FakeKnowledgeGateway['embeddingBinding']>[0]) => {
			const binding = originalBinding(ref);
			return binding ? { ...binding, local: true } : undefined;
		},
	});
	// 所有文本映射到同一向量，确保语义相关查询即使没有任何字面重合也能被本机向量召回。
	gateway.embedImpl = (texts) => texts.map(() => basisVector(1));
	const { settings, models, embeddings } = fixtureModels();
	const host = createKnowledgeHost({
		vaultRoot: root,
		settings,
		models,
		embeddings,
		configDir: '.test-config',
		deviceId: TEST_DEVICE_ID,
		pluginDataDir: '.scribe-ai',
		gateway,
		debounceMs: 0,
		sleep: async () => {},
	});
	t.after(() => host.dispose());
	const name = '作品/雾港';
	const project = createNovelProject(name, '雾港', 'book-1');
	const files = project.files;
	const book = () => parseNovelBook(name, files);
	const addChapter = (id: string, title: string, body: string, order: number) => {
		const path = novelNotePath(book(), 'chapter', title);
		files.set(path, createNovelNote(book(), { id, path, version: '', kind: 'chapter', order, fields: { name: title, body }, links: {} }));
		return path;
	};
	const first = addChapter('c1', '潮来', '黎明，风铃被潮水卷走。\n\n沙滩上留下几片贝壳。', 2048);
	const second = addChapter('c2', '潮落', '夜里的风铃。', 3072);
	await writeVaultFile(root, first, files.get(first)!);
	await writeVaultFile(root, second, files.get(second)!);
	await host.start();
	await host.applyConfig({
		extractionModel: EXTRACT_MODEL, embeddingModel: EMBED_MODEL,
		limits: LIMITS,
	});
	const review = await host.prepareReview({}, { enable: true });
	await host.confirmReview(review.token);
	await host.requireService().flush();

	const parsed = book();
	const c1 = parsed.notes.find((note) => note.id === 'c1')!;
	const detail = host.getFileDetail(first);
	const chunk = detail.chunks.map((item) => item.text).find((text) => text.includes('风铃'));
	assert.ok(chunk, '应建立真实知识库分块');
	// 真实模板的分块包含标题并把空行规整成单个换行，整块不在单个字段中。
	assert.ok(chunk.includes('潮来\n') && !chunk.includes('\n\n'));
	assert.equal(c1.fields.body!.includes(chunk), false);

	const services = {
		knowledge: host,
		paths: { data: join(root, '.scribe-ai') },
		app: { vault: { configDir: '.test-config' } },
	} as unknown as ScribeServices;
	const request: NovelRequest = { step: 10, mode: 'assist', tool: 'continue', noteId: 'c2' };
	const controller = new AbortController();
	gateway.resetCounters();

	const literal = await searchNovel(parsed, request, '风铃', services, controller.signal);
	assert.equal(literal.kind, 'semantic');
	const literalRef = literal.refs.find((ref) => ref.noteId === 'c1');
	assert.ok(literalRef, '应按原文核对并命中原章节');
	assert.equal(literalRef.field, 'body');
	assert.ok(literalRef.text && c1.fields.body!.includes(literalRef.text));
	assert.ok(literalRef.text.includes('风铃'));
	// 模板属性占 1-7 行，标题在第 8 行，摘录所在的正文行是第 10 行。
	assert.match(literalRef.label ?? '', /第 10 行/u);
	assert.doesNotMatch(literalRef.label ?? '', /第 8 行/u);
	assert.ok(!literal.refs.some((ref) => ref.noteId === 'c2' || ref.text?.includes('夜里')), '目标章节不应作为额外资料返回');
	assert.equal(await literal.verify(), true);

	const semantic = await searchNovel(parsed, request, '星图', services, controller.signal);
	assert.equal(semantic.kind, 'semantic');
	const semanticRef = semantic.refs.find((ref) => ref.noteId === 'c1');
	assert.ok(semanticRef, '语义相关查询应命中');
	assert.equal(semanticRef.field, 'body');
	assert.ok(semanticRef.text && c1.fields.body!.includes(semanticRef.text));
	assert.ok(!semanticRef.text.includes('星图') && !chunk.includes('星图'));
	assert.match(semanticRef.label ?? '', /第 10 行/u);
	assert.equal(await semantic.verify(), true);
	assert.equal(gateway.completeCalls.length, 0);

	const changed = structuredClone(parsed);
	changed.notes = changed.notes.map((note) => note.id === 'c1' ? { ...note, version: note.version + '-changed' } : note);
	assert.equal(await semantic.verify(changed, { ...request, retrieved: semantic.refs }), false);
});