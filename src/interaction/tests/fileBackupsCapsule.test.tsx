import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { configure, getConfig, waitFor, within } from '@testing-library/react/pure';
import type { App } from 'obsidian';
import { useState } from 'react';
import type { RunState } from '../../types';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';

void test('the backup capsule opens a saved copy’s folder and rejects a redirected folder', async t => {
	mockModalHost(t);
	const originalConfig = getConfig();
	configure({ getElementError: message => new Error(message ?? 'Unexpected backup DOM') });
	t.after(() => configure(originalConfig));
	const electron = registerHooks({
		resolve: (id, context, next) => id === 'electron'
			? { url: 'test:backup-electron', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:backup-electron'
			? { source: 'exports.shell = { openPath: async () => "" };', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => electron.deregister());
	const { shell } = createRequire(__filename)('electron') as { shell: { openPath(path: string): Promise<string> } };
	const openPath = t.mock.method(shell, 'openPath');
	const { default: FileBackupsCapsule } = await import('../components/FileBackupsCapsule');
	const { MetricPopoverProvider } = await import('../components/MetricPopover');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-backup-capsule-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, '.scribe-ai', 'backups', 'saved-run');
	const diverted = join(root, '.scribe-ai', 'backups', 'redirected');
	await mkdir(directory, { recursive: true });
	await symlink(root, diverted, 'junction');
	const backup = '.scribe-ai/backups/saved-run/' + 'a'.repeat(64) + '.bak';
	const redirected = '.scribe-ai/backups/redirected/' + 'b'.repeat(64) + '.bak';
	const windowsSource = String.raw`C:\External\preferences.tsx`;
	await writeFile(join(root, backup), 'backup fixture');
	const state: RunState = { taskId: 'saved-run', turn: 1, status: 'done', pendingCalls: [],
		messages: [[join(root, backup), '/external/settings.json'], [redirected, windowsSource]].map(([file, source]) => ({
			role: 'tool', toolName: 'BackupFile', isError: false, content: JSON.stringify({ backup: file, source }),
		})),
	};
	const app = { vault: { adapter: { getBasePath: () => root } } } as unknown as App;
	const request = { conversationId: 'saved-history', instruction: '历史备份', refs: [], workspace: { mode: 'directory' as const, path: dirname(root) } };
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		return <div ref={setHost}><PortalProvider root={host}><MetricPopoverProvider>
			<div className="scribe-app"><div className="scribe-composer-capsules"><FileBackupsCapsule app={app} history={[{ state, request }]} /></div></div>
		</MetricPopoverProvider></PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const trigger = view.getByRole<HTMLButtonElement>('button', { name: 'File backups · 2' });
	t.mock.method(trigger, 'getClientRects', () => [trigger.getBoundingClientRect()] as unknown as DOMRectList);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	click(trigger);
	const dialog = within(document.body).getByRole('dialog', { name: 'File backups' });
	const list = within(dialog);
	assert.equal(dialog.querySelector('header'), null);
	const rows = list.getAllByRole<HTMLElement>('listitem');
	assert.deepEqual(rows.map(row => row.textContent), ['settings.json', 'preferences.tsx']);
	assert.deepEqual(rows.map(row => row.querySelector('bdi')?.getAttribute('data-test-tooltip')),
		[`/external/settings.json\n${basename(root)}/${backup}`, `${windowsSource}\n${redirected}`]);
	click(list.getByRole('button', { name: 'Open folder · /external/settings.json' }));
	await waitFor(() => assert.equal(openPath.mock.callCount(), 1));
	// The temporary directory can itself be reached through a platform symlink.
	assert.equal(await realpath(directory), openPath.mock.calls[0]?.arguments[0]);

	click(list.getByRole('button', { name: `Open folder · ${windowsSource}` }));
	await within(document.body).findByText('Could not open the backup folder.');
	assert.equal(openPath.mock.callCount(), 1);
});
