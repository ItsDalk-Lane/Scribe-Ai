import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App } from 'obsidian';
import type { NoteRef } from '../../types';

void test('pasted-image chips attach native ghost buttons and restore their file labels after an image error', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:pasted-image-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:pasted-image-host'
			? { source: 'exports.getLanguage = () => "en"; exports.setIcon = () => {};', format: 'commonjs', shortCircuit: true } : next(url, context),
	});
	t.after(() => mock.deregister());
	const { ContextChips } = await import('../components/ContextPicker');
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
	const label = chip.querySelector('.scribe-context-name');
	assert.equal(label?.textContent, 'screenshot.png');
	assert.equal(label?.getAttribute('title'), refs[0]?.path);
	assert.ok(chip.querySelector('button.scribe-context-chip-remove'));
	assert.ok(otherPreview.isConnected && otherChip.classList.contains('has-thumbnail'));
	view.unmount();
	assert.equal(otherChip.classList.contains('has-thumbnail'), false);
});
