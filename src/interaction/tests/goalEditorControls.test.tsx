import { renderInDom } from '../../ui/tests/renderInDom';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import type { App } from 'obsidian';
import type { LocalState } from '../../orchestration/storage/localState';
import { createChatGoalScheduler } from '../../orchestration/chatGoalScheduler';
import type { ConversationStore } from '../../types';
import type { ChatGoal } from '../../orchestration/chatGoal';
import type { SlashUi } from '../slashUi';
import { mockModalHost } from './modalHost';

void test('goal editing keeps host controls and preserves native and slash form results', async t => {
	mockModalHost(t);
	const { useChatGoal } = await import('../useChatGoal');
	const { default: ChatGoalStatus } = await import('../components/ChatGoalStatus');
	const { container: modalHost } = renderInDom(t, null);
	const dialogs = within(modalHost);
	const app = { modalHost } as unknown as App;
	let stored: ChatGoal | undefined = {
		objective: 'Review notes', criteria: ['First', 'Second'], status: 'paused', reason: 'manual',
		usedRounds: 1, totalRounds: 2, refs: [{ path: 'Notes.md' }], evidence: 'Older evidence', plan: 'Older plan',
		progress: { checks: [{ criterion: 'First', evidence: 'Older check' }], remaining: ['Second'] },
	};
	let write: Promise<void> | undefined;
	const saveGoal = t.mock.fn<ConversationStore['saveGoal']>(async (_id, goal) => {
		await write;
		stored = goal ?? undefined;
	});
	const store = { loadGoal: async () => stored, saveGoal };
	const readState = () => ({
		restoreGoal: async () => ({ goal: await store.loadGoal(), migrated: false }),
	} as unknown as LocalState);
	const start = t.mock.fn(async () => undefined);
	const stopRunning = t.mock.fn();
	const onDefinitionChange = t.mock.fn();
	let edit = async (_ui?: SlashUi) => false;
	let reload = () => {};
	const makeGoals = () => createChatGoalScheduler({ store, localState: readState() });
	function Editor() {
		const [goals, setGoals] = useState(makeGoals);
		reload = () => setGoals(makeGoals());
		const goal = useChatGoal({ app, goals, conversationId: 'fixture',
			isOpen: true, canContinue: false, start, stopRunning, onDefinitionChange });
		edit = (ui) => goal.command('edit', ui);
		return <><ChatGoalStatus goal={goal} /><div data-testid="slash-panel" /></>;
	}
	const view = renderInDom(t, <Editor />);
	const nativeEdit = await view.findByRole('button', { name: 'Edit' });
	const slash = view.getByTestId('slash-panel');
	const title = t.mock.fn<(text: string) => void>();
	const ui: Pick<SlashUi, 'custom'> = {
		custom: (text, draw) => new Promise(resolve => {
			title(text);
			draw(slash, value => { slash.replaceChildren(); resolve(value); });
		}),
	};
	const openSlash = () => edit(ui as SlashUi);
	const objective = (host: HTMLElement) => within(host).getByRole<HTMLTextAreaElement>('textbox', { name: 'Objective' });
	const criteria = (host: HTMLElement) => within(host).getByRole<HTMLTextAreaElement>('textbox', { name: 'Acceptance criteria (one per line)' });
	const button = (host: HTMLElement, name: string) => within(host).getByRole('button', { name });

	nativeEdit.click();
	const modal = dialogs.getByRole('dialog');
	const body = modal.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body');
	const actions = modal.querySelector('.scribe-ui-dialog-layout > .scribe-ui-dialog-actions');
	assert.ok(body && actions, 'The native form uses the shared dialog body and actions');
	assert.equal(modal.querySelector('.modal-title')?.textContent, 'Chat goal');
	assert.equal(body.querySelectorAll(':scope > .setting-item').length, 2);
	assert.equal(actions.querySelectorAll(':scope > .setting-item').length, 1);
	assert.ok(button(modal, 'Save').classList.contains('mod-cta'));
	assert.match(body.textContent ?? '', /the same model reviews its evidence in a separate, metered request/u);
	const field = objective(modal);
	await Promise.resolve();
	assert.ok(field.ownerDocument.activeElement === field);
	assert.equal(field.value, 'Review notes');
	assert.equal(field.getAttribute('rows'), '4');
	assert.equal(field.maxLength, 8_000);
	assert.equal(criteria(modal).value, 'First\nSecond');
	assert.equal(criteria(modal).getAttribute('rows'), '3');
	field.value = ' ';
	button(modal, 'Save').click();
	assert.match(within(modal).getByRole('alert').textContent ?? '', /Enter a goal, up to 20 acceptance criteria/u);
	assert.equal(criteria(modal).value, 'First\nSecond');
	field.value = 'Review notes';
	const invalidCriteria = Array.from({ length: 21 }, (_, index) => 'Criterion ' + (index + 1)).join('\n');
	criteria(modal).value = invalidCriteria;
	button(modal, 'Save').click();
	assert.ok(modal.isConnected);
	assert.equal(criteria(modal).value, invalidCriteria);
	assert.equal(await openSlash(), false);
	assert.equal(title.mock.callCount(), 0);
	button(modal, 'Cancel').click();
	await setImmediate();
	assert.ok(!dialogs.queryByRole('dialog'));
	assert.equal(saveGoal.mock.callCount(), 0);

	nativeEdit.click();
	const reopened = dialogs.getByRole('dialog');
	assert.equal(objective(reopened).value, 'Review notes');
	criteria(reopened).value = ' Second \r\n First \n\nSecond';
	button(reopened, 'Save').click();
	await setImmediate();
	assert.ok(!dialogs.queryByRole('dialog'));
	assert.deepEqual(stored?.criteria, ['Second', 'First']);
	assert.deepEqual(stored?.refs, [{ path: 'Notes.md' }]);
	assert.equal(stored?.evidence, undefined);
	assert.equal(stored?.progress, undefined);
	assert.equal(stored?.plan, undefined);

	const cancel = openSlash();
	assert.deepEqual(title.mock.calls.map(call => call.arguments), [['Chat goal']]);
	assert.deepEqual(Array.from(slash.children, node => node.className),
		['setting-item', 'setting-item', 'scribe-chat-error', 'setting-item']);
	assert.ok(!dialogs.queryByRole('dialog'));
	const slashField = objective(slash);
	await Promise.resolve();
	assert.ok(slashField.ownerDocument.activeElement === slashField);
	slashField.value = 'Unsaved goal';
	button(slash, 'Cancel').click();
	assert.equal(await cancel, false);
	assert.equal(slash.childElementCount, 0);
	assert.equal(saveGoal.mock.callCount(), 1);

	const defaultCriteria = openSlash();
	objective(slash).value = '  Review again  ';
	criteria(slash).value = ' \n ';
	button(slash, 'Save').click();
	assert.equal(await defaultCriteria, true);
	assert.deepEqual(stored?.criteria, ['Review again']);

	let rejectWrite = (_cause: Error) => {};
	write = new Promise<void>((_resolve, reject) => { rejectWrite = reject; });
	const failed = openSlash();
	objective(slash).value = 'Failed edit';
	button(slash, 'Save').click();
	await setImmediate();
	assert.equal(await openSlash(), false);
	rejectWrite(new Error('Fixture store rejected the write'));
	assert.equal(await failed, false);
	write = undefined;
	assert.equal(stored?.objective, 'Review again');
	assert.match((await view.findByRole('alert')).textContent ?? '', /The goal could not be saved/u);

	// 切换后的目标可能与旧目标同名，编辑框仍只属于打开它的那次挂载。
	const sameTitle = openSlash();
	flushSync(reload);
	await view.findByRole('button', { name: /Paused Review again/u });
	objective(slash).value = 'Wrong conversation';
	button(slash, 'Save').click();
	await assert.rejects(sameTitle, /The goal changed. Open the editor again./u);
	assert.equal(stored?.objective, 'Review again');
	assert.equal(saveGoal.mock.callCount(), 3);

	const stale = openSlash();
	assert.equal(objective(slash).value, 'Review again');
	assert.ok(stored);
	stored = { ...stored, objective: 'Replacement goal', criteria: ['Replacement check'] };
	flushSync(reload);
	await view.findByRole('button', { name: /Paused Replacement goal/u });
	objective(slash).value = 'Stale draft';
	button(slash, 'Save').click();
	await assert.rejects(stale, /The goal changed. Open the editor again./u);
	assert.equal(stored.objective, 'Replacement goal');
	assert.equal(slash.childElementCount, 0);
	assert.equal(saveGoal.mock.callCount(), 3);
	assert.equal(onDefinitionChange.mock.callCount(), 2);
	assert.equal(start.mock.callCount(), 0);
	assert.equal(stopRunning.mock.callCount(), 0);
});
