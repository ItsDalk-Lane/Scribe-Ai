import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import type { App } from 'obsidian';
import type { SkillRegistry } from '../../types';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useRef, useState } from 'react';
import type { SkillDraft } from '../components/skillMentionText';
import type { SlashCommandUi } from '../components/TaskInput';
import type { SlashCommand } from '../slashCommands';

void test('the slash choose panel with search shares the reference menu keyboard semantics', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:slash-choose-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:slash-choose-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const child = this.appendChild(this.ownerDocument.createElement('div'));
					child.className = cls;
					return child;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = (element, icon) => { element.dataset.testIcon = icon; };
				exports.setTooltip = (element, text) => element.setAttribute('aria-label', text);
				exports.Platform = { isMacOS: true };
				exports.Modal = class {};
				exports.Component = class {};
				exports.Scope = class {};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: TaskInput } = await import('../components/TaskInput');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const notes = [{ path: 'Projects/Alpha.md' }, { path: 'Projects/Beta.md' }, { path: 'Notes/Gamma.md' }];
	const registry = { scope: () => [], inspect: async () => ({ items: [], issues: [] }), subscribe: () => () => {} } as unknown as SkillRegistry;
	const app = { vault: { adapter: {} } } as unknown as App;
	const conversationStore = { list: async () => [], load: async (id: string) => ({ id, runs: [] }) };
	const submit = t.mock.fn();
	let chosen: { path: string } | undefined;
	let action: string | undefined;
	const run = t.mock.fn(async (command: SlashCommand, ui: SlashCommandUi) => {
		if (command.name === 'approve') {
			action = await ui.ui.choose('Choose an action', ['run', 'edit'], (value) => value);
			return true;
		}
		assert.equal(command.name, 'review');
		chosen = await ui.ui.choose('Choose a note',
			(query) => notes.filter(note => note.path.toLowerCase().includes(query.trim().toLowerCase())),
			(note) => note.path);
		return true;
	});

	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [draft, setDraft] = useState<SkillDraft>({ instruction: '' });
		const input = useRef<HTMLTextAreaElement>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<div className="scribe-app">
				<TaskInput inputRef={input} busy={false} disabled={false} conversationId="fixture" placeholder="Skill draft"
					context={{ app, conversationStore, refs: [], onAdd() {}, onAddQuote() {}, onRemove() {}, onRemoveQuotes() {} }}
					modelGroups={[]} modelValue="" thinking={{ levels: [] }} error="" instruction={draft.instruction}
					skillMentions={draft.skillMentions ?? []} skills={registry} target={undefined} onRemoveTarget={() => {}}
					onChange={(instruction, skillMentions, skillScope) => setDraft({ instruction, skillMentions, skillScope })}
					onModelChange={async () => true} onThinkingChange={() => {}} onSubmit={submit} onStop={() => {}}
					slashCommands={{ surface: 'main', run }} />
			</div>
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	const draft = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Skill draft' });
	const outer = within(doc.body);
	const key = (element: HTMLElement, key: string) => dispatchInDom(() => fireEvent.keyDown(element, { key }));
	const change = (element: HTMLElement, value: string) => dispatchInDom(() => fireEvent.change(element, {
		target: { value, selectionStart: value.length, selectionEnd: value.length },
	}));
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	const active = (element: HTMLElement) => doc.getElementById(element.getAttribute('aria-activedescendant') ?? '');
	const openPanel = async (command: string, title: string) => {
		change(draft, command);
		key(draft, 'Enter');
		return outer.findByRole('dialog', { name: title });
	};
	const settled = async (title: string) => {
		await waitFor(() => assert(!outer.queryByRole('dialog', { name: title }), 'The panel closes after a choice'));
		await waitFor(() => assert.equal(draft.value, '', 'The executed command clears the draft'));
		assert(doc.activeElement === draft);
	};

	draft.focus();
	const panel = await openPanel('/review', 'Choose a note');
	const search = await within(panel).findByRole<HTMLInputElement>('combobox', { name: 'Choose a note' });
	await waitFor(() => assert(doc.activeElement === search, 'The panel search receives focus'));
	const list = within(panel).getByRole('listbox', { name: 'Choose a note' });
	assert(!list.hasAttribute('aria-label'));
	assert.equal(search.getAttribute('aria-expanded'), 'true');
	assert.equal(search.getAttribute('aria-autocomplete'), 'list');
	assert.equal(search.getAttribute('aria-controls'), list.id);
	const options = within(list).getAllByRole('option');
	assert.deepEqual(options.map(option => option.textContent), notes.map(note => note.path));
	assert(options.every(option => option.tabIndex === -1), 'Option rows stay out of the tab order');
	assert.equal(active(search), options[0]);
	assert.equal(options[0]?.getAttribute('aria-selected'), 'true');

	key(search, 'ArrowDown');
	assert.equal(active(search), options[1]);
	assert.equal(options[1]?.getAttribute('aria-selected'), 'true');
	key(search, 'ArrowUp');
	key(search, 'ArrowUp');
	assert.equal(active(search), options[2], 'Selection wraps around the ends');
	key(search, 'Enter');
	await waitFor(() => assert.deepEqual(chosen, notes[2]));
	await settled('Choose a note');
	assert.equal(submit.mock.callCount(), 0);

	const again = await openPanel('/review', 'Choose a note');
	const searchAgain = await within(again).findByRole<HTMLInputElement>('combobox', { name: 'Choose a note' });
	await waitFor(() => assert(doc.activeElement === searchAgain));
	key(searchAgain, 'ArrowDown');
	change(searchAgain, 'beta');
	const filtered = within(again).getAllByRole('option');
	assert.deepEqual(filtered.map(option => option.textContent), ['Projects/Beta.md']);
	assert.equal(active(searchAgain), filtered[0], 'Filtering resets the selection to the first match');
	key(searchAgain, 'Enter');
	await waitFor(() => assert.deepEqual(chosen, notes[1]));
	await settled('Choose a note');

	const third = await openPanel('/review', 'Choose a note');
	const clicked = await within(third).findByRole('option', { name: 'Projects/Alpha.md' });
	click(clicked);
	await waitFor(() => assert.deepEqual(chosen, notes[0]));
	await settled('Choose a note');

	const plain = await openPanel('/approve', 'Choose an action');
	assert.equal(within(plain).queryByRole('combobox'), null, 'The static choose panel keeps its plain buttons');
	assert.equal(within(plain).queryByRole('listbox'), null);
	const edit = within(plain).getByRole<HTMLButtonElement>('button', { name: 'edit' });
	assert.equal(edit.tabIndex, 0);
	click(edit);
	await waitFor(() => assert.equal(action, 'edit'));
	await settled('Choose an action');
	assert.equal(submit.mock.callCount(), 0);
});
