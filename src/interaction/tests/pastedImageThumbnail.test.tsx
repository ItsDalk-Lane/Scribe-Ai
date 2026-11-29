import { useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { NoteRef } from '../../types';

async function loadContextChips(t: TestContext) {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:pasted-image-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:pasted-image-host'
			? { source: `
				exports.getLanguage = () => 'en';
				exports.setIcon = (node, name) => { node.dataset.testIcon = name; };
				exports.setTooltip = (node, label) => { node.dataset.testTooltip = label; node.setAttribute('aria-label', label); };
			`, format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => mock.deregister());
	return (await import('../components/ContextPicker')).ContextChips;
}

void test('pasted-image chips attach native ghost buttons and restore their file labels after an image error', async t => {
	const ContextChips = await loadContextChips(t);
	const app = { vault: { adapter: { getResourcePath: (path: string) => 'app://fixture/' + path } } } as unknown as App;
	const refs = ['aB12Cd', 'ef34Gh'].map<NoteRef>(id => ({
		path: '.scribe-ai/cache/draft/root/scribe-ai-image-' + id + '/screenshot.png', kind: 'file', pastedImage: true,
	}));
	const view = renderInDom(t, <ContextChips app={app} refs={refs} disabled={false} onRemove={() => {}} onRemoveQuotes={() => {}}/>);
	const [chip, otherChip] = view.getAllByRole('listitem');
	const [preview, otherPreview] = view.getAllByRole<HTMLButtonElement>('button', { name: 'Enlarge image · screenshot.png' });
	assert.ok(chip && otherChip && preview && otherPreview);
	assert.equal(preview.tagName, 'BUTTON');
	assert.equal(preview.type, 'button');
	assert.ok(preview.classList.contains('scribe-ui-button'));
	assert.equal(preview.dataset.variant, 'ghost');
	assert.equal(preview.parentElement, chip);
	assert.ok(chip.classList.contains('has-thumbnail') && otherChip.classList.contains('has-thumbnail'));
	const image = preview.querySelector('img');
	assert.ok(image);
	dispatchInDom(() => fireEvent.error(image));
	assert.equal(chip.classList.contains('has-thumbnail'), false);
	assert.equal(preview.isConnected, false);
	assert.equal(chip.querySelector('button.scribe-pasted-image-button'), null);
	assert.equal(chip.querySelector('img'), null);
	const label = chip.querySelector<HTMLElement>('.scribe-context-name');
	assert.equal(label?.textContent, 'screenshot.png');
	assert.equal(label?.dataset.testTooltip, refs[0]?.path);
	assert.equal(label?.hasAttribute('title'), false);
	assert.ok(chip.classList.contains('scribe-ui-badge') && otherChip.classList.contains('scribe-ui-badge'));
	const remove = chip.querySelector<HTMLButtonElement>('button.scribe-context-chip-remove');
	assert.ok(remove && remove.classList.contains('scribe-ui-icon-button'));
	assert.equal(remove.getAttribute('aria-label'), 'Remove screenshot.png');
	assert.equal(remove.getAttribute('aria-description'), 'Remove screenshot.png');
	assert.equal(remove.dataset.testTooltip, 'Remove screenshot.png');
	assert.ok(otherPreview.isConnected && otherChip.classList.contains('has-thumbnail'));
	view.unmount();
	assert.equal(otherChip.classList.contains('has-thumbnail'), false);
});

void test('attached context keeps full paths, native quote groups and removal focus order', async t => {
	const ContextChips = await loadContextChips(t);
	const resourcePath = t.mock.fn(() => { assert.fail('The file fixtures never request an image'); });
	const app = { vault: { adapter: { getResourcePath: resourcePath } } } as unknown as App;
	const doc = testWindow.document as unknown as Document;
	const relative = 'Research/Example.md';
	const absolute = '/isolated/path/Definitely a long attached file name.md';
	const folder = 'Project/Notes';
	const earlier = '# 历史对话 · Earlier thread\n\nFirst reply';
	const later = '# 历史对话 · Later thread\n\nLast reply';
	const excerpts = ['An excerpt', 'Another excerpt'];
	const initialRefs: NoteRef[] = [
		{ path: relative, kind: 'file' }, { path: absolute, kind: 'file' }, { path: folder, kind: 'folder' },
	];
	const events: unknown[] = [];
	const focusedName = () => doc.activeElement?.getAttribute('aria-label');

	function ComposerFixture() {
		const input = useRef<HTMLTextAreaElement>(null);
		const [refs, setRefs] = useState(initialRefs);
		const [quotes, setQuotes] = useState([earlier, excerpts[0]!, later, excerpts[1]!]);
		const [disabled, setDisabled] = useState(true);
		return <>
			<ContextChips app={app} refs={refs} quotes={quotes} disabled={disabled}
				onFocusInput={() => { input.current?.focus(); events.push(['input', focusedName()]); }}
				onRemove={path => {
					events.push(['file', path, focusedName()]);
					setRefs(items => items.filter(item => item.path !== path));
				}}
				onRemoveQuotes={group => {
					events.push(['quote', group, focusedName()]);
					setQuotes(items => items.filter(quote => !group.includes(quote)));
				}} />
			<Textarea ref={input} aria-label="Fixture draft" />
			<Button onClick={() => setDisabled(false)}>Enable removal</Button>
		</>;
	}

	const view = renderInDom(t, <ComposerFixture />);
	const list = view.getByRole('list', { name: 'Attached context' });
	const chips = view.getAllByRole('listitem');
	assert.ok(list.tagName === 'UL' && chips.every(chip => chip.tagName === 'LI' && chip.parentElement === list));
	const quoteChips = chips.slice(0, 3);
	const summaries = quoteChips.map(chip => chip.querySelector('details > summary'));
	assert.deepEqual(summaries.map(summary => summary?.textContent), ['Selected text (2)', 'Earlier thread', 'Later thread']);
	const quote = quoteChips[0]?.querySelector('details');
	const preview = quote?.querySelector('pre');
	assert.ok(quote && preview && !quote.open);
	assert.equal(preview.getAttribute('aria-label'), 'Selected text preview');
	assert.equal(preview.textContent, excerpts.join('\n\n'));
	assert.equal(preview.tabIndex, 0);
	quote.open = true;
	dispatchInDom(() => fireEvent(quote, new testWindow.Event('toggle', { bubbles: true }) as unknown as Event));
	assert.ok(quote.parentElement?.classList.contains('is-open'));

	const name = (chip: HTMLElement) => chip.querySelector<HTMLElement>('.scribe-context-name');
	assert.deepEqual(chips.slice(3).map(chip => [name(chip)?.textContent, name(chip)?.dataset.testTooltip, name(chip)?.hasAttribute('title')]),
		[['Example.md', relative, false], [absolute, absolute, false], ['Notes', folder, false]]);
	assert.ok(chips.every(chip => chip.classList.contains('scribe-ui-badge')));
	assert.deepEqual(summaries.map(summary => summary?.querySelector<HTMLElement>('.scribe-ui-icon')?.dataset.testIcon),
		['quote', 'message-circle', 'message-circle']);
	assert.deepEqual(chips.slice(3).map(chip => chip.querySelector<HTMLElement>('.scribe-ui-icon')?.dataset.testIcon),
		['file-text', 'file-text', 'folder']);
	const remove = (label: string) => view.getByRole<HTMLButtonElement>('button', { name: label });
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	for (const [label, tooltip] of [
		['Remove quotes', undefined], ['Remove Earlier thread', undefined],
		['Remove ' + relative, 'Remove ' + relative], ['Remove ' + absolute, 'Remove ' + absolute],
	] as const) {
		const button = remove(label);
		assert.ok(button.classList.contains('scribe-ui-icon-button') && button.disabled);
		assert.equal(button.dataset.testTooltip, tooltip);
		assert.equal(button.hasAttribute('title'), false);
		click(button);
	}
	assert.deepEqual(events, []);
	assert.equal(view.getAllByRole('listitem').length, 6);

	click(view.getByRole('button', { name: 'Enable removal' }));
	assert.ok(quote.open && quote.parentElement?.classList.contains('is-open'));
	for (const label of ['Remove quotes', 'Remove Earlier thread', 'Remove Later thread']) click(remove(label));
	assert.deepEqual(events, [
		['input', 'Fixture draft'], ['quote', excerpts, 'Fixture draft'],
		['input', 'Fixture draft'], ['quote', [earlier], 'Fixture draft'],
		['input', 'Fixture draft'], ['quote', [later], 'Fixture draft'],
	]);
	events.length = 0;

	const last = remove('Remove ' + folder);
	const focusNext = t.mock.method(last, 'focus');
	click(remove('Remove ' + absolute));
	assert.ok(doc.activeElement === last);
	assert.deepEqual(focusNext.mock.calls[0]?.arguments, [{ preventScroll: true }]);
	click(last);
	assert.ok(doc.activeElement === remove('Remove ' + relative));
	click(remove('Remove ' + relative));
	assert.deepEqual(events, [
		['file', absolute, 'Remove ' + folder],
		['file', folder, 'Remove ' + relative],
		['input', 'Fixture draft'], ['file', relative, 'Fixture draft'],
	]);
	assert.ok(!list.isConnected && doc.activeElement === view.getByRole('textbox', { name: 'Fixture draft' }));
	assert.equal(resourcePath.mock.callCount(), 0);
});
