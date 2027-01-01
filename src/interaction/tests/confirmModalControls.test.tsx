import { createChatGoalScheduler } from '../../orchestration/chatGoalScheduler';
import { createConversationActivity } from '../../orchestration/conversationActivity';
import { dispatchInDom, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import { Button } from '../../ui/Button';
import { waitFor, within } from '@testing-library/react/pure';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
	const vault = await mkdtemp(join(tmpdir(), 'scribe-delete-confirm-'));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const app = { modalHost: hostView.container, vault: { adapter: { getBasePath: () => vault } } } as unknown as App;
	const historyButton = hostView.getByRole<HTMLButtonElement>('button', { name: 'History' });
	const noop = () => {};
	const saveSettings = t.mock.fn(async () => {});
	let finishDelete = () => {};
	const pendingDelete = new Promise<void>(resolve => { finishDelete = resolve; });
	const onDelete = t.mock.fn((_id: string, _expected?: import('../../types').ConversationSummary) => pendingDelete);
	const settings = { providerModels: {}, providerId: '', model: '', thinkingByModel: {}, confirmChatRemoval: true, confirmChatDeletion: true, communication: { credentialIds: {} } };
	const goals = createChatGoalScheduler({ store: { loadGoal: async () => undefined, saveGoal: async () => {} } });
	const plugin = {
		app: { secretStorage: { getSecret: () => null, setSecret: () => {} } },
		activeNote: { note: () => null },
		services: {
			app, settings, orchestration: { sessions: { activity: createConversationActivity(), goals }, conversations: { load: async () => ({ runs: [] }), chatTasks: { list: async () => [], subscribe: () => noop } } },
			communication: { models: {}, modelCatalog: { subscribeProtocols: () => noop } },
			localState: {}, tools: {},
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
		return dialogs.findByRole('dialog');
	};
	const first = await openRemoval();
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

	const reopened = within(await openRemoval());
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
	await waitFor(() => assert.equal(onDelete.mock.callCount(), 1));
	assert.deepEqual(onDelete.mock.calls.map(call => call.arguments), [['fixture', { id: 'fixture', title: 'Fixture chat', updatedAt: 1 }]]);
	assert.ok(dialogs.getByRole('dialog'));
	finishDelete();
	await confirm.clickResult;
	assert.equal(settings.confirmChatRemoval, true);
	assert.equal(settings.confirmChatDeletion, false);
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

void test('跳过归档提示后仍确认删除，有备份时可先另存，取消和备份变化均不删除', async t => {
	mockModalHost(t);
	const { confirmHistoryAction } = await import('../confirmHistoryAction');
	const vault = await mkdtemp(join(tmpdir(), 'scribe-delete-backup-'));
	t.after(() => rm(vault, { recursive: true, force: true }));
	const directory = join(vault, '.scribe-ai', 'conversations', 'fixture', 'backups', 'task');
	const name = 'a'.repeat(64) + '.bak';
	const destination = join(vault, 'export');
	const host = renderInDom(t, <Button>History</Button>);
	const dialogs = within(host.container);
	const app = { modalHost: host.container, vault: { adapter: { getBasePath: () => vault } } };
	const settings = { confirmChatRemoval: true, confirmChatDeletion: true };
	const receipt = 'Deleted notes/原笔记.md.\nBacked up the original before deletion to .scribe-ai/conversations/fixture/backups/task/' + name + '.';
	const runs = [{ state: { taskId: 'task', status: 'completed', messages: [
		{ role: 'tool', toolName: 'DeleteFile', isError: false, content: receipt },
	] } }];
	const plugin = { services: { app, settings, orchestration: { conversations: { load: async () => ({ runs }) } } },
		saveSettings: async () => {} } as unknown as ScribeAiPlugin;
	const action = t.mock.fn(async () => true);
	const show = async (operation: 'archive' | 'delete') => {
		confirmHistoryAction(plugin, { id: 'fixture', title: 'Chat', updatedAt: 1 }, operation, action, () => {});
		return within(await dialogs.findByRole('dialog'));
	};
	const archive = await show('archive');
	archive.getByRole('checkbox').click();
	const accept = archive.getByRole<HostButton>('button', { name: 'Archive chat' });
	accept.click();
	await accept.clickResult;
	assert.equal(settings.confirmChatRemoval, false);
	assert.equal(settings.confirmChatDeletion, true);
	const first = await show('delete');
	first.getByRole('button', { name: 'Cancel' }).click();
	assert.equal(action.mock.callCount(), 1);
	settings.confirmChatDeletion = false;
	await mkdir(directory, { recursive: true });
	await mkdir(destination);
	await writeFile(join(directory, name), 'raw bytes');
	const review = await show('delete');
	assert.ok(review.getByText(/1 file backup/u));
	assert.equal(review.queryByRole('checkbox'), null);
	Object.assign(testWindow, { electronWindow: {}, electron: { remote: { dialog: {
		showOpenDialog: async () => ({ canceled: false, filePaths: [destination] }),
	} } } });
	t.after(() => { Object.assign(testWindow, { electronWindow: undefined, electron: undefined }); });
	const save = review.getByRole<HostButton>('button', { name: 'Save backups elsewhere' });
	save.click();
	await save.clickResult;
	const [copy] = await readdir(destination);
	assert.equal(await readFile(join(destination, copy!, 'fixture', 'task', name), 'utf8'), 'raw bytes');
	assert.deepEqual(JSON.parse(await readFile(join(destination, copy!, 'index.json'), 'utf8')), [
		{ file: 'fixture/task/' + name, bytes: 9, original: 'notes/原笔记.md' },
	]);
	review.getByRole('button', { name: 'Cancel' }).click();
	assert.equal(await readFile(join(directory, name), 'utf8'), 'raw bytes');
	assert.equal(action.mock.callCount(), 1);
	const changed = await show('delete');
	await writeFile(join(directory, 'b'.repeat(64) + '.bak'), 'new');
	const remove = changed.getByRole<HostButton>('button', { name: 'Delete chat' });
	remove.click();
	await remove.clickResult;
	assert.equal(action.mock.callCount(), 1);
});
