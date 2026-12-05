import { tr } from './locales/translate';
import { App, DropdownComponent, Menu, Modal, Notice } from 'obsidian';
import { drawIcon } from '../ui/host/drawIcon';
import { setTooltip } from '../ui/host/tooltip';
import {
	createHostBadge, createHostButton, createHostDialogLayout, createHostIcon, createHostIconButton, createHostInput,
	createHostSwitch, createHostTextarea,
} from '../ui/host/nativeControls';
import { makeSortable } from '../ui/host/sortable';
import { emptyStateClass, listItemClass } from '../ui/presentation';
import type ScribeAiPlugin from '../main';
import { exportMcpJson, previewMcpImport } from '../tools/external/mcpConfig';
import { McpSettingsEditor } from './McpSettingsEditor';
import { mcpSegments, mcpStatus, mcpTypeLabels, setMcpEnabled, type McpServerView, type McpSettingsManager } from './mcpSettingsControls';
import { displayMcpConfigError } from '../tools/external/mcpConfigText';
import { selectUiText } from './uiLanguage';

type StateFilter = 'all' | 'enabled' | 'disabled';

function statusAddsDescription(name: string, status: string): boolean {
	// Chromium collapses the rendered name, then trims the name and title before checking for duplicates.
	const edgeWhitespace = /^[\t\n\v\f\r \u1680\u2000-\u200A\u2028\u205F\u3000]+|[\t\n\v\f\r \u1680\u2000-\u200A\u2028\u205F\u3000]+$/gu;
	return name.replace(/[\t\n\r ]+/gu, ' ').replace(edgeWhitespace, '') !== status.replace(edgeWhitespace, '');
}
type ServerType = McpServerView['server']['type'];
const types: readonly ServerType[] = ['stdio', 'sse', 'http'];

export function renderMcpSettings(panel: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const mcp = plugin.services.tools.mcp;
	if (!mcp) return () => {};
	const manager: McpSettingsManager = mcp;
	panel.addClass('scribe-mcp-panel');
	const page = panel.createDiv({ cls: 'scribe-ui scribe-mcp-page' });
	const heading = page.createDiv({ cls: 'scribe-mcp-header' });
	const loading = heading.createDiv({ cls: 'scribe-mcp-loading' });
	const add = createHostButton(heading, 'scribe-mcp-add');
	createHostIcon(add, 'plus', drawIcon);
	add.createSpan({ text: tr('add-server') });
	createHostIcon(add, 'chevron-down', drawIcon);
	add.setAttribute('aria-haspopup', 'menu');
	let activeMenu: Menu | undefined;
	let activeModal: Modal | undefined;
	const showModal = (modal: Modal) => {
		activeModal?.close();
		activeModal = modal;
		modal.open();
	};
	const showMenu = (anchor: HTMLElement, menu: Menu) => {
		activeMenu?.hide();
		activeMenu = menu;
		menu.onHide(() => { if (activeMenu === menu) activeMenu = undefined; });
		const bounds = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: bounds.left, y: bounds.bottom }, anchor.ownerDocument);
	};
	const act = async (action: () => Promise<void>) => {
		try { await action(); }
		catch (cause) { new Notice(displayMcpConfigError(cause, selectUiText)); }
		finally { if (page.isConnected) paint(); }
	};
	add.addEventListener('click', () => {
		const menu = new Menu()
			.addItem((item) => item.setTitle(tr('quick-create')).setIcon('plus').onClick(() => showModal(new McpSettingsEditor(plugin.app, manager))))
			.addItem((item) => item.setTitle(tr('import-configuration')).setIcon('file-json').onClick(() => showModal(new McpImportModal(plugin.app, manager))))
			.addItem((item) => item.setTitle(tr('export-json')).setIcon('clipboard-copy').setDisabled(manager.settings().servers.length === 0)
				.onClick(() => void act(async () => {
					const clipboard = heading.ownerDocument.defaultView?.navigator.clipboard;
					if (!clipboard) throw new Error(tr('clipboard-is-unavailable'));
					await clipboard.writeText(exportMcpJson(manager.settings().servers));
					new Notice(tr('copied-server-configuration'));
				})));
		showMenu(add, menu);
	});

	const thresholdLabel = loading.createEl('label', { cls: 'scribe-mcp-threshold', text: tr('character-threshold') });
	const threshold = createHostInput(thresholdLabel, { attr: { type: 'number', min: '1', step: '1' } }, 'scribe-mcp-threshold-input');
	const readThreshold = () => {
		const value = threshold.valueAsNumber;
		return Number.isSafeInteger(value) && value > 0 ? value : manager.settings().threshold;
	};
	const loadingMode = new DropdownComponent(loading)
		.addOption('auto', tr('auto'))
		.addOption('deferred', tr('on-demand'))
		.addOption('direct', tr('direct'));
	loadingMode.selectEl.setAttribute('aria-label', tr('mcp-tool-loading'));
	loadingMode.onChange((mode) => {
		if (mode === 'auto' || mode === 'deferred' || mode === 'direct') void act(() => manager.setLoading(mode, readThreshold()));
	});
	const commitThreshold = () => {
		const current = manager.settings();
		const value = readThreshold();
		threshold.value = String(value);
		if (value !== current.threshold) void act(() => manager.setLoading(current.loading, value));
	};
	threshold.addEventListener('change', commitThreshold);
	threshold.addEventListener('keydown', (event) => { if (event.key === 'Enter') threshold.blur(); });

	const toolbar = page.createDiv({ cls: 'scribe-mcp-toolbar' });
	let state: StateFilter = 'all';
	let query = '';
	const typeFilter = new Set<ServerType>();
	const { setValue: setState } = mcpSegments<StateFilter>(toolbar, tr('filter-by-enabled-state'), [
		['all', tr('all')], ['enabled', tr('enabled')], ['disabled', tr('disabled')],
	], (value) => { state = value; paint(); });
	const typeButton = createHostButton(toolbar, '');
	createHostIcon(typeButton, 'list-filter', drawIcon);
	typeButton.createSpan({ text: tr('filter') });
	typeButton.setAttribute('aria-haspopup', 'menu');
	const count = createHostBadge(typeButton, 'neutral');
	typeButton.addEventListener('click', () => {
		const menu = new Menu();
		for (const type of types) menu.addItem((item) => item.setTitle(mcpTypeLabels[type]).setChecked(typeFilter.has(type)).onClick(() => {
			if (!typeFilter.delete(type)) typeFilter.add(type);
			paint();
		}));
		showMenu(typeButton, menu);
	});
	const searchBox = toolbar.createDiv({ cls: 'search-input-container' });
	const searchLabel = tr('search-mcp-servers');
	const search = createHostInput(searchBox, { type: 'search' }, 'scribe-mcp-search');
	search.placeholder = searchLabel;
	search.setAttribute('aria-label', searchLabel);
	search.addEventListener('input', () => { query = search.value.trim().toLowerCase(); paint(); });
	const list = page.createDiv({ cls: 'scribe-mcp-list', attr: { role: 'list' } });
	let reorderAnnouncement = '';
	const announcement = page.createDiv({ cls: 'scribe-mcp-announcement', attr: { role: 'status' } });
	const move = (server: McpServerView['server'], target: string) => void act(async () => {
		await manager.reorder(server.id, target);
		reorderAnnouncement = tr('moved-name', { name: server.name });
	});

	function paint() {
		const current = manager.settings();
		const focused = list.contains(list.ownerDocument.activeElement) ? list.ownerDocument.activeElement as HTMLElement : undefined;
		const focusedServer = focused?.closest<HTMLElement>('[data-server-id]')?.dataset.serverId;
		const focusedAction = focused?.dataset.mcpAction;
		const views = manager.snapshot();
		const filtered = views.filter(({ server }) => (state === 'all' || (state === 'enabled') === server.enabled)
			&& (typeFilter.size === 0 || typeFilter.has(server.type))
			&& [server.name, server.description, ...(server.tags ?? [])].filter(Boolean).join(' ').toLowerCase().includes(query));
		loadingMode.setValue(current.loading);
		thresholdLabel.hidden = current.loading !== 'auto';
		if (threshold.ownerDocument.activeElement !== threshold) threshold.value = String(current.threshold);
		setState(state);
		count.hidden = typeFilter.size === 0;
		count.setText(String(typeFilter.size));
		announcement.setText(reorderAnnouncement);
		list.empty();
		if (!filtered.length) list.createDiv({ cls: emptyStateClass('scribe-mcp-page-empty'), text: views.length
			? tr('no-servers-match-the-current-filters')
			: tr('no-mcp-servers-configured-yet') });
		for (const [index, view] of filtered.entries()) {
			const { server } = view;
			const row = list.createDiv({ cls: listItemClass('scribe-mcp-row'), attr: { role: 'listitem', 'data-server-id': server.id } });
			const destination = (step: number) => filtered[index + step]?.server.id;
			const handle = createHostIconButton(row, 'grip-vertical', tr('reorder-name', { name: server.name }),
				drawIcon, 'scribe-mcp-reorder', 'sm');
			handle.setAttribute('aria-haspopup', 'menu');
			handle.dataset.mcpAction = 'reorder';
			handle.disabled = filtered.length < 2;
			handle.addEventListener('click', () => {
				const menu = new Menu();
				for (const [step, label] of [[-1, tr('move-up')], [1, tr('move-down')]] as const) {
					const target = destination(step);
					menu.addItem((item) => item.setTitle(label).setDisabled(!target).onClick(() => { if (target) move(server, target); }));
				}
				showMenu(handle, menu);
			});
			const status = mcpStatus(view);
			const open = createHostButton(row, 'scribe-mcp-row-main', 'ghost', 'sm');
			// Obsidian uses aria-label for its tooltip. The hidden label names the server action.
			const name = open.createSpan({ attr: {
				id: 'scribe-mcp-server-name-' + crypto.randomUUID(), role: 'img', hidden: '',
				'aria-label': `${server.name} · ${status}`,
			} });
			open.setAttribute('aria-labelledby', name.id);
			if (statusAddsDescription(server.name, status)) {
				open.setAttribute('aria-description', status);
			}
			setTooltip(open, status);
			open.dataset.mcpAction = 'edit';
			open.createSpan({ cls: 'scribe-mcp-status-dot', attr: { 'data-state': view.state, 'aria-hidden': 'true' } });
			open.createSpan({ cls: 'scribe-mcp-row-name', text: server.name });
			open.addEventListener('click', () => showModal(new McpSettingsEditor(plugin.app, manager, server.id)));
			row.createSpan({ cls: 'scribe-mcp-version', text: view.version ?? '—' });
			createHostBadge(row, 'neutral', 'scribe-mcp-row-type').setText(mcpTypeLabels[server.type]);
			const toggle = createHostSwitch(row, tr('enable-name', { name: server.name }), server.enabled, (enabled) => {
				toggle.disabled = true;
				void act(() => setMcpEnabled(plugin.app, manager, server, enabled));
			});
			toggle.dataset.mcpAction = 'enable';
			if (focusedServer === server.id && focusedAction) row.querySelector<HTMLElement>(`[data-mcp-action="${focusedAction}"]`)?.focus({ preventScroll: true });
		}
	}

	// 拖动排序：松手且位置变化时，把被拖的服务器移到落点上原来那一台的位置。
	const disposeSortable = makeSortable(list, {
		item: '.scribe-mcp-row', handle: '.scribe-mcp-reorder', keymap: plugin.app.keymap,
		onReorder: (moved, target) => {
			const { servers } = manager.settings();
			const server = servers.find(({ id }) => id === moved.dataset.serverId);
			const to = target.dataset.serverId;
			if (server && to && servers.some(({ id }) => id === to)) move(server, to);
		},
	});

	const unsubscribe = manager.subscribe(paint);
	paint();
	return () => { unsubscribe(); disposeSortable(); activeMenu?.hide(); activeModal?.close(); };
}

class McpImportModal extends Modal {
	constructor(app: App, private readonly manager: McpSettingsManager) { super(app); }

	onOpen(): void {
		this.modalEl.addClass('scribe-mcp-modal', 'scribe-mcp-import');
		this.setTitle(tr('import-mcp-configuration'));
		const { body, actions } = createHostDialogLayout(this.contentEl);
		body.createEl('p', { cls: 'scribe-mcp-description', text: tr('paste-mcp-json-or-codex-toml-import-saves-recognized') });
		const label = body.createEl('label', { cls: 'scribe-mcp-field', text: tr('server-configuration') });
		const input = createHostTextarea(label, { attr: { spellcheck: 'false' } }, 'scribe-mcp-code');
		input.placeholder = '{ "mcpServers": { … } }';
		const issues = body.createDiv({ cls: 'scribe-mcp-issue', attr: { role: 'status' } });
		const result = body.createEl('p', { cls: 'scribe-mcp-description', attr: { role: 'status' } });
		const cancel = createHostButton(actions, '');
		cancel.setText(tr('cancel'));
		const submit = createHostButton(actions, '', 'primary');
		submit.setText(tr('import'));
		const preview = () => {
			issues.empty();
			result.empty();
			const parsed = input.value.trim() ? previewMcpImport(input.value, this.manager.settings().servers.map(({ name }) => name), selectUiText) : { drafts: [], issues: [] };
			for (const issue of parsed.issues) issues.createDiv({ text: issue });
			if (parsed.drafts.length) result.setText(tr('mcp-servers-ready-to-import', {
				count: parsed.drafts.length, names: parsed.drafts.map(({ name }) => name).join(tr('list-separator')),
			}));
			submit.disabled = parsed.drafts.length === 0;
			return parsed.drafts;
		};
		input.addEventListener('input', preview);
		cancel.addEventListener('click', () => this.close());
		submit.addEventListener('click', () => {
			const drafts = preview();
			if (!drafts.length) return;
			input.disabled = submit.disabled = cancel.disabled = true;
			void this.manager.import(drafts).then(() => {
				new Notice(tr('imported-length-servers', { length: drafts.length }));
				this.close();
			}).catch((cause: unknown) => {
				issues.createDiv({ text: displayMcpConfigError(cause, selectUiText) });
				input.disabled = submit.disabled = cancel.disabled = false;
			});
		});
		preview();
		input.focus();
	}

	onClose(): void { this.contentEl.empty(); }
}
