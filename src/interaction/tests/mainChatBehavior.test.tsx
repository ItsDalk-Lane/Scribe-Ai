import { createHostButton } from '../../ui/host/nativeControls';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { configure, getConfig, waitFor } from '@testing-library/react/pure';
import type { ComponentProps } from 'react';
import type MainChat from '../App';
import type { ConversationSnapshot, RunState, SavedRun, SessionController, SubagentSnapshot } from '../../types';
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

async function openMainChat(t: TestContext, options: { runs?: SavedRun[]; draft?: string } = {}) {
	mockChatHost(t);
	const { default: App } = await import('../App');
	const { DEFAULT_SETTINGS } = await import('../../orchestration/settings/defaults');
	const conversation: ConversationSnapshot = { id: 'main-chat-fixture', runs: options.runs ?? [] };
	const model = { providerId: 'fixture-provider', model: 'fixture-model' };
	const agents: SubagentSnapshot = { agents: [], requests: [] };
	const lifecycle: string[] = [];
	const subscribed = (name: string) => {
		lifecycle.push(`subscribe:${name}`);
		return () => { lifecycle.push(`release:${name}`); };
	};
	let saved = conversation;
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
	const load = t.mock.fn(async (_id: string) => saved);
	const onOpen = t.mock.fn<ChatProps['onOpen']>(async () => {});
	const onRefresh = t.mock.fn<ChatProps['onRefresh']>(async () => {});
	const onActivity = t.mock.fn<ChatProps['onActivity']>(() => { lifecycle.push('activity'); });
	const historyToggle = t.mock.fn<ChatProps['historyTrigger']['registerToggle']>();
	const plugin = {
		activeNote: { note: () => null },
		subscribeSettings: () => subscribed('settings'),
		services: {
			app: { workspace: { getActiveFile: () => null } },
			settings: { ...DEFAULT_SETTINGS, ...model, providerModels: { [model.providerId]: [model.model] } },
			communication: {
				models: { providers: () => [{ id: model.providerId, label: 'Fixture provider' }], thinkingOptions: () => ({ levels: [] }) },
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
				timelineExpanded: () => new Set(),
				restoreGoal: async () => {
					lifecycle.push('restore goal');
					return { goal: undefined, migrated: false };
				},
			},
			orchestration: {
				sessions: {
					submit, cancel, pause, canSteer: () => false,
					subagents: {
						subscribe: () => subscribed('subagents'),
						snapshot: () => agents,
						load: async () => { lifecycle.push('load subagents'); },
					},
				},
				conversations: {
					load,
					chatTasks: { list: async () => [], subscribe: () => subscribed('task list') },
				},
				skills: { scope: () => ['fixture-scope'], notePaths: () => [] },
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
	const view = renderInDom(t, <App plugin={plugin as unknown as ChatProps['plugin']}
		historyTrigger={{ button: historyButton, registerToggle: historyToggle }}
		conversation={conversation} mode="ask" selected open initialError=""
		initialDraft={options.draft ? { instruction: options.draft } : undefined}
		conversations={[
			{ id: 'recent-fixture', title: 'Recent fixture conversation', updatedAt: 1 },
			{ id: 'archived-fixture', title: 'Archived fixture conversation', updatedAt: 1, archived: true },
		]}
		onNew={() => {}} onArchive={async () => {}} onOpen={onOpen} onRename={async () => true}
		onDelete={async () => {}} onRefresh={onRefresh} onFork={() => {}} onModeChange={() => {}} onActivity={onActivity}
	/>);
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
		view, draft, setDraft, start, click, button, lifecycle, conversation, model, onOpen, onActivity, submit,
		onRefresh, load, cancel, pause, historyToggle, save: (runs: SavedRun[]) => { saved = { ...conversation, runs }; },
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
	assert.deepEqual(request, { conversationId: conversation.id, instruction: prompt, refs: [], skillScope: ['fixture-scope'], skillNotePaths: [] });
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
