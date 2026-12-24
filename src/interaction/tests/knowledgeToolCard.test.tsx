import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { waitFor } from '@testing-library/react/pure';
import type { App } from 'obsidian';
import type { KnowledgeHost } from '../../orchestration/knowledgeHost';
import type { KnowledgeLookupRecord } from '../../orchestration/knowledge/chatRun';

const FILE = 'docs/知识.docx';
const SENTINEL = '验收原文紫杉-731';

void test('知识库工具卡片展示统计，展开时实时核验原文、定位来源并可打开文件；失效或缺少宿主时只显示提示', async (t) => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:knowledge-tool-card-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:knowledge-tool-card-host' ? {
			source: `exports.getLanguage = () => 'en';
				exports.setIcon = () => {};
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Notice = class { constructor(message) { this.message = message; } };
				exports.Component = class { load() {} unload() {} registerDomEvent() {} };`,
			format: 'commonjs', shortCircuit: true,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { KnowledgeActivityRow } = await import('../components/KnowledgeActivityRow');
	const { knowledgeLocatorText, openKnowledgeOriginal } = await import('../knowledgeNavigation');
	const { knowledgeUiAccess } = await import('../knowledgeToolUi');

	const record: KnowledgeLookupRecord = {
		kind: 'scribe-knowledge-lookup', version: 1, status: 'ok', query: '紫杉知识是什么', mode: 'deep', limit: 5,
		scope: { kind: 'vault' }, durationMs: 42,
		stages: [{ name: 'keyword-recall', durationMs: 12 }, { name: 'deep-rerank', durationMs: 30 }],
		degraded: ['keyword-only'], hitCount: 1, fileCount: 1, indexing: { pending: 0, building: false },
		receipt: { version: 1, at: 1, mode: 'deep', query: '紫杉知识是什么', generation: 1,
			items: [{ documentPath: FILE, documentVersion: 'v1', chunkIndex: 0, contentHash: 'h1', knowledgePointKeys: [] }] },
	};
	const content = JSON.stringify(record);
	assert.ok(content.startsWith('{"kind":"scribe-knowledge-lookup"'));
	const hit = {
		documentPath: FILE, documentTitle: '知识', documentKind: 'docx' as const, chunkIndex: 0, contentHash: 'h1',
		documentVersion: 'v1', documentContentFingerprint: 'f1',
		locator: { path: FILE }, headingPath: [], blockIndexes: [2, 3], text: SENTINEL, score: 1, scores: {},
		knowledgePoints: [], entities: [], matchSources: [],
	};
	const file = { path: FILE, extension: 'docx' };
	const setCursor = t.mock.fn<(position: { line: number; ch: number }) => void>();
	const openFile = t.mock.fn<(file: unknown, options: unknown) => Promise<void>>(async () => {});
	const app = {
		vault: { adapter: { getBasePath: () => '/vault' }, configDir: 'fixture-config', getFileByPath: (path: string) => path === FILE ? file : { path, extension: path.split('.').at(-1) } },
		workspace: { getLeaf: () => ({ openFile, view: { getMode: () => 'source', editor: { setCursor, scrollIntoView: () => {} } } }) },
	} as unknown as App;
	const readReceipt = t.mock.fn((_receipt: unknown, options?: { access?: { canRead?: (path: string) => boolean } }) => {
		assert.equal(options?.access?.canRead?.(FILE), true, '展开时按当前工作区与权限核验');
		return { status: 'ok' as const, durationMs: 1, items: [{ documentPath: FILE, chunkIndex: 0, contentHash: 'h1', documentVersion: 'v1', state: 'verified' as const, hit }] };
	});
	const host = { readReceipt, subscribe: () => () => {} } as unknown as KnowledgeHost;
	const call = { id: 'call', name: 'KnowledgeLookup', input: { query: '紫杉知识是什么', mode: 'deep' } };
	const result = { callId: 'call', isError: false, content };
	const expanded = renderInDom(t, <KnowledgeActivityRow app={app} call={call} result={result} status="done" statusLabel="Done"
		expanded onToggle={() => {}} knowledgeHost={host} request={{ conversationKind: undefined, refs: [], workspace: undefined }} />);
	assert.match(expanded.container.textContent ?? '', /Knowledge base search/u);
	assert.match(expanded.container.textContent ?? '', /紫杉知识是什么/u);
	assert.match(expanded.container.textContent ?? '', /Entire vault/u);
	assert.match(expanded.container.textContent ?? '', /Deep/u);
	assert.match(expanded.container.textContent ?? '', /1 passage\(s\) · 1 file\(s\)/u);
	assert.match(expanded.container.textContent ?? '', /42 ms/u);
	assert.match(expanded.container.textContent ?? '', /Keyword recall/u);
	assert.match(expanded.container.textContent ?? '', /Deep rerank/u);
	assert.match(expanded.container.textContent ?? '', /Keyword only/u);
	assert.match(expanded.container.textContent ?? '', /Found/u);
	assert.match(expanded.container.textContent ?? '', /Paragraphs 3–4/u);
	assert.match(expanded.container.textContent ?? '', new RegExp(SENTINEL, 'u'));
	assert.equal(readReceipt.mock.callCount(), 1);
	// 普通对话无附件时，非附件命中也能在卡片里展开原文。
	const nonAttachment = renderInDom(t, <KnowledgeActivityRow app={app} call={call} result={result} status="done" statusLabel="Done"
		expanded onToggle={() => {}} knowledgeHost={host} request={{ conversationKind: 'dialog', refs: [], workspace: undefined }} />);
	assert.match(nonAttachment.container.textContent ?? '', new RegExp(SENTINEL, 'u'));
	assert.equal(readReceipt.mock.callCount(), 2);
	// 本轮带行区间限制时卡片同样拒绝放大到整篇。
	const restrictedHost = {
		readReceipt: (_receipt: unknown, options?: { access?: { canRead?: (path: string) => boolean } }) => {
			assert.equal(options?.access?.canRead?.(FILE), false);
			return { status: 'ok' as const, durationMs: 1, items: [{ documentPath: FILE, chunkIndex: 0, contentHash: 'h1', documentVersion: 'v1', state: 'unauthorized' as const }] };
		},
		subscribe: () => () => {},
	} as unknown as KnowledgeHost;
	const restricted = renderInDom(t, <KnowledgeActivityRow app={app} call={call} result={result} status="done" statusLabel="Done"
		expanded onToggle={() => {}} knowledgeHost={restrictedHost}
		request={{ conversationKind: 'dialog', refs: [{ path: FILE, lines: [1, 1] }], workspace: undefined }} />);
	assert.match(restricted.container.textContent ?? '', /Results are unavailable/u);
	assert.doesNotMatch(restricted.container.textContent ?? '', new RegExp(SENTINEL, 'u'));
	dispatchInDom(() => fireEvent.click(expanded.getByRole('button', { name: 'Open original' })));
	await waitFor(() => assert.equal(openFile.mock.callCount(), 1));
	assert.deepEqual(openFile.mock.calls[0]?.arguments[0], file);
	assert.equal(expanded.container.textContent?.includes(SENTINEL), true);

	// 旧回执在原文变化后失效：不显示原文，只提示结果不可用。
	const staleHost = {
		readReceipt: () => ({ status: 'ok' as const, durationMs: 1, items: [{ documentPath: FILE, chunkIndex: 0, contentHash: 'h1', documentVersion: 'v1', state: 'changed' as const }] }),
		subscribe: () => () => {},
	} as unknown as KnowledgeHost;
	const stale = renderInDom(t, <KnowledgeActivityRow app={app} call={call} result={result} status="done" statusLabel="Done"
		expanded onToggle={() => {}} knowledgeHost={staleHost} />);
	assert.match(stale.container.textContent ?? '', /Results are unavailable/u);
	assert.doesNotMatch(stale.container.textContent ?? '', new RegExp(SENTINEL, 'u'));

	// 没有宿主（例如侧聊）不能展开原文；旧格式卡片退回原始文本展示。
	const missing = renderInDom(t, <KnowledgeActivityRow app={app} call={call} result={result} status="done" statusLabel="Done"
		expanded onToggle={() => {}} />);
	assert.match(missing.container.textContent ?? '', /Live verification is unavailable/u);
	assert.doesNotMatch(missing.container.textContent ?? '', new RegExp(SENTINEL, 'u'));
	const legacy = renderInDom(t, <KnowledgeActivityRow app={app} call={call} result={{ callId: 'call', isError: false, content: '旧卡片回执' }}
		status="done" statusLabel="Done" expanded onToggle={() => {}} knowledgeHost={host} />);
	assert.match(legacy.container.textContent ?? '', /旧卡片回执/u);

	// 未就绪状态展示本地化原因；缺少回执时不显示原文。
	const disabledRecord = { ...record, status: 'not-ready' as const, reason: 'disabled', receipt: null, hitCount: 0, fileCount: 0 };
	const disabled = renderInDom(t, <KnowledgeActivityRow app={app} call={call}
		result={{ callId: 'call', isError: false, content: JSON.stringify(disabledRecord) }}
		status="done" statusLabel="Done" expanded onToggle={() => {}} knowledgeHost={host} />);
	assert.match(disabled.container.textContent ?? '', /Not ready/u);
	assert.match(disabled.container.textContent ?? '', /The local knowledge base is disabled/u);
	const noReceipt = renderInDom(t, <KnowledgeActivityRow app={app} call={call}
		result={{ callId: 'call', isError: false, content: JSON.stringify({ ...record, receipt: null }) }}
		status="done" statusLabel="Done" expanded onToggle={() => {}} knowledgeHost={host} />);
	assert.match(noReceipt.container.textContent ?? '', /No receipt was stored for this result/u);
	assert.doesNotMatch(noReceipt.container.textContent ?? '', new RegExp(SENTINEL, 'u'));

	// Markdown 行定位会把光标移到对应行。
	setCursor.mock.resetCalls();
	await openKnowledgeOriginal(app, 'docs/a.md', { path: 'docs/a.md', lineStart: 5 });
	assert.deepEqual(setCursor.mock.calls[0]?.arguments[0], { line: 4, ch: 0 });

	// Excel 行号和 DOCX/PDF 不会误当作 Markdown 编辑行；PDF 使用原生页码定位。
	setCursor.mock.resetCalls();
	const beforeOpen = openFile.mock.callCount();
	await openKnowledgeOriginal(app, 'docs/表.xlsx', { path: 'docs/表.xlsx', sheet: '销售', rowStart: 12, rowEnd: 12 });
	assert.equal(openFile.mock.callCount(), beforeOpen + 1);
	assert.equal((openFile.mock.calls.at(-1)?.arguments[1] as { eState?: unknown } | undefined)?.eState, undefined);
	assert.equal(setCursor.mock.callCount(), 0);
	await openKnowledgeOriginal(app, 'docs/文档.docx', { path: 'docs/文档.docx' });
	assert.equal(setCursor.mock.callCount(), 0);
	await openKnowledgeOriginal(app, 'docs/报告.pdf', { path: 'docs/报告.pdf', page: 5 });
	const pdfOptions = openFile.mock.calls.at(-1)?.arguments[1] as { eState?: { subpath?: string } } | undefined;
	assert.equal(pdfOptions?.eState?.subpath, '#page=5');
	assert.equal(setCursor.mock.callCount(), 0);
	const openLinkText = t.mock.fn<(linktext: string, sourcePath: string, newLeaf?: unknown, state?: unknown) => Promise<void>>(async () => {});
	const linkApp = {
		vault: (app as unknown as { vault: unknown }).vault,
		workspace: {
			getLeaf: (app as unknown as { workspace: { getLeaf: () => unknown } }).workspace.getLeaf,
			openLinkText,
		},
	} as unknown as App;
	await openKnowledgeOriginal(linkApp, 'docs/报告.pdf', { path: 'docs/报告.pdf', page: 5 });
	assert.equal(openLinkText.mock.callCount(), 1);
	assert.equal(openLinkText.mock.calls[0]?.arguments[0], 'docs/报告.pdf#page=5');

	// 多格式定位：Markdown 标题与行、TXT 行、PDF 页、Excel 工作表和行，DOCX 无标题时使用段落序号。
	assert.match(knowledgeLocatorText({ path: 'a.md', lineStart: 3, lineEnd: 4, charStart: 10, charEnd: 20, headingPath: ['第一章', '细节'] }, { kind: 'markdown' }), /^Lines 3–4 · Heading: 第一章 › 细节$/u);
	assert.match(knowledgeLocatorText({ path: 'a.txt', lineStart: 7, lineEnd: 7 }, { kind: 'text' }), /Lines 7–7/u);
	assert.match(knowledgeLocatorText({ path: 'a.pdf', page: 5 }, { kind: 'pdf' }), /Page 5/u);
	assert.match(knowledgeLocatorText({ path: 'a.pdf', page: 3, pageEnd: 5 }, { kind: 'pdf' }), /Pages 3–5/u);
	assert.match(knowledgeLocatorText({ path: 'a.xlsx', sheet: '销售', rowStart: 2, rowEnd: 3 }, { kind: 'xlsx' }), /Sheet 销售 rows 2–3/u);
	assert.match(knowledgeLocatorText({ path: 'a.xlsx', sheet: '销售' }, { kind: 'xlsx' }), /^Sheet 销售$/u);
	assert.match(knowledgeLocatorText({ path: 'a.docx' }, { kind: 'docx', blockIndexes: [2, 3] }), /Paragraphs 3–4/u);
	assert.equal(knowledgeLocatorText(undefined), '');

	// 卡片展开的读取范围与工作区、普通对话引用和受保护目录取交集。
	const access = knowledgeUiAccess(app, { conversationKind: undefined, refs: [], workspace: undefined });
	assert.equal(access.canRead?.('docs/a.md'), true);
	assert.equal(access.canRead?.('docs/a.txt'), true);
	assert.equal(access.canRead?.('docs/a.pdf'), true);
	assert.equal(access.canRead?.('docs/a.docx'), true);
	assert.equal(access.canRead?.('docs/a.xlsx'), true);
	assert.equal(access.canRead?.('.scribe-ai/private.md'), false);
	assert.equal(access.canRead?.('fixture-config/app.json'), false);
	assert.equal(access.canRead?.('fixture-config/app.md'), false);
	assert.equal(access.canRead?.('../outside.md'), false);
	assert.equal(access.canRead?.('docs/a.png'), false);
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [], workspace: { mode: 'directory', path: '/outside' } }).canRead?.('docs/a.md'), false);
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [], workspace: { mode: 'directory', path: '/vault/docs' } }).canRead?.('docs/a.md'), true);
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [], workspace: { mode: 'directory', path: '/vault/docs' } }).canRead?.('other/a.md'), false);
	assert.equal(knowledgeUiAccess(app, { conversationKind: 'dialog', refs: [] }).canRead?.('docs/a.md'), true);
	assert.equal(knowledgeUiAccess(app, { conversationKind: 'dialog', refs: [{ path: FILE }] }).canRead?.(FILE), true);
	assert.equal(knowledgeUiAccess(app, { conversationKind: 'dialog', refs: [{ path: FILE, lines: [1, 1] }] }).canRead?.(FILE), false);
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [{ path: 'docs', kind: 'folder' }] }).canRead?.('docs/a.md'), true);
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [{ path: FILE, lines: [1, 1] }] }).canRead?.(FILE), false);
	// 绝对路径、./ 前缀、重复/点段/反斜杠别名同样不能绕过本轮显式行限制。
	for (const alias of ['/vault/' + FILE, './' + FILE, 'docs//知识.docx', 'docs/./知识.docx', 'docs/子目录/../知识.docx', 'docs\\知识.docx']) {
		assert.equal(knowledgeUiAccess(app, { conversationKind: 'dialog', refs: [{ path: alias, lines: [1, 1] }] }).canRead?.(FILE), false, alias);
	}
	// 目录引用与同文件整篇引用都不能覆盖显式行限制。
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [{ path: FILE, lines: [1, 1] }, { path: 'docs', kind: 'folder' }] }).canRead?.(FILE), false);
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [{ path: FILE, lines: [1, 1] }, { path: FILE }] }).canRead?.(FILE), false);
	assert.equal(knowledgeUiAccess(app, { conversationKind: undefined, refs: [] }).canRead?.('../outside.md'), false);
});