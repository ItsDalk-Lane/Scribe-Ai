import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import type { App } from 'obsidian';
import type { SkillInfo, SkillRegistry } from '../../types';
import { waitFor, within } from '@testing-library/react/pure';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useRef, useState } from 'react';
import type { SkillDraft } from '../components/skillMentionText';
import type { SlashCommandUi } from '../components/TaskInput';
import type { SlashCommand } from '../slashCommands';

void test('chat skill mentions and the slash skills command reuse native focus and the original registry calls', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:chat-skills-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:chat-skills-host' ? {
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
				exports.setIcon = () => {};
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
	const alpha: SkillInfo = {
		id: 'fixture/alpha', name: 'fixture-alpha', displayName: 'Alpha fixture', description: 'First choice',
		sourceLabel: 'Local', enabled: true, manual: true, implicit: false,
	};
	const second = { ...alpha, id: 'fixture/alpine', name: 'fixture-alpine', displayName: 'Alpine fixture' };
	const beta = { ...alpha, id: 'fixture/beta', name: 'fixture-beta', displayName: 'Beta fixture', enabled: false };
	const installer = { ...alpha, id: 'scribe:skill-installer', name: 'skill-installer', displayName: 'Skill installer' };
	const items = [alpha, second, beta, installer];
	const listeners = new Set<() => void>();
	let inspection: Promise<void> | undefined;
	const inspect = t.mock.fn(async () => {
		await inspection;
		return {
			items: items.map(item => ({ ...item })),
			issues: [{ path: 'fixture/notice', reason: 'Synthetic scan notice' }],
		};
	});
	const setEnabled = t.mock.fn(async (id: string, enabled: boolean) => {
		const matched = items.find(item => item.id === id);
		assert(matched);
		if (!enabled) throw new Error('Synthetic registry rejection');
		matched.enabled = enabled;
	});
	const registry = {
		scope: () => ['fixture-scope'],
		inspect,
		subscribe: (refresh: () => void) => {
			listeners.add(refresh);
			return () => listeners.delete(refresh);
		},
		setEnabled,
	} as unknown as SkillRegistry;
	const app = { vault: { adapter: {} } } as unknown as App;
	const conversationStore = { list: async () => [], load: async (id: string) => ({ id, runs: [] }) };
	const commit = t.mock.fn<(draft: SkillDraft) => void>();
	const submit = t.mock.fn();
	const run = t.mock.fn(async (command: SlashCommand, ui: SlashCommandUi) => {
		assert.equal(command.name, 'skills');
		return ui.openSkills();
	});

	function Fixture({ useCommandRunner = true }: { useCommandRunner?: boolean }) {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [draft, setDraft] = useState<SkillDraft>({ instruction: '' });
		const input = useRef<HTMLTextAreaElement>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<div className="scribe-app">
				<TaskInput inputRef={input} busy={false} disabled={false} conversationId="fixture" placeholder="Skill draft"
					context={{ app, conversationStore, refs: [], onAdd() {}, onAddQuote() {}, onRemove() {}, onRemoveQuotes() {} }}
					modelGroups={[]} modelValue="" thinking={{ levels: [] }} error="" instruction={draft.instruction}
					skillMentions={draft.skillMentions ?? []} skills={registry}
					onChange={(instruction, skillMentions, skillScope) => {
						const next = { instruction, skillMentions, skillScope };
						commit(next);
						setDraft(next);
					}}
					onModelChange={async () => true} onThinkingChange={() => {}} onSubmit={submit} onStop={() => {}}
					slashCommands={useCommandRunner ? { surface: 'main', run } : undefined} />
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

	draft.focus();
	change(draft, 'Use $fixture-al');
	const choice = await outer.findByRole('option', { name: /^Alpha fixture/u });
	const suggestions = outer.getByRole('listbox', { name: 'Choose a skill' });
	assert(!view.container.contains(suggestions));
	assert(suggestions.contains(choice));
	assert.equal(choice.tabIndex, 0);
	assert.equal(draft.getAttribute('aria-activedescendant'), null);
	assert.equal(choice.getAttribute('aria-description'), 'First choice\nLocal\nfixture/alpha');
	assert(!choice.hasAttribute('title'));
	key(draft, 'ArrowDown');
	assert.equal(draft.getAttribute('aria-activedescendant'), choice.id);
	key(draft, 'Tab');
	assert.equal(draft.value, 'Use $fixture-alpha ');
	assert(doc.activeElement === draft);
	assert.deepEqual(commit.mock.calls.at(-1)?.arguments[0].skillScope, ['fixture-scope']);

	let failInspection: ((error: Error) => void) | undefined;
	inspection = new Promise<void>((_resolve, reject) => { failInspection = reject; });
	change(draft, '/skills');
	key(draft, 'Enter');
	const search = await view.findByRole('searchbox', { name: 'Search skills' });
	const skills = within(view.getByRole('dialog', { name: 'Skills' }));
	await waitFor(() => assert(doc.activeElement === search));
	assert.equal(run.mock.callCount(), 1);
	assert.equal((await skills.findByRole('status')).textContent, 'Loading skills…');
	failInspection?.(new Error('Synthetic catalog failure'));
	const failure = await skills.findByRole('alert');
	assert.match(failure.textContent ?? '', /Synthetic catalog failure/u);
	const retry = within(failure).getByRole<HTMLButtonElement>('button', { name: 'Retry' });
	assert.equal(retry.type, 'button');
	inspection = undefined;
	const beforeRetry = inspect.mock.callCount();
	click(retry);
	await skills.findByRole('button', { name: /^Alpha fixture/u });
	assert.equal(inspect.mock.callCount(), beforeRetry + 1);
	assert(!skills.queryByRole('alert'));
	const skillGroup = skills.getByRole('group', { name: 'Choose a skill' });
	assert(!skillGroup.hasAttribute('aria-label'));
	const notice = skills.getByRole('listitem', { hidden: true });
	assert.equal(notice.closest('details')?.open, false);
	assert.equal(notice.textContent, 'fixture/noticeSynthetic scan notice');
	change(search, 'missing-fixture-skill');
	const empty = skills.getByRole('status');
	assert.equal(empty.textContent, 'No matching skills');
	assert(empty.classList.contains('scribe-ui-empty-state'));
	assert(doc.activeElement === search);
	assert(!view.queryByRole('switch', { name: /skill-installer/u }));
	change(search, 'Beta');
	const toggle = await view.findByRole('switch', { name: 'fixture-beta · Local' });
	const betaButton = () => view.getByRole<HTMLButtonElement>('button', { name: /^Beta fixture/u });
	assert(betaButton().disabled);
	assert.equal(toggle.getAttribute('aria-description'), 'Enable');
	click(toggle);
	await waitFor(() => assert.equal(view.getByRole('switch', { name: 'fixture-beta · Local' }).getAttribute('aria-checked'), 'true'));
	assert(!betaButton().disabled);
	click(view.getByRole('switch', { name: 'fixture-beta · Local' }));
	await waitFor(() => assert.match(view.getByRole('alert').textContent ?? '', /Synthetic registry rejection/u));
	assert.deepEqual(setEnabled.mock.calls.map(call => call.arguments), [['fixture/beta', true], ['fixture/beta', false]]);
	click(betaButton());
	await waitFor(() => assert.equal(draft.value, '$fixture-beta '));
	assert(!view.queryByRole('dialog', { name: 'Skills' }));
	assert(doc.activeElement === draft);
	assert.equal(submit.mock.callCount(), 0);

	view.unmount();
	const manager = renderInDom(t, <Fixture useCommandRunner={false} />);
	const managerDraft = manager.getByRole<HTMLTextAreaElement>('textbox', { name: 'Skill draft' });
	managerDraft.focus();
	change(managerDraft, '/skills');
	key(managerDraft, 'Enter');
	const managerSearch = await outer.findByRole<HTMLInputElement>('textbox', { name: 'Search skills' });
	await waitFor(() => assert(doc.activeElement === managerSearch));
	const skillSwitch = () => outer.getByRole<HTMLButtonElement>('switch', { name: 'fixture-alpha · Local' });
	await outer.findByRole('switch', { name: 'fixture-alpha · Local' });
	const oldSwitch = skillSwitch();
	oldSwitch.focus();
	assert(doc.activeElement === oldSwitch);

	let finishScan: (() => void) | undefined;
	inspection = new Promise<void>(resolve => { finishScan = resolve; });
	dispatchInDom(() => listeners.forEach(refresh => refresh()));
	await outer.findByText('Loading skills…');
	assert(!oldSwitch.isConnected);
	assert(doc.activeElement === doc.body);
	assert.equal(managerSearch.tabIndex, -1);
	finishScan?.();
	await outer.findByRole('switch', { name: 'fixture-alpha · Local' });
	assert(doc.activeElement === doc.body);
	assert.equal(skillSwitch().tabIndex, -1);
	managerSearch.focus();
	await waitFor(() => assert.equal(skillSwitch().tabIndex, 0));
	assert.equal(submit.mock.callCount(), 0);
});
