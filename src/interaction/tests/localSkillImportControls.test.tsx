import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import type { PathLike, Stats } from 'node:fs';
import fs from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { App } from 'obsidian';
import { mockModalHost } from './modalHost';

void test('local skill import keeps native selection, drop, manual submit, and cancellation handoff', async t => {
	mockModalHost(t);
	const { openSkillDialog } = await import('../skills/dialog');
	const { LocalImport, openPackageReview } = await import('../skills/importDialogs');
	const controller = new AbortController();
	t.after(async () => { controller.abort(); await Promise.resolve(); });
	const { container: modalHost } = renderInDom(t, null);
	const popout = new Window();
	t.after(() => popout.happyDOM.close());
	const doc = popout.document as unknown as Document;
	doc.body.createDiv = modalHost.ownerDocument.body.createDiv.bind(doc.body);
	doc.body.appendChild(modalHost);
	const app = { modalHost, keymap: {} } as unknown as App;
	const dialogs = within(modalHost);
	const owner = {};
	const folder = resolve('fixture-folder');
	const zip = resolve('fixture.ZIP');
	const markdown = resolve('fixture.MD');
	const incorrect = resolve('fixture.txt');
	const stat = t.mock.method(fs, 'stat', async (path: PathLike) => {
		assert.ok([folder, zip, markdown, incorrect].includes(String(path)));
		return { isDirectory: () => path === folder, isFile: () => path !== folder } as Stats;
	});
	type Selection = { canceled: boolean; filePaths: string[] };
	let choose = async (): Promise<Selection> => ({ canceled: true, filePaths: [] });
	const showOpenDialog = t.mock.fn((_owner: unknown, _options: unknown) => choose());
	const remote: { dialog?: { showOpenDialog: typeof showOpenDialog } } = { dialog: { showOpenDialog } };
	let dropped = '';
	const getPathForFile = t.mock.fn((_file: unknown) => dropped);
	Object.assign(popout, { electronWindow: owner, electron: { remote, webUtils: { getPathForFile } } });
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const button = (modal: HTMLElement, name: string | RegExp) => within(modal).getByRole<HTMLButtonElement>('button', { name });
	const choosePath = (path: string) => { choose = async () => ({ canceled: false, filePaths: [path] }); };
	async function openImport() {
		const receipts: string[] = [];
		const outcome = openSkillDialog(app, 'Local import', (done, signal) => <LocalImport signal={signal}
			done={() => { receipts.push('done'); done(); }} select={path => receipts.push(path)} />, controller.signal);
		const modal = await dialogs.findByRole('dialog');
		await within(modal).findByRole('button', { name: 'Import folder' });
		return { modal, outcome, receipts };
	}

	const cancelled = await openImport();
	const initialDrop = button(cancelled.modal, /^Drop a skill/u);
	assert.ok(initialDrop.closest('.scribe-ui-dialog-layout > .scribe-ui-dialog-body'), 'Local import uses the shared dialog body');
	assert.ok(initialDrop.classList.contains('scribe-ui-button') && initialDrop.querySelector('.scribe-ui-icon'));
	assert.match(initialDrop.textContent ?? '', /folders containing SKILL\.md/u);
	assert.equal(initialDrop.type, 'button');
	assert.equal(initialDrop.tabIndex, 0);
	click(button(cancelled.modal, 'Import folder'));
	assert.equal(await cancelled.outcome, false);
	assert.deepEqual(cancelled.receipts, ['done']);
	assert.equal(stat.mock.callCount(), 0);

	for (const [label, path, property] of [
		['Import folder', folder, 'openDirectory'],
		['Import ZIP archive', zip, 'openFile'],
		['Import Markdown file', markdown, 'openFile'],
		[/^Drop a skill/u, zip, 'openFile'],
	] as const) {
		const review = await openImport();
		choosePath(path);
		click(button(review.modal, label));
		assert.equal(await review.outcome, false);
		assert.deepEqual(review.receipts, ['done', path]);
		assert.deepEqual(showOpenDialog.mock.calls.at(-1)?.arguments, [
			owner, { title: 'Choose a skill to import', properties: [property, 'dontAddToRecent'] },
		]);
	}

	const manual = await openImport();
	choosePath(incorrect);
	click(button(manual.modal, 'Import ZIP archive'));
	assert.equal((await within(manual.modal).findByRole('alert')).textContent, 'Choose a ZIP archive.');
	choosePath(zip);
	click(button(manual.modal, 'Import Markdown file'));
	assert.equal((await within(manual.modal).findByRole('alert')).textContent, 'Choose a Markdown file.');
	assert.ok(!within(manual.modal).queryByRole('textbox'));
	remote.dialog = undefined;
	click(button(manual.modal, 'Import folder'));
	const input = await within(manual.modal).findByRole<HTMLInputElement>('textbox', { name: 'Full local path' });
	assert.equal((await within(manual.modal).findByRole('alert')).textContent, 'The system file picker is unavailable.');
	assert.ok(input.classList.contains('scribe-ui-input'));
	const preview = button(manual.modal, 'Preview');
	assert.ok(preview.disabled && preview.type === 'submit' && preview.form === input.form);
	dispatchInDom(() => fireEvent.change(input, { target: { value: '  ' + markdown + '  ' } }));
	assert.equal(preview.disabled, false);
	click(preview);
	assert.equal(await manual.outcome, false);
	assert.deepEqual(manual.receipts, ['done', markdown]);
	remote.dialog = { showOpenDialog };

	const drag = await openImport();
	const drop = button(drag.modal, /^Drop a skill/u);
	const file = new popout.File(['fixture'], 'fixture.zip');
	const transfer = { files: [file], dropEffect: 'none' };
	const sendDrag = (type: 'dragover' | 'drop') => {
		const event = new popout.Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(event, 'dataTransfer', { value: transfer });
		dispatchInDom(() => { assert.equal(fireEvent(drop, event as unknown as Event), false); });
	};
	sendDrag('dragover');
	await waitFor(() => assert.equal(drop.dataset.dragging, 'true'));
	assert.equal(transfer.dropEffect, 'copy');
	sendDrag('drop');
	assert.match((await within(drag.modal).findByRole('alert')).textContent ?? '', /Choose a local skill file or folder/u);
	assert.equal(drop.dataset.dragging, undefined);
	dropped = zip;
	sendDrag('drop');
	assert.equal(await drag.outcome, false);
	assert.deepEqual(drag.receipts, ['done', zip]);
	assert.deepEqual(getPathForFile.mock.calls.map(call => call.arguments[0] === file), [true, true]);

	const install = t.mock.fn(async () => { assert.fail('The fixture cannot install a package'); });
	const files = ['SKILL.md', 'references/guide.md', 'examples/demo.txt'];
	const review = openPackageReview(app, {
		name: 'fixture', description: 'Fixture package', files, source: { kind: 'local', origin: 'Fixture' }, repairs: [],
		status: 'new', token: 'fixture-token',
	}, install, controller.signal);
	const reviewed = await dialogs.findByRole('dialog');
	const heading = await within(reviewed).findByText('Included files · 3');
	const details = heading.closest('details');
	assert.ok(details && heading.tagName === 'SUMMARY' && !details.open);
	assert.deepEqual(Array.from(details.querySelectorAll('ul > li.scribe-ui-list-item'), item => item.textContent), files);
	click(button(reviewed, 'Cancel'));
	assert.equal(await review, false);
	assert.equal(install.mock.callCount(), 0);

	const aborting = await openImport();
	let finishPicker!: (selection: Selection) => void;
	choose = () => new Promise(resolvePicker => { finishPicker = resolvePicker; });
	const prior = showOpenDialog.mock.callCount();
	click(button(aborting.modal, 'Import folder'));
	assert.ok(within(aborting.modal).getAllByRole<HTMLButtonElement>('button').every(item => item.disabled));
	click(button(aborting.modal, 'Import ZIP archive'));
	assert.equal(showOpenDialog.mock.callCount(), prior + 1);
	controller.abort();
	assert.equal(await aborting.outcome, false);
	finishPicker({ canceled: false, filePaths: [folder] });
	await setImmediate();
	assert.deepEqual(aborting.receipts, []);
	assert.ok(!dialogs.queryByRole('dialog'));
});
