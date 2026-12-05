import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { testWindow } from '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { waitFor } from '@testing-library/react/pure';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { App, Keymap, Scope } from 'obsidian';
import { useMemo, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import type { HistoryTrigger } from '../components/ChatNavigation';

void test('the history title action owns one popover with separate page and editor focus', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:history-popover-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:history-popover-host' ? {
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
				exports.setIcon = (el, icon) => el.dataset.icon = icon;
				exports.setTooltip = () => {};
				exports.Scope = class {
					register(_modifiers, _key, handle) { this.handle = handle; return handle; }
					unregister() {}
				};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { default: ChatNavigation } = await import('../components/ChatNavigation');
	const { default: MetricPopover, MetricPopoverProvider } = await import('../components/MetricPopover');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const doc = testWindow.document as unknown as Document;
	const scopes = new Set<{ handle(event: KeyboardEvent): boolean | undefined }>();
	const keymap = {
		pushScope(scope: { handle(event: KeyboardEvent): boolean | undefined }) { scopes.add(scope); },
		popScope(scope: { handle(event: KeyboardEvent): boolean | undefined }) { scopes.delete(scope); },
	} as unknown as Keymap;
	const parentScope = {} as Scope;
	const handleKey = (event: KeyboardEvent) => Array.from(scopes).at(-1)?.handle(event);
	doc.addEventListener('keydown', handleKey, true);
	t.after(() => doc.removeEventListener('keydown', handleKey, true));
	const onRefresh = t.mock.fn(async () => {});
	const onSelect = t.mock.fn<(id: string) => void>();
	const onDraftEscape = t.mock.fn();
	function Fixture() {
		const [button, setButton] = useState<HTMLButtonElement | null>(null);
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		const toggle = useRef<(() => void) | undefined>(undefined);
		const trigger = useMemo<HistoryTrigger | null>(() => button && ({
			button, registerToggle: next => { toggle.current = next; },
		}), [button]);
		return <>
			<header className="view-header">
				<Button ref={setButton} aria-haspopup="dialog" aria-expanded={false} onClick={() => toggle.current?.()}>Title history</Button>
				<Button>New chat</Button>
				<Button>More options</Button>
			</header>
			<div ref={setHost} data-history-host><PortalProvider root={host} keyboard={{ keymap, parentScope }}>
				<Textarea aria-label="Draft" onKeyDown={event => { if (event.key === 'Escape') onDraftEscape(); }} />
				<MetricPopoverProvider><div className="scribe-app">
					<MetricPopover label="Usage" heading="Usage detail" icon="database" hover>Count</MetricPopover>
				</div></MetricPopoverProvider>
				{trigger && <ChatNavigation app={{ vault: { adapter: { getBasePath: () => '/vault' } } } as unknown as App} trigger={trigger} conversations={[
					{ id: 'other', title: 'Recent agent', updatedAt: 3 },
					{ id: 'saved', kind: 'dialog', title: 'Saved chat', updatedAt: 1 },
					{ id: 'archived', title: 'Archived chat', updatedAt: 0, archived: true },
				]} noteConversations={['saved']} conversationId="saved" disabled={false} onRefresh={onRefresh} onSelect={onSelect}
					onRename={async () => true} onArchive={() => {}} onDelete={() => {}} />}
			</PortalProvider></div>
		</>;
	}
	const view = renderInDom(t, <Fixture />);
	const title = view.getByRole<HTMLButtonElement>('button', { name: 'Title history' });
	const draft = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
	const click = (node: HTMLElement) => dispatchInDom(() => fireEvent.click(node));
	const escape = (node: HTMLElement) => dispatchInDom(() => fireEvent.keyDown(node, { key: 'Escape' }));
	const frame = () => new Promise<void>(resolve => testWindow.requestAnimationFrame(() => resolve()));
	const panel = () => doc.getElementById(title.getAttribute('aria-controls') ?? '');
	const action = (selector: string) => {
		const node = panel()?.querySelector<HTMLElement>(selector);
		assert(node);
		return node;
	};
	click(title);
	await frame();
	const first = panel();
	assert(first && first.classList.contains('scribe-ui-popover'));
	assert.equal(first.getAttribute('aria-label'), 'Chat history');
	assert.deepEqual(Array.from(first.querySelectorAll('.scribe-history-group')).map((el) => el.textContent), ['This note', 'Other conversations']);
	assert.deepEqual(Array.from(first.querySelectorAll<HTMLElement>('.scribe-conversation-icon')).map((el) => el.dataset.icon), ['message-circle', 'bot-message-square']);
	assert.equal(doc.activeElement, first);
	assert.equal(onRefresh.mock.callCount(), 1);
	const [scope] = scopes;
	assert(scope);
	first.scrollTop = 12;
	click(action('.scribe-history-archive-entry'));
	assert.equal(panel(), first);
	assert.equal(first.getAttribute('aria-label'), 'Archived');
	assert.equal(first.scrollTop, 0);
	assert.equal(doc.activeElement, first);
	assert.equal(Array.from(scopes).at(-1), scope);
	click(action('.scribe-history-archive-header button'));
	assert.equal(onRefresh.mock.callCount(), 1);
	click(action('button[aria-label^="Rename chat"]'));
	const field = action('.scribe-conversation-editor input');
	assert.equal(doc.activeElement, field);
	const metric = view.getByRole('button', { name: 'Usage' });
	const metricPanel = () => doc.getElementById(metric.getAttribute('aria-controls') ?? '');
	dispatchInDom(() => fireEvent.pointerOver(metric, { pointerType: 'mouse' }));
	await waitFor(() => assert(metricPanel()));
	assert.equal(scopes.size, 2);
	assert.equal(doc.activeElement, field);
	dispatchInDom(() => fireEvent.keyDown(field, { key: 'Escape', isComposing: true }));
	assert(metricPanel());
	assert.equal(doc.activeElement, field);
	escape(field);
	assert.equal(metricPanel(), null);
	assert.equal(panel(), first);
	assert(doc.activeElement === field, 'Closing the preview leaves focus in the history editor');
	escape(field);
	assert.equal(panel(), first);
	assert.equal(first.querySelector('.scribe-conversation-editor'), null);
	assert.equal(doc.activeElement, action('button[aria-label^="Rename chat"]'));
	const last = Array.from(first.querySelectorAll<HTMLButtonElement>('button[aria-label^="Delete chat"]')).at(-1);
	assert(last);
	last.focus();
	const host = view.container.querySelector('[data-history-host]');
	assert(host);
	dispatchInDom(() => { assert.equal(fireEvent.keyDown(last, { key: 'Tab' }), true); });
	assert.ok(doc.activeElement === host, 'Tab moves to the content host');
	assert.equal(host.getAttribute('tabindex'), null);
	draft.focus();
	await Promise.resolve();
	escape(draft);
	assert.equal(onDraftEscape.mock.callCount(), 1);
	assert.equal(panel(), first);
	for (const start of [first, action('.scribe-history-archive-entry')]) {
		start.focus();
		dispatchInDom(() => { assert.equal(fireEvent.keyDown(start, { key: 'Tab', shiftKey: true }), true); });
		assert.ok(doc.activeElement === host, 'Tab moves to the content host');
		assert.equal(host.getAttribute('tabindex'), null);
		assert.equal(panel(), first);
	}
	first.focus();
	escape(first);
	assert.equal(panel(), null);
	assert.equal(title.getAttribute('aria-expanded'), 'false');
	assert.equal(doc.activeElement, title);
	click(title);
	await frame();
	assert.equal(onRefresh.mock.callCount(), 2);
	click(action('.scribe-conversation-row'));
	assert.equal(onSelect.mock.calls[0]?.arguments[0], 'saved');
	assert.equal(panel(), null);
	assert.equal(doc.activeElement, title);
});
