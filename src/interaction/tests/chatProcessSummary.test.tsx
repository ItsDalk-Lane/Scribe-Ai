import { renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';
import { TOOL_NOT_APPROVED } from '../../types';
import type { Message, RunState, SkillRegistry, ToolCall, ToolResult } from '../../types';
import type { ChatExecution } from '../context';
import type { TimelineItem } from '../chatTimeline';

void test('process summary counts failed tool calls and changed files', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:process-summary-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:process-summary-host'
			? { source: `exports.getLanguage = () => 'en'; exports.setIcon = () => {};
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
	const call = (id: string, name: string, path: string): ToolCall => ({ id, name, input: { file_path: path } });
	const row = (call: ToolCall, result: ToolResult, flags: { skipped?: boolean; resolved?: boolean } = {}): TimelineItem => ({
		kind: 'tool', id: `tool:a1:${call.id}`, call, result, ...flags,
	});
	const ok = (callId: string): ToolResult => ({ callId, content: 'ok', isError: false });
	const calls = {
		edit1: call('edit1', 'Edit', 'Note.md'),
		edit2: call('edit2', 'Edit', 'Note.md'),
		ext1: call('ext1', 'Write', '/outside/report.txt'),
		del1: call('del1', 'DeleteFile', 'Old.md'),
		shell1: call('shell1', 'Bash', ''),
		read1: call('read1', 'Read', 'Missing.md'),
		writeFail: call('writeFail', 'Write', 'Fail.md'),
		skip1: call('skip1', 'Bash', ''),
		deny1: call('deny1', 'Write', 'Denied.md'),
		stop1: call('stop1', 'Bash', ''),
		resolved1: call('resolved1', 'Read', 'Retry.md'),
	};
	const items: TimelineItem[] = [
		row(calls.edit1, ok('edit1')),
		// 同一文件的第二次修改只算一个文件。
		row(calls.edit2, ok('edit2')),
		// 库外写入没有 noteChange，也计入。
		row(calls.ext1, ok('ext1')),
		row(calls.del1, ok('del1')),
		// 命令失败但已经改了文件：失败与改动都计入，Note.md 与编辑去重，库外改动按绝对路径计入。
		row(calls.shell1, { callId: 'shell1', content: 'exit 1', isError: true, shellStatus: 'failed', changedPaths: ['Note.md', 'gone/deleted.md', '/external/cmd.txt'] }),
		row(calls.read1, { callId: 'read1', content: 'File not found', isError: true }),
		row(calls.writeFail, { callId: 'writeFail', content: '写入失败', isError: true }),
		row(calls.skip1, { callId: 'skip1', content: 'skipped', isError: true }, { skipped: true }),
		row(calls.deny1, { callId: 'deny1', content: TOOL_NOT_APPROVED, isError: true }),
		row(calls.stop1, { callId: 'stop1', content: 'stopped', isError: true, shellStatus: 'stopped' }),
		row(calls.resolved1, { callId: 'resolved1', content: 'transient', isError: true }, { resolved: true }),
		{ kind: 'text', id: 'a2:text:0', messageId: 'a2', content: 'Done', final: true },
	];
	const messages: Message[] = [
		{ role: 'user', content: 'go' },
		{ role: 'assistant', id: 'a1', content: '', toolCalls: Object.values(calls) },
		...Object.values(calls).map(({ id, name }): Message => ({ role: 'tool', toolCallId: id, toolName: name,
			isError: ['shell1', 'read1', 'writeFail', 'skip1', 'deny1', 'stop1', 'resolved1'].includes(id), content: 'result' })),
		{ role: 'assistant', id: 'a2', content: 'Done' },
	];
	const state: RunState = { taskId: 'summary', turn: 1, status: 'done', messages, pendingCalls: [] };
	const execution: ChatExecution = { state, turn: 1, items };
	const rendered = renderInDom(t, <ChatTurn app={app} skills={{} as SkillRegistry} execution={execution}
		expanded={new Set()} toggleExpanded={() => {}}/>);
	// 真实失败计入；跳过、未批准、已停止、已解决不算。删除、库外写入、命令改动都算文件。
	const summary = rendered.container.querySelector('.scribe-process-summary');
	assert.ok(summary);
	assert.equal(summary.textContent, 'Steps 2 · Tool calls 11 · 3 failed · 5 files changed');

	const clean: ChatExecution = {
		state: { taskId: 'clean', turn: 1, status: 'done', pendingCalls: [], messages: [
			{ role: 'user', content: 'go' },
			{ role: 'assistant', id: 'b1', content: '', toolCalls: [call('read2', 'Read', 'Note.md')] },
			{ role: 'tool', toolCallId: 'read2', toolName: 'Read', isError: false, content: 'note body' },
			{ role: 'assistant', id: 'b2', content: 'Read it' },
		] },
		turn: 1,
		items: [
			row(call('read2', 'Read', 'Note.md'), ok('read2')),
			{ kind: 'text', id: 'b2:text:0', messageId: 'b2', content: 'Read it', final: true },
		],
	};
	const cleanSummary = renderInDom(t, <ChatTurn app={app} skills={{} as SkillRegistry} execution={clean}
		expanded={new Set()} toggleExpanded={() => {}}/>).container.querySelector('.scribe-process-summary');
	assert.ok(cleanSummary);
	// 没有失败和文件修改时不追加这两段。
	assert.equal(cleanSummary.textContent, 'Steps 2 · Tool calls 1');

	// 子助手线程的折叠条在用时后面追加同样的失败与文件数。
	const childCalls = [call('editK', 'Edit', 'Child.md'), call('readK', 'Read', 'Missing.md')];
	const child: ChatExecution = {
		state: { taskId: 'child', turn: 1, status: 'done', createdAt: 1_000, finishedAt: 6_000, pendingCalls: [], messages: [
			{ role: 'user', content: 'go' },
			{ role: 'assistant', id: 'c1', content: '', toolCalls: childCalls },
			{ role: 'tool', toolCallId: 'editK', toolName: 'Edit', isError: false, content: 'ok' },
			{ role: 'tool', toolCallId: 'readK', toolName: 'Read', isError: true, content: 'missing' },
			{ role: 'assistant', id: 'c2', content: 'Child done' },
		] },
		turn: 1,
		items: [
			row(childCalls[0]!, ok('editK')),
			row(childCalls[1]!, { callId: 'readK', content: 'missing', isError: true }),
			{ kind: 'text', id: 'c2:text:0', messageId: 'c2', content: 'Child done', final: true },
		],
	};
	const childSummary = renderInDom(t, <ChatTurn app={app} skills={{} as SkillRegistry} execution={child} childChat
		expanded={new Set()} toggleExpanded={() => {}}/>).container.querySelector('.scribe-process-summary');
	assert.ok(childSummary);
	assert.equal(childSummary.textContent, 'Worked for 5s · 1 failed · 1 files changed');
});