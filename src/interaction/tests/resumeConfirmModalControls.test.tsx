import { renderInDom } from '../../ui/tests/renderInDom';
import { within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import type { App } from 'obsidian';
import type { ResumePreview } from '../../types';
import type { ParentPrompt } from '../components/SubagentRequests';
import { mockModalHost } from './modalHost';

void test('resume reviews keep the outbound preview and only deliver replies for the current prompt', async t => {
	mockModalHost(t);
	const { default: SubagentRequests } = await import('../components/SubagentRequests');
	const { confirmResume } = await import('../ResumeConfirmModal');
	const { container: modalHost } = renderInDom(t, null);
	const dialogs = within(modalHost);
	const app = { modalHost } as unknown as App;
	const base = { app, onInspect: () => {} };
	const loadImages = t.mock.fn(async () => { throw new Error('Preview must not load image bytes'); });
	const send = t.mock.fn(async () => { throw new Error('Preview must not send the request'); });
	const preview: ResumePreview = {
		address: 'https://fixture.invalid/v1/messages',
		request: {
			providerId: 'fixture', model: 'fixture-model', system: 'Saved task rules', tools: [], onTransmission: send,
			messages: [
				{ role: 'user', content: 'Original question\nSecond line' },
				{ role: 'assistant', content: 'Assistant step', toolCalls: [{ id: 'first', name: 'fixture_read', input: { path: 'Notes/Test.md' } }] },
				{ role: 'tool', content: 'Fixture result', toolName: 'fixture_read', toolCallId: 'first' },
			],
			images: { required: false, references: new Map([
				[0, [{ kind: 'pasted', path: '.scribe-ai/cache/paste.png' }, { kind: 'file', path: 'Notes/Map.png' }]],
				[2, [{ kind: 'tool', path: '.scribe-ai/cache/result.png' }]],
			]), load: loadImages },
		},
		source: { conversationId: 'fixture', instruction: 'Saved question',
			refs: [{ path: 'Notes/Test.md', kind: 'file' }, { path: 'Archive', kind: 'folder' }] },
	};
	const mainResponse = t.mock.fn<(approved: boolean) => void>();
	const primary: ParentPrompt = { kind: 'send', id: 'main', createdAt: 1, preview, respond: mainResponse };
	renderInDom(t, <SubagentRequests {...base} prompt={primary} selected />);
	const modal = dialogs.getByRole('dialog');
	const body = modal.querySelector('.modal-content.scribe-ui > .scribe-ui-dialog-layout > .scribe-ui-dialog-body');
	assert.ok(body, 'The preview body uses the shared dialog layout');
	assert.equal(modal.querySelector('.modal-title')?.textContent, 'Review before resuming');
	assert.deepEqual(Array.from(body.querySelector('p')?.children ?? [], element => element.textContent),
		['Destination', preview.address, preview.request.model]);
	assert.match(body.textContent ?? '', /Resuming uses the saved task\./u);
	const details = body.querySelector('details');
	assert.ok(details);
	assert.equal(details.open, false);
	const summary = details.querySelector<HTMLElement>('summary.scribe-disclosure-summary');
	assert.ok(summary);
	assert.equal(summary.textContent, 'Files and folders attached to the saved task');
	summary.click();
	assert.equal(details.open, true);
	summary.click();
	assert.equal(details.open, false);
	assert.deepEqual(Array.from(details.querySelectorAll('ul > li.scribe-ui-list-item'), row => row.textContent), ['Notes/Test.md', 'Archive']);
	const contents = within(modal).getByRole('region', { name: 'Contents of the first request' });
	assert.equal(contents.tabIndex, 0);
	contents.focus();
	assert.ok(contents.ownerDocument.activeElement === contents, 'The preview region accepts focus');
	assert.deepEqual(Array.from(contents.children, element => element.textContent), [
		'Task rules', 'Saved task rules',
		'You', 'Original question\nSecond line\nImage attachment, if available · paste.png\nImage attachment, if available · Notes/Map.png',
		'Assistant', 'Assistant step\nfixture_read {"path":"Notes/Test.md"}',
		'fixture_read', 'Fixture result\nImage attachment, if available · result.png',
	]);
	const actions = modal.querySelector<HTMLElement>('.scribe-ui-dialog-actions');
	assert.ok(actions);
	const controls = within(actions);
	assert.ok(controls.getByRole('button', { name: 'Resume task' }).classList.contains('mod-cta'));
	controls.getByRole('button', { name: 'Cancel' }).click();
	await setImmediate();
	assert.ok(!dialogs.queryByRole('dialog'));
	assert.deepEqual(mainResponse.mock.calls.map(call => call.arguments), [[false]]);

	const childResponse = t.mock.fn<(approved: boolean) => void>();
	const child = { ...primary, id: 'child', source: { id: 'agent', name: 'Fixture agent' }, respond: childResponse };
	let selectChild = (_selected: boolean) => {};
	function ChildPrompt() {
		const [selected, setSelected] = useState(true);
		selectChild = setSelected;
		return <SubagentRequests {...base} prompt={child} selected={selected} />;
	}
	const childView = renderInDom(t, <ChildPrompt />);
	assert.ok(!dialogs.queryByRole('dialog'));
	const review = childView.getByRole('button', { name: 'Review what will be sent' });
	const openChild = () => review.click();
	const confirmChild = () => dialogs.getByRole('button', { name: 'Send to this address' });
	openChild();
	openChild();
	const childModal = dialogs.getByRole('dialog');
	assert.equal(childModal.querySelector('.modal-title')?.textContent, 'Review request from Fixture agent');
	assert.equal(childModal.querySelector('summary')?.textContent, 'Files and folders available to this task');
	assert.match(childModal.textContent ?? '', /The first request is shown below\. Later requests may include more chat history and tool results/u);
	confirmChild().click();
	await setImmediate();
	assert.deepEqual(childResponse.mock.calls.map(call => call.arguments), [[true]]);

	openChild();
	const detached = confirmChild();
	flushSync(() => selectChild(false));
	assert.ok(!dialogs.queryByRole('dialog'));
	detached.click();
	await setImmediate();
	assert.equal(childResponse.mock.callCount(), 1);

	flushSync(() => selectChild(true));
	openChild();
	confirmChild().click();
	childView.unmount();
	await setImmediate();
	assert.equal(childResponse.mock.callCount(), 1);
	assert.ok(!dialogs.queryByRole('dialog'));

	assert.equal(await confirmResume(app, preview, AbortSignal.abort()), false);
	assert.ok(!dialogs.queryByRole('dialog'));
	const controller = new AbortController();
	const pending = confirmResume(app, { ...preview, source: { ...preview.source, refs: [] } }, controller.signal);
	assert.ok(!dialogs.getByRole('dialog').querySelector('details'));
	controller.abort();
	assert.equal(await pending, false);
	assert.ok(!dialogs.queryByRole('dialog'));
	assert.equal(loadImages.mock.callCount(), 0);
	assert.equal(send.mock.callCount(), 0);
});
