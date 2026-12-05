import { fireEvent, dispatchInDom, renderInDom } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { App } from 'obsidian';
import type { SessionController, Workspace } from '../../types';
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
