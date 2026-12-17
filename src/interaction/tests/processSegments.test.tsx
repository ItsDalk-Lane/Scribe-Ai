import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import type { App } from 'obsidian';
import type { Message, RunState, RunStatus, SkillRegistry, ToolCall } from '../../types';
import { timelineRows, toggleTimelineExpansion } from '../chatTimeline';
import { emptyExecution, restoreExecution, updateExecution } from '../context';
import type { ChatExecution } from '../context';
import { dominantSegmentIcon, processTimelineSegments, summarizeProcessSegment } from '../processSegments';
import type { ChatRow } from '../subagentTimeline';

function readCall(id: string, path: string, intent?: string): ToolCall {
	return { id, name: 'Read', input: { file_path: path, ...(intent && { intent }) } };
}

function editCall(id: string, path: string, intent?: string): ToolCall {
	return { id, name: 'Edit', input: { file_path: path, ...(intent && { intent }) } };
}

function grepCall(id: string, pattern: string, intent?: string): ToolCall {
	return { id, name: 'Grep', input: { pattern, ...(intent && { intent }) } };
}

function bashCall(id: string, command: string, intent?: string): ToolCall {
	return { id, name: 'Bash', input: { command, ...(intent && { intent }) } };
}

void test('summarizeProcessSegment uses unified counts and dominantSegmentIcon picks the most frequent tool icon', () => {
	const reads: ChatRow[] = [
		{ kind: 'tool', id: 't1', call: readCall('1', '会议纪要.md', '核对会议日期属性') },
	];
	assert.equal(summarizeProcessSegment(reads), '读取 1 个文件');
	assert.equal(dominantSegmentIcon(reads), 'file-text');

	const searches: ChatRow[] = [
		{ kind: 'tool', id: 's1', call: grepCall('1', 'foo') },
		{ kind: 'tool', id: 's2', call: grepCall('2', 'bar') },
		{ kind: 'tool', id: 's3', call: grepCall('3', 'baz') },
		{ kind: 'tool', id: 's4', call: grepCall('4', 'qux') },
	];
	assert.equal(summarizeProcessSegment(searches), '搜索 4 次资料');
	assert.equal(dominantSegmentIcon(searches), 'search');

	const commands: ChatRow[] = [
		{ kind: 'tool', id: 'b1', call: bashCall('1', 'ls') },
		{ kind: 'tool', id: 'b2', call: bashCall('2', 'pwd') },
	];
	assert.equal(summarizeProcessSegment(commands), '运行 2 条命令');
	assert.equal(dominantSegmentIcon(commands), 'terminal');

	const multiCategories: ChatRow[] = [
		{ kind: 'thinking', id: 'th1', messageId: 'm1', content: '分析差异' },
		{ kind: 'tool-group', id: 'g1', members: [
			{ kind: 'tool', id: 't1', call: readCall('1', 'a.md') },
			{ kind: 'tool', id: 't2', call: readCall('2', 'b.md') },
		] },
		{ kind: 'tool', id: 't3', call: editCall('3', 'a.md') },
		{ kind: 'tool', id: 't4', call: grepCall('4', '待办') },
	];
	const summary = summarizeProcessSegment(multiCategories);
	assert.ok(Array.from(summary).length <= 20);
	assert.equal(summary, '读取 2 个文件、修改 1 个文件等');
	assert.equal(dominantSegmentIcon(multiCategories), 'file-text');

	const editsMore: ChatRow[] = [
		{ kind: 'tool', id: 'r1', call: readCall('1', 'a.md') },
		{ kind: 'tool', id: 'e1', call: editCall('2', 'a.md') },
		{ kind: 'tool', id: 'e2', call: editCall('3', 'b.md') },
	];
	assert.equal(summarizeProcessSegment(editsMore), '修改 2 个文件、读取 1 个文件');
	assert.equal(dominantSegmentIcon(editsMore), 'file-pen');

	const timedThinking: ChatRow[] = [
		{ kind: 'thinking', id: 'th2', messageId: 'm2', content: '分析依赖', durationMs: 3_000 },
	];
	assert.equal(summarizeProcessSegment(timedThinking), '思考了 3 秒');
	assert.equal(dominantSegmentIcon(timedThinking), 'brain');

	const plainThinking: ChatRow[] = [
		{ kind: 'thinking', id: 'th3', messageId: 'm3', content: '一步步推理中' },
	];
	assert.equal(summarizeProcessSegment(plainThinking), '思考过程');
});

void test('processTimelineSegments flattens tool groups inside sealed segments and keeps the active tail open', () => {
	const rows: ChatRow[] = [
		{ kind: 'thinking', id: 'th1', messageId: 'a1', content: '检查目录' },
		{ kind: 'tool-group', id: 'group:tool:a1:c1', members: [
			{ kind: 'tool', id: 'tool:a1:c1', call: readCall('c1', 'a.md') },
			{ kind: 'tool', id: 'tool:a1:c2', call: readCall('c2', 'b.md') },
		] },
		{ kind: 'text', id: 'a2:text:0', messageId: 'a2', content: '接下来我会修改配置。' },
		{ kind: 'thinking', id: 'th2', messageId: 'a2', content: '准备编辑' },
		{ kind: 'tool', id: 'tool:a2:c3', call: editCall('c3', 'a.md') },
	];

	// 运行中：第一段已被正文封口并折起，内部 tool-group 已扁平展开，末尾当前段保持展开。
	const liveEntries = processTimelineSegments(rows, { hasFinalReply: false, running: true });
	assert.equal(liveEntries.length, 4);
	assert.equal(liveEntries[0]?.kind, 'segment');
	if (liveEntries[0]?.kind === 'segment') {
		assert.equal(liveEntries[0].summary, '读取 2 个文件');
		assert.equal(liveEntries[0].icon, 'file-text');
		assert.deepEqual(liveEntries[0].rows.map(({ kind }) => kind), ['thinking', 'tool', 'tool']);
	}
	assert.equal(liveEntries[1]?.kind, 'text');
	assert.equal(liveEntries[2]?.kind, 'thinking');
	assert.equal(liveEntries[3]?.kind, 'tool');

	// 完成后有最终回复：末尾一段也被封口为内层折叠，使用对应最多工具的图标与统一计数标题。
	const doneEntries = processTimelineSegments(rows, { hasFinalReply: true, running: false });
	assert.equal(doneEntries.length, 3);
	assert.equal(doneEntries[2]?.kind, 'segment');
	if (doneEntries[2]?.kind === 'segment') {
		assert.equal(doneEntries[2].summary, '修改 1 个文件');
		assert.equal(doneEntries[2].icon, 'file-pen');
	}

	// 没有中间正文时，最后一次流式输出、完成和重开均保留同一段。
	const open = processTimelineSegments(rows.slice(0, 2), { hasFinalReply: false, running: true });
	assert.deepEqual(open.map(({ kind }) => kind), ['thinking', 'tool-group']);
	const noInline = processTimelineSegments(rows.slice(0, 2), { hasFinalReply: true, running: false });
	assert.deepEqual(noInline, [liveEntries[0]]);
});

void test('按需和直接调用按实际工具统计，图标按工具名而非共用图标计票', () => {
	const calls = ['Glob', 'Grep', 'web_search', 'BrowserExtract', 'call_tool'].map((name, i) => ({
		id: String(i), name, input: name === 'call_tool' ? { name: 'BrowserExtract', arguments: { batch: {} } } : {},
	}));
	const items = calls.map(call => ({ kind: 'tool' as const, id: call.id, call }));
	const rows = timelineRows(items);
	assert.equal(rows.length, 2);
	assert.equal(calls.at(-1)?.name, 'call_tool');
	assert.equal(dominantSegmentIcon(rows), 'file-down');
	assert.equal(summarizeProcessSegment(rows), '搜索 3 次资料、提取网页 2 次');
	for (const [name, label, icon] of [
		['run_code', '执行代码 1 次', 'code-xml'], ['BrowserRead', '读取网页 1 次', 'globe'],
		['BrowserAct', '操作浏览器 1 次', 'mouse-pointer-click'], ['BrowserExtract', '提取网页 1 次', 'file-down'],
		['BrowserMerge', '合并内容 1 次', 'merge'], ['search_tools', '查找工具 1 次', 'list-filter'],
		['mcp__external', '调用 MCP 1 次', 'plug'], ['constructor', '调用 1 次工具', 'wrench'],
	] as const) {
		for (const call of [{ id: '1', name, input: {} }, { id: '1', name: 'call_tool', input: { name, arguments: {} } }]) {
			const member = [{ kind: 'tool' as const, id: 'row', call }];
			assert.equal(dominantSegmentIcon(member), icon);
			assert.equal(summarizeProcessSegment(member), label);
		}
	}
});

void test('ChatTurn renders dominant icons, flattened tool rows without nested groups, and two-level folding', async (t) => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:process-segments-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:process-segments-host'
			? { source: `exports.getLanguage = () => 'zh';
				exports.setIcon = (el, name) => { el.setAttribute('data-icon', name); };
				exports.setTooltip = (el, text) => el.setAttribute('aria-label', text);
				exports.Component = class { load() {} unload() {} registerDomEvent() {} };
				window.HTMLElement.prototype.createDiv = function({ cls }) {
					const el = this.appendChild(this.ownerDocument.createElement('div'));
					el.className = cls;
					return el;
				};
				exports.MarkdownRenderer = { render(_app, text, el) { el.textContent = text; } };`, format: 'commonjs', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ChatTurn } = await import('../components/ChatTurn');
	const app = {
		workspace: { getActiveFile: () => null },
		vault: { adapter: { getBasePath: () => '/vault' }, getFileByPath: () => null },
	} as unknown as App;

	const r1 = readCall('r1', 'notes/a.md', '查阅笔记 A');
	const r2 = readCall('r2', 'notes/b.md', '查阅笔记 B');
	const r3 = readCall('r3', 'notes/c.md', '查阅笔记 C');
	const e1 = editCall('e1', 'notes/b.md', '修改笔记 B');

	function runState(messages: Message[], status: RunStatus): RunState {
		return { taskId: 'task-fold', turn: 2, status, messages, pendingCalls: [], createdAt: 1_000, finishedAt: status === 'done' ? 130_000 : undefined };
	}

	function Harness({ execution, childChat = false }: { execution: ChatExecution; childChat?: boolean }) {
		const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
		return <ChatTurn app={app} skills={{} as SkillRegistry} execution={execution} childChat={childChat}
			expanded={expanded} toggleExpanded={(id) => setExpanded((previous) => toggleTimelineExpansion(previous, id))} />;
	}

	// 1. 运行中：连续 3 个 Read 被阶段性正文封口，折起为“读取 3 个文件”并使用 file-text 图标；展开后无多余 tool-group 折叠行。
	let liveExec = updateExecution(emptyExecution, {
		type: 'state',
		state: runState([
			{ role: 'user', content: '整理笔记' },
			{ role: 'assistant', id: 'a1', content: '', toolCalls: [r1, r2, r3], thinkingBlocks: [{ type: 'thinking', thinking: '先查看三篇', contentIndex: 0 }] },
			{ role: 'tool', toolCallId: 'r1', toolName: 'Read', content: 'A 内容', isError: false },
			{ role: 'tool', toolCallId: 'r2', toolName: 'Read', content: 'B 内容', isError: false },
			{ role: 'tool', toolCallId: 'r3', toolName: 'Read', content: 'C 内容', isError: false },
			{ role: 'assistant', id: 'a2', content: '接下来我准备修改笔记 B。', progressUpdate: true, toolCalls: [e1] },
		], 'running'),
	});
	liveExec = updateExecution(liveExec, { type: 'tool-start', call: e1 });

	const liveView = renderInDom(t, <Harness execution={liveExec} />);
	const liveSegments = liveView.container.querySelectorAll('.scribe-process-segment');
	assert.equal(liveSegments.length, 1);
	const firstSegment = liveSegments[0]!;
	const firstToggle = firstSegment.querySelector<HTMLButtonElement>('.scribe-activity-toggle');
	assert.ok(firstToggle);
	assert.equal(firstToggle.getAttribute('aria-expanded'), 'false');
	assert.equal(firstSegment.querySelector('.scribe-activity-label')?.textContent, '读取 3 个文件');
	assert.equal(firstSegment.querySelector('.scribe-activity-heading > .scribe-ui-icon')?.getAttribute('data-icon'), 'file-text');
	assert.ok(liveView.container.textContent?.includes('接下来我准备修改笔记 B。'));
	// 当前正在执行的 e1 不在内层折叠中，直接暴露在时间线里。
	const liveToolsOutsideSegment = Array.from(liveView.container.querySelectorAll('.scribe-tool-card'))
		.filter((el) => !el.closest('.scribe-process-segment'));
	assert.equal(liveToolsOutsideSegment.length, 1);

	// 点击内层折叠条后，直接看到 3 条独立工具卡片，不存在嵌套的 tool-group 折叠头（非 plain）。
	dispatchInDom(() => fireEvent.click(firstToggle));
	assert.equal(firstToggle.getAttribute('aria-expanded'), 'true');
	assert.equal(firstSegment.querySelectorAll('.scribe-tool-card').length, 3);
	const nestedGroupHeadings = Array.from(firstSegment.querySelectorAll('.scribe-tool-group:not([data-plain="true"])'));
	assert.equal(nestedGroupHeadings.length, 0);

	// 2. 任务完成并重开恢复：最外层过程折叠默认收起；点开后两段内层操作使用各自最多工具的图标与统计标题。
	const finishedMessages: Message[] = [
		{ role: 'user', content: '整理笔记' },
		{ role: 'assistant', id: 'a1', content: '', toolCalls: [r1, r2, r3], thinkingBlocks: [{ type: 'thinking', thinking: '先查看三篇', contentIndex: 0 }] },
		{ role: 'tool', toolCallId: 'r1', toolName: 'Read', content: 'A 内容', isError: false },
		{ role: 'tool', toolCallId: 'r2', toolName: 'Read', content: 'B 内容', isError: false },
		{ role: 'tool', toolCallId: 'r3', toolName: 'Read', content: 'C 内容', isError: false },
		{ role: 'assistant', id: 'a2', content: '接下来我准备修改笔记 B。', progressUpdate: true, toolCalls: [e1] },
		{ role: 'tool', toolCallId: 'e1', toolName: 'Edit', content: '已更新 B', isError: false },
		{ role: 'assistant', id: 'a3', content: '已完成全部整理。' },
	];
	const restored = restoreExecution({
		request: { conversationId: 'c', instruction: '整理笔记', refs: [] },
		model: { providerId: 'p', model: 'm' },
		state: runState(finishedMessages, 'done'),
	});

	for (const childChat of [false, true]) {
		const doneView = renderInDom(t, <Harness execution={restored} childChat={childChat} />);
		const outerToggle = doneView.container.querySelector<HTMLButtonElement>('.scribe-process-summary');
		assert.ok(outerToggle);
		assert.equal(outerToggle.getAttribute('aria-expanded'), 'false');
		assert.ok(doneView.container.textContent?.includes('已完成全部整理。'));
		assert.equal(doneView.container.querySelectorAll('.scribe-process-segment').length, 0);

		dispatchInDom(() => fireEvent.click(outerToggle));
		assert.equal(outerToggle.getAttribute('aria-expanded'), 'true');
		const innerSegments = Array.from(doneView.container.querySelectorAll('.scribe-process-segment'));
		assert.equal(innerSegments.length, 2);
		assert.equal(innerSegments[0]!.querySelector('.scribe-activity-label')?.textContent, '读取 3 个文件');
		assert.equal(innerSegments[0]!.querySelector('.scribe-activity-heading > .scribe-ui-icon')?.getAttribute('data-icon'), 'file-text');
		assert.equal(innerSegments[1]!.querySelector('.scribe-activity-label')?.textContent, '修改 1 个文件');
		assert.equal(innerSegments[1]!.querySelector('.scribe-activity-heading > .scribe-ui-icon')?.getAttribute('data-icon'), 'file-pen');
		for (const segment of innerSegments) {
			assert.equal(segment.querySelector('.scribe-activity-toggle')?.getAttribute('aria-expanded'), 'false');
		}
		assert.ok(doneView.container.textContent?.includes('接下来我准备修改笔记 B。'));
	}

	// 真实问题的最小回放。只有最后一段正文，且同一浏览器工具混用直接与按需入口。
	const tools = [
		{ id: 'p1', name: 'BrowserExtract', input: {} },
		{ id: 'p2', name: 'call_tool', input: { name: 'BrowserExtract', arguments: {} } },
		{ id: 'p3', name: 'run_code', input: {} },
	];
	const messages: Message[] = [
		{ role: 'user', content: '对比两个网页' },
		{ role: 'assistant', id: 'lookup', content: '', toolCalls: tools },
		...tools.map(call => ({ role: 'tool' as const, toolCallId: call.id, toolName: call.name, content: 'ok' })),
	];
	const started = updateExecution(emptyExecution, { type: 'state', state: runState(messages, 'running') });
	const streaming = updateExecution(started, { type: 'text-delta', messageId: 'final', contentIndex: 0, text: '核对完毕。' });
	const state = runState([...messages, { role: 'assistant', id: 'final', content: '核对完毕。' }], 'done');
	const finished = updateExecution(streaming, { type: 'state', state });
	const reopened = restoreExecution({ request: { conversationId: 'c', instruction: '对比两个网页', refs: [] },
		model: { providerId: 'p', model: 'm' }, state });
	for (const execution of [streaming, finished, reopened]) {
		const { container } = renderInDom(t, <Harness execution={execution} />);
		const outer = container.querySelector<HTMLButtonElement>('.scribe-process-summary');
		if (execution !== streaming) {
			assert.ok(outer);
			assert.equal(outer.getAttribute('aria-expanded'), 'false');
			dispatchInDom(() => fireEvent.click(outer));
		}
		const segment = container.querySelector('.scribe-process-segment')!;
		assert.equal(segment.querySelector('.scribe-activity-label')?.textContent, '提取网页 2 次、执行代码 1 次');
		assert.equal(segment.querySelector('.scribe-activity-heading > .scribe-ui-icon')?.getAttribute('data-icon'), 'file-down');
		dispatchInDom(() => fireEvent.click(segment.querySelector('.scribe-activity-toggle')!));
		assert.equal(segment.querySelectorAll('.scribe-tool-group:not([data-plain])').length, 0);
		assert.deepEqual(Array.from(segment.querySelectorAll('.scribe-tool-card .scribe-activity-label'), el => el.textContent),
			['BrowserExtract', 'BrowserExtract', 'run_code']);
		assert.equal(container.textContent?.split('核对完毕。').length, 2);
	}
});
