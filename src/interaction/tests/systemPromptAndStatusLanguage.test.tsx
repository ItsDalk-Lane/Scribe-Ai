import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { App } from 'obsidian';
import { buildSystemPrompt, activeMode, userLanguageRule } from '../../orchestration/context/systemPrompt';
import { buildWorkspaceSystemPrompt } from '../../orchestration/context/workspacePrompt';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { annotationRequest } from '../../orchestration/annotations/generate';
import {
	fallbackToolIntent,
	normalizeModelIntent,
	splitResponseIntent,
	statusPhaseIntent,
	thinkingHeadingIntent,
} from '../../runtime/responseIntent';
import { workingIntent } from '../workingIntent';
import type { Message, RunContext, ToolRegistry } from '../../types';

const han = /\p{Script=Han}/u;

const emptyRegistry: ToolRegistry = {
	all: () => [],
	find: () => undefined,
};

function stubContext(overrides: Partial<RunContext> = {}): RunContext {
	const controller = new AbortController();
	const now = Date.now();
	return {
		task: {
			id: 'task-lang-test',
			status: 'running',
			createdAt: now,
			updatedAt: now,
			request: {
				conversationId: 'conv-lang-test',
				instruction: '请帮我检查 README.md 的更新。',
				refs: [],
			},
		},
		model: { providerId: 'openai', model: 'gpt-4o' },
		cwd: '/tmp/scribe-test-vault',
		vaultRoot: '/tmp/scribe-test-vault',
		signal: controller.signal,
		observer: {},
		readFiles: new Map(),
		readDelivery: { remember() {}, latest() { return undefined; } } as unknown as RunContext['readDelivery'],
		permissions: {
			executionMode: 'ask',
			canRead: () => true,
			canWrite: () => true,
			canCallTool: () => true,
			canSendOutbound: () => true,
		},
		...overrides,
	};
}

void test('all user-facing system prompts are English, include the user-language rule, and dynamically name the UI status language', () => {
	const modes = ['chat', 'dialog', 'child'] as const;
	const cases = [
		{ ui: 'en' as const, name: 'English' },
		{ ui: 'zh-CN' as const, name: 'Simplified Chinese' },
		{ ui: 'zh-TW' as const, name: 'Traditional Chinese' },
	];
	for (const { ui, name } of cases) {
		for (const kind of modes) {
			const prompt = buildSystemPrompt(kind, ui);
			assert.equal(han.test(prompt), false, `${kind} (${ui}) must not contain Chinese characters`);
			assert.ok(prompt.includes(userLanguageRule), `${kind} (${ui}) must include exact user language rule`);
			assert.ok(prompt.includes(name), `${kind} (${ui}) must name status target language ${name}`);
			assert.match(prompt, /<scribe-intent>/u);
			if (kind !== 'dialog') {
				assert.match(prompt, /<!\[CDATA\[[\s\S]*<scribe-intent>[\s\S]*\]\]>/u);
			}
			if (kind === 'child') {
				assert.match(prompt, /inherit the original user[’']s language intent/u);
			}
		}
		const workspace = buildWorkspaceSystemPrompt(ui);
		assert.equal(han.test(workspace), false, `workspace (${ui}) must not contain Chinese characters`);
		assert.ok(workspace.includes(userLanguageRule), `workspace (${ui}) must include exact user language rule`);
		assert.ok(workspace.includes(name), `workspace (${ui}) must name status target language ${name}`);
		assert.match(workspace, /<scribe-intent>/u);
	}
	for (const text of [
		activeMode('review', 'ask'),
		activeMode('plan', 'ask', false, undefined, { plan: false, goalReport: false }),
		activeMode(undefined, 'full-access', false, true, { plan: true, goalReport: true }),
		activeMode(undefined, 'auto-review', true),
		annotationRequest('comment', 'Check tone', 'selected', 'note').system,
		annotationRequest('remark', 'Add context', 'selected', 'note').system,
	]) {
		assert.equal(han.test(text), false, `auxiliary/mode prompt must be English: ${text.slice(0, 80)}`);
	}
});

void test('contextBuilder isolates per-run uiLanguage across concurrent sessions and switches cleanly across turns', async () => {
	const builder = createContextBuilder(emptyRegistry);
	const enCtx = stubContext({ uiLanguage: 'en' });
	const zhCnCtx = stubContext({ uiLanguage: 'zh-CN' });
	const zhTwCtx = stubContext({ uiLanguage: 'zh-TW' });
	const msg: Message = { role: 'user', content: '请总结这份文件' };
	const [enReq, zhCnReq, zhTwReq] = await Promise.all([
		builder.build(enCtx, [msg], 32_000),
		builder.build(zhCnCtx, [{ role: 'user', content: 'Summarize this document.' }], 32_000),
		builder.build(zhTwCtx, [msg], 32_000),
	]);
	assert.match(enReq.system ?? '', /in English \(the current UI language\)/u);
	assert.match(zhCnReq.system ?? '', /in Simplified Chinese \(the current UI language\)/u);
	assert.match(zhTwReq.system ?? '', /in Traditional Chinese \(the current UI language\)/u);
	assert.equal(han.test(enReq.system ?? ''), false);
	assert.equal(han.test(zhCnReq.system ?? ''), false);
	assert.equal(han.test(zhTwReq.system ?? ''), false);
	// User prompt remains verbatim in Chinese despite English system prompt.
	assert.equal(enReq.messages.some((m) => m.content.includes('请总结这份文件')), true);
	assert.ok(zhCnReq.messages.some(m => m.content.includes('Summarize this document.')));

	// Directory workspace and dialog also carry dynamic UI status language without CJK instructions.
	const wsCtx = stubContext({
		uiLanguage: 'zh-TW',
		task: {
			id: 'ws-task',
			status: 'running',
			createdAt: Date.now(),
			updatedAt: Date.now(),
			request: { conversationId: 'conv-ws', instruction: 'Inspect src/index.ts', refs: [], workspace: { mode: 'directory', path: '/tmp/ws' } },
		},
	});
	const dialogCtx = stubContext({
		uiLanguage: 'zh-CN',
		task: {
			id: 'dlg-task',
			status: 'running',
			createdAt: Date.now(),
			updatedAt: Date.now(),
			request: { conversationId: 'conv-dlg', conversationKind: 'dialog', instruction: 'Explain CRDTs', refs: [] },
		},
	});
	const wsReq = await builder.build(wsCtx, [{ role: 'user', content: 'Inspect src/index.ts' }], 32_000);
	const dlgReq = await builder.build(dialogCtx, [{ role: 'user', content: 'Explain CRDTs' }], 32_000);
	const childCtx = stubContext({
		uiLanguage: 'zh-TW',
		subagentId: 'sub-iso-1',
		task: {
			id: 'child-task',
			status: 'running',
			createdAt: Date.now(),
			updatedAt: Date.now(),
			request: { conversationId: 'conv-child', instruction: '核对笔记要点', refs: [] },
		},
	});
	const childReq = await builder.build(childCtx, [{ role: 'user', content: '核对笔记要点' }], 32_000);
	assert.match(wsReq.system ?? '', /in Traditional Chinese \(the current UI language\)/u);
	assert.equal(han.test(wsReq.system ?? ''), false);
	assert.match(dlgReq.system ?? '', /in Simplified Chinese \(the current UI language\)/u);
	assert.equal(han.test(dlgReq.system ?? ''), false);
	assert.match(childReq.system ?? '', /in Traditional Chinese \(the current UI language\)/u);
	assert.equal(han.test(childReq.system ?? ''), false);
});

void test('normalizeModelIntent, fallbackToolIntent, and splitResponseIntent enforce UI language while preserving paths/URLs/code', () => {
	// English UI
	assert.equal(normalizeModelIntent('Reading notes/日记.md', 'en'), 'Reading notes/日记.md');
	assert.equal(normalizeModelIntent('Checking [[本周计划.md]]', 'en'), 'Checking [[本周计划.md]]');
	assert.equal(normalizeModelIntent('Fetching https://example.com/文档', 'en'), 'Fetching https://example.com/文档');
	assert.equal(normalizeModelIntent('Running `npm test`', 'en'), 'Running `npm test`');
	assert.equal(normalizeModelIntent('正在读取 notes/日记.md', 'en'), undefined);
	assert.equal(normalizeModelIntent('核对本周日记', 'en'), undefined);
	assert.equal(normalizeModelIntent('Проверяю API', 'en'), undefined);
	assert.equal(normalizeModelIntent('Reading notes/テスト.md', 'en'), 'Reading notes/テスト.md');
	assert.equal(normalizeModelIntent('資料を確認する', 'zh-TW'), undefined);

	// Simplified Chinese UI
	assert.equal(normalizeModelIntent('正在核对 src/app.ts', 'zh-CN'), '正在核对 src/app.ts');
	assert.equal(normalizeModelIntent('读取 notes/繁體檔案.md', 'zh-CN'), '读取 notes/繁體檔案.md');
	assert.equal(normalizeModelIntent('Reading src/app.ts', 'zh-CN'), undefined);
	assert.equal(normalizeModelIntent('正在讀取 src/app.ts', 'zh-CN'), undefined);

	// Traditional Chinese UI
	assert.equal(normalizeModelIntent('正在核對 notes/项目计划.md', 'zh-TW'), '正在核對 notes/项目计划.md');
	assert.equal(normalizeModelIntent('讀取 README.md', 'zh-TW'), '讀取 README.md');
	assert.equal(normalizeModelIntent('正在核对 notes/项目计划.md', 'zh-TW'), undefined);
	assert.equal(normalizeModelIntent('Reading README.md', 'zh-TW'), undefined);

	// Malformed / oversized / multiline / tag-bearing
	assert.equal(normalizeModelIntent('Line 1\nLine 2', 'en'), undefined);
	assert.equal(normalizeModelIntent('Check <script>', 'en'), undefined);
	assert.equal(normalizeModelIntent('A'.repeat(49), 'en'), undefined);

	// Fallback preserves target path/command verbatim in each UI language
	assert.equal(fallbackToolIntent({ name: 'Read', input: { file_path: 'notes/周报.md' } }, 'en'), 'Reading notes/周报.md');
	assert.equal(fallbackToolIntent({ name: 'Read', input: { file_path: 'notes/report.md' } }, 'zh-CN'), '正在读取 notes/report.md');
	assert.equal(fallbackToolIntent({ name: 'Read', input: { file_path: 'notes/report.md' } }, 'zh-TW'), '正在讀取 notes/report.md');
	assert.equal(fallbackToolIntent({ name: 'Bash', input: { command: 'npm test' } }, 'en'), 'Running command: npm test');
	assert.equal(fallbackToolIntent({ name: 'Bash', input: { command: 'npm test' } }, 'zh-TW'), '正在執行指令：npm test');

	// Runtime status phases localize cleanly across all 3 UI languages
	assert.equal(statusPhaseIntent('pdf-parse', 'en'), 'Parsing PDF');
	assert.equal(statusPhaseIntent('pdf-parse', 'zh-CN'), '正在解析 PDF');
	assert.equal(statusPhaseIntent('pdf-parse', 'zh-TW'), '正在解析 PDF');
	assert.equal(statusPhaseIntent('file-upload-parse', 'en'), 'Uploading and parsing file');
	assert.equal(statusPhaseIntent('file-upload-parse', 'zh-TW'), '正在上傳並解析檔案');

	// Streaming split chunks: wrong-language <scribe-intent> is stripped cleanly without leaking tags into body
	const chunks = ['<scribe-', 'intent>核对本周日记</scribe-', 'intent>\nHere is your summary in English.'];
	assert.equal(splitResponseIntent(chunks[0]!, false, false, 'en'), undefined);
	assert.equal(splitResponseIntent(chunks[0]! + chunks[1]!, false, false, 'en'), undefined);
	const parsedWrongLang = splitResponseIntent(chunks.join(''), true, false, 'en');
	assert.equal(parsedWrongLang?.intent, undefined);
	assert.equal(parsedWrongLang?.content, 'Here is your summary in English.');

	const parsedRightLang = splitResponseIntent('<scribe-intent>Reviewing notes/日记.md</scribe-intent>\n这是中文正文回复。', true, false, 'en');
	assert.equal(parsedRightLang?.intent, 'Reviewing notes/日记.md');
	assert.equal(parsedRightLang?.content, '这是中文正文回复。');

	// Thinking heading respects UI language
	assert.equal(thinkingHeadingIntent('**Checking config.json**\nDetails', true, 'en'), 'Checking config.json');
	assert.equal(thinkingHeadingIntent('**检查配置**\nDetails', true, 'en'), undefined);
	assert.equal(thinkingHeadingIntent('**檢查設定**\nDetails', true, 'zh-TW'), '檢查設定');

	// workingIntent falls back when stored/model intent mismatches UI language
	const mixedMessages: Message[] = [{
		role: 'assistant',
		content: '',
		toolCalls: [{ id: 'c1', name: 'Read', input: { file_path: 'notes/周报.md', intent: '正在读取周报' } }],
	}];
	assert.equal(workingIntent(mixedMessages, 'c1', 'zh-CN'), '正在读取周报');
	assert.equal(workingIntent(mixedMessages, 'c1', 'en'), 'Reading notes/周报.md');
	assert.equal(workingIntent(mixedMessages, 'c1', 'zh-TW'), '正在讀取 notes/周报.md');
});

void test('status, announcements, approvals and tool rows follow the UI language while preserving source data', async (t) => {
	const priorLanguage = process.env.SCRIBE_TEST_UI_LANGUAGE;
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:working-row-i18n-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:working-row-i18n-host'
			? { source: 'exports.getLanguage = () => process.env.SCRIBE_TEST_UI_LANGUAGE || "en";', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => {
		mock.deregister();
		if (priorLanguage === undefined) delete process.env.SCRIBE_TEST_UI_LANGUAGE;
		else process.env.SCRIBE_TEST_UI_LANGUAGE = priorLanguage;
	});
	const setLang = (lang: string) => {
		process.env.SCRIBE_TEST_UI_LANGUAGE = lang;
	};
	const { default: WorkingRow } = await import('../components/WorkingRow');

	const baseState = {
		taskId: 'run-1',
		turn: 1,
		status: 'running' as const,
		messages: [{
			role: 'assistant' as const,
			content: '',
			toolCalls: [{ id: 't1', name: 'Read', input: { file_path: 'notes/周报.md', intent: '正在读取周报' } }],
		}],
		pendingCalls: [{ id: 't1', name: 'Read', input: { file_path: 'notes/周报.md', intent: '正在读取周报' } }],
	};

	// English UI with stale Simplified Chinese tool intent -> English fallback preserving filename
	setLang('en');
	const enTool = renderToStaticMarkup(<WorkingRow state={baseState} />);
	assert.match(enTool, /<span class="scribe-working-announcement">Reading notes\/周报\.md<\/span>/u);
	// English UI with stale Simplified Chinese modelIntent -> English default thinking status
	const enStaleModel = renderToStaticMarkup(<WorkingRow state={{ ...baseState, pendingCalls: [] }} modelIntent="核对本周日记" />);
	assert.match(enStaleModel, /<span class="scribe-working-announcement">Thinking…<\/span>/u);
	// English UI with valid English modelIntent -> preserved
	const enValidModel = renderToStaticMarkup(<WorkingRow state={{ ...baseState, pendingCalls: [] }} modelIntent="Reviewing notes/周报.md" />);
	assert.match(enValidModel, /<span class="scribe-working-announcement">Reviewing notes\/周报\.md<\/span>/u);

	// Switch to zh-CN UI -> accepts Simplified Chinese tool intent and model intent
	setLang('zh-CN');
	const zhCnTool = renderToStaticMarkup(<WorkingRow state={baseState} />);
	assert.match(zhCnTool, /<span class="scribe-working-announcement">正在读取周报<\/span>/u);
	const zhCnStaleEn = renderToStaticMarkup(<WorkingRow state={{ ...baseState, pendingCalls: [] }} modelIntent="Reviewing report" />);
	assert.match(zhCnStaleEn, /<span class="scribe-working-announcement">正在思考…<\/span>/u);

	// Switch to zh-TW UI -> rejects Simplified Chinese tool/model intent and falls back to Traditional Chinese
	setLang('zh-TW');
	const zhTwTool = renderToStaticMarkup(<WorkingRow state={baseState} />);
	assert.match(zhTwTool, /<span class="scribe-working-announcement">正在讀取 notes\/周报\.md<\/span>/u);
	const zhTwValidModel = renderToStaticMarkup(<WorkingRow state={{ ...baseState, pendingCalls: [] }} modelIntent="正在核對本週日記" />);
	assert.match(zhTwValidModel, /<span class="scribe-working-announcement">正在核對本週日記<\/span>/u);

	const { approvalLabel, toolResultText, isApprovalDenial } = await import('../toolLanguage');
	const { uiLanguage } = await import('../uiLanguage');
	setLang('zh_Hant_HK');
	assert.equal(uiLanguage(), 'zh-TW');
	assert.equal(approvalLabel('Approve web search'), '核准網頁搜尋');
	assert.equal(approvalLabel('The search query will be sent to https://example.test.'), '搜尋詞會傳給 https://example.test。');
	const text = 'Created 这不是回执.md.\n\n\t$&\n用户未批准本次操作。';
	const saved = { callId: 'c', isError: false, content: 'Created 外部.md.\nThe user edited the draft during approval. Continue with the text actually saved:\n\n' + text };
	assert.equal(toolResultText('Write', saved, uiLanguage()), '已建立 外部.md。\n使用者在核准時修改了草稿。以下為實際儲存的正文。\n\n' + text);
	assert.equal(toolResultText('Bash', saved, uiLanguage()), saved.content);
	const { default: ApprovalView } = await import('../components/ApprovalView');
	const { ToolActivityRow } = await import('../components/ToolActivityRow');
	const approval = () => renderToStaticMarkup(<ApprovalView executionMode="ask" approval={{
		kind: 'web-search', title: 'Approve web search', target: 'https://example.test',
		after: 'Create file 「原始查询」', reason: 'The search query will be sent to https://example.test.', decide() {},
	}} />);
	const row = () => renderToStaticMarkup(<ToolActivityRow app={{} as App} workspaceRoot="/fixture"
		call={{ id: 'c', name: 'Write', input: { file_path: '外部.md' } }} result={saved}
		status="done" statusLabel="" expanded onToggle={() => {}} />);
	assert.match(approval(), /核准網頁搜尋/u);
	assert.match(approval(), /搜尋詞會傳給 https:\/\/example\.test。/u);
	assert.match(approval(), /Create file 「原始查询」/u);
	assert.match(row(), /已建立 外部\.md。/u);
	assert.match(row(), /Created 这不是回执\.md\./u);
	const denied = { callId: 'd', isError: true, content: "The user did not approve this operation.\nUser's follow-up instruction: " + text };
	assert.equal(isApprovalDenial('mcp__custom__raw', denied), false);
	assert.equal(isApprovalDenial('Write', denied), true);
	assert.equal(toolResultText('mcp__custom__raw', denied, uiLanguage()), denied.content);
	setLang('zh-Hans');
	assert.equal(uiLanguage(), 'zh-CN');
	assert.equal(approvalLabel('Create file'), '创建文件');
	assert.equal(approvalLabel('Search file contents outside workspace. Pattern: "项目 $&.*".'), '在工作区外搜索文件内容。匹配模式："项目 $&.*"。');
	assert.match(approval(), /批准网页搜索/u);
	assert.match(row(), /已创建 外部\.md。/u);
	const unknown = renderToStaticMarkup(<ToolActivityRow app={{} as App} workspaceRoot="/fixture"
		call={{ id: 'u', name: 'CreateConversation', input: {} }}
		result={{ callId: 'u', content: 'Check record', isError: true, execution: {
			progress: { kind: 'publication', id: 'new-chat', operation: 'create', status: 'unknown' },
		} }} status="done" statusLabel="" expanded onToggle={() => {}} />);
	assert.match(unknown, /结果待核对/u);
	assert.doesNotMatch(unknown, /部分更改已保存/u);
	assert.equal(toolResultText('Write', denied, uiLanguage()), '用户未批准本次操作。\n用户的下一步说明：' + text);
	setLang('fr');
	assert.equal(uiLanguage(), 'en');
	assert.equal(toolResultText('Write', saved, uiLanguage()), saved.content);
	assert.match(approval(), /Approve web search/u);
	assert.match(row(), /Created 外部\.md\./u);
	assert.equal(toolResultText('Write', { ...denied, content: '用户未批准本次操作。\n用户的下一步说明：' + text }, uiLanguage()), denied.content);
});
