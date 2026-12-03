import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';
import type { SkillRegistry } from '../../types';
import type { ChatExecution } from '../context';
import type { SteerRow } from '../chatTimeline';

void test('message context and timeline retain their roles, names and tooltip descriptions', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:message-chips-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:message-chips-host'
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
	const { default: ChatTurn, UserMessage } = await import('../components/ChatTurn');
	const app = { workspace: { getActiveFile: () => null }, vault: { adapter: { getBasePath: () => '/vault' } } } as unknown as App;
	const onEdit = t.mock.fn();
	const timestamp = new Date('2024-01-30T12:45:31Z');
	const first = renderInDom(t, <UserMessage app={app} content="" onEdit={onEdit} timestamp={timestamp.getTime()} request={{
		instruction: 'fixture', refs: [{ path: 'parent/Attachment.md' }], chatQuotes: ['Quoted text'],
	}}/>);
	const attach = first.getByText('Attachment.md').closest('li');
	assert.ok(attach);
	assert.ok(attach.classList.contains('scribe-ui-badge'));
	assert.equal(attach.parentElement?.tagName, 'UL');
	assert.equal(attach.getAttribute('aria-label'), 'parent/Attachment.md');
	assert.equal(attach.getAttribute('title'), null);
	assert.equal(first.getByText('Quoted text').closest('details')?.open, false);
	const bubble = first.container.querySelector('.scribe-user-bubble');
	const actions = bubble?.nextElementSibling;
	assert.ok(bubble?.contains(attach) && actions?.classList.contains('scribe-user-actions'));
	for (const name of ['Copy', 'Edit from here']) {
		const button = first.getByRole('button', { name });
		assert.equal(button.parentElement, actions);
		assert.ok(button.classList.contains('scribe-ui-icon-button'));
		assert.equal(button.textContent, '');
	}
	dispatchInDom(() => fireEvent.click(first.getByRole('button', { name: 'Edit from here' })));
	assert.equal(onEdit.mock.callCount(), 1);
	const time = first.container.querySelector('time');
	assert.equal(time?.parentElement, actions);
	assert.ok(time);
	assert.equal(time.getAttribute('aria-label'), timestamp.toLocaleString());
	assert.equal(time.getAttribute('aria-description'), timestamp.toLocaleString());
	assert.equal(time.querySelector('span')?.id, time.getAttribute('aria-labelledby'));
	assert.notEqual(time.textContent, timestamp.toLocaleString());
	assert.equal(time.getAttribute('title'), null);
	const second = renderInDom(t, <UserMessage app={app} content="" readOnly request={{
		instruction: 'fixture', refs: [], selection: { path: 'folder/Selected.md', title: 'Selection', text: 'Example', lines: [1, 1] },
	}}/>);
	const summary = second.getByText('Selection').closest('summary');
	assert.ok(summary);
	assert.equal(summary.getAttribute('aria-label'), 'folder/Selected.md');
	assert.equal(summary.getAttribute('aria-description'), 'folder/Selected.md');
	const label = summary.getAttribute('aria-labelledby') ?? '';
	assert.equal(summary.ownerDocument.getElementById(label)?.textContent, 'Selection');
	const untitled = renderInDom(t, <UserMessage app={app} content="" readOnly request={{
		instruction: 'fixture', refs: [], selection: { path: 'folder/Selected.md', title: '', text: 'Example', lines: [1, 1] },
	}}/>).container.querySelector('summary');
	assert.ok(untitled);
	assert.equal(untitled.getAttribute('aria-label'), 'folder/Selected.md');
	assert.equal(untitled.getAttribute('aria-labelledby'), null);
	assert.equal(untitled.getAttribute('aria-description'), null);

	const execution: ChatExecution = {
		state: { taskId: 'fixture', turn: 1, status: 'failed', messages: [], pendingCalls: [] },
		turn: 1, items: [{ kind: 'notice', id: 'failed', code: 'failed', tone: 'error', detail: 'Local failure' }],
	};
	const renderNotice = (live: boolean) => renderInDom(t, <ChatTurn app={app} skills={{} as SkillRegistry}
		execution={execution} live={live} step={{ phase: 'model', turn: 1 }} expanded={new Set()} toggleExpanded={() => {}}/>);
	const lastStep = 'Last saved step · Waiting for the model';
	const notice = renderNotice(false).container.querySelector('.scribe-timeline-notice');
	assert.ok(notice);
	assert.equal(notice.getAttribute('aria-label'), lastStep);
	assert.equal(notice.getAttribute('aria-description'), lastStep);
	assert.equal(notice.ownerDocument.getElementById(notice.getAttribute('aria-labelledby') ?? '')?.textContent, 'Task failed · Local failure');
	assert.equal(notice.getAttribute('title'), null);
	const alert = renderNotice(true).getByRole('alert', { name: lastStep });
	assert.equal(alert.getAttribute('aria-description'), null);
	assert.equal(alert.getAttribute('aria-labelledby'), null);

	const delivery = { kind: 'conversation-delivery' as const, id: 'steer:delivery',
		source: { conversationId: 'sender', title: 'Sender conversation' }, content: 'Input sent to the busy conversation' };
	const finished = renderInDom(t, <ChatTurn app={app} skills={{} as SkillRegistry}
		execution={{ turn: 1, state: { taskId: 'sent', turn: 1, status: 'done', messages: [], pendingCalls: [] },
			items: [delivery, { kind: 'text', id: 'reply', messageId: 'reply', content: 'Received the input', final: true }] }}
		expanded={new Set()} toggleExpanded={() => {}}/>);
	assert.ok(finished.getByRole('button', { name: 'Sent by Scribe Ai from another chat' }));
	assert.equal(finished.getByRole('group', { name: 'You' }).textContent?.includes(delivery.content), true);
	assert.ok(finished.getByText('Received the input'));
	const assistantActions = finished.container.querySelector('.scribe-assistant-actions');
	assert.ok(assistantActions);
	for (const name of ['Branch', 'Copy reply']) {
		const button = finished.getByRole('button', { name });
		assert.equal(button.parentElement, assistantActions);
		assert.ok(button.classList.contains('scribe-ui-icon-button'));
		assert.equal(button.textContent, '');
	}

	const steer: SteerRow = { kind: 'steer', id: 'steer:one', instruction: '改用表格', refs: [{ path: 'parent/Plan.md' }], quotes: [],
		skillMentions: [{ name: 'review', id: 'copy', sourceLabel: 'Me', start: 0, end: 7 }], timestamp: Date.UTC(2026, 0, 2, 3, 4) };
	const onSteerEdit = t.mock.fn();
	const renderSteer = (row: typeof steer) => renderInDom(t, <ChatTurn app={app} skills={{} as SkillRegistry}
		execution={{ turn: 1, state: { taskId: 'steered', turn: 1, status: 'done', messages: [], pendingCalls: [] },
			items: [row, { kind: 'text', id: 'reply', messageId: 'reply', content: '表格如下', final: true }] }}
		expanded={new Set()} toggleExpanded={() => {}} onSteerEdit={onSteerEdit} />);
	// 插话按正常用户气泡显示在回复上方，带资料与技能徽标，轮次结束后过程区也不折叠。
	const steered = renderSteer(steer);
	const steerBubble = steered.getByText('改用表格').closest('.scribe-user-bubble');
	assert.equal(steerBubble?.querySelectorAll('.scribe-message-chip').length, 2);
	// 插话气泡和普通用户气泡一样，在操作条里显示时间。
	assert.equal(steerBubble?.parentElement?.querySelector('.scribe-user-actions time')?.getAttribute('datetime'),
		new Date(steer.timestamp!).toISOString());
	assert.ok(steered.getByText('表格如下'));
	assert.equal(steered.container.querySelector('.scribe-process-summary'), null);
	dispatchInDom(() => fireEvent.click(steered.getByRole('button', { name: 'Edit from here' })));
	assert.deepEqual(onSteerEdit.mock.calls[0]?.arguments, [steer]);
	// 模型刚读到、尚未写入记录的临时气泡没有编辑入口。
	assert.ok(steerBubble);
	assert.equal(renderSteer({ ...steer, live: true }).queryByRole('button', { name: 'Edit from here' }), null);
});
