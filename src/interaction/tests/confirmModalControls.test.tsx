import { createConversationActivity } from '../../orchestration/conversationActivity';
import { dispatchInDom, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { mockModalHost } from './modalHost';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import type { App } from 'obsidian';

type HostButton = HTMLButtonElement & { clickResult?: Promise<void> };

void test('chat removal confirmation uses shared content and saves the checkbox choice only after confirmation', async t => {
	mockModalHost(t);
	const { default: Chat } = await import('../App');
	const { confirmAction } = await import('../ConfirmModal');
	const doc = testWindow.document as unknown as Document;
	const hostView = renderInDom(t, <Button>History</Button>);
	const dialogs = within(hostView.container);
	const app = { modalHost: hostView.container } as unknown as App;
	const historyButton = hostView.getByRole<HTMLButtonElement>('button', { name: 'History' });
	const noop = () => {};
	const saveSettings = t.mock.fn(async () => {});
	let finishDelete = () => {};
	const pendingDelete = new Promise<void>(resolve => { finishDelete = resolve; });
	const onDelete = t.mock.fn((_id: string, _expected?: import('../../types').ConversationSummary) => pendingDelete);
	const settings = { providerModels: {}, providerId: '', model: '', thinkingByModel: {}, confirmChatRemoval: true, communication: { credentialIds: {} } };
	const plugin = {
		app: { secretStorage: { getSecret: () => null, setSecret: () => {} } },
		activeNote: { note: () => null },
		services: {
			app, settings, orchestration: { sessions: { activity: createConversationActivity() }, conversations: { load: async () => ({ runs: [] }), chatTasks: { list: async () => [], subscribe: () => noop } } },
			communication: { models: {}, modelCatalog: { subscribeProtocols: () => noop } },
			localState: { restoreGoal: async () => ({}) }, tools: {},
		},
		subscribeSettings: () => noop, saveSettings,
	} as unknown as ScribeAiPlugin;
	const view = renderInDom(t, <Chat plugin={plugin}
		historyTrigger={{ button: historyButton, registerToggle: noop }}
		conversation={{ id: 'active', runs: [] }} conversations={[{ id: 'fixture', title: 'Fixture chat', updatedAt: 1 }]}
		mode="ask" onModeChange={noop} selected open initialError="" onNew={noop} onFork={noop} onActivity={noop}
		onArchive={async () => {}} onOpen={async () => {}} onRename={async () => true} onDelete={onDelete} onRefresh={async () => {}} />);
	const remove = view.getByRole('button', { name: 'Delete chat Fixture chat' });
	const openRemoval = () => {
		dispatchInDom(() => remove.click());
		return dialogs.getByRole('dialog');
	};
	const first = openRemoval();
	const cancel = within(first).getByRole('button', { name: 'Cancel' });
	const box = within(first).getByRole<HTMLInputElement>('checkbox', { name: 'Don’t ask again' });
	assert.equal(first.querySelector('.modal-title')?.textContent, 'Delete chat');
	const message = first.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body p');
	assert.ok(message, 'The host body uses the shared dialog layout');
	assert.equal(message.textContent,
		'Permanently delete “Fixture chat” and all of its messages? This cannot be undone. Its side chat will also close and any unsent side-chat draft will be lost.');
	assert.equal(first.querySelector('.scribe-ui-dialog-actions')?.children.length, 2);
	assert.equal(doc.activeElement, cancel);
	assert.ok(box.classList.contains('scribe-ui-checkbox'));
	assert.equal(box.dataset.shape, 'square');
	assert.equal(box.checked, false);
	box.labels?.[0]?.click();
	assert.equal(box.checked, true);
	assert.equal(settings.confirmChatRemoval, true);
	cancel.click();
	await new Promise<void>(resolve => testWindow.requestAnimationFrame(() => resolve()));
	assert.equal(dialogs.queryByRole('dialog'), null);
	assert.equal(doc.activeElement, remove);
	assert.equal(onDelete.mock.callCount(), 0);
	assert.equal(saveSettings.mock.callCount(), 0);

	const reopened = within(openRemoval());
	const nextBox = reopened.getByRole<HTMLInputElement>('checkbox', { name: 'Don’t ask again' });
	assert.equal(nextBox.checked, false);
	nextBox.click();
	const confirm = reopened.getByRole<HostButton>('button', { name: 'Delete chat' });
	assert.ok(confirm.classList.contains('mod-warning'));
	dispatchInDom(() => { confirm.click(); confirm.click(); });
	assert.equal(confirm.disabled, true);
	assert.equal(reopened.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled, false);
	// 删除仍在核对操作版本时，不能提前保存永久跳过确认的选择。
	assert.equal(settings.confirmChatRemoval, true);
	assert.equal(saveSettings.mock.callCount(), 0);
	assert.deepEqual(onDelete.mock.calls.map(call => call.arguments), [['fixture', { id: 'fixture', title: 'Fixture chat', updatedAt: 1 }]]);
	assert.ok(dialogs.getByRole('dialog'));
	finishDelete();
	await confirm.clickResult;
	assert.equal(settings.confirmChatRemoval, false);
	assert.equal(saveSettings.mock.callCount(), 1);
	assert.equal(dialogs.queryByRole('dialog'), null);
	assert.equal(confirm.disabled, false);

	const failure = new Error('Fixture failure');
	const onClose = t.mock.fn();
	const close = confirmAction(app, { title: 'Other action', message: 'Other prompt', cancelText: 'Cancel', confirmText: 'Confirm',
		items: { label: 'Chats to delete', entries: ['Current chat', 'Older chat (archived)'] },
		onConfirm: () => Promise.reject(failure), onClose });
	assert.equal(dialogs.queryByRole('checkbox'), null);
	const list = dialogs.getByRole('list', { name: 'Chats to delete' });
	assert.deepEqual(within(list).getAllByRole('listitem').map(item => item.textContent), ['Current chat', 'Older chat (archived)']);
	const retry = dialogs.getByRole<HostButton>('button', { name: 'Confirm' });
	retry.click();
	assert.equal(retry.disabled, true);
	await assert.rejects(Promise.resolve(retry.clickResult), failure);
	assert.equal(retry.disabled, false);
	assert.equal(onClose.mock.callCount(), 0);
	assert.ok(retry.isConnected);
	close();
	assert.equal(onClose.mock.callCount(), 1);
	assert.equal(dialogs.queryByRole('dialog'), null);
});
