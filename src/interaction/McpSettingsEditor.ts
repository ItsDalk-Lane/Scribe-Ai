import { preserveDisclosurePosition } from '../ui/host/disclosurePosition';
import { tr } from './locales/translate';
import { App, Modal } from 'obsidian';
import { drawIcon } from '../ui/host/drawIcon';
import { setTooltip } from '../ui/host/tooltip';
import { createHostButton, createHostDialogContainer, createHostDialogLayout, createHostIcon, createHostSwitch } from '../ui/host/nativeControls';
import { dialogClass, emptyStateClass } from '../ui/presentation';
import type { McpServerDraft } from '../tools/external/mcpConfig';
import { confirmAction } from './ConfirmModal';
import { renderMcpServerForm } from './mcpServerForm';
import { mcpSearch, mcpSegments, mcpStatus, setMcpEnabled, type McpServerView, type McpSettingsManager } from './mcpSettingsControls';
import { displayMcpConfigError } from '../tools/external/mcpConfigText';
import { selectUiText } from './uiLanguage';

type EditorSection = 'general' | 'tools';
type ToolView = McpServerView['tools'][number];

export class McpSettingsEditor extends Modal {
	private unsubscribe?: () => void;
	private disposeForm?: () => void;

	constructor(app: App, private readonly manager: McpSettingsManager, private readonly serverId?: string) { super(app); }

	onOpen(): void {
		const { manager, serverId, contentEl } = this;
		this.modalEl.addClass('scribe-mcp-modal', 'scribe-mcp-editor');
		let saved: McpServerDraft | undefined;
		try { saved = serverId ? manager.draft(serverId) : undefined; }
		catch {
			this.setTitle(tr('could-not-load-server-configuration'));
			const body = createHostDialogContainer(contentEl).createDiv({ cls: dialogClass('body') });
			body.createEl('p', { cls: 'scribe-mcp-issue', text: tr('could-not-read-saved-connection-details') });
			return;
		}
		if (serverId && !saved) { this.close(); return; }
		const original: McpServerDraft = saved ?? { id: '', name: '', type: 'stdio', enabled: false };

		this.setTitle(original.name || tr('new-mcp-server'));
		const { body, actions } = createHostDialogLayout(contentEl);
		const heading = body.createDiv({ cls: 'scribe-mcp-modal-heading' });
		const status = heading.createDiv({ cls: 'scribe-mcp-status', attr: { role: 'status' } });
		const dot = status.createSpan({ cls: 'scribe-mcp-status-dot', attr: { 'aria-hidden': 'true' } });
		const statusText = status.createSpan();
		const enableSetting = heading.createDiv({ cls: 'scribe-mcp-tool-switch' });
		const enabledLabel = tr('enable-server');
		enableSetting.createSpan({ text: enabledLabel });
		let enabled = manager.snapshot().find(({ server }) => server.id === serverId)?.server.enabled ?? false;
		const enabledSwitch = createHostSwitch(enableSetting, enabledLabel, enabled, (checked) => {
			enabled = checked;
			enabledSwitch.setAttribute('aria-checked', String(enabled));
		});
		const auth = body.createDiv({ cls: 'scribe-mcp-auth' });
		const alert = body.createEl('p', { cls: 'scribe-mcp-issue', attr: { role: 'alert' } });
		alert.hidden = true;
		const showError = (message = '') => { alert.hidden = !message; alert.setText(message); };
		const act = async (action: () => Promise<void>) => {
			showError();
			try { await action(); }
			catch (cause) { if (alert.isConnected) showError(displayMcpConfigError(cause, selectUiText)); }
		};

		const navigation = body.createDiv({ cls: 'scribe-mcp-toolbar' });
		let section: EditorSection = 'general';
		const generalLabel = tr('general');
		const toolsLabel = tr('tools');
		const { setValue: setSection, controls: sections } = mcpSegments<EditorSection>(navigation, tr('server-settings'), [
			['general', generalLabel], ['tools', toolsLabel],
		], (value) => { section = value; paintSection(); });
		const toolsTab = sections.find(({ value }) => value === 'tools')?.content;
		const general = body.createDiv({ cls: 'scribe-mcp-fields' });
		const fields = renderMcpServerForm(this, general, original);
		this.disposeForm = fields.dispose;
		const readDraft = () => {
			const previous = serverId ? manager.draft(serverId) : original;
			if (!previous) throw new Error(tr('this-server-was-removed'));
			return fields.read(enabled, previous);
		};
		const tools = body.createDiv({ cls: 'scribe-mcp-tools' });
		const paintSection = () => { setSection(section); general.hidden = section !== 'general'; tools.hidden = section !== 'tools'; };
		paintSection();
		let toolsQuery = '';
		const search = mcpSearch(tools, tr('search-tools'), (value) => { toolsQuery = value; paintTools(); });
		const toolList = tools.createDiv({ cls: 'scribe-mcp-list' });
		const expanded = new Set<string>();
		const toolPending = new Set<string>();
		const updateTool = async (name: string, action: () => Promise<void>) => {
			toolPending.add(name);
			await act(action);
			toolPending.delete(name);
			if (toolList.isConnected) paintTools();
		};
		let view: McpServerView | undefined;
		function paintTools() {
			const entries = view?.tools ?? [];
			if (toolsTab) toolsTab.setText(`${toolsLabel} (${entries.length})`);
			search.parentElement!.hidden = entries.length === 0;
			const activeElement = toolList.ownerDocument.activeElement as HTMLElement | null;
			const focusKey = toolList.contains(activeElement) ? activeElement?.dataset.mcpTool : undefined;
			toolList.empty();
			const matched = entries.filter((item) => `${item.name} ${item.description ?? ''}`.toLowerCase().includes(toolsQuery));
			if (!matched.length) toolList.createDiv({ cls: emptyStateClass('scribe-mcp-page-empty'), text: entries.length ? tr('no-matching-tools')
				: tr('save-and-enable-this-server-to-see-its-tools') });
			for (const item of matched) {
				const row = toolList.createDiv({ cls: 'scribe-mcp-tool' });
				const head = row.createDiv({ cls: 'scribe-mcp-tool-head' });
				const title = createHostButton(head, 'scribe-mcp-tool-name', 'ghost', 'sm');
				const icon = createHostIcon(title, expanded.has(item.name) ? 'chevron-down' : 'chevron-right', drawIcon);
				title.createSpan({ cls: 'scribe-mcp-tool-label', text: item.name });
				setTooltip(title, item.name);
				const detail = row.createDiv({ cls: 'scribe-mcp-tool-detail' });
				if (item.description) detail.createDiv({ text: item.description });
				detail.createEl('pre', { text: JSON.stringify(item.inputSchema, null, 2), attr: { 'aria-label': tr('tool-parameters') } });
				const setExpanded = (open: boolean) => {
					if (open) expanded.add(item.name);
					else expanded.delete(item.name);
					detail.hidden = !open;
					title.setAttribute('aria-expanded', String(open));
					drawIcon(icon, open ? 'chevron-down' : 'chevron-right');
				};
				setExpanded(expanded.has(item.name));
				title.addEventListener('click', () => preserveDisclosurePosition(title, () => setExpanded(detail.hidden)));
				title.dataset.mcpTool = `${item.name}:details`;
				const disabled = !serverId || toolPending.has(item.name);
				const label = tr('mcp-settings-editor-enabled');
				const control = head.createDiv({ cls: 'scribe-mcp-tool-switch' });
				control.createSpan({ text: label });
				const enable = createHostSwitch(control, `${label} · ${item.name}`, item.enabled,
					(checked) => void updateTool(item.name, () => manager.setToolEnabled(serverId!, item.name, checked)));
				enable.dataset.mcpTool = `${item.name}:enabled`;
				enable.disabled = disabled;
				const mark = item.readOnlyMark;
				if (mark) {
					const markLabel = tr('mcp-settings-mark-read-only');
					const markControl = head.createDiv({ cls: 'scribe-mcp-tool-switch' });
					markControl.createSpan({ text: markLabel });
					const readOnly = createHostSwitch(markControl, `${markLabel} · ${item.name}`, mark.active,
						(checked) => void updateTool(item.name, () => manager.setToolReadOnly(serverId!, item.name, mark.signature, checked)));
					readOnly.dataset.mcpTool = `${item.name}:read-only`;
					readOnly.disabled = disabled || !item.enabled || view?.state !== 'ready';
					if (focusKey === readOnly.dataset.mcpTool) readOnly.focus({ preventScroll: true });
				}
				for (const element of [title, enable]) if (focusKey === element.dataset.mcpTool) element.focus({ preventScroll: true });
			}
		}

		let signingIn = false;
		let lastTools: ToolView[] | undefined;
		const paintAuth = () => {
			auth.empty();
			if (!serverId || !view?.server.enabled) { auth.hidden = true; return; }
			auth.hidden = false;
			if (signingIn && view.state === 'connecting') {
				auth.createSpan({ cls: 'scribe-mcp-description', text: tr('finish-signing-in-in-your-browser') });
				const cancelSignIn = createHostButton(auth, '');
				cancelSignIn.setText(tr('cancel-sign-in-and-disable'));
				cancelSignIn.addEventListener('click', () => void act(async () => {
					await manager.setEnabled(serverId, false);
					enabled = false;
					enabledSwitch.setAttribute('aria-checked', 'false');
				}));
				return;
			}
			if (view.state === 'connecting') { auth.hidden = true; return; }
			if (view.state === 'error') {
				const retry = createHostButton(auth, '');
				createHostIcon(retry, 'refresh-cw', drawIcon);
				retry.createSpan({ text: tr('save-and-retry') });
				retry.addEventListener('click', () => void act(async () => {
					retry.disabled = true;
					try { await manager.save(readDraft(), true); }
					finally { retry.disabled = false; }
				}));
			}
			if (view.server.type !== 'stdio') {
				const signedIn = view.signedIn;
				const signIn = createHostButton(auth, '');
				signIn.setText(signedIn ? tr('sign-out') : tr('sign-in-in-browser'));
				signIn.addEventListener('click', () => void act(async () => {
					if (signedIn) { await manager.logout(serverId); return; }
					signingIn = true;
					try { await manager.login(serverId); }
					finally { signingIn = false; if (auth.isConnected) paintAuth(); }
				}));
			}
			auth.hidden = !auth.childElementCount;
		};
		const paint = () => {
			view = serverId ? manager.snapshot().find(({ server }) => server.id === serverId) : undefined;
			dot.dataset.state = view?.state ?? 'disabled';
			statusText.setText([mcpStatus(view), view?.version].filter(Boolean).join(' · '));
			const entries = view?.tools ?? [];
			if (JSON.stringify(lastTools) !== JSON.stringify(entries)) { lastTools = entries; paintTools(); }
			paintAuth();
		};
		this.unsubscribe = manager.subscribe(paint);
		paint();

		if (serverId) {
			const remove = createHostButton(actions, 'scribe-mcp-delete', 'danger');
			remove.setText(tr('delete'));
			remove.addEventListener('click', () => {
				confirmAction(this.app, {
					title: tr('remove-mcp-server'),
					message: tr('remove-name-linked-secret-storage-entries-will-be-kept', { name: original.name }),
					confirmText: tr('remove'), cancelText: tr('cancel'),
					onConfirm: () => act(async () => { await manager.remove(serverId); this.close(); }),
				});
			});
		}
		const cancel = createHostButton(actions, '');
		cancel.setText(tr('cancel'));
		cancel.addEventListener('click', () => this.close());
		const save = createHostButton(actions, '', 'primary');
		save.setText(tr('save'));
		const initialName = original.name;
		fields.name.addEventListener('input', () => this.setTitle(fields.name.value.trim() || initialName || tr('new-mcp-server')));
		const doSave = () => void act(async () => {
			if (save.disabled) return;
			const draft = readDraft();
			const buttons = actions.querySelectorAll('button');
			buttons.forEach((button) => { button.disabled = true; });
			try {
				await manager.save(draft);
				const saved = manager.snapshot().find(({ server }) => serverId ? server.id === serverId : server.name === draft.name)?.server;
				if (saved && enabled && !saved.enabled) await setMcpEnabled(this.app, manager, saved, true);
				this.close();
			}
			finally { buttons.forEach((button) => { button.disabled = false; }); }
		});
		save.addEventListener('click', doSave);
		general.addEventListener('keydown', (event) => {
			const target = event.target as HTMLElement | null;
			if (event.key === 'Enter' && target?.tagName === 'INPUT' && target.getAttribute('type') !== 'checkbox') {
				event.preventDefault();
				doSave();
			}
		});
		if (!serverId) fields.name.focus();
	}

	onClose(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.disposeForm?.();
		this.disposeForm = undefined;
		this.contentEl.empty();
	}
}
