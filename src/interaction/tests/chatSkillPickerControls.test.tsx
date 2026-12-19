import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import type { App } from 'obsidian';
import type { SkillInfo, SkillRegistry, TaskTarget } from '../../types';
import { waitFor, within } from '@testing-library/react/pure';
import { Window } from 'happy-dom';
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
				window.HTMLElement.prototype.onWindowMigrated = function(handler) {
					this.addEventListener('fixture-window-migrated', handler);
					return () => this.removeEventListener('fixture-window-migrated', handler);
				};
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
	const { showSlashDiff } = await import('../slashActions');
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
	const noticeResults: boolean[] = [];
	const run = t.mock.fn(async (command: SlashCommand, ui: SlashCommandUi) => {
		if (command.name === 'skills') return ui.openSkills();
		if (command.name === 'diff') return showSlashDiff([
			{ path: 'Fixture/First.md', omitted: true },
			{ path: 'Fixture/Second.md', before: 'Old fixture text\n', after: 'New fixture text\n' },
		], ui.ui);
		assert.equal(command.name, 'warnings');
		noticeResults.push(await ui.ui.show('Offline notice', ['Only fixture data']));
		return false;
	});

	function Fixture({ useCommandRunner = true, initialTarget }: { useCommandRunner?: boolean; initialTarget?: TaskTarget }) {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const [draft, setDraft] = useState<SkillDraft>({ instruction: '' });
		const [target, setTarget] = useState(initialTarget);
		const input = useRef<HTMLTextAreaElement>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<div className="scribe-app">
				<TaskInput inputRef={input} busy={false} disabled={false} conversationId="fixture" placeholder="Skill draft"
					context={{ app, conversationStore, refs: [], onAdd() {}, onAddQuote() {}, onRemove() {}, onRemoveQuotes() {} }}
					modelGroups={[]} modelValue="" thinking={{ levels: [] }} error="" instruction={draft.instruction}
					skillMentions={draft.skillMentions ?? []} skills={registry} target={target} onRemoveTarget={() => setTarget(undefined)}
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
	assert(draft.matches('textarea.scribe-input.scribe-ui-textarea') && draft.getAttribute('rows') === '3' && draft.getAttribute('spellcheck') === 'false');
	assert(draft.form?.classList.contains('scribe-compose-form'));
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
	assert(suggestions.contains(choice) && !suggestions.hasAttribute('aria-label'));
	assert.equal(draft.getAttribute('aria-controls'), suggestions.id);
	assert.equal(choice.tabIndex, 0);
	assert.equal(draft.getAttribute('aria-activedescendant'), null);
	assert.equal(choice.getAttribute('aria-description'), 'First choice\nLocal\nfixture/alpha');
	assert(!choice.hasAttribute('title'));
	key(draft, 'ArrowDown');
	assert.equal(draft.getAttribute('aria-activedescendant'), choice.id);
	key(draft, 'Tab');
	assert.equal(draft.value, 'Use fixture-alpha ');
	const marker = draft.previousElementSibling?.querySelector('.scribe-mention-text');
	assert.equal(marker?.textContent, 'fixture-alpha');
	assert.equal(marker?.parentElement?.getAttribute('aria-hidden'), 'true');
	assert(doc.activeElement === draft);
	assert.deepEqual(commit.mock.calls.at(-1)?.arguments[0].skillScope, ['fixture-scope']);

	let failInspection: ((error: Error) => void) | undefined;
	inspection = new Promise<void>((_resolve, reject) => { failInspection = reject; });
	change(draft, '/skills');
	key(draft, 'Enter');
	const skillDialog = await outer.findByRole('dialog', { name: 'Skills' });
	assert(!view.container.contains(skillDialog));
	const skills = within(skillDialog);
	const search = await skills.findByRole<HTMLInputElement>('searchbox', { name: 'Search skills' });
	const skillsHost = search.closest('.scribe-slash-panel-custom');
	assert(skillsHost);
	assert(!skillsHost.classList.contains('scribe-slash-reading'));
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
	assert(notice.closest('.scribe-slash-suggestions > .scribe-slash-panel > .scribe-slash-panel-custom > .scribe-skill-scan-notices'));
	assert.equal(notice.closest('details')?.open, false);
	assert.equal(notice.textContent, 'fixture/noticeSynthetic scan notice');
	change(search, 'missing-fixture-skill');
	const empty = skills.getByRole('status');
	assert.equal(empty.textContent, 'No matching skills');
	assert(empty.classList.contains('scribe-ui-empty-state'));
	assert(doc.activeElement === search);
	assert(!skills.queryByRole('switch', { name: /skill-installer/u }));
	change(search, 'Beta');

	const destinationWindow = new Window();
	t.after(() => destinationWindow.happyDOM.close());
	const destination = destinationWindow.document as unknown as Document;
	const host = view.container.firstElementChild;
	assert(host);
	const move = (target: Document) => dispatchInDom(() => {
		assert(target.defaultView);
		target.body.append(view.container);
		host.dispatchEvent(new target.defaultView.Event('fixture-window-migrated'));
	});
	search.setSelectionRange(1, 3);
	const beforeMove = inspect.mock.callCount();
	move(destination);
	await waitFor(() => assert(search.ownerDocument === destination, 'The original search field should move with the panel'));
	assert(within(destination.body).getByRole('searchbox', { name: 'Search skills' }) === search);
	assert.equal(search.value, 'Beta');
	assert.deepEqual([search.selectionStart, search.selectionEnd], [1, 3]);
	assert(!outer.queryByRole('dialog', { name: 'Skills' }));
	move(doc);
	await waitFor(() => assert(search.ownerDocument === doc, 'The original search field should move back'));
	assert.equal(inspect.mock.callCount(), beforeMove);

	const toggle = await skills.findByRole('switch', { name: 'fixture-beta · Local' });
	const betaButton = () => skills.getByRole<HTMLButtonElement>('button', { name: /^Beta fixture/u });
	assert(betaButton().disabled);
	assert.equal(toggle.getAttribute('aria-description'), 'Enable');
	click(toggle);
	await waitFor(() => assert.equal(skills.getByRole('switch', { name: 'fixture-beta · Local' }).getAttribute('aria-checked'), 'true'));
	assert(!betaButton().disabled);
	click(skills.getByRole('switch', { name: 'fixture-beta · Local' }));
	await waitFor(() => assert.match(skills.getByRole('alert').textContent ?? '', /Synthetic registry rejection/u));
	assert.deepEqual(setEnabled.mock.calls.map(call => call.arguments), [['fixture/beta', true], ['fixture/beta', false]]);
	click(betaButton());
	await waitFor(() => assert.equal(draft.value, 'fixture-beta '));
	assert(!outer.queryByRole('dialog', { name: 'Skills' }));
	assert.equal(skillsHost.childElementCount, 0);
	assert(doc.activeElement === draft);
	assert.equal(submit.mock.callCount(), 0);

	const pane = draft.closest<HTMLElement>('.scribe-app');
	assert(pane);
	const sourceTheme = new testWindow.CSSStyleSheet();
	sourceTheme.replaceSync('body { --link-color: blue; --code-background: white; --code-normal: black; }'
		+ '.scribe-composer-skill-field { --scribe-raised: navy; --scribe-border: gray; --link-color: navy;'
		+ ' --code-background: initial; --code-normal: black; --scribe-unmapped-color: black; }'
		+ '.fixture-alternate-theme .scribe-composer-skill-field { --scribe-raised: maroon; --link-color: maroon; }');
	const sourceSheets = testWindow.document.adoptedStyleSheets;
	testWindow.document.adoptedStyleSheets = [...sourceSheets, sourceTheme];
	t.after(() => { testWindow.document.adoptedStyleSheets = sourceSheets; });
	const destinationTheme = new destinationWindow.CSSStyleSheet();
	destinationTheme.replaceSync('body { --link-color: purple; } .scribe-composer-skill-field { --scribe-border: teal; --link-color: purple; }');
	destinationWindow.document.adoptedStyleSheets = [destinationTheme];
	change(draft, '/diff');
	key(draft, 'Enter');
	const diff = await outer.findByRole('dialog', { name: 'Note changes in this chat' });
	await within(diff).findByText('Fixture/Second.md');
	const diffHost = diff.querySelector<HTMLElement>('.scribe-slash-reading');
	assert(diffHost);
	assert(diff.querySelector('.scribe-slash-suggestions > .scribe-slash-panel > .scribe-slash-panel-custom > .scribe-slash-file-diff'));
	assert.equal(diffHost.style.getPropertyValue('--scribe-surface-raised'), 'navy');
	assert.equal(diffHost.style.getPropertyValue('--scribe-border'), 'gray');
	assert.equal(diffHost.style.getPropertyValue('--link-color'), 'navy');
	assert.equal(diffHost.style.getPropertyValue('--code-background'), 'initial');
	assert.equal(diffHost.style.getPropertyValue('--code-normal'), '');
	assert.equal(diffHost.style.getPropertyValue('--scribe-unmapped-color'), '');
	assert(diffHost.querySelector('.scribe-slash-file-diff'));
	assert.deepEqual(Array.from(diffHost.children, child => [
		child.querySelector('summary')?.textContent, child.hasAttribute('open'),
	]), [['Fixture/First.md', false], ['Fixture/Second.md', true]]);
	pane.classList.add('fixture-alternate-theme');
	await waitFor(() => {
		assert.equal(diffHost.style.getPropertyValue('--scribe-surface-raised'), 'maroon');
		assert.equal(diffHost.style.getPropertyValue('--link-color'), 'maroon');
	});
	move(destination);
	await waitFor(() => {
		assert(diffHost.ownerDocument === destination);
		assert.equal(diffHost.style.getPropertyValue('--scribe-border'), 'teal');
		assert.equal(diffHost.style.getPropertyValue('--link-color'), '');
	});
	move(doc);
	await waitFor(() => {
		assert(diffHost.ownerDocument === doc);
		assert.equal(diffHost.style.getPropertyValue('--scribe-border'), 'gray');
		assert.equal(diffHost.style.getPropertyValue('--link-color'), 'maroon');
	});
	key(diff, 'Escape');
	await waitFor(() => assert(!outer.queryByRole('dialog', { name: 'Note changes in this chat' })));
	assert.equal(diffHost.childElementCount, 0);
	assert(doc.activeElement === draft);

	change(draft, '/warnings');
	const commands = await outer.findByRole('listbox', { name: 'Slash commands' });
	const activeCommandId = draft.getAttribute('aria-activedescendant');
	assert(activeCommandId && commands.contains(doc.getElementById(activeCommandId)));
	assert.equal(draft.getAttribute('aria-controls'), commands.id);
	assert.equal(commands.querySelector('[aria-selected="true"]')?.id, activeCommandId);
	key(draft, 'Enter');
	const warning = await outer.findByRole('dialog', { name: 'Offline notice' });
	assert(warning === commands && !warning.hasAttribute('aria-label'));
	assert.equal(draft.getAttribute('aria-activedescendant'), null);
	await waitFor(() => assert(doc.activeElement === warning));
	key(warning, 'Escape');
	// Esc 和关闭按钮一样整个收起，不再退回命令菜单。
	await waitFor(() => assert.deepEqual(noticeResults, [true]));
	await waitFor(() => assert(!outer.queryByRole('listbox', { name: 'Slash commands' })));
	assert(doc.activeElement === draft);
	assert.equal(draft.value, '/warnings');

	// 从命令菜单按钮进入子界面：返回按钮回到命令菜单，焦点移到别处不收起。
	const launcher = view.getByRole<HTMLButtonElement>('button', { name: 'Slash commands' });
	const openPanel = async () => {
		if (!outer.queryByRole('listbox', { name: 'Slash commands' })) click(launcher);
		const menu = await outer.findByRole('listbox', { name: 'Slash commands' });
		click(within(menu).getByRole('option', { name: /^Warnings/u }));
		const opened = await outer.findByRole('dialog', { name: 'Offline notice' });
		assert(!outer.queryByRole('listbox', { name: 'Slash commands' }));
		return opened;
	};
	const opened = await openPanel();
	// 点击弹层之外的空白处，焦点落到文档正文，子界面不收起。
	dispatchInDom(() => fireEvent.focusOut(draft, { relatedTarget: doc.body }));
	assert(outer.getByRole('dialog', { name: 'Offline notice' }) === opened);
	click(within(opened).getByRole('button', { name: 'Back to commands' }));
	await waitFor(() => assert(!outer.queryByRole('dialog', { name: 'Offline notice' })));
	await outer.findByRole('listbox', { name: 'Slash commands' });
	assert.equal(noticeResults.at(-1), false);

	const closable = await openPanel();
	click(within(closable).getByRole('button', { name: 'Close' }));
	await waitFor(() => assert(!outer.queryByRole('dialog', { name: 'Offline notice' })));
	assert(!outer.queryByRole('listbox', { name: 'Slash commands' }));
	assert.equal(noticeResults.at(-1), true);

	const escapable = await openPanel();
	key(escapable, 'Escape');
	await waitFor(() => assert(!outer.queryByRole('dialog', { name: 'Offline notice' })));
	assert(!outer.queryByRole('listbox', { name: 'Slash commands' }));
	assert.equal(noticeResults.at(-1), true);

	change(draft, '/warning');
	change(draft, '/warnings');
	key(draft, 'Enter');
	await outer.findByRole('dialog', { name: 'Offline notice' });
	view.unmount();
	await waitFor(() => assert.equal(noticeResults.at(-1), false));
	assert(!outer.queryByRole('dialog', { name: 'Offline notice' }));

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
	manager.unmount();

	const targeted = renderInDom(t, <Fixture initialTarget={{ kind: 'mcp', id: 'fixture-server', label: 'Fixture service' }} />);
	const targetDraft = targeted.getByRole<HTMLTextAreaElement>('textbox', { name: 'Skill draft' });
	const targetLayer = targetDraft.previousElementSibling;
	assert.equal(targetLayer?.querySelector('.scribe-mention-text')?.textContent, 'Fixture service');
	assert(!targetLayer?.querySelector('.scribe-target-mention-icon'));
	assert.equal(targetDraft.value, 'Fixture service  ');
	targetDraft.focus();
	targetDraft.setSelectionRange(targetDraft.value.length, targetDraft.value.length);
	key(targetDraft, 'Backspace');
	assert.deepEqual([targetDraft.value, targetDraft.selectionStart, targetDraft.selectionEnd], ['', 0, 0]);
	assert(doc.activeElement === targetDraft);
});
