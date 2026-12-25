import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor } from '@testing-library/react/pure';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type { KnowledgeConfig, KnowledgeFileDetail, KnowledgeFileSummary, KnowledgeServiceStatus } from '../../orchestration/knowledge';
import { DEFAULT_KNOWLEDGE_CATEGORIES } from '../../orchestration/knowledge';
import { DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS, normalizeKnowledgeRetrievalSettings, readKnowledgeRetrievalSettings } from '../../orchestration/knowledgeSettings';
import type { KnowledgeHostSnapshot } from '../../orchestration/knowledgeHost';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';

const EXTRACT = { providerId: 'test-provider', model: 'extract-a' };
const DEEP = { providerId: 'test-provider', model: 'deep-a' };
const EMBED = { providerId: 'test-provider', model: 'embed-a' };
const LIMITS = { concurrency: 1, requestsPerMinute: 30, monthlyTokens: 2_000_000 };
const breakdown = () => ({ calls: 0, inputTokens: 0, outputTokens: 0 });

function fakeConfig(overrides: Partial<KnowledgeConfig> = {}): KnowledgeConfig {
	return {
		version: 1, enabled: false, scope: { kind: 'vault' }, excludeDirectories: [], excludeFiles: [],
		categories: { ...DEFAULT_KNOWLEDGE_CATEGORIES }, extractionModel: EXTRACT, deepModel: null,
		embeddingModel: EMBED, limits: LIMITS, extractionBatching: 'auto', authorization: null, paused: false, ...overrides,
	};
}

function fakeStatus(config: KnowledgeConfig, overrides: Partial<KnowledgeServiceStatus> = {}): KnowledgeServiceStatus {
	return {
		ready: true, enabled: config.enabled, paused: config.paused, issue: undefined,
		authorization: config.enabled ? 'valid' : 'disabled',
		models: {
			extraction: config.extractionModel, deep: config.deepModel ?? config.extractionModel,
			embedding: config.embeddingModel, extractionAvailable: true, deepAvailable: true,
			embeddingAvailable: true, vectorModel: 'test-provider::embed-a::space',
		},
		scope: {
			scope: config.scope, excludeDirectories: config.excludeDirectories,
			excludeFiles: config.excludeFiles, categories: config.categories,
		},
		limits: config.limits, pending: 0, active: 0,
		progress: { processed: 0, skipped: 0, failed: 0, active: 0, pending: 0, total: 0 },
		stats: { documents: 0, chunks: 0, knowledgePoints: 0, entities: 0, relations: 0, vectors: 0, searchMode: 'fts5', schemaVersion: 1 },
		usage: {
			monthStart: 0, monthLimit: config.limits.monthlyTokens, monthUsed: 0, monthReserved: 0,
			month: { initial: breakdown(), incremental: breakdown(), deep: breakdown(), query: breakdown(), total: breakdown() },
			allTime: { initial: breakdown(), incremental: breakdown(), deep: breakdown(), query: breakdown(), total: breakdown() },
		},
		generation: 1, ...overrides,
	};
}

function createHost(initial: {
	config?: KnowledgeConfig;
	status?: KnowledgeServiceStatus;
	availability?: 'loading' | 'ready' | 'unavailable';
	diagnostic?: { code: 'database-unavailable'; message: string };
	files?: KnowledgeFileSummary[];
	details?: Record<string, KnowledgeFileDetail>;
} = {}) {
	let config = initial.config ?? fakeConfig();
	const listeners = new Set<() => void>();
	const works: string[] = [];
	const details = initial.details ?? {};
	let files = initial.files ?? [];
	const host = {
		config: () => config,
		snapshot: (): KnowledgeHostSnapshot => {
			const availability = initial.availability ?? 'ready';
			if (availability === 'unavailable') return { availability, diagnostic: initial.diagnostic ?? { code: 'database-unavailable', message: 'SQLite unavailable' } };
			if (availability === 'loading') return { availability };
			const base = initial.status ?? fakeStatus(config);
			const status: KnowledgeServiceStatus = {
				...base,
				enabled: config.enabled,
				paused: config.paused,
				authorization: base.authorization,
				scope: {
					scope: config.scope, excludeDirectories: config.excludeDirectories,
					excludeFiles: config.excludeFiles, categories: config.categories,
				},
				models: {
					...base.models,
					extraction: config.extractionModel, deep: config.deepModel ?? config.extractionModel,
					embedding: config.embeddingModel,
				},
				limits: config.limits,
			};
			return { availability, status };
		},
		subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
		start: async () => {},
		indexBytes: async () => 4096,
		completionChoices: () => [
			{ choice: EXTRACT, label: 'Provider / extract-a' },
			{ choice: DEEP, label: 'Provider / deep-a' },
		],
		requireService: () => ({ getConfig: () => config }),
		applyConfig: async (patch: Partial<KnowledgeConfig>) => {
			works.push('apply:' + JSON.stringify(patch));
			config = { ...config, ...patch };
			for (const listener of listeners) listener();
			return config;
		},
		prepareReview: async (patch: Partial<KnowledgeConfig>, options: { enable?: boolean } = {}) => {
			works.push('review:' + JSON.stringify({ patch, options }));
			return {
				token: 'review-token', patch, enable: options.enable === true,
				candidate: { ...config, ...patch }, prescan: {
					documents: 1, chunks: 2, uniqueChunks: 2, parseFailures: 0, skipped: 0,
					byKind: { markdown: { documents: 1, chunks: 2 }, text: { documents: 0, chunks: 0 }, pdf: { documents: 0, chunks: 0 }, docx: { documents: 0, chunks: 0 }, xlsx: { documents: 0, chunks: 0 } },
					extraction: { requests: 2, inputTokens: 100, outputTokens: 50, cost: 0.01, model: EXTRACT },
					embedding: { texts: 2, tokens: 80, cost: 0.001, model: EMBED }, diagnostics: [],
				},
				receivers: [], limits: config.limits, fingerprint: 'fp', createdAt: 1,
			};
		},
		confirmReview: async () => { works.push('confirm'); return config; },
		discardReview: () => {},
		disable: async () => { works.push('disable'); config = { ...config, enabled: false }; for (const listener of listeners) listener(); return config; },
		pause: async () => { works.push('pause'); config = { ...config, paused: true }; for (const listener of listeners) listener(); return config; },
		resume: async () => { works.push('resume'); config = { ...config, paused: false }; for (const listener of listeners) listener(); return config; },
		retryFailed: async () => { works.push('retry'); return 2; },
		rebuild: async () => { works.push('rebuild'); return { scanned: 0, removed: 0, queued: 0, diagnostics: [], cleared: 1 }; },
		clear: async () => { works.push('clear'); return 1; },
		excludeFile: async (path: string) => { works.push('exclude:' + path); return config; },
		retryDocument: async (path: string) => { works.push('retryDocument:' + path); return { queued: true, path }; },
		listFiles: (filter: { query?: string; status?: string; limit?: number } = {}) => {
			let result = files;
			if (filter.status) result = result.filter((file) => file.status === filter.status);
			const query = filter.query?.toLowerCase();
			if (query) result = result.filter((file) => file.path.toLowerCase().includes(query));
			return filter.limit === undefined ? result : result.slice(0, filter.limit);
		},
		getFileDetail: (path: string) => {
			const detail = details[path];
			if (!detail) throw new Error('missing detail');
			return detail;
		},
		setFiles: (next: KnowledgeFileSummary[]) => { files = next; },
		works,
	};
	return host;
}

function createPlugin(host: ReturnType<typeof createHost>, modalHost?: HTMLElement) {
	const settings = normalizeSettings(null);
	settings.providerModels = { 'test-provider': ['extract-a', 'deep-a', 'embed-a'] };
	settings.communication.providerNames = { 'test-provider': 'Provider' };
	const saved: unknown[] = [];
	const embeddings = {
		options: () => [
			{ providerId: '', model: 'BGE-small-zh-v1.5', label: 'BGE-small-zh-v1.5', local: true, restricted: false },
			{ providerId: 'test-provider', model: 'embed-a', label: 'Provider · embed-a', local: false, restricted: false },
			{ providerId: 'test-provider', model: 'embed-restricted', label: 'Restricted · embed-restricted', local: false, restricted: true },
		],
	};
	const app = modalHost ? { modalHost, keymap: {}, scope: { register: () => {} } } : {};
	const plugin = {
		app: app as unknown as App,
		services: { knowledge: host, settings, embeddings },
		saveKnowledgeSettings: async (update: (current: typeof DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS) => typeof DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS) => {
			const next = normalizeKnowledgeRetrievalSettings(update(readKnowledgeRetrievalSettings(settings)));
			settings.knowledge = next;
			saved.push(next);
		},
	};
	return { plugin: plugin as unknown as ScribeAiPlugin, settings, saved };
}

function fileSummary(index: number): KnowledgeFileSummary {
	return {
		path: `docs/file-${index}.md`, kind: 'markdown', title: `file-${index}`, contentFingerprint: 'f',
		versionFingerprint: 'v', sourceSize: 120, mtimeMs: 1, charCount: 100, blockCount: 1, chunkCount: 2,
		status: index % 7 === 0 ? 'failed' : index % 5 === 0 ? 'partial' : 'indexed', createdAt: 1, updatedAt: 1000 + index,
		indexedAt: 1000 + index, knowledgePoints: 1, entities: 1, relations: 1, vectors: 2, missingVectors: 0, failedAttempts: index % 7 === 0 ? 2 : 0,
	};
}

function fileDetail(path: string): KnowledgeFileDetail {
	return {
		document: {
			path, kind: 'markdown', title: '示例文档', contentFingerprint: 'f', versionFingerprint: 'v',
			sourceSize: 321, mtimeMs: 1, charCount: 128, blockCount: 2, chunkCount: 2, status: 'partial',
			createdAt: 1000, updatedAt: 2000, indexedAt: 1900,
		},
		chunks: [
			{ id: 1, documentPath: path, index: 0, text: '第一段原文内容。', contentHash: 'h1', locator: { path, lineStart: 3, lineEnd: 4 }, headingPath: ['第一章'], blockIndexes: [1] },
			{ id: 2, documentPath: path, index: 1, text: '第二段原文内容。', contentHash: 'h2', locator: { path, lineStart: 8, lineEnd: 9 }, headingPath: ['第二章'], blockIndexes: [2] },
		],
		knowledgePoints: [{
			id: 1, documentPath: path, key: 'kp1', title: '知识点甲', summary: '摘要甲', category: '概念',
			keywords: ['关键词'], content: '知识点正文', locator: null, chunkIndexes: [0], metadata: {}, createdAt: 1, updatedAt: 2,
		}],
		entities: [{
			id: 1, documentPath: path, key: 'e1', name: '实体甲', type: '项目', description: '实体描述',
			aliases: ['别名'], locator: null, metadata: {},
		}],
		relations: [{
			id: 1, documentPath: path, key: 'r1', sourceKind: 'entity', sourceKey: 'e1', targetKind: 'knowledge',
			targetKey: 'kp1', type: '关联类型', description: '关系描述', weight: 1, locator: null, metadata: {},
		}],
		metadata: undefined,
		vectorStatus: [
			{ kind: 'original', expected: 2, present: 1, missing: ['h2'], model: 'test-model' },
			{ kind: 'title', expected: 0, present: 0, missing: [], model: 'test-model' },
		],
		failures: [{ id: 1, jobId: null, path, stage: 'extract', code: 'model-failed', message: '模拟失败原因', details: {}, createdAt: 1500 }],
	};
}

void test('范围选择对话框显示可搜索层级树（含空目录）、类别开关、实时预览与排除取消', async (t) => {
	mockModalHost(t);
	const { ScopePickerContent } = await import('../KnowledgeDialogs');
	const files = ['docs/a.md', 'docs/b.txt', 'docs/sub/c.pdf', 'archive/old.md'];
	const folders = ['docs', 'docs/sub', 'docs/empty', 'archive'];
	const applied: unknown[] = [];
	let cancelled = 0;
	const view = renderInDom(t, <ScopePickerContent
		files={files} folders={folders}
		initial={{ scope: { kind: 'vault' }, excludeDirectories: [], excludeFiles: [], categories: { ...DEFAULT_KNOWLEDGE_CATEGORIES } }}
		options={{ configDir: '.vault-config', pluginDataDir: '.scribe-ai' }}
		onApply={(draft) => applied.push(draft)} onCancel={() => { cancelled++; }} />);
	assert.match(view.container.textContent ?? '', /4 documents in scope · 0 excluded/u);
	assert.match(view.container.textContent ?? '', /empty/u);
	const categories = view.container.querySelectorAll<HTMLInputElement>('.scribe-knowledge-scope-categories input[type="checkbox"]');
	assert.equal(categories.length, 5);
	assert.ok(Array.from(categories).every((box) => box.checked));
	const search = view.getByRole('searchbox', { name: 'Search files and folders' });
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'sub' } }));
	assert.doesNotMatch(view.container.textContent ?? '', /old\.md/u);
	assert.match(view.container.textContent ?? '', /c\.pdf/u);
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'missing-query' } }));
	assert.match(view.container.textContent ?? '', /No files or folders match/u);
	dispatchInDom(() => fireEvent.change(search, { target: { value: '' } }));

	const docsScope = view.container.querySelector<HTMLInputElement>('input[aria-label="Use docs as scope"]')!;
	dispatchInDom(() => fireEvent.click(docsScope));
	assert.match(view.container.textContent ?? '', /3 documents in scope · 0 excluded/u);
	const excludeFile = view.container.querySelector<HTMLInputElement>('input[aria-label="Exclude docs/b.txt"]')!;
	dispatchInDom(() => fireEvent.click(excludeFile));
	assert.match(view.container.textContent ?? '', /2 documents in scope · 1 excluded/u);
	assert.ok(view.container.querySelector<HTMLButtonElement>('.scribe-source-chips button')?.textContent?.includes('docs/b.txt'));
	dispatchInDom(() => fireEvent.click(view.container.querySelector<HTMLInputElement>('input[aria-label="Exclude docs/b.txt"]')!));
	assert.match(view.container.textContent ?? '', /3 documents in scope · 0 excluded/u);
	const categories2 = view.container.querySelectorAll<HTMLInputElement>('.scribe-knowledge-scope-categories input[type="checkbox"]');
	dispatchInDom(() => fireEvent.click(categories2[2]!));
	assert.match(view.container.textContent ?? '', /2 documents in scope · 1 excluded/u);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Apply scope' })));
	assert.equal(applied.length, 1);
	const draft = applied[0] as { scope: unknown; categories: { pdf: boolean } };
	assert.deepEqual(draft.scope, { kind: 'directory', path: 'docs' });
	assert.equal(draft.categories.pdf, false);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Cancel' })));
	assert.equal(cancelled, 1);
});

void test('范围对话框默认折叠大目录，可展开、搜索自动展开匹配路径并显示排除表头', async (t) => {
	mockModalHost(t);
	const { ScopePickerContent } = await import('../KnowledgeDialogs');
	const files = [
		...Array.from({ length: 40 }, (_, index) => `big/file-${index}.md`),
		'big/deep/target.md',
		'other/mid/deep/doc.txt',
	];
	const folders = ['big', 'big/deep', 'other', 'other/mid', 'other/mid/deep'];
	const view = renderInDom(t, <ScopePickerContent
		files={files} folders={folders}
		initial={{ scope: { kind: 'vault' }, excludeDirectories: [], excludeFiles: [], categories: { ...DEFAULT_KNOWLEDGE_CATEGORIES } }}
		options={{ configDir: '.vault-config', pluginDataDir: '.scribe-ai' }}
		onApply={() => {}} onCancel={() => {}} />);
	const text = () => view.container.textContent ?? '';
	assert.ok(text().includes('big'));
	assert.ok(!text().includes('file-39.md'), '大目录初始折叠，不渲染全部文件');
	const head = view.container.querySelector('.scribe-knowledge-tree-head');
	assert.ok(head?.textContent?.includes('Scope (select folder)') && head.textContent.includes('Exclude'));
	const expand = view.getByRole('button', { name: 'Expand big' });
	assert.equal(expand.getAttribute('aria-expanded'), 'false');
	dispatchInDom(() => fireEvent.click(expand));
	assert.ok(text().includes('file-39.md'));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Collapse big' })));
	assert.ok(!text().includes('file-39.md'));
	const search = view.getByRole('searchbox', { name: 'Search files and folders' });
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'target' } }));
	assert.ok(text().includes('target.md'), '搜索应自动展开匹配路径的祖先目录');
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'doc' } }));
	assert.ok(text().includes('doc.txt'), '多级目录可按路径查找');
	dispatchInDom(() => fireEvent.change(search, { target: { value: '' } }));
	assert.ok(!text().includes('file-39.md'));
});

void test('预扫描确认框展示统计、费用、接收方地址、影响与暂停限制，确认失败留在框内', async (t) => {
	mockModalHost(t);
	const { KnowledgeReviewContent } = await import('../KnowledgeDialogs');
	const review = {
		token: 'token', patch: {}, enable: true, candidate: fakeConfig(), fingerprint: 'f', createdAt: 1,
		limits: { concurrency: 2, requestsPerMinute: 30, monthlyTokens: 2_000_000 },
		prescan: {
			documents: 2, chunks: 7, uniqueChunks: 6, parseFailures: 1, skipped: 2,
			byKind: { markdown: { documents: 1, chunks: 2 }, text: { documents: 0, chunks: 0 }, pdf: { documents: 1, chunks: 5 }, docx: { documents: 0, chunks: 0 }, xlsx: { documents: 0, chunks: 0 } },
			extraction: { requests: 6, inputTokens: 1200, outputTokens: 400, cost: 0.002, model: EXTRACT },
			embedding: { texts: 6, tokens: 800, cost: 0.0005, model: EMBED },
			diagnostics: [{ code: 'parse-failed', message: 'bad' }],
		},
		receivers: [
			{ role: 'extraction', providerId: 'p', model: 'extract-a', available: true, address: 'https://models.test/v1', local: false, restricted: false },
			{ role: 'deep', providerId: 'p', model: 'extract-a', available: true, address: 'https://models.test/v1', local: false, restricted: false },
			{ role: 'embedding', providerId: 'p', model: 'embed-a', available: true, address: 'https://embed.test/v1', local: false, restricted: false },
		],
	};
	let confirms = 0;
	let cancels = 0;
	let fail = false;
	const view = renderInDom(t, <KnowledgeReviewContent review={review as never}
		onCancel={() => { cancels++; }}
		onConfirm={async () => { confirms++; if (fail) throw new Error('配置在预扫描后已发生变化'); }} />);
	const text = view.container.textContent ?? '';
	assert.equal(view.container.querySelector('.scribe-ui-dialog-heading'), null, '预扫描正文不再渲染与原生弹窗栏重复的标题');
	for (const expected of ['Documents', 'Chunks', '6 unique', '6 extract · 6 embed',
		'Input 1,200 / Output 400 tokens', '~800 tokens (original chunks)',
		'The embedding estimate covers original chunk text only', '$0.002', '$0.0005', '$0.0025',
		'Matches shown in a conversation are still sent', 'chat model',
		'https://models.test/v1', 'https://embed.test/v1', 'Concurrency 2 · 30/min · 2,000,000/mo',
		'1 unreadable documents and 2 skipped entries; 1 diagnostics']) {
		assert.ok(text.includes(expected), `missing ${expected}: ${text}`);
	}
	assert.match(text, /sent to:.*https:\/\/models\.test\/v1/u);
	const button = view.getByRole<HTMLButtonElement>('button', { name: 'Confirm and enable' });
	dispatchInDom(() => fireEvent.click(button));
	await waitFor(() => assert.equal(confirms, 1));
	await waitFor(() => assert.equal(button.disabled, false));
	fail = true;
	dispatchInDom(() => fireEvent.click(button));
	await waitFor(() => assert.equal(view.getByRole('alert').textContent, '配置在预扫描后已发生变化'));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Cancel' })));
	assert.equal(cancels, 1);
	assert.equal(confirms, 2);
	const localReview = {
		...review,
		prescan: { ...review.prescan, parseFailures: 0, skipped: 0, diagnostics: [], extraction: { ...review.prescan.extraction, cost: null }, embedding: { ...review.prescan.embedding, cost: null } },
		receivers: review.receivers.map((item) => ({ ...item, local: true, address: 'local' })),
	};
	const local = renderInDom(t, <KnowledgeReviewContent review={localReview as never}
		onCancel={() => {}} onConfirm={async () => {}} />);
	assert.match(local.container.textContent ?? '', /indexing and retrieval receivers are local/u);
	assert.match(local.container.textContent ?? '', /tool messages/u);
	assert.match(local.container.textContent ?? '', /leave this device/u);
	assert.match(local.container.textContent ?? '', /unavailable \(model provides no price\)/u);
	assert.match(local.container.textContent ?? '', /Partially unknown/u);

	// 只有一项缺少费率时仍显示各自费用，并把合计标为部分未知，不把未知当作免费。
	const partialReview = {
		...review,
		prescan: {
			...review.prescan,
			extraction: { ...review.prescan.extraction, cost: 0.002 },
			embedding: { ...review.prescan.embedding, cost: null },
		},
	};
	const partial = renderInDom(t, <KnowledgeReviewContent review={partialReview as never}
		onCancel={() => {}} onConfirm={async () => {}} />);
	assert.match(partial.container.textContent ?? '', /\$0\.002/u);
	assert.match(partial.container.textContent ?? '', /unavailable \(model provides no price\)/u);
	assert.match(partial.container.textContent ?? '', /Partially unknown/u);
	assert.doesNotMatch(partial.container.textContent ?? '', /\$0\.0025/u);
});

void test('设置面板展示状态、统计与限流，偏好持久化，小改动即时应用，启用前预扫描确认', async (t) => {
	mockModalHost(t);
	const { container: modalHost } = renderInDom(t, null);
	const { KnowledgeSettings } = await import('../KnowledgeSettings');
	const host = createHost({
		config: fakeConfig(),
		status: fakeStatus(fakeConfig(), {
			ready: true,
			stats: { documents: 3, chunks: 9, knowledgePoints: 4, entities: 5, relations: 6, vectors: 18, searchMode: 'fts5', schemaVersion: 1 },
			progress: { processed: 2, skipped: 1, failed: 0, active: 0, pending: 1, total: 4 },
			usage: {
				monthStart: 0, monthLimit: LIMITS.monthlyTokens, monthUsed: 1405, monthReserved: 120,
				month: {
					initial: { calls: 4, inputTokens: 900, outputTokens: 300 },
					incremental: { calls: 1, inputTokens: 100, outputTokens: 20 },
					deep: { calls: 2, inputTokens: 50, outputTokens: 10 },
					query: { calls: 1, inputTokens: 20, outputTokens: 5 },
					total: { calls: 8, inputTokens: 1070, outputTokens: 335, estimatedCalls: 2 },
				},
				allTime: { initial: breakdown(), incremental: breakdown(), deep: breakdown(), query: breakdown(), total: breakdown() },
			},
			lastBuild: { id: 'b1', scope: {}, status: 'completed', total: 4, processed: 3, skipped: 1, failed: 0, error: null, startedAt: 1, updatedAt: 2, finishedAt: 2, usage: { calls: 4, inputTokens: 900, outputTokens: 300 } },
		}),
	});
	const { plugin, settings, saved } = createPlugin(host, modalHost);
	const view = renderInDom(t, <KnowledgeSettings plugin={plugin} />);
	const text = view.container.textContent ?? '';
	assert.equal(view.container.querySelectorAll('.scribe-settings-group').length, 3, '主设置页收敛为 3 个分组卡片，无嵌套内置模型卡片');
	assert.match(text, /Local knowledge base/u);
	assert.match(text, /Disabled/u);
	for (const expected of ['Documents', 'Chunks', 'Knowledge points', 'Entities', 'Relations', 'Vectors',
		'2 / 4 documents processed', '1 skipped · 0 failed · 1 pending', 'Initial build', 'Incremental', 'Deep retrieval',
		'Fast retrieval', '2 calls include estimates', 'In-flight requests reserve another 120 tokens',
		'This month · 1,405 / 2,000,000 tokens', 'Concurrency 1 · 30/min · 2,000,000/mo', 'Last build · completed']) {
		assert.ok(text.includes(expected), `missing ${expected}`);
	}
	const limitInputCount = view.container.querySelectorAll('input[type="number"]').length;
	const resultLimit = view.container.querySelector<HTMLInputElement>('input[aria-label="Results per search"]')!;
	assert.equal(resultLimit.value, '5');
	assert.equal(resultLimit.min, '1');
	assert.equal(resultLimit.max, '20');
	assert.equal(view.container.querySelector<HTMLInputElement>('input[aria-label="Concurrent documents"]')!.value, '1');
	assert.equal(view.container.querySelector<HTMLInputElement>('input[aria-label="Requests per minute"]')!.value, '30');
	assert.equal(view.container.querySelector<HTMLInputElement>('input[aria-label="Monthly token limit"]')!.value, '2000000');
	assert.equal(view.container.querySelector<HTMLSelectElement>('select[aria-label="Default search mode"]'), null);
	const deepRadio = view.getByRole<HTMLInputElement>('radio', { name: 'Deep' });
	dispatchInDom(() => fireEvent.click(deepRadio));
	await waitFor(() => assert.equal(readKnowledgeRetrievalSettings(settings).defaultMode, 'deep'));

	dispatchInDom(() => fireEvent.change(resultLimit, { target: { value: '8' } }));
	await waitFor(() => assert.equal(readKnowledgeRetrievalSettings(settings).resultLimit, 8));
	assert.equal(saved.length, 2);
	const allowSwitch = view.getByRole<HTMLButtonElement>('switch', { name: 'Allow the model to search autonomously' });
	await waitFor(() => assert.equal(allowSwitch.disabled, false));
	assert.equal(allowSwitch.getAttribute('aria-checked'), 'true');
	dispatchInDom(() => fireEvent.click(allowSwitch));
	await waitFor(() => assert.equal(readKnowledgeRetrievalSettings(settings).allowModelSearch, false));

	const categoryBox = view.container.querySelector<HTMLInputElement>('.scribe-knowledge-type-chips .scribe-knowledge-type-chip input[type="checkbox"]')!;
	await waitFor(() => assert.equal(categoryBox.disabled, false));
	assert.equal(categoryBox.checked, true);
	dispatchInDom(() => fireEvent.click(categoryBox));
	await waitFor(() => assert.ok(host.works.some((work) => work.includes('"categories"') && work.includes('"markdown":false'))));

	const rpm = view.container.querySelector<HTMLInputElement>('input[aria-label="Requests per minute"]')!;
	await waitFor(() => assert.equal(rpm.disabled, false));
	dispatchInDom(() => fireEvent.change(rpm, { target: { value: '45' } }));
	await waitFor(() => assert.ok(host.works.some((work) => work.includes('apply:{') && work.includes('"requestsPerMinute":45'))));
	assert.equal(limitInputCount, 4);

	const enable = view.getByRole<HTMLButtonElement>('switch', { name: 'Enable local knowledge base' });
	await waitFor(() => assert.equal(enable.disabled, false));
	dispatchInDom(() => fireEvent.click(enable));
	await waitFor(() => assert.ok(host.works.some((work) => work.startsWith('review:') && work.includes('"enable":true'))));
	await waitFor(() => assert.ok(within(modalHost).queryByRole('dialog')));
	const dialog = within(modalHost).getByRole('dialog');
	assert.match(dialog.textContent ?? '', /Review local scan before sending/u);
	dispatchInDom(() => fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' })));
	await waitFor(() => assert.equal(within(modalHost).queryByRole('dialog'), null));
});

void test('内置模型仅在选中且未安装时内联显示下载，已安装后不渲染卸载按钮或嵌套卡片', async (t) => {
	mockModalHost(t);
	const { KnowledgeSettings } = await import('../KnowledgeSettings');
	const builtinModel = { providerId: '', model: 'BGE-small-zh-v1.5' };
	const config = fakeConfig({ embeddingModel: builtinModel });
	const host = createHost({ config, status: fakeStatus(config) });
	const { plugin } = createPlugin(host);
	let installs = 0;
	const builtinState = { installed: false as boolean | undefined, downloading: false, uninstalling: false, progress: undefined, inspect: async () => {} };
	Object.assign(plugin.services, {
		retrieval: { subscribe: () => () => {}, install: async () => { installs++; builtinState.installed = true; }, uninstall: async () => {} },
		embeddings: { ...plugin.services.embeddings, builtin: builtinState },
	});
	const view = renderInDom(t, <KnowledgeSettings plugin={plugin} />);
	assert.equal(view.container.querySelectorAll('.scribe-settings-group').length, 3);
	const download = view.getByRole('button', { name: 'Download' });
	dispatchInDom(() => fireEvent.click(download));
	await waitFor(() => assert.equal(installs, 1));
	await waitFor(() => assert.equal(view.queryByRole('button', { name: 'Download' }), null));
	assert.equal(view.queryByRole('button', { name: 'Uninstall' }), null);
});

void test('维护操作：暂停继续、重试、重建与清空（确认后停用）', async (t) => {
	mockModalHost(t);
	const { container: modalHost } = renderInDom(t, null);
	const { KnowledgeSettings } = await import('../KnowledgeSettings');
	const config = fakeConfig({ enabled: true, authorization: { modelBinding: 'm', deviceId: 'd', scope: { scope: { kind: 'vault' }, excludeDirectories: [], excludeFiles: [], categories: { ...DEFAULT_KNOWLEDGE_CATEGORIES } }, grantedAt: 1 } });
	const healthyHost = createHost({ config, status: fakeStatus(config) });
	const healthyView = renderInDom(t, <KnowledgeSettings plugin={createPlugin(healthyHost, modalHost).plugin} />);
	assert.equal(healthyView.queryByRole('button', { name: /Retry failed/u }), null, '无失败项时隐藏重试失败按钮');
	healthyView.unmount();

	const host = createHost({
		config,
		status: fakeStatus(config, { progress: { processed: 2, skipped: 0, failed: 2, active: 0, pending: 0, total: 4 } }),
	});
	const { plugin } = createPlugin(host, modalHost);
	const view = renderInDom(t, <KnowledgeSettings plugin={plugin} />);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Pause' })));
	await waitFor(() => assert.ok(host.works.includes('pause')));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Resume' })));
	await waitFor(() => assert.ok(host.works.includes('resume')));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Retry failed (2)' })));
	await waitFor(() => assert.ok(host.works.includes('retry')));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Rebuild' })));
	const rebuildDialog = within(modalHost).getByRole('dialog');
	assert.match(rebuildDialog.textContent ?? '', /rebuilding|rebuild/iu);
	dispatchInDom(() => fireEvent.click(within(rebuildDialog).getByRole('button', { name: 'Rebuild' })));
	await waitFor(() => assert.ok(host.works.includes('rebuild')));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Clear and disable' })));
	const clearDialog = within(modalHost).getByRole('dialog');
	dispatchInDom(() => fireEvent.click(within(clearDialog).getByRole('button', { name: 'Clear and disable' })));
	await waitFor(() => assert.ok(host.works.includes('clear')));
});

void test('管理对话框支持搜索、分页、双栏详情分类查看、重新处理、排除与恢复', async (t) => {
	mockModalHost(t);
	const { KnowledgeManagerContent } = await import('../KnowledgeManager');
	const files = Array.from({ length: 23 }, (_, index) => fileSummary(index + 1));
	const host = createHost({ files, details: { [files[0]!.path]: fileDetail(files[0]!.path) }, config: fakeConfig({ excludeFiles: ['old/excluded.md'] }) });
	const changes: unknown[] = [];
	const opened: Array<[string, unknown]> = [];
	const { plugin } = createPlugin(host);
	const view = renderInDom(t, <KnowledgeManagerContent plugin={plugin}
		performChange={async (patch) => { changes.push(patch); return true; }}
		openOriginal={async (path, locator) => { opened.push([path, locator]); }} />);
	await waitFor(() => assert.match(view.container.textContent ?? '', /Page 1 \/ 2 · 23 files/u));
	await waitFor(() => assert.match(view.container.textContent ?? '', /第一段原文内容。/u));
	const firstRow = view.getAllByRole('button', { name: /View details for docs\/file-1\.md/u })[0]!;
	assert.equal(firstRow.getAttribute('data-selected'), 'true');
	assert.notEqual(firstRow.getAttribute('data-variant'), 'primary');
	assert.ok((view.container.textContent ?? '').includes('示例文档'));
	assert.ok((view.container.textContent ?? '').includes('Updated '));
	assert.ok((view.container.textContent ?? '').includes('Indexed '));

	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: /Knowledge points/u })));
	await waitFor(() => assert.match(view.container.textContent ?? '', /知识点甲/u));
	assert.match(view.container.textContent ?? '', /摘要甲/u);
	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: /Entities/u })));
	await waitFor(() => assert.match(view.container.textContent ?? '', /实体甲/u));
	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: /Relations/u })));
	await waitFor(() => assert.match(view.container.textContent ?? '', /关联类型/u));
	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: /Diagnostics & vectors/u })));
	await waitFor(() => assert.match(view.container.textContent ?? '', /1 \/ 2/u));
	assert.match(view.container.textContent ?? '', /1 missing/u);
	assert.match(view.container.textContent ?? '', /模拟失败原因/u);

	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Excluded (1)' })));
	assert.ok(view.container.textContent?.includes('old/excluded.md'));
	dispatchInDom(() => fireEvent.click(firstRow));
	dispatchInDom(() => fireEvent.click(view.getAllByRole('button', { name: 'Open original' })[0]!));
	assert.equal(opened.length, 1);
	assert.equal(opened[0]![0], files[0]!.path);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Reprocess' })));
	await waitFor(() => assert.ok(host.works.includes('retryDocument:' + files[0]!.path)));
	await waitFor(() => assert.equal(view.getByRole<HTMLButtonElement>('button', { name: 'Exclude' }).disabled, false));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Exclude' })));
	await waitFor(() => assert.ok(host.works.includes('exclude:' + files[0]!.path)));
	await waitFor(() => assert.equal(view.container.textContent?.includes('Loading…'), false));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Restore old/excluded.md' })));
	await waitFor(() => assert.equal(changes.length, 1));
	assert.deepEqual(changes[0], { excludeFiles: [] });
	await waitFor(() => assert.equal(view.container.textContent?.includes('Loading…'), false));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Next' })));
	await waitFor(() => assert.match(view.container.textContent ?? '', /Page 2 \/ 2 · 23 files/u));
	await waitFor(() => assert.match(view.container.textContent ?? '', /file-23\.md/u));
	const search = view.getByRole('searchbox', { name: 'Search indexed files' });
	dispatchInDom(() => fireEvent.change(search, { target: { value: 'file-22' } }));
	await waitFor(() => assert.match(view.container.textContent ?? '', /Page 1 \/ 1 · 1 files/u));
	assert.match(view.container.textContent ?? '', /file-22\.md/u);
	assert.doesNotMatch(view.container.textContent ?? '', /file-23\.md/u);
});

void test('知识库不可用时设置面板显示诊断且不影响其他界面', async (t) => {
	mockModalHost(t);
	const { KnowledgeSettings } = await import('../KnowledgeSettings');
	const host = createHost({ availability: 'unavailable', diagnostic: { code: 'database-unavailable', message: '当前环境不支持 SQLite' } });
	const { plugin } = createPlugin(host);
	const view = renderInDom(t, <KnowledgeSettings plugin={plugin} />);
	assert.match(view.container.textContent ?? '', /unavailable in this environment/u);
	assert.match(view.container.textContent ?? '', /当前环境不支持 SQLite/u);
	assert.equal(view.queryByRole('switch'), null);
	const loading = renderInDom(t, <KnowledgeSettings plugin={createPlugin(createHost({ availability: 'loading' })).plugin} />);
	assert.match(loading.container.textContent ?? '', /Preparing the local knowledge base/u);
});
