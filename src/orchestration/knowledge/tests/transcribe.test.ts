import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFile, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelRequest, ModelResponse, ScribeSettings } from '../../../types';
import { SCRIBE_DATA_DIRECTORY } from '../../storage/paths';
import { ensurePrivateStoredDirectory, writeStoredJson } from '../../storage/jsonFile';
import { tempDir } from './helpers';
import {
	KnowledgeError,
	KnowledgeTranscriptionService,
	buildTranscriptionNote,
	renderPdfPages,
	transcriptionNotePath,
	type CanvasFactory,
	type PdfJsLoader,
	type TranscribeModels,
	type TranscribePreview,
} from '../index';

const PDF_BYTES = Buffer.from('%PDF-1.7\nfake scanned bytes for tests');

function fakeLoader(pages: number, renderable = true): PdfJsLoader {
	return async () => ({
		getDocument: () => ({
			promise: Promise.resolve({
				numPages: pages,
				getPage: async () => ({
					getTextContent: async () => ({ items: [] }),
					...(renderable ? {
						getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 140 * scale }),
						render: () => ({ promise: Promise.resolve() }),
					} : {}),
				}),
				destroy: async () => {},
			}),
		}),
	});
}

const fakeCanvas: CanvasFactory = (width, height) => ({
	getContext: () => ({}),
	toDataURL: () => 'data:image/jpeg;base64,' + Buffer.from(`page-${width}x${height}`).toString('base64'),
});

function fakeSettings(overrides: Partial<ScribeSettings> = {}): ScribeSettings {
	return {
		disabledProviderIds: [],
		providerModels: { p1: ['vision', 'text-only'] },
		modelOverrides: {},
		customProviders: {},
		communication: { baseUrls: {}, protocols: {}, credentialIds: {} },
		pdfModel: { providerId: 'p1', model: 'vision' },
		...overrides,
	} as unknown as ScribeSettings;
}

interface FakeModelsOptions {
	onSend?: (request: ModelRequest, index: number) => Promise<Partial<ModelResponse> | undefined> | Partial<ModelResponse> | undefined;
	addressFor?: (index: number) => string;
	price?: boolean;
}

function fakeModels(options: FakeModelsOptions = {}) {
	const calls: ModelRequest[] = [];
	const baseUrl = 'https://api.example.com/v1';
	const models: TranscribeModels = {
		send: async (request) => {
			const index = calls.length;
			calls.push(request);
			const address = options.addressFor?.(index) ?? baseUrl;
			await request.beforeSend?.(address);
			await request.onTransmission?.(address);
			const page = Number(/第 (\d+) 页/u.exec(String(request.messages[0]?.content))?.[1] ?? 0);
			const override = await options.onSend?.(request, index);
			return { content: `第${page}页转写文本`, stopReason: 'end', toolCalls: [], ...override } as ModelResponse;
		},
		modelType: () => 'text',
		modelCapabilities: (_providerId, model) => ({ structuredOutput: true, imageInput: model !== 'text-only' }),
		modelOrigin: () => new URL(baseUrl).origin,
		modelConnection: () => ({ api: 'openai-completions', baseUrl, source: 'configured' }),
		...(options.price === false ? {} : { modelPrice: () => ({ input: 3, output: 15, cacheRead: 0, cacheWrite: 0, endpoint: baseUrl }) }),
	};
	return { models, calls, baseUrl };
}

async function setup(root: string, models: TranscribeModels, settings = fakeSettings(), pages = 2) {
	await writeFile(join(root, 'scan.pdf'), PDF_BYTES);
	return new KnowledgeTranscriptionService({
		vaultRoot: root,
		settings: () => settings,
		models,
		loadPdfJs: fakeLoader(pages),
		createCanvas: fakeCanvas,
		now: () => Date.UTC(2026, 11, 23),
	});
}

function statePath(root: string, bytes: Uint8Array = PDF_BYTES): string {
	const hash = createHash('sha256').update(bytes).digest('hex');
	return join(root, SCRIBE_DATA_DIRECTORY, 'knowledge', 'transcribe', hash + '.json');
}

async function exists(path: string): Promise<boolean> {
	return access(path).then(() => true, () => false);
}

function diagnosticCode(error: unknown): string | undefined {
	return error instanceof KnowledgeError ? error.diagnostic.code : undefined;
}

/* ── 本机渲染 ── */

void test('渲染：逐页产出 JPEG，尺寸按缩放计算，进度回调齐全', async () => {
	const progress: number[] = [];
	const pages = await renderPdfPages(PDF_BYTES, {
		loadPdfJs: fakeLoader(3),
		createCanvas: fakeCanvas,
		onPage: (page) => progress.push(page),
	});
	assert.equal(pages.length, 3);
	assert.deepEqual(progress, [1, 2, 3]);
	assert.equal(pages[0]!.width, 200);
	assert.equal(pages[0]!.height, 280);
	assert.equal(pages[0]!.mimeType, 'image/jpeg');
	assert.equal(Buffer.from(pages[0]!.data, 'base64').toString('utf8'), 'page-200x280');
});

void test('渲染：页数超限与单页体积超限都拒绝；不支持渲染时给出明确原因码', async () => {
	await assert.rejects(
		renderPdfPages(PDF_BYTES, { loadPdfJs: fakeLoader(3), createCanvas: fakeCanvas, maxPages: 2 }),
		(error: unknown) => diagnosticCode(error) === 'too-many-items',
	);
	await assert.rejects(
		renderPdfPages(PDF_BYTES, { loadPdfJs: fakeLoader(1), createCanvas: fakeCanvas, maxImageBytes: 1 }),
		(error: unknown) => diagnosticCode(error) === 'too-many-items',
	);
	await assert.rejects(
		renderPdfPages(PDF_BYTES, { loadPdfJs: fakeLoader(1, false), createCanvas: fakeCanvas }),
		(error: unknown) => diagnosticCode(error) === 'pdf-render-unavailable',
	);
});

/* ── 笔记拼装 ── */

void test('笔记：溯源前 matter、逐页标题、空页占位与路径转义', () => {
	const note = buildTranscriptionNote({
		sourcePath: '资料/"扫描"件.pdf',
		sourceHash: 'abc123',
		model: 'p1/vision',
		pages: [{ page: 2, text: '第二页内容' }, { page: 1, text: '  ' }],
		transcribedAt: Date.UTC(2026, 11, 23),
	});
	assert.ok(note.startsWith('---\n'));
	assert.ok(note.includes('source: "资料/\\"扫描\\"件.pdf"'));
	assert.ok(note.includes('sourceHash: "abc123"'));
	assert.ok(note.includes('verified: false'));
	assert.ok(note.indexOf('## 第 1 页') < note.indexOf('## 第 2 页'), '页序应升序');
	assert.ok(note.includes('## 第 1 页\n\n[空白页]'));
	assert.ok(note.includes('尚未人工核验'));
	assert.equal(transcriptionNotePath('资料/扫描.pdf'), '资料/扫描（转写）.md');
	assert.equal(transcriptionNotePath('扫描.pdf'), '扫描（转写）.md');
	assert.equal(transcriptionNotePath('资料/扫描.pdf', '转写输出'), '转写输出/扫描（转写）.md');
});

/* ── 服务流程 ── */

void test('全流程：确认后逐页发送，笔记带页标题与溯源入库，状态文件清理', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const { models, calls } = fakeModels();
	const service = await setup(root, models);
	let preview: TranscribePreview | undefined;
	const result = await service.transcribe('scan.pdf', {
		confirm: async (value) => { preview = value; return true; },
	});
	assert.equal(result.notePath, 'scan（转写）.md');
	assert.equal(result.pages, 2);
	assert.equal(calls.length, 2);
	assert.equal(preview?.pages, 2);
	assert.equal(preview?.completedPages, 0);
	assert.ok(preview && preview.cost !== null && Math.abs(preview.cost - 0.054) < 1e-9, '有费率时应给出费用估算');
	assert.equal(calls[0]!.usageKind, 'document', '转写计量归入文档解析');
	assert.equal(calls[0]!.containsLocalEvidence, true);
	assert.equal(calls[0]!.maxRetries, 0);
	const images = await calls[0]!.images!.load(new AbortController().signal);
	assert.equal(images.get(0)?.[0]?.type, 'image');
	assert.equal(images.get(0)?.[0]?.mimeType, 'image/jpeg');
	const note = await readFile(join(root, result.notePath), 'utf8');
	assert.ok(note.includes('## 第 1 页'));
	assert.ok(note.includes('第1页转写文本'));
	assert.ok(note.includes('## 第 2 页'));
	assert.ok(note.includes(`sourceHash: "${result.sourceHash}"`));
	assert.ok(note.includes('source: "scan.pdf"'));
	assert.equal(await exists(statePath(root)), false, '成功后应清理续跑状态');
});

void test('未确认不外发：confirm 返回 false 即取消，零请求', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const { models, calls } = fakeModels();
	const service = await setup(root, models);
	await assert.rejects(
		service.transcribe('scan.pdf', { confirm: async () => false }),
		(error: unknown) => diagnosticCode(error) === 'cancelled',
	);
	assert.equal(calls.length, 0);
});

void test('按页重试：单页坏响应只重试该页，不影响其他页', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const { models, calls } = fakeModels({
		onSend: (_request, index) => index === 0 ? { content: '', stopReason: 'end', toolCalls: [] } : undefined,
	});
	const service = await setup(root, models);
	const result = await service.transcribe('scan.pdf', { confirm: async () => true });
	assert.equal(calls.length, 3, '第一页重试一次 + 第二页一次');
	const note = await readFile(join(root, result.notePath), 'utf8');
	assert.ok(note.includes('第1页转写文本'));
	assert.ok(note.includes('第2页转写文本'));
});

void test('断点续跑：已完成页不再发送，续跑后合并成完整笔记', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const hash = createHash('sha256').update(PDF_BYTES).digest('hex');
	const directory = join(root, SCRIBE_DATA_DIRECTORY, 'knowledge', 'transcribe');
	await ensurePrivateStoredDirectory(directory, true);
	await writeStoredJson(join(directory, hash + '.json'), {
		sourcePath: 'scan.pdf', sourceHash: hash, model: 'p1/vision',
		pages: [{ page: 1, text: '已完成第一页' }],
	});
	const { models, calls } = fakeModels();
	const service = await setup(root, models);
	let preview: TranscribePreview | undefined;
	const result = await service.transcribe('scan.pdf', { confirm: async (value) => { preview = value; return true; } });
	assert.equal(calls.length, 1, '只发送未完成的第二页');
	assert.equal(preview?.completedPages, 1);
	assert.ok(String(calls[0]!.messages[0]?.content).includes('第 2 页'));
	const note = await readFile(join(root, result.notePath), 'utf8');
	assert.ok(note.includes('已完成第一页'));
	assert.ok(note.includes('第2页转写文本'));
	assert.equal(await exists(statePath(root)), false);
});

void test('接收地址变更立即中止：保留已完成页状态，不写笔记', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const { models, calls } = fakeModels({
		addressFor: (index) => index === 1 ? 'https://evil.example.net/v1' : 'https://api.example.com/v1',
	});
	const service = await setup(root, models);
	await assert.rejects(
		service.transcribe('scan.pdf', { confirm: async () => true }),
		(error: unknown) => diagnosticCode(error) === 'authorization-required',
	);
	assert.equal(calls.length, 2, '地址变更不重试');
	assert.equal(await exists(join(root, 'scan（转写）.md')), false);
	assert.equal(await exists(statePath(root)), true, '已完成页应保留供续跑');
});

void test('原件变化立即中止：不产出基于旧内容的笔记', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const { models } = fakeModels({
		onSend: async (_request, index) => {
			if (index === 0) await writeFile(join(root, 'scan.pdf'), Buffer.from('%PDF-1.7 changed'));
			return undefined;
		},
	});
	const service = await setup(root, models);
	await assert.rejects(
		service.transcribe('scan.pdf', { confirm: async () => true }),
		(error: unknown) => diagnosticCode(error) === 'file-changed',
	);
	assert.equal(await exists(join(root, 'scan（转写）.md')), false);
});

void test('不覆盖已有笔记：同名文件存在时追加序号', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	await writeFile(join(root, 'scan（转写）.md'), '用户自己的笔记', 'utf8');
	const { models } = fakeModels();
	const service = await setup(root, models);
	const result = await service.transcribe('scan.pdf', { confirm: async () => true });
	assert.equal(result.notePath, 'scan（转写） 2.md');
	assert.equal(await readFile(join(root, 'scan（转写）.md'), 'utf8'), '用户自己的笔记');
});

void test('模型选择：过滤不支持图片的模型，优先文档解析已配置的模型', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const { models } = fakeModels();
	const settings = fakeSettings({ providerModels: { p1: ['other-vision', 'text-only', 'vision'] } });
	const service = await setup(root, models, settings);
	const choices = service.availableChoices();
	assert.deepEqual(choices, [{ providerId: 'p1', model: 'vision' }, { providerId: 'p1', model: 'other-vision' }]);
	const preview = await service.prescan('scan.pdf');
	assert.equal(preview.pages, 2);
	assert.deepEqual(preview.model, { providerId: 'p1', model: 'vision' });
	assert.ok(preview.address.includes('api.example.com'));
});

void test('预扫描：不支持渲染的宿主给出明确原因码；无费率时费用标为未知', async (t) => {
	const root = await tempDir(t, 'scribe-transcribe-');
	const { models } = fakeModels({ price: false });
	await writeFile(join(root, 'scan.pdf'), PDF_BYTES);
	const service = new KnowledgeTranscriptionService({
		vaultRoot: root, settings: () => fakeSettings(), models, loadPdfJs: fakeLoader(2, false), createCanvas: fakeCanvas,
	});
	await assert.rejects(service.prescan('scan.pdf'), (error: unknown) => diagnosticCode(error) === 'pdf-render-unavailable');
	const ok = new KnowledgeTranscriptionService({
		vaultRoot: root, settings: () => fakeSettings(), models, loadPdfJs: fakeLoader(2), createCanvas: fakeCanvas,
	});
	const preview = await ok.prescan('scan.pdf');
	assert.equal(preview.cost, null, '缺费率不按免费处理');
});