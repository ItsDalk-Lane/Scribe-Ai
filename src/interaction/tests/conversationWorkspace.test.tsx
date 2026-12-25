import { fireEvent, dispatchInDom, renderInDom } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { App } from 'obsidian';
import type { ConversationSummary, SessionController, Workspace } from '../../types';
import type { WorkspaceGroup } from '../../orchestration/workspace';
import { PortalProvider } from '../../ui/host/PortalProvider';
import { mockModalHost } from './modalHost';

void test('dropping a workspace folder stages it in the dialog until Create workspace is pressed', async t => {
	mockModalHost(t);
	const { ConversationWorkspace } = await import('../components/ConversationWorkspace');
	const { container: modalHost } = renderInDom(t, null);
	const parent = await realpath(await mkdtemp(join(tmpdir(), 'scribe-workspace-controls-')));
	t.after(() => rm(parent, { recursive: true, force: true }));
	const vault = join(parent, 'Vault');
	const folder = join(parent, 'Sandbox');
	await Promise.all([mkdir(vault), mkdir(folder)]);
	const current = { path: vault, name: 'Vault' };
	const workspace: Workspace = { mode: 'directory', path: folder };
	const add = t.mock.fn(async () => workspace);
	const select = t.mock.fn(async (_path: string, _workspace?: Workspace) => {});
	const app = { modalHost, keymap: {}, vault: { adapter: { getBasePath: () => vault } } } as unknown as App;
	const sessions = {
		previewWorkspace: async (path: string) => { assert.equal(path, folder); return { workspace }; },
		addWorkspace: add,
	} as unknown as SessionController;
	const view = renderInDom(t, <PortalProvider root={modalHost}><ConversationWorkspace app={app} sessions={sessions}
		current={current} paths={[current]} disabled={false} locked={false} onSelect={select} onError={cause => assert.fail(String(cause))} /></PortalProvider>);
	const page = within(view.container.ownerDocument.body);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	click(view.getByRole('button', { name: 'Workspace · Vault' }));
	click(await page.findByRole('button', { name: 'Create workspace' }));
	const modal = within(modalHost);
	const dropTarget = await modal.findByRole('button', { name: /Choose folder/u });
	assert.ok(modal.getByRole<HTMLButtonElement>('button', { name: 'Create workspace' }).disabled);
	dispatchInDom(() => fireEvent.drop(dropTarget, { dataTransfer: { files: [], getData: () => pathToFileURL(folder).href } }));
	await modal.findByText('Sandbox');
	assert.equal(add.mock.callCount(), 0);
	assert.equal(select.mock.callCount(), 0);
	click(modal.getByRole('button', { name: 'Create workspace' }));
	await waitFor(() => assert.ok(!modal.queryByRole('dialog'), 'the dialog should close after creation'));
	assert.deepEqual(add.mock.calls.map(({ arguments: args }) => args), [[folder]]);
	assert.deepEqual(select.mock.calls.map(({ arguments: args }) => args), [[folder, workspace]]);
});

void test('工作区菜单用同一个编辑弹窗增补目录，并在删除确认前把归档计入范围', async t => {
	mockModalHost(t);
	const { WorkspaceConversationList } = await import('../components/ChatNavigation');
	const { container: modalHost } = renderInDom(t, null);
	const parent = await realpath(await mkdtemp(join(tmpdir(), 'scribe-edit-workspace-')));
	t.after(() => rm(parent, { recursive: true, force: true }));
	const vault = join(parent, 'Vault');
	const extra = join(parent, 'Second folder');
	await Promise.all([mkdir(vault), mkdir(extra)]);
	const group = { id: join(parent, 'First folder'), folders: [join(parent, 'First folder')] };
	const rows: ConversationSummary[] = [{ id: 'archived', title: 'Archived chat', updatedAt: 1, workspacePath: group.id, archived: true }];
	const edit = t.mock.fn(async (_group: WorkspaceGroup, _paths: string[]) => {});
	const remove = t.mock.fn(async () => {});
	const app = { modalHost, keymap: {}, vault: { adapter: { getBasePath: () => vault } } } as unknown as App;
	const sessions = {
		previewWorkspace: async (path: string) => ({ workspace: { mode: 'directory', path } }),
		editWorkspaceGroup: edit, pinWorkspaceGroup: async () => {}, workspaceConversations: async () => rows, deleteWorkspaceGroup: remove,
	} as unknown as SessionController;
	const view = renderInDom(t, <PortalProvider root={modalHost}><WorkspaceConversationList app={app} conversations={[]}
		conversationId="" disabled={false} onSelect={() => {}} onArchive={() => {}} onRename={async () => true} onDelete={() => {}}
		groups={{ items: [{ id: vault, folders: [vault] }, group], activePath: group.id, sessions, onNew: () => {} }} /></PortalProvider>);
	const modal = within(modalHost);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	async function choose(name: string) {
		const button = view.getByRole('button', { name: 'Workspace actions for First folder' });
		button.focus();
		click(button);
		const item = await waitFor(() => {
			const items = Array.from(view.container.ownerDocument.querySelectorAll<HTMLElement>('.scribe-workspace-actions-menu [role="menuitem"]'));
			const target = items.find(element => element.textContent === name);
			assert.ok(target, `Workspace menu should contain ${name}`);
			return target;
		});
		item.focus();
		click(item);
	}
	await choose('Edit workspace');
	assert.ok(await modal.findByText('First folder'));
	const body = modalHost.querySelector('.scribe-workspace-create-body');
	assert.ok(body);
	dispatchInDom(() => fireEvent.drop(body, { dataTransfer: { files: [], getData: () => pathToFileURL(extra).href } }));
	assert.ok(await modal.findByText('Second folder'));
	assert.equal(edit.mock.callCount(), 0);
	click(modal.getByRole('button', { name: 'Save' }));
	await waitFor(() => assert.ok(!modal.queryByRole('dialog'), modalHost.textContent ?? 'The editor should close'));
	assert.deepEqual(edit.mock.calls[0]?.arguments, [group, [...group.folders, extra]]);
	await choose('Delete workspace');
	assert.ok(await modal.findByText(/1, including archived chats/u));
	click(modal.getByRole('button', { name: 'Cancel' }));
	assert.equal(remove.mock.callCount(), 0);

	rows.push({ id: 'active', title: 'Active chat', updatedAt: 2, workspacePath: group.id });
	const copies = [];
	for (const { id } of rows) {
		const directory = join(vault, '.scribe-ai', 'conversations', id, 'backups', 'task');
		await mkdir(directory, { recursive: true });
		const path = join(directory, 'a'.repeat(64) + '.bak');
		await writeFile(path, id);
		copies.push(path);
	}
	await choose('Delete workspace');
	assert.ok(await modal.findByText(/2, including archived chats/u));
	assert.ok(modal.getByText(/2 file backup/u));
	assert.ok(modal.getByRole('button', { name: 'Save backups elsewhere' }));
	click(modal.getByRole('button', { name: 'Cancel' }));
	assert.equal(remove.mock.callCount(), 0);
	assert.deepEqual(await Promise.all(copies.map(path => readFile(path, 'utf8'))), ['archived', 'active']);
});
