import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { useState } from 'react';
import type { App } from 'obsidian';
import type { FileChangeReceipt, RunState, SkillRegistry, ToolCall } from '../../types';
import { captureFileDiff, changesForMessages, diffCounts, diffRows, validFileDiff } from '../../fileDiff';
import { fileLocation, turnFileChanges } from '../turnFileChanges';
import { emptyExecution, restoreExecution, updateExecution, type ChatExecution } from '../context';

void test('差异保留原始行号与换行，两个片段之间不保存无关正文，大文件的小改动仍能展示', () => {
	const lines = Array.from({ length: 9_000 }, (_, i) => `const value${i} = '中文';\r\n`);
	const after = [...lines];
	after[5] = '改动\r\n';
	after[8736] = '另一次\n新增\n';
	const diff = captureFileDiff(lines.join(''), after.join(''));
	assert.ok(diff && validFileDiff(diff));
	assert.equal(diff.length, 2);
	assert.deepEqual(diffCounts(diff), { added: 3, removed: 2 });
	assert.equal(diffRows(diff[1]!)[2]?.oldLine, 8737);
	assert.equal(diffRows(diff[1]!)[4]?.newLine, 8738);
	assert.doesNotMatch(JSON.stringify(diff), /value500/u);
	assert.deepEqual(captureFileDiff('', ''), []);
	assert.equal(captureFileDiff('a\0b', ''), undefined);
	assert.equal(captureFileDiff('', '界'.repeat(25_000)), undefined);
	assert.equal(captureFileDiff('\n'.repeat(100_000), ''), undefined);
	assert.equal(validFileDiff([{ oldStart: 1, newStart: 1, lines: ['+a\nb'] }]), false);
});

void test('回看历史记录时，私密路径即使有旧快照或差异也只展示操作', () => {
	const content = '只应出现在旧存档中的私密正文';
	const changes = turnFileChanges([], resolve('project'), [
		{ path: '.env.local', operation: 'created', change: { path: '.env.local', after: content } },
		{ path: 'alias.txt', absolutePath: resolve('project', '.ssh', 'config'), operation: 'deleted', diff: captureFileDiff(content, '') },
	]);
	assert.equal(changes.files.length, 2);
	assert.deepEqual(changes.totals, { added: 0, removed: 0, unknown: 2 });
	assert.equal(JSON.stringify(changes.files).includes(content), false);
});

void test('同名文件按路径分组，批量与命令操作按真实回执统计，部分失败和原文未变不重复计算', () => {
	const batch = { id: 'batch', name: 'BatchFiles', input: {} };
	const command = { id: 'cmd', name: 'Bash', input: {} };
	const receipts: FileChangeReceipt[] = [
		{ path: 'a/t.ts', operation: 'created', callId: 'batch/1', diff: captureFileDiff('', 'a\n') },
		{ path: 'b/t.ts', operation: 'created', callId: 'batch/2', diff: captureFileDiff('', 'b\n') },
		{ path: resolve('project', 'a/t.ts'), operation: 'deleted', callId: 'cmd', diff: captureFileDiff('a\n', '') },
		{ path: 'report.bin', operation: 'modified', callId: 'cmd' },
	];
	const changes = turnFileChanges([
		{ kind: 'tool', id: 'b', call: batch, result: { callId: 'batch', isError: true, content: 'stopped' } },
		{ kind: 'tool', id: 'c', call: command, result: { callId: 'cmd', isError: true, content: 'exit 1', changedPaths: ['a/t.ts', 'report.bin'] } },
		{ kind: 'tool', id: 'd', call: { id: 'd', name: 'Write', input: { file_path: 'same.md' } },
			result: { callId: 'd', isError: false, content: 'The user kept the original text of same.md. Continue with this confirmed text:\n\nold' } },
		{ kind: 'tool', id: 'e', call: { id: 'e', name: 'RestoreFile', input: { file_path: 'old.txt' } },
			result: { callId: 'e', isError: false, content: 'old.txt matches this backup. File unchanged.' } },
	], resolve('project'), receipts);
	assert.equal(changes.files.length, 3);
	assert.deepEqual(changes.files.map(file => file.location.directory), ['a/', 'b/', '']);
	assert.deepEqual(changes.files[0]?.operations.map(op => op.action), ['created', 'deleted']);
	assert.deepEqual(changes.files[0]?.operations.map(op => op.toolLabel), ['BatchFiles', 'Bash']);
	assert.deepEqual(changes.totals, { added: 2, removed: 1, unknown: 1 });
	assert.equal(changes.byRow.get('b')?.length, 2);
	assert.equal(changes.byRow.get('c')?.length, 2);
});

void test('文件卡片保留工具原名和自定义标题，覆盖写入也沿用写入工具名', () => {
	const calls = [
		{ id: 'a', name: 'Write', input: {} },
		{ id: 'b', name: 'NotebookEdit', label: '编辑单元格', input: {} },
		{ id: 'c', name: 'call_tool', input: { name: 'RestoreFile', arguments: {} } },
	];
	const changes = turnFileChanges(calls.map(call => ({ kind: 'tool', id: call.id, call })), '/vault', [
		...calls.map(call => ({ callId: call.id, operation: 'modified' as const, path: 'file.ipynb' })),
		{ operation: 'deleted', path: 'file.ipynb', tool: 'DeleteFile' },
	]);
	assert.deepEqual(changes.files[0]?.operations.map(op => op.toolLabel), ['Write', '编辑单元格', 'RestoreFile', 'DeleteFile']);
});

void test('文件名独立接收路径提示，执行中只展示操作，结束和重开后汇总能逐层展开', async t => {
	const hooks = registerHooks({
		resolve: (id, ctx, next) => id === 'obsidian' ? { url: 'test:file-activity', format: 'commonjs', shortCircuit: true } : next(id, ctx),
		load: (url, ctx, next) => url === 'test:file-activity' ? { format: 'commonjs', shortCircuit: true, source: `
			exports.getLanguage = () => 'zh-CN';
			exports.setIcon = (el, name) => el.setAttribute('data-icon', name);
			exports.setTooltip = (el, value) => el.setAttribute('data-tooltip', value);
			exports.Component = class { load() {} unload() {} registerDomEvent() {} };
			window.HTMLElement.prototype.createDiv = function({ cls }) {
				const el = this.appendChild(this.ownerDocument.createElement('div'));
				el.className = cls;
				return el;
			};
			exports.MarkdownRenderer = { render(_app, text, el) { el.textContent = text; } };` } : next(url, ctx),
	});
	t.after(() => hooks.deregister());
	const { default: ChatTurn } = await import('../components/ChatTurn');
	const app = { vault: { adapter: { getBasePath: () => '/vault' }, getFileByPath: () => null },
		workspace: { getActiveFile: () => null } } as unknown as App;
	const calls = ['Read', 'Read', 'Write', 'Edit', 'DeleteFile'].map((name, i): ToolCall => ({
		name, id: String(i), label: i === 1 ? '查看文件' : undefined, input: { file_path: i === 1 ? 'other/demo.ts' : 'src/demo.ts' },
	}));
	const request = { instruction: '检查', conversationId: 'test', refs: [] };
	const state: RunState = { taskId: 'task', turn: 1, pendingCalls: [], status: 'running', messages: [
		{ role: 'user', content: '检查' }, { role: 'assistant', id: 'a', content: '', toolCalls: calls },
		...calls.map(call => ({ role: 'tool' as const, toolName: call.name, toolCallId: call.id, isError: false, content: 'ok' })),
	] };
	const receipts: FileChangeReceipt[] = [
		{ path: 'src/demo.ts', operation: 'created', callId: '2', diff: captureFileDiff(undefined, 'old\nkeep\n') },
		{ path: 'src/demo.ts', operation: 'modified', callId: '3', diff: captureFileDiff('old\nkeep\n', 'new\nkeep\n') },
		{ path: 'src/demo.ts', operation: 'deleted', callId: '4', diff: captureFileDiff('new\nkeep\n', '') },
	];
	function Turn({ execution }: { execution: ChatExecution }) {
		const [expanded, set] = useState(new Set<string>());
		return <ChatTurn app={app} skills={{} as SkillRegistry} request={request} execution={execution} expanded={expanded}
			toggleExpanded={key => set(prev => {
				const next = new Set(prev);
				if (next.has(key)) next.delete(key);
				else next.add(key);
				return next;
			})} />;
	}
	const click = (parent: Element, selector: string) => {
		const button = parent.querySelector<HTMLElement>(selector);
		assert.ok(button, selector);
		dispatchInDom(() => fireEvent.click(button));
	};
	let execution = updateExecution(emptyExecution, { type: 'state', state });
	for (const receipt of receipts) execution = updateExecution(execution, { type: 'file-change', taskId: state.taskId, receipt });
	const { container, rerender } = renderInDom(t, <Turn execution={execution} />);
	assert.equal(container.querySelector('.scribe-file-summary'), null);
	assert.equal(container.querySelector('.scribe-file-diff'), null);
	assert.equal(container.querySelectorAll('.scribe-file-operation').length, 3);
	const reads = container.querySelectorAll('.scribe-file-tool .scribe-file-toggle');
	assert.equal(reads.length, 2);
	assert.equal(reads[0]!.textContent, 'Readdemo.ts');
	assert.equal(reads[1]!.textContent, '查看文件demo.ts');
	const operationTitles = (parent: Element) => Array.from(parent.querySelectorAll('.scribe-file-operation .scribe-file-toggle'), node => node.textContent);
	const expectedTitles = ['Writedemo.ts+2', 'Editdemo.ts+1−1', 'DeleteFiledemo.ts−2'];
	assert.deepEqual(operationTitles(container), expectedTitles);
	assert.equal(reads[0]!.getAttribute('data-tooltip'), null);
	assert.equal(reads[0]!.querySelector('bdi')?.getAttribute('data-tooltip'), resolve('/vault/src/demo.ts'));
	assert.equal(reads[1]!.querySelector('bdi')?.getAttribute('data-tooltip'), resolve('/vault/other/demo.ts'));
	const edit = container.querySelectorAll('.scribe-file-operation')[1]!;
	click(edit, '.scribe-file-name');
	assert.equal(edit.querySelector('.is-remove .scribe-diff-code')?.textContent, 'old');
	assert.equal(edit.querySelector('.is-add .scribe-diff-code')?.textContent, 'new');
	assert.equal(edit.querySelector('.is-context .scribe-diff-number')?.textContent, '2');
	const done: RunState = { ...state, status: 'done', messages: [...state.messages, { role: 'assistant', id: 'end', content: '已完成。' }] };
	const finished = updateExecution(execution, { type: 'state', state: done });
	const reopened = restoreExecution({ state: done, request, model: { providerId: 'p', model: 'm' }, fileChanges: receipts });
	for (const [index, current] of [finished, reopened].entries()) {
		rerender(<Turn key={index} execution={current} />);
		const summary = container.querySelector('.scribe-file-summary')!;
		assert.ok(summary);
		assert.equal(summary.previousElementSibling?.classList.contains('scribe-assistant-actions'), true);
		assert.equal(summary.querySelector('.scribe-file-count')?.textContent, '+3−3');
		assert.equal(summary.querySelectorAll('.scribe-file-entry').length, 1);
		assert.equal(summary.querySelector('.scribe-file-directory')?.textContent, 'src/');
		assert.equal(summary.querySelector('.scribe-file-operation'), null);
		click(summary, '.scribe-file-entry .scribe-file-toggle');
		assert.equal(summary.querySelectorAll('.scribe-file-operation').length, 3);
		assert.deepEqual(operationTitles(summary), expectedTitles);
		assert.equal(summary.querySelector('.scribe-file-diff'), null);
		click(summary, '.scribe-file-operation .scribe-file-toggle');
		assert.equal(summary.querySelectorAll('.scribe-diff-line.is-add').length, 2);
		click(summary, '.scribe-file-toggle');
		assert.equal(summary.querySelector('.scribe-file-entry'), null);
		assert.equal(summary.querySelector('.scribe-file-toggle')?.getAttribute('aria-expanded'), 'false');
	}
});

void test('复用调用编号时按消息匹配，拆分对话后只保留对应的操作', () => {
	const call = { id: 'repeat', name: 'Edit', input: { file_path: 'index.ts' } };
	const receipts: FileChangeReceipt[] = ['a', 'b'].map((messageId, i) => ({
		messageId, callId: call.id, operation: 'modified', path: 'index.ts', diff: captureFileDiff('x', 'x'.repeat(i + 2)),
	}));
	const changes = turnFileChanges(['a', 'b'].map(id => ({
		kind: 'tool', id: 'tool:' + id + ':repeat', call, result: { callId: call.id, content: 'ok', isError: false },
	})), '/vault', receipts);
	assert.deepEqual(changes.totals, { added: 2, removed: 2, unknown: 0 });
	assert.equal(changes.byRow.get('tool:a:repeat')?.[0]?.diff, receipts[0]?.diff);
	assert.equal(changes.byRow.get('tool:b:repeat')?.[0]?.diff, receipts[1]?.diff);
	assert.deepEqual(changesForMessages(receipts, [{ role: 'assistant', content: '', id: 'a', toolCalls: [call] }]), [receipts[0]]);
	assert.deepEqual(fileLocation('C:\\project', 'notes/example.ts'), {
		full: 'C:\\project\\notes\\example.ts', name: 'example.ts', directory: 'notes/',
	});
});
