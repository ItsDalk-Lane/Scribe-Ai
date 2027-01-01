import { createConversationActivity } from '../../orchestration/conversationActivity';
import { createChatGoalScheduler } from '../../orchestration/chatGoalScheduler';
import { createHostButton } from '../../ui/host/nativeControls';
import { PortalProvider } from '../../ui/host/PortalProvider';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { configure, getConfig, waitFor, within } from '@testing-library/react/pure';
import { useState, type ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import type MainChat from '../App';
import type { QuestionResponse } from '../../tools/askUserQuestion';
import type { ConversationSnapshot, ConversationSummary, QueuedMessage, RunState, SavedRun, SessionController, SubagentSnapshot } from '../../types';
import { mockModalHost } from './modalHost';

type ChatProps = ComponentProps<typeof MainChat>;

function mockChatHost(t: TestContext) {
	mockModalHost(t);
	// Keep query diagnostics when the DOM formatter cannot print the host tree.
	const config = getConfig();
	configure({ getElementError: message => new Error(message ?? 'Unexpected chat DOM') });
	t.after(() => configure(config));
	const host = createRequire(__filename)('obsidian') as Record<string, unknown> & {
		Component: typeof import('obsidian').Component;
	};
	Object.assign(host.Component.prototype, { load() {}, unload() {}, registerDomEvent() {} });
	host.MarkdownRenderer = {
		render: async (_app: unknown, markdown: string, element: HTMLElement) => { element.textContent = markdown; },
	};
}

async function openMainChat(t: TestContext, options: {
	runs?: SavedRun[]; draft?: string; conversations?: ConversationSummary[]; canSteer?: boolean; note?: boolean | ChatProps['noteDialog'];
} = {}) {
	mockChatHost(t);
	const { default: App } = await import('../App');
	const { DEFAULT_SETTINGS } = await import('../../orchestration/settings/defaults');
	const conversation: ConversationSnapshot = { id: 'main-chat-fixture', runs: options.runs ?? [] };
	if (options.note) conversation.kind = 'dialog';
	const noteDialog = typeof options.note === 'object' ? options.note : options.note
		? { path: 'Fixture.md', attachNote: false, async onSend() {}, async verify() {} } : undefined;
	const model = { providerId: 'fixture-provider', model: 'fixture-model' };
	const agents: SubagentSnapshot = { agents: [], requests: [] };
	const lifecycle: string[] = [];
	const subscribed = (name: string) => {
		lifecycle.push(`subscribe:${name}`);
		return () => { lifecycle.push(`release:${name}`); };
	};
	let saved = conversation;
	const activity = createConversationActivity();
	const submissions: Array<{
		taskId: string;
		observer: Parameters<SessionController['submit']>[1];
		finish: (state: RunState) => void;
	}> = [];
	const submit = t.mock.fn<SessionController['submit']>((_request, observer) => {
		const taskId = `fixture-task-${submissions.length + 1}`;
		let finish!: (state: RunState) => void;
		const result = new Promise<RunState>((resolve) => { finish = resolve; });
		submissions.push({ taskId, observer, finish });
		return { taskId, result };
	});
	const cancel = t.mock.fn<SessionController['cancel']>(async () => {});
	const pause = t.mock.fn<SessionController['pause']>();
	const steer = t.mock.fn<SessionController['steer']>(async () => {});
		// 排队消息的内存替身：入队后立即可读，顺序与写入一致。
		const queued: QueuedMessage[] = [];
		let expanded = new Set<string>();
	const load = t.mock.fn(async (_id: string) => saved);
	const onOpen = t.mock.fn<ChatProps['onOpen']>(async () => {});
	const openLinked = t.mock.fn<ChatProps['plugin']['openLinkedConversation']>(async () => {});
	const onRefresh = t.mock.fn<ChatProps['onRefresh']>(async () => {});
	const onActivity = t.mock.fn<ChatProps['onActivity']>(() => { lifecycle.push('activity'); });
	const historyToggle = t.mock.fn<NonNullable<ChatProps['historyTrigger']>['registerToggle']>();
	const restoreGoal = async () => {
		lifecycle.push('restore goal');
		return { goal: undefined, migrated: false };
	};
	const goals = createChatGoalScheduler({
		store: { loadGoal: async () => undefined, saveGoal: async () => {} },
		localState: { restoreGoal },
	});
	const plugin = {
		app: { secretStorage: { getSecret: () => null, setSecret: () => {} }, vault: { getAbstractFileByPath: (path: string) => ({ path }) } },
		activeNote: { note: () => null },
		openLinkedConversation: openLinked,
		subscribeSettings: () => subscribed('settings'),
		services: {
			app: { workspace: { getActiveFile: () => null }, vault: { adapter: { getBasePath: () => '/fixture-vault' } } },
			settings: { ...DEFAULT_SETTINGS, ...model, providerModels: { [model.providerId]: [model.model] } },
			communication: {
				models: {
					providers: () => [{ id: model.providerId, label: 'Fixture provider' }], thinkingOptions: () => ({ levels: [] }),
					modelConnection: () => ({ baseUrl: 'https://fixture.invalid/v1/chat/completions', api: 'openai-chat' }),
				},
				modelCatalog: { subscribeProtocols: () => subscribed('protocols') },
			},
			mediaVideos: {
				subscribe: () => subscribed('video jobs'),
				list: async () => [],
				recover: async () => {},
			},
			tools: {
				shellJobs: { list: () => [], listSaved: async () => [], subscribe: () => subscribed('shell jobs') },
			},
				localState: {
					timelineExpanded: () => new Set(expanded),
					saveTimelineExpanded: async (next: ReadonlySet<string>) => { expanded = new Set(next); },
			},
			orchestration: {
				sessions: {
					activity,
					goals,
					submit, cancel, pause, steer, canSteer: () => Boolean(options.canSteer),
					enqueue: async (_id: string, message: QueuedMessage) => { queued.push(message); return message; },
					subagents: {
						subscribe: () => subscribed('subagents'),
						snapshot: () => agents,
						load: async () => { lifecycle.push('load subagents'); },
					},
				},
				conversations: {
					load,
					getQueued: async () => [...queued],
					deleteQueued: async (_id: string, messageId: string) => {
						const at = queued.findIndex(({ id }) => id === messageId);
						if (at >= 0) queued.splice(at, 1);
					},
					editQueued: async () => {}, reorderQueued: async () => {},
					chatTasks: { list: async () => [], subscribe: () => subscribed('task list') },
				},
				skills: { scope: () => ['fixture-scope'], notePaths: () => [],
					inspect: async () => ({ items: [], issues: [] }), subscribe: () => () => {} },
			},
		},
	};
	const focus = (event: FocusEvent) => {
		if (event.target instanceof HTMLElement && event.target.matches('textarea.scribe-input')) lifecycle.push('draft focus');
	};
	document.addEventListener('focusin', focus);
	t.after(() => document.removeEventListener('focusin', focus));
	const historyButton = createHostButton(document.body, '');
	t.after(() => historyButton.remove());
	let setOpen!: (open: boolean) => void;
	let setConversations!: (rows: ConversationSummary[]) => void;
	let setSelected!: (selected: boolean) => void;
	function Fixture() {
		const [open, updateOpen] = useState(true);
		const [selected, updateSelected] = useState(true);
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		setOpen = updateOpen;
		setSelected = updateSelected;
		const [conversations, updateConversations] = useState<ConversationSummary[]>(options.conversations ?? [
			{ id: 'recent-fixture', title: 'Recent fixture conversation', updatedAt: 1 },
			{ id: 'archived-fixture', title: 'Archived fixture conversation', updatedAt: 1, archived: true },
		]);
		setConversations = updateConversations;
		// 与真实聊天视图一致：弹层挂在视图根元素提供的容器上。
		const chat = <div ref={setHost}><PortalProvider root={host}><App plugin={plugin as unknown as ChatProps['plugin']}
			noteDialog={noteDialog}
			historyTrigger={{ button: historyButton, registerToggle: historyToggle }}
			conversation={conversation} mode="ask" selected={selected && open} open={open} initialError=""
			initialDraft={options.draft ? { instruction: options.draft } : undefined}
			conversations={conversations}
			onNew={() => {}} onArchive={async () => {}} onOpen={onOpen} onRename={async () => true}
			onDelete={async () => {}} onRefresh={onRefresh} onFork={() => {}} onModeChange={() => {}} onActivity={onActivity}
		/></PortalProvider></div>;
		return options.note ? <div className="scribe-note-dialog-container"><div className="scribe-note-dialog">{chat}</div></div> : chat;
	}
	const view = renderInDom(t, <Fixture />);
	const draft = view.getByRole<HTMLTextAreaElement>('textbox');
	const setDraft = (instruction: string) => dispatchInDom(() => fireEvent.change(draft, { target: { value: instruction } }));
	const button = (name: string) => view.getByRole<HTMLButtonElement>('button', { name });
	const click = (element: HTMLElement) => dispatchInDom(() => element.click());
	const start = async () => {
		const next = submissions.length;
		click(button('Submit'));
		await waitFor(() => assert.equal(submit.mock.callCount(), next + 1));
		const entry = submissions[next];
		assert.ok(entry?.observer?.onEvent);
		return { ...entry, onEvent: entry.observer.onEvent };
	};
	return {
		view, draft, setDraft, start, click, button, lifecycle, conversation, model, onOpen, onActivity, submit, steer,
		onRefresh, load, cancel, pause, historyToggle, activity, openLinked, queued,
		setConversations: (rows: ConversationSummary[]) => dispatchInDom(() => setConversations(rows)),
		setOpen: (open: boolean) => dispatchInDom(() => setOpen(open)),
		setSelected: (selected: boolean) => dispatchInDom(() => setSelected(selected)),
		save: (runs: SavedRun[]) => { saved = { ...conversation, runs }; },
	};
}

function runState(taskId: string, status: RunState['status'], prompt?: string, answer?: string): RunState {
	return {
		taskId, status, turn: 1, pendingCalls: [],
		messages: [
			...(prompt ? [{ id: `${taskId}-user`, role: 'user' as const, content: prompt }] : []),
			...(answer ? [{ id: `${taskId}-answer`, role: 'assistant' as const, content: answer }] : []),
		],
	};
}

function expectOrder(events: string[], ...expected: string[]) {
	let last = -1;
	for (const event of expected) {
		const index = events.indexOf(event);
		assert.ok(index > last, `Expected ${expected.join(' → ')} in ${events.join(', ')}`);
		last = index;
	}
}

void test('流式刷新复用历史统计，侧聊和子助手用量变化时分别重新计算', async t => {
	mockChatHost(t);
	const { useChatMetrics } = await import('../components/ChatMetrics');
	const { conversationMetrics } = await import('../chatMetrics');
	const saved = (id: string): SavedRun => {
		const state = runState(id, 'done', '问', '答');
		state.messages[1]!.reportedUsage = { prompt: 10, output: 3 };
		return { state, request: { conversationId: 'metrics', instruction: '问', refs: [] }, model: { providerId: 'fixture', model: 'fixture' } };
	};
	const history = [saved('main')];
	const live = runState('live', 'running', '问');
	const results: ReturnType<typeof useChatMetrics>[] = [];
	let agents: SavedRun[] = [], side: SavedRun[] = [];
	let refresh!: () => void;
	function Probe() {
		const [, update] = useState(0);
		refresh = () => update(i => i + 1);
		results.push(useChatMetrics(history, live, agents, side));
		return null;
	}
	renderInDom(t, <Probe />);
	flushSync(refresh);
	assert.equal(results[1], results[0]);
	agents = [saved('agent')];
	flushSync(refresh);
	side = [saved('side')];
	flushSync(refresh);
	assert.notEqual(results[2], results[1]);
	assert.notEqual(results[3], results[2]);
	assert.deepEqual(results[3], conversationMetrics([history[0]!.state, live], [agents[0]!.state, side[0]!.state]));
});

void test('笔记对话框只在回答可见时展开，连续输出不重复切换容器，卸载时清除标记', async t => {
	const chat = await openMainChat(t, { note: true });
	const modal = chat.view.container.querySelector('.scribe-note-dialog-container')!;
	const expanded = () => modal.classList.contains('has-transcript');
	assert.equal(expanded(), false);
	const add = t.mock.method(modal.classList, 'add');
	const remove = t.mock.method(modal.classList, 'remove');
	chat.setDraft('A note question');
	const active = await chat.start();
	dispatchInDom(() => active.onEvent({ type: 'state', state: runState(active.taskId, 'running', 'A note question') }));
	assert.equal(expanded(), false);
	for (const text of ['First part', ' more text']) {
		dispatchInDom(() => active.onEvent({ type: 'text-delta', messageId: 'assistant:' + active.taskId + ':1', contentIndex: 0, text }));
		await waitFor(() => assert.ok(modal.textContent?.includes(text)));
		assert.equal(expanded(), true);
	}
	assert.equal(add.mock.callCount(), 1);
	assert.equal(remove.mock.callCount(), 0);
	chat.view.unmount();
	assert.equal(remove.mock.callCount(), 1);
	assert.equal(expanded(), false);
	active.finish(runState(active.taskId, 'cancelled'));
});

void test('重新打开已有笔记对话时立即展开，先移除宿主再卸载仍能清除标记', async t => {
	const chat = await openMainChat(t, { note: true, runs: [{
		request: { conversationId: 'main-chat-fixture', instruction: 'Question', refs: [] },
		model: { providerId: 'fixture-provider', model: 'fixture-model' },
		state: runState('stored', 'done', 'Question', 'Stored reply'),
	}] });
	const modal = chat.view.container.querySelector('.scribe-note-dialog-container')!;
	assert.ok(modal.classList.contains('has-transcript'));
	assert.ok(modal.querySelector('.scribe-execution-view'));
	chat.view.container.remove();
	chat.view.unmount();
	assert.equal(modal.classList.contains('has-transcript'), false);
});

void test('main chat restores draft focus and moves one accepted submission from the landing page into saved history', async t => {
	const chat = await openMainChat(t, { draft: 'Restored fixture draft' });
	const { view, draft, conversation, model, lifecycle } = chat;
	assert.ok(view.getByRole('heading', { name: 'What can I help with?' }));
	assert.ok(view.getByRole('region', { name: 'Recent chats' }));
	assert.equal(view.queryByRole('button', { name: /Archived fixture conversation/u }), null);
	assert.equal(draft.value, 'Restored fixture draft');
	await waitFor(() => assert.ok(draft.ownerDocument.activeElement === draft));
	expectOrder(lifecycle, 'activity', 'subscribe:settings', 'draft focus', 'restore goal', 'load subagents');
	assert.deepEqual(chat.onActivity.mock.calls[0]?.arguments, [
		conversation.id, { status: undefined, title: undefined, hasDraft: true },
	]);
	chat.click(view.getByRole('button', { name: /^Recent fixture conversation/u }));
	assert.deepEqual(chat.onOpen.mock.calls.map(({ arguments: args }) => args), [['recent-fixture']]);

	chat.setDraft('');
	assert.ok(chat.button('Submit').disabled);
	chat.click(chat.button('Submit'));
	assert.equal(chat.submit.mock.callCount(), 0);
	const prompt = 'Main chat fixture instruction';
	chat.setDraft(prompt);
	const active = await chat.start();
	const [request, , replacement, options] = chat.submit.mock.calls[0]?.arguments ?? [];
	assert.deepEqual(request, { conversationId: conversation.id, instruction: prompt, refs: [], skillScope: ['fixture-scope'], skillNotePaths: [], memoryV2Disabled: true });
	assert.equal(replacement, undefined);
	assert.deepEqual(options?.model, { ...model, reasoning: undefined });
	assert.equal(options?.executionMode, 'ask');
	assert.equal(draft.value, prompt, 'the editor keeps the draft until the run accepts the user message');

	dispatchInDom(() => active.onEvent({ type: 'state', state: runState(active.taskId, 'running', prompt) }));
	await waitFor(() => assert.equal(draft.value, ''));
	assert.ok(view.getByText(prompt));
	assert.equal(view.queryByRole('heading', { name: 'What can I help with?' }), null);
	assert.ok(view.getByRole('textbox') === draft, 'the composer keeps the same input across the transition');
	assert.deepEqual(chat.onActivity.mock.calls.at(-1)?.arguments, [
		conversation.id, { status: 'running', title: prompt, hasDraft: false },
	]);

	const answer = 'Saved fixture reply';
	const complete = runState(active.taskId, 'done', prompt, answer);
	assert.ok(request);
	chat.save([{ request, model, state: complete }]);
	active.finish(complete);
	await waitFor(() => assert.ok(view.getByText(answer) && chat.button('Submit').disabled));
	assert.equal(view.getAllByText(prompt).length, 1, 'restoring the completed run does not duplicate the live turn');
	assert.equal(chat.load.mock.callCount(), 1);
	assert.equal(chat.onRefresh.mock.callCount(), 1);
	assert.deepEqual(chat.onActivity.mock.calls.at(-1)?.arguments, [
		conversation.id, { status: undefined, title: prompt, hasDraft: false },
	]);
});

void test('main chat displays stored turns, stops the active request and releases subscriptions when closed', async t => {
	const prompt = 'Stored fixture prompt';
	const answer = 'Stored fixture reply';
	const chat = await openMainChat(t, { runs: [{
		request: { conversationId: 'main-chat-fixture', instruction: prompt, refs: [] },
		model: { providerId: 'fixture-provider', model: 'fixture-model' },
		state: runState('saved-fixture-task', 'done', prompt, answer),
	}] });
	const { view, draft, lifecycle } = chat;
	assert.ok(view.getByText(prompt) && view.getByText(answer));
	assert.equal(view.queryByRole('region', { name: 'Recent chats' }), null);
	expectOrder(lifecycle, 'activity', 'subscribe:video jobs', 'subscribe:settings', 'load subagents');

	chat.setDraft('Fixture request to stop');
	const stopped = await chat.start();
	await waitFor(() => assert.ok(chat.button('Stop task')));
	draft.focus();
	dispatchInDom(() => fireEvent.keyDown(draft, { key: 'Escape' }));
	assert.deepEqual(chat.cancel.mock.calls.map(({ arguments: args }) => args), [[stopped.taskId]]);
	stopped.finish(runState(stopped.taskId, 'cancelled'));
	await waitFor(() => assert.ok(chat.button('Submit')));
	assert.equal(draft.value, 'Fixture request to stop', 'stopping before acceptance preserves the draft');
	assert.ok(view.getByText(answer));

	chat.setDraft('Fixture request interrupted by closing the chat');
	const interrupted = await chat.start();
	const readsBeforeClose = chat.load.mock.callCount();
	const refreshesBeforeClose = chat.onRefresh.mock.callCount();
	const registrationsBeforeClose = chat.historyToggle.mock.callCount();
	assert.equal(typeof chat.historyToggle.mock.calls.at(-1)?.arguments[0], 'function');
	view.unmount();
	assert.deepEqual(chat.pause.mock.calls.map(({ arguments: args }) => args), [[interrupted.taskId]]);
	assert.equal(chat.historyToggle.mock.callCount(), registrationsBeforeClose + 1);
	assert.equal(chat.historyToggle.mock.calls.at(-1)?.arguments[0], undefined);
	for (const name of ['task list', 'video jobs', 'shell jobs', 'settings', 'protocols', 'subagents']) {
		assert.equal(lifecycle.filter(event => event === `release:${name}`).length, 1, name);
	}
	const late = runState(interrupted.taskId, 'done', 'Late fixture prompt', 'Late fixture reply');
	interrupted.onEvent({ type: 'state', state: late });
	interrupted.finish(late);
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(chat.load.mock.callCount(), readsBeforeClose);
	assert.equal(chat.onRefresh.mock.callCount(), refreshesBeforeClose);
	assert.equal(view.container.childElementCount, 0);
});

void test('closing the background target reroutes approval and reopening shows the committed reply', async t => {
	const prompt = 'Background request';
	const answer = 'Background reply after closing the tab';
	const request = { conversationId: 'main-chat-fixture', instruction: prompt, refs: [] };
	const model = { providerId: 'fixture-provider', model: 'fixture-model' };
	const taskId = 'background-task';
	const chat = await openMainChat(t, { runs: [{ request, model, state: runState(taskId, 'interrupted', prompt) }] });
	const { activity, view, conversation } = chat;
	const source = 'source-chat';
	const bridge = activity.start(conversation.id, source, 'Background target', request, model);
	bridge.observer.onEvent?.({ type: 'state', state: runState(taskId, 'awaiting-approval', prompt) });
	const approval = bridge.observer.approve?.({ title: 'Write test file', target: 'test.md' }, new AbortController().signal);
	await view.findByText('Write test file');
	chat.setOpen(false);
	await waitFor(() => assert.equal(activity.visible(conversation.id).length, 0));
	const routed = activity.visible(source)[0]?.approval;
	assert.ok(routed);
	await new Promise<void>(resolve => setImmediate(resolve));
	routed.decide(true);
	assert.equal(await approval, true);
	const done = runState(taskId, 'done', prompt, answer);
	chat.save([{ request, model, state: done }]);
	bridge.finish(done);
	chat.setOpen(true);
	assert.ok(await view.findByText(answer));
	assert.equal(view.getAllByText(prompt).length, 1);
	assert.equal(view.queryByText('Write test file'), null);
});

void test('多个后台审批按产生顺序逐张出现在输入框位置', async t => {
	const prompt = 'Background request';
	const request = { conversationId: 'main-chat-fixture', instruction: prompt, refs: [] };
	const model = { providerId: 'fixture-provider', model: 'fixture-model' };
	const chat = await openMainChat(t, { runs: [{ request, model, state: runState('background-old', 'interrupted', prompt) }] });
	const { activity, view, conversation } = chat;
	const first = activity.start('background-first', conversation.id, 'First run', request, model);
	const second = activity.start('background-second', conversation.id, 'Second run', request, model);
	const firstApproval = first.observer.approve?.({ title: 'First permission', target: 'first.md' },
		new AbortController().signal);
	const secondApproval = second.observer.approve?.({ title: 'Second permission', target: 'second.md' },
		new AbortController().signal);
	await view.findByText('First permission');
	assert.equal(view.queryByText('Second permission'), null);
	activity.visible(conversation.id).find((run) => run.title === 'First run')?.approval?.decide({ allow: true });
	await firstApproval;
	await waitFor(() => assert.equal(view.queryByText('First permission'), null));
	assert.ok(await view.findByText('Second permission'));
	activity.visible(conversation.id).find((run) => run.title === 'Second run')?.approval?.decide({ allow: false });
	await secondApproval;
	await waitFor(() => assert.equal(view.queryByText('Second permission'), null));
});

void test('提问卡片保留逐题草稿、避开输入法组字，并恢复原输入框', async t => {
	const prompt = 'Start question run';
	const previous = 'A saved chat with an attachment';
	const chat = await openMainChat(t, { draft: prompt, runs: [{
		request: { conversationId: 'main-chat-fixture', instruction: previous, refs: [{ path: 'research.md' }] },
		model: { providerId: 'fixture-provider', model: 'fixture-model' },
		state: runState('saved-attachment', 'done', previous),
	}] });
	const { view, draft, button, setDraft, setSelected } = chat;
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const active = await chat.start();
	dispatchInDom(() => active.onEvent({ type: 'state', state: runState(active.taskId, 'running', prompt) }));
	setDraft('Draft for after the question');
	draft.focus();
	draft.setSelectionRange(2, 7, 'backward');
	const attachment = button('Remove research.md');
	const ask = active.observer?.askUser;
	assert.ok(ask);
	assert.ok(ask.available());
	const questions = [
		{ header: 'Format', question: 'Which format?', options: [{ label: 'Markdown', description: 'Local note' }, { label: 'Plain text', description: 'Portable' }] },
		{ header: 'Scope', question: 'Which notes?', options: [{ label: 'Recent notes', description: 'This week' }] },
		{ header: 'Extras', question: 'Need a summary?', options: [{ label: 'Yes', description: 'Include summary' }] },
	];
	const signal = new AbortController().signal;
	const reply = ask.request(questions, signal);
	await view.findByText('1 / 3');
	assert.ok(draft.closest('[hidden][inert]'));
	assert.equal(view.queryByRole('button', { name: 'Remove research.md' }), null);
	assert.ok(button('Previous question').disabled);
	const custom = () => view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Enter your answer...' });
	const markdown = button('Markdown Local note');
	const plain = button('Plain text Portable');
	markdown.focus();
	assert.equal(markdown.getAttribute('aria-pressed'), 'false');
	dispatchInDom(() => fireEvent.keyDown(markdown, { key: 'ArrowDown', isComposing: true }));
	assert.equal(document.activeElement, markdown);
	dispatchInDom(() => fireEvent.keyDown(markdown, { key: 'ArrowDown' }));
	assert.equal(document.activeElement, plain);
	dispatchInDom(() => fireEvent.keyDown(plain, { key: 'ArrowDown' }));
	assert.equal(document.activeElement, custom());
	dispatchInDom(() => fireEvent.change(custom(), { target: { value: 'Custom format' } }));
	assert.equal(markdown.getAttribute('aria-pressed'), 'false');
	click(plain);
	assert.ok(view.getByText('2 / 3'));
	click(button('Previous question'));
	assert.equal(custom().value, '');
	click(markdown);
	assert.ok(view.getByText('2 / 3'));
	dispatchInDom(() => fireEvent.change(custom(), { target: { value: '  Specific folder  ' } }));
	setSelected(false);
	assert.ok(ask.available());
	setSelected(true);
	assert.equal(custom().value, '  Specific folder  ');
	click(button('Previous question'));
	assert.equal(markdown.getAttribute('aria-pressed'), 'true');
	click(button('Next question'));
	assert.equal(custom().value, '  Specific folder  ');
	click(button('Continue'));
	assert.ok(button('Next question').disabled);
	assert.ok(view.getByText('3 / 3'));
	click(button('Yes Include summary'));
	assert.deepEqual(await reply, { status: 'answered', answers: [{ optionIndex: 0 }, { text: '  Specific folder  ' }, { optionIndex: 0 }] });
	assert.equal(view.getByRole('textbox'), draft);
	assert.equal(button('Remove research.md'), attachment);
	assert.equal(draft.value, 'Draft for after the question');
	assert.deepEqual([draft.selectionStart, draft.selectionEnd, draft.selectionDirection], [2, 7, 'backward']);
});

void test('提问卡片支持多选题勾选多项、与自定义输入共存，并在翻页和切标签后保留', async t => {
	const { view, draft, start, button, setSelected } = await openMainChat(t, { draft: 'Ask multi-select' });
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const active = await start();
	dispatchInDom(() => active.onEvent({ type: 'state', state: runState(active.taskId, 'running', 'Ask multi-select') }));
	const ask = active.observer?.askUser;
	assert.ok(ask);
	const questions = [
		{
			header: 'Scope',
			question: 'Which sources to include?',
			multiSelect: true,
			options: [
				{ label: 'Recent notes', description: 'Last week' },
				{ label: 'Summaries', description: 'Existing cards' },
				{ label: 'Archive', description: 'Older records' },
			],
		},
		{
			header: 'Optional',
			question: 'Any extra filters?',
			multiSelect: true,
			options: [{ label: 'Pinned', description: 'Only pinned notes' }],
		},
		{
			header: 'Outputs',
			question: 'Which outputs do you want?',
			multiSelect: true,
			options: [
				{ label: 'Checklist', description: 'Action items' },
				{ label: 'Summary', description: 'Brief overview' },
			],
		},
	];
	const reply = ask.request(questions, new AbortController().signal);
	await view.findByText('1 / 3');
	assert.ok(view.getByText('Multi-select'));
	const checkbox = (name: string) => view.getByRole('checkbox', { name });
	const custom = () => view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Enter your answer...' });
	const recent = checkbox('Recent notes Last week');
	const summaries = checkbox('Summaries Existing cards');
	const archive = checkbox('Archive Older records');
	assert.equal(recent.getAttribute('aria-checked'), 'false');
	// 多选题点击选项仅切换勾选，不自动翻页。
	click(archive);
	click(recent);
	assert.ok(view.getByText('1 / 3'));
	assert.equal(recent.getAttribute('aria-checked'), 'true');
	assert.equal(summaries.getAttribute('aria-checked'), 'false');
	assert.equal(archive.getAttribute('aria-checked'), 'true');
	// 多选题输入自定义文本保留已勾选的预设项。
	dispatchInDom(() => fireEvent.change(custom(), { target: { value: 'Also daily notes' } }));
	assert.equal(recent.getAttribute('aria-checked'), 'true');
	assert.equal(archive.getAttribute('aria-checked'), 'true');
	// 再次点击可取消勾选。
	click(archive);
	assert.equal(archive.getAttribute('aria-checked'), 'false');
	assert.equal(custom().value, 'Also daily notes');
	// 切标签后再返回，多选草稿与自定义内容完整保留。
	setSelected(false);
	setSelected(true);
	assert.equal(recent.getAttribute('aria-checked'), 'true');
	assert.equal(custom().value, 'Also daily notes');

	click(button('Continue'));
	assert.ok(view.getByText('2 / 3'));
	// 第 2 题先勾再取消，留空点继续即跳过。
	const pinned = checkbox('Pinned Only pinned notes');
	click(pinned);
	click(pinned);
	assert.equal(pinned.getAttribute('aria-checked'), 'false');
	click(button('Continue'));
	assert.ok(view.getByText('3 / 3'));
	// 末页多选题点击选项不会直接提交，点继续才提交。
	click(checkbox('Checklist Action items'));
	click(checkbox('Summary Brief overview'));
	assert.ok(view.getByText('3 / 3'));
	click(button('Previous question'));
	click(button('Previous question'));
	assert.equal(checkbox('Recent notes Last week').getAttribute('aria-checked'), 'true');
	assert.equal(custom().value, 'Also daily notes');
	click(button('Next question'));
	click(button('Next question'));
	assert.equal(checkbox('Checklist Action items').getAttribute('aria-checked'), 'true');
	assert.equal(checkbox('Summary Brief overview').getAttribute('aria-checked'), 'true');
	click(button('Continue'));

	assert.deepEqual(await reply, {
		status: 'answered',
		answers: [
			{ optionIndices: [0], text: 'Also daily notes' },
			undefined,
			{ optionIndices: [0, 1] },
		],
	});
	assert.equal(view.getByRole('textbox'), draft);
});

void test('历史记录中的多选提问工具卡片正确展示多选标记与多项回答', async t => {
	const state = runState('question-history-turn', 'done', 'Ask user', 'Done');
	state.messages.splice(1, 0,
		{
			role: 'assistant',
			content: '',
			toolCalls: [{
				id: 'ask-multi',
				name: 'AskUserQuestion',
				input: {
					questions: [{
						header: 'Scope',
						question: 'Which sources?',
						multiSelect: true,
						options: [
							{ label: 'Recent notes', description: 'Last week' },
							{ label: 'Summaries', description: 'Existing cards' },
						],
					}],
				},
			}],
		},
		{
			role: 'tool',
			toolCallId: 'ask-multi',
			toolName: 'AskUserQuestion',
			content: JSON.stringify({
				status: 'answered',
				answers: [{ questionIndex: 1, optionIndices: [1, 2], values: ['Recent notes', 'Summaries', 'Daily log'], value: 'Recent notes, Summaries, Daily log' }],
			}),
		},
	);
	const chat = await openMainChat(t, { runs: [{
		request: { conversationId: 'main-chat-fixture', instruction: 'Ask user', refs: [] },
		model: { providerId: 'fixture-provider', model: 'fixture-model' },
		state,
	}] });
	const process = chat.view.container.querySelector<HTMLElement>('.scribe-assistant-turn .scribe-process-summary');
	assert.ok(process);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	click(process);
	click(await chat.view.findByRole('button', { name: 'Questions 1' }));
	const row = await chat.view.findByRole('button', { name: /Ask the user/u });
	click(row);
	assert.ok(chat.view.getByText(/\[Scope · Multi-select\] Which sources\?/u));
	assert.ok(chat.view.getByText('1. Recent notes, Summaries, Daily log'));
});

void test('关闭或停止主聊时取消提问，重新打开时保留输入框', async t => {
	const prompt = 'Start question run';
	const chat = await openMainChat(t, { draft: prompt });
	const active = await chat.start();
	dispatchInDom(() => active.onEvent({ type: 'state', state: runState(active.taskId, 'running', prompt) }));
	const ask = active.observer?.askUser;
	assert.ok(ask);
	const questions = [{ header: 'Format', question: 'Which format?', options: [{ label: 'Markdown', description: 'Local note' }] }];
	for (const action of ['ignore', 'stop', 'close']) {
		const controller = new AbortController();
		chat.cancel.mock.mockImplementation(async () => controller.abort());
		const reply: Promise<QuestionResponse> = ask.request(questions, controller.signal);
		const result: Promise<QuestionResponse | undefined> = action === 'ignore' ? reply : assert.rejects(reply, { name: 'AbortError' }).then(() => undefined);
		const choice = await chat.view.findByRole('button', { name: 'Markdown Local note' });
		if (action === 'ignore') chat.click(chat.button('Ignore'));
		else if (action === 'stop') dispatchInDom(() => fireEvent.keyDown(choice, { key: 'Escape' }));
		else chat.setOpen(false);
		assert.deepEqual(await result, action === 'ignore' ? { status: 'ignored' } : undefined);
		if (action === 'close') {
			assert.equal(ask.available(), false);
			chat.setOpen(true);
		}
		assert.equal(chat.view.queryByText('Which format?'), null);
		assert.equal(chat.view.getByRole('textbox'), chat.draft);
	}
	assert.deepEqual(chat.cancel.mock.calls.map(({ arguments: args }) => args), [[active.taskId], [active.taskId]]);
	assert.equal(chat.pause.mock.callCount(), 0);
});

void test('创建卡片跟随目标回复，投递只显示原文卡片及气泡来源', async t => {
	const id = 'main-chat-fixture';
	const model = { providerId: 'fixture-provider', model: 'fixture-model' };
	const target = { id: 'created-chat', title: 'Created chat', latestReply: 'First reply', updatedAt: 1 };
	const source = { conversationId: 'sender-chat', title: 'Sender', sideChat: true as const, sideChatId: 'original-side' };
	const makeReceipt = (status: string) => JSON.stringify({ referenceOnly: true, id: target.id, status });
	const outgoing = runState('tools-turn', 'done', 'Create and send', 'Assistant answer');
	outgoing.messages.splice(1, 0,
		{ role: 'assistant', content: '', toolCalls: [{ id: 'created', name: 'CreateConversation', input: { message: 'Initial request' } },
			{ id: 'sent', name: 'SendConversationMessage', input: { message: 'Exact sent message' } }] },
		{ role: 'tool', content: makeReceipt('started'), toolCallId: 'created', toolName: 'CreateConversation' },
		{ role: 'tool', content: makeReceipt('accepted'), toolCallId: 'sent', toolName: 'SendConversationMessage' },
	);
	const incoming = runState('incoming-turn', 'done', 'First received message', 'Got it');
	incoming.messages.splice(1, 0, { role: 'user', id: 'steer:busy', content: 'Message appended while busy', conversationSource: source });
	const chat = await openMainChat(t, { conversations: [target], runs: [
		{ request: { conversationId: id, instruction: 'Create and send', refs: [] }, model, state: outgoing },
		{ request: { conversationId: id, instruction: 'First received message', refs: [], conversationSource: source }, model, state: incoming },
	] });
	const { view, activity } = chat;
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const created = chat.button('Created chat First reply');
	assert.ok(created.nextElementSibling?.matches('.scribe-assistant-actions'));
	click(created);
	assert.deepEqual(chat.openLinked.mock.calls.at(-1)?.arguments, [{ conversationId: target.id }]);
	dispatchInDom(() => activity.observeReply(target.id, {
		type: 'text-delta', messageId: 'target-reply', contentIndex: 0, text: 'Latest reply',
	}));
	await view.findByRole('button', { name: 'Created chat Latest reply' });
	assert.equal(view.queryByText('Initial request'), null);

	const process = view.container.querySelector<HTMLElement>('.scribe-assistant-turn .scribe-process-summary');
	assert.ok(process);
	// 折叠标题的文字在左侧对齐正文，图标跟在文字后面。
	assert.ok(process.firstElementChild?.matches('.scribe-process-summary-text'));
	assert.ok(process.lastElementChild?.matches('.scribe-ui-icon'));
	click(process);
	click(await view.findByRole('button', { name: 'Chat actions 1' }));
	await waitFor(() => assert.ok(view.getByRole('button', { name: 'Sent a message to a chat' })));
	click(chat.button('Sent a message to a chat'));
	const sent = chat.button('Exact sent message');
	click(sent);
	assert.deepEqual(chat.openLinked.mock.calls.at(-1)?.arguments, [{ conversationId: target.id }]);

	const sources = view.getAllByRole('button', { name: 'Sent by Scribe Ai from another chat' });
	assert.equal(sources.length, 2);
	for (const label of sources) assert.ok(label.nextElementSibling?.matches('.scribe-user-bubble'));
	click(sources[1]!);
	assert.deepEqual(chat.openLinked.mock.calls.at(-1)?.arguments, [source]);

	chat.setConversations([{ ...target, archived: true }]);
	const archived = await view.findByRole<HTMLButtonElement>('button', { name: 'Chat archived' });
	assert.equal(archived, created);
	assert.ok(archived.disabled);
	assert.equal(view.queryByText('Latest reply'), null);
	assert.equal(chat.button('Exact sent message'), sent);
	chat.setConversations([]);
	assert.equal(await view.findByRole('button', { name: 'Chat deleted' }), created);
	assert.equal(chat.button('Exact sent message'), sent);
	assert.equal(view.getAllByRole('button', { name: 'Sent by Scribe Ai from another chat' }).length, 2);
	assert.equal(view.queryByLabelText('Background conversations'), null);
});

void test('投递链接打开原侧聊或所属主聊，并提示目标已归档或删除', async t => {
	mockChatHost(t);
	const host = createRequire(__filename)('obsidian') as Record<string, unknown>;
	host.Plugin = class {};
	const [{ default: ScribeAiPlugin }, { ChatView }, { SideChatView }] = await Promise.all([
		import('../../main'), import('../ChatView'), import('../SideChatView'),
	]);
	t.after(() => document.querySelectorAll('.notice').forEach((node) => node.remove()));
	const side = Object.create(SideChatView.prototype) as InstanceType<typeof SideChatView>;
	Object.defineProperty(side, 'activeSideChatId', { value: 'original-side' });
	const parent = 'parent-chat';
	const link = { conversationId: parent, sideChatId: 'original-side' };
	const sideLeaf = { view: side };
	const view = Object.create(ChatView.prototype) as InstanceType<typeof ChatView>;
	const openSavedConversation = t.mock.fn<InstanceType<typeof ChatView>['openSavedConversation']>(async () => {});
	view.openSavedConversation = openSavedConversation;
	let rows: ConversationSummary[] = [{ id: parent, title: 'Parent chat', updatedAt: 1 }];
	const revealLeaf = t.mock.fn(async (_leaf: object) => {});
	const activateChatView = t.mock.fn(async () => {});
	const sideChatParents = new Map([[sideLeaf, parent]]);
	const plugin = {
		app: { workspace: { revealLeaf, getLeavesOfType: () => [{ view }] } },
		activateChatView, conversationViews: { sideChatParents },
		services: { orchestration: { sessions: { listConversations: async () => rows } } },
	} as unknown as InstanceType<typeof ScribeAiPlugin>;
	const open = () => ScribeAiPlugin.prototype.openLinkedConversation.call(plugin, link);
	await open();
	assert.deepEqual(revealLeaf.mock.calls[0]?.arguments, [sideLeaf]);
	assert.equal(activateChatView.mock.callCount(), 0);
	sideChatParents.delete(sideLeaf);
	await open();
	assert.equal(activateChatView.mock.callCount(), 1);
	assert.deepEqual(openSavedConversation.mock.calls[0]?.arguments, [parent]);
	rows = [{ ...rows[0]!, archived: true }];
	await open();
	assert.equal(document.querySelector('.notice:last-of-type')?.textContent, 'Chat archived');
	rows = [];
	await open();
	assert.equal(document.querySelector('.notice:last-of-type')?.textContent, 'Chat deleted');
	assert.equal(openSavedConversation.mock.callCount(), 1);
	assert.equal(revealLeaf.mock.callCount(), 1);
});

void test('点击插话发送后这一行立即隐藏，被运行中的任务拒绝后删除并提示原因', async t => {
	const chat = await openMainChat(t, { canSteer: true, draft: '原始任务' });
	await chat.start();
	let reject!: (error: Error) => void;
	chat.steer.mock.mockImplementation(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
	// 共享图标按钮以悬停提示作为可达名称；可用时提示就是操作名。
	const steerButtons = () => chat.view.queryAllByRole<HTMLButtonElement>('button', { name: /Send into current task|running task/u });
	const previews = () => Array.from(chat.view.container.querySelectorAll('.scribe-queue-preview'), ({ textContent }) => textContent);
	// 任务运行时主按钮变成停止，排队消息通过表单提交（回车）进入队列。
	const enqueue = () => dispatchInDom(() => chat.draft.form?.requestSubmit());
	chat.setDraft('第一条排队');
	enqueue();
	await waitFor(() => assert.deepEqual(previews(), ['第一条排队']));
	chat.setDraft('第二条排队');
	enqueue();
	await waitFor(() => assert.deepEqual(previews(), ['第一条排队', '第二条排队']));
	const titles: string[] = [];
	steerButtons().forEach(({ title }) => titles.push(title));
	assert.equal(steerButtons().length, 2, titles.join(' | '));

	chat.click(steerButtons()[0]!);
	// 任务尚未答复，这一行就已经隐藏，插话请求同时发出。
	await waitFor(() => assert.deepEqual(previews(), ['第二条排队']));
	assert.equal(chat.steer.mock.callCount(), 1);
	assert.equal(chat.steer.mock.calls[0]?.arguments[1].request.instruction, '第一条排队');

	chat.queued.shift(); // 模拟执行层在回传拒绝原因前完成持久化删除。
	reject(new Error('当前任务无法接受这条插话。'));
	await waitFor(() => assert.equal(document.querySelector('.notice:last-of-type')?.textContent, '当前任务无法接受这条插话。'));
	assert.deepEqual(previews(), ['第二条排队']);
	assert.equal(steerButtons().length, 1);
});

void test('空白聊天不列出侧聊命令，手打 /side 时发送置灰并说明原因，发出第一条消息后恢复', async t => {
	const chat = await openMainChat(t);
	const outer = within(document.body);
	const type = (value: string) => dispatchInDom(() => fireEvent.change(chat.draft, {
		target: { value, selectionStart: value.length, selectionEnd: value.length },
	}));
	type('/');
	const menu = await outer.findByRole('listbox', { name: 'Slash commands' });
	assert(!within(menu).queryByRole('option', { name: /^Side/u }));
	type('/side');
	await waitFor(() => assert(chat.button('Open side chat').disabled));
	assert.equal(document.querySelector('.scribe-chat-error')?.textContent, 'Send a message before opening a side chat.');
	assert.equal(chat.submit.mock.callCount(), 0);

	type('第一条消息');
	const active = await chat.start();
	const [request] = chat.submit.mock.calls[0]?.arguments ?? [];
	assert.ok(request);
	const complete = runState(active.taskId, 'done', '第一条消息', '已回复');
	chat.save([{ request, model: chat.model, state: complete }]);
	active.finish(complete);
	await waitFor(() => assert(chat.view.getByText('已回复')));
	type('/');
	const restored = await outer.findByRole('listbox', { name: 'Slash commands' });
	assert(within(restored).getByRole('option', { name: /^Side/u }));
	type('/side');
	await waitFor(() => assert(!chat.button('Open side chat').disabled));
	assert.equal(document.querySelector('.scribe-chat-error'), null);
});

void test('同一窗口接收后台回答时逐段可见，切换任务保留旧轮次，结束后采用保存版本', async t => {
	const model = { providerId: 'fixture-provider', model: 'fixture-model' };
	const saved = (id: string, answer: string): SavedRun => {
		const request = { conversationId: 'main-chat-fixture', instruction: '原问题 ' + id, refs: [] };
		return { request, model, state: runState(id, 'done', request.instruction, answer) };
	};
	let runs = [saved('a', '回答甲'), saved('b', '回答乙')];
	const chat = await openMainChat(t, { runs });
	const { activity, view, conversation } = chat;
	chat.setDraft('保留输入');
	for (const id of ['a', 'b']) {
		const run = runs.find(item => item.state.taskId === id)!;
		const other = runs.find(item => item !== run)!;
		const bridge = activity.start(conversation.id, 'other-chat', '后台回答', run.request, model, id);
		bridge.observer.onEvent?.({ type: 'state', state: runState(id, 'running', run.request.instruction) });
		const pieces = ['新说明 ' + id, '，第二段'];
		let text = '';
		for (const part of pieces) {
			text += part;
			bridge.observer.onEvent?.({ type: 'text-delta', messageId: 'assistant:' + id + ':1', contentIndex: 0, text: part });
			await waitFor(() => assert.ok(view.container.textContent?.includes(text)));
			assert.equal(view.getAllByText(run.request.instruction).length, 1);
			assert.ok(view.getByText(other.request.instruction));
			assert.equal(view.container.querySelectorAll('.scribe-chat-run').length, runs.length);
		}
		const done = saved(id, '已保存的回答 ' + id);
		runs = runs.map(item => item === run ? done : item);
		chat.save(runs);
		bridge.finish(done.state);
		await view.findByText('已保存的回答 ' + id);
		await waitFor(() => assert.equal(view.container.querySelectorAll('.scribe-chat-run').length, 2));
		assert.equal(view.getAllByText(done.request.instruction).length, 1);
		assert.equal(chat.draft.value, '保留输入');
	}
});

void test('从非 Markdown 编辑器发起对话时附带原文件，旧的敏感引用不会自动跟进', async t => {
	const note = { path: 'src/main.py', attachNote: true, async onSend() {}, async verify() {} };
	const chat = await openMainChat(t, { note, runs: [{
		request: { conversationId: 'main-chat-fixture', instruction: 'Question', refs: [{ path: '.env' }, { path: 'src/main.py' }] },
		state: runState('previous', 'done', 'Question', 'Answer'), model: { providerId: 'fixture-provider', model: 'fixture-model' },
	}] });
	chat.setDraft('Explain this file');
	const active = await chat.start();
	const [request] = chat.submit.mock.calls[0]?.arguments ?? [];
	assert.equal(request?.conversationKind, 'dialog');
	assert.deepEqual(request?.refs, [{ kind: 'file', path: 'src/main.py', editorText: true }]);
	active.finish(runState(active.taskId, 'cancelled'));
});

void test('敏感文件对话取消后保留草稿和引用的选区，明确同意后只发送该选区', async t => {
	const path = 'config/.env.local';
	const quote = 'selected line';
	const onSend = t.mock.fn(async () => {});
	const chat = await openMainChat(t, { note: { path, attachNote: false, quote, onSend,
		async verify() {
			const { confirmEditorSend } = await import('../editorSend');
			await confirmEditorSend({ modalHost: confirmation } as unknown as import('obsidian').App, path);
		} } });
	const confirmation = document.body.createDiv();
	t.after(() => confirmation.remove());
	chat.setDraft('Explain this selection');
	const send = async () => {
		chat.click(chat.button('Submit'));
		await waitFor(() => assert.ok(confirmation.textContent.includes(path)));
	};
	await send();
	chat.click(confirmation.querySelector<HTMLButtonElement>('button')!);
	await waitFor(() => assert.ok(chat.view.container.textContent.includes('Cancelled')));
	assert.equal(chat.submit.mock.callCount(), 0);
	assert.equal(onSend.mock.callCount(), 0);
	assert.equal(chat.draft.value, 'Explain this selection');
	await send();
	chat.click(confirmation.querySelector<HTMLButtonElement>('.mod-warning')!);
	await waitFor(() => assert.equal(chat.submit.mock.callCount(), 1));
	assert.equal(onSend.mock.callCount(), 1);
	const request = chat.submit.mock.calls[0]?.arguments[0];
	assert.deepEqual(request?.refs, []);
	assert.deepEqual(request?.chatQuotes, [quote]);
});
