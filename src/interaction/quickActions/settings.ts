import { tr } from '../locales/translate';
import { ButtonComponent, ExtraButtonComponent, Modal, Notice, Setting } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { quickActionModels } from '../../orchestration/quickAction';
import { findQuickEntry, QUICK_GROUP_LIMIT, quickGroupHeight, type QuickEntry } from '../../orchestration/settings/quickActions';
import { makeSortable } from '../../ui/host/sortable';
import { errorText } from '../skills/dialog';
import { openQuickActionEditor, quickModelLabel } from './actionEditor';

class DeleteAction extends Modal {
	constructor(private plugin: ScribeAiPlugin, private entry: QuickEntry) { super(plugin.app); }

	onOpen(): void {
		this.setTitle(tr('delete-action'));
		this.contentEl.createEl('p', { text: tr('delete-name', { name: this.entry.name }) });
		const group = this.entry.kind === 'group';
		if (group) this.contentEl.createEl('p', { text: tr('release-or-delete-group-members') });
		const remove = async (button: ButtonComponent, release: boolean) => {
			button.setDisabled(true);
			try {
				await this.plugin.saveQuickActions(({ entries }) => {
					const found = findQuickEntry(entries, this.entry.id);
					if (found) found.siblings.splice(found.siblings.indexOf(found.entry), 1,
						...(release && found.entry.kind === 'group' ? found.entry.children : []));
				});
				this.close();
			} catch (cause) { new Notice(errorText(cause)); }
			finally { button.setDisabled(false); }
		};
		const actions = new Setting(this.contentEl).addButton(button => button.setButtonText(tr('cancel')).onClick(() => this.close()));
		if (group) actions.addButton(button => button.setButtonText(tr('release-members')).setClass('mod-warning')
			.onClick(() => { void remove(button, true); }));
		actions.addButton(button => button.setButtonText(group ? tr('delete-with-members') : tr('delete')).setClass('mod-warning')
			.onClick(() => { void remove(button, false); }));
	}
}

export function renderQuickActionSettings(parent: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const group = parent.createDiv({ cls: 'scribe-settings-group' });
	const save = (update: Parameters<ScribeAiPlugin['saveQuickActions']>[0]) => {
		void plugin.saveQuickActions(update).catch(cause => new Notice(errorText(cause)));
	};
	const current = () => plugin.services.settings.quickActions;
	let dialog: Modal | undefined;
	const expanded = new Set<string>();
	let reorderFocus: string | undefined;
	let showPrefs = () => {};
	new Setting(group).setName(tr('enable-quick-actions'))
		.setDesc(tr('show-a-toolbar-when-text-is-selected-in-the'))
		.addToggle(toggle => {
			showPrefs = () => { toggle.setValue(current()?.enabled !== false); };
			showPrefs();
			toggle.onChange(value => save(settings => { settings.enabled = value; }));
		});
	new Setting(group).setName(tr('visible-toolbar-items'))
		.setDesc(tr('copy-and-cut-are-always-visible-ai-actions-send'))
		.addSlider(slider => {
			const refreshEnabled = showPrefs;
			showPrefs = () => { refreshEnabled(); slider.setValue(current()?.limit ?? 4); };
			slider.setLimits(2, 12, 1).onChange(value => save(settings => { settings.limit = value; }));
			showPrefs();
		});
	new Setting(group).setName(tr('manage-actions')).setHeading()
		.addButton(button => button.setButtonText(tr('add-action')).setCta().onClick(() => {
			dialog = openQuickActionEditor(plugin);
		}));
	const list = group.createDiv({ cls: 'scribe-quick-settings-list' });
	// 顶层的拖动排序随列表常驻，刷新后松手的行才能落到新位置上；展开的子列表各有一个实例，刷新时换新。
	const sortables: (() => void)[] = [];
	const sortable = (container: HTMLElement) => makeSortable(container, {
		item: '[data-entry-id]', handle: '.scribe-quick-drag', tail: '.scribe-quick-settings-children',
		inside: '[data-entry-kind="group"]', exclude: '.scribe-quick-settings-children',
		keymap: plugin.app.keymap,
		onReorder: (moved, target) => {
			const from = moved.dataset.entryId, to = target.dataset.entryId;
			if (!from || !to) return;
			reorderFocus = from;
			move(from, to);
		},
		onInside: (moved, target) => {
			const from = moved.dataset.entryId, owner = target.dataset.entryId;
			if (from && owner) place(from, owner);
		},
		onOutside: (moved, point) => {
			const from = moved.dataset.entryId;
			if (from) placeOutside(from, point);
		},
	});
	const disposeSortable = sortable(list);
	function move(from: string, target: string | number) {
		save(({ entries }) => {
			const source = findQuickEntry(entries, from);
			if (!source) return;
			const start = source.siblings.indexOf(source.entry);
			const destination = typeof target === 'string' ? findQuickEntry(entries, target) : undefined;
			const index = typeof target === 'number' ? start + target
				: destination && destination.siblings === source.siblings ? source.siblings.indexOf(destination.entry) : -1;
			if (index < 0 || index >= source.siblings.length || index === start) return;
			source.siblings.splice(start, 1);
			source.siblings.splice(index, 0, source.entry);
		});
	}
	// 跨层落位：owner 省略为顶层，index 省略为追加到目标层末尾；深度与子树在保存前校验。
	function place(from: string, owner: string | undefined, index?: number) {
		const entries = current()?.entries ?? [];
		const source = findQuickEntry(entries, from);
		if (!source) return;
		const dest = owner ? findQuickEntry(entries, owner) : undefined;
		if (owner && (!dest || dest.entry.kind !== 'group')) return;
		if (owner && findQuickEntry([source.entry], owner)) {
			new Notice(tr('a-group-cannot-move-into-its-own-subtree'));
			return;
		}
		if ((dest ? dest.depth + 1 : 0) + quickGroupHeight(source.entry) > QUICK_GROUP_LIMIT) {
			new Notice(tr('groups-nest-at-most-three-levels'));
			return;
		}
		reorderFocus = from;
		if (owner) expanded.add(owner);
		save(({ entries }) => {
			const found = findQuickEntry(entries, from);
			if (!found) return;
			found.siblings.splice(found.siblings.indexOf(found.entry), 1);
			const target = owner ? findQuickEntry(entries, owner) : undefined;
			const siblings = target?.entry.kind === 'group' ? target.entry.children : entries;
			siblings.splice(index ?? siblings.length, 0, found.entry);
		});
	}
	// 指针在本列表外：组行中段为拖入组；展开的子列表内按子行中线落位；其余按顶层中线落位。
	function placeOutside(from: string, point: { x: number; y: number }) {
		const within = (element: HTMLElement) => {
			const bounds = element.getBoundingClientRect();
			return point.x >= bounds.left && point.x <= bounds.right && point.y >= bounds.top && point.y <= bounds.bottom;
		};
		const rowsOf = (container: HTMLElement) => (Array.from(container.children) as HTMLElement[])
			.filter((node) => node.matches('[data-entry-id]'));
		const rows = rowsOf(list);
		for (const row of Array.from(list.querySelectorAll<HTMLElement>('[data-entry-kind="group"]'))) {
			const bounds = row.getBoundingClientRect();
			if (within(row) && point.y >= bounds.top + bounds.height / 4 && point.y < bounds.top + bounds.height * 3 / 4) {
				place(from, row.dataset.entryId);
				return;
			}
		}
		// 嵌套子列表按文档顺序父先子后，取包含指针的最深一层。
		const regions = Array.from(list.querySelectorAll<HTMLElement>('.scribe-quick-settings-children')).filter(within);
		const region = regions.at(-1);
		if (region) {
			const kids = rowsOf(region);
			let at = 0;
			kids.forEach((kid, index) => {
				const bounds = kid.getBoundingClientRect();
				if (point.y > bounds.top + bounds.height / 2) at = index + 1;
			});
			place(from, region.dataset.ownerId, at);
			return;
		}
		let at = 0;
		rows.forEach((row, index) => {
			const bounds = row.getBoundingClientRect();
			if (point.y > bounds.top + bounds.height / 2) at = index + 1;
		});
		place(from, undefined, at);
	}
	function refresh() {
		for (const dispose of sortables.splice(0)) dispose();
		list.empty();
		showPrefs();
		const entries = current()?.entries ?? [];
		const firstModel = entries.length ? quickActionModels(plugin.services.settings, plugin.services.communication.models)[0] : undefined;
		if (!entries.length) list.createDiv({ cls: 'scribe-settings-description', text: tr('no-quick-actions-yet') });
		function render(items: QuickEntry[], container: HTMLElement) {
			for (const entry of items) {
				const row = new Setting(container).setName(entry.name);
				row.settingEl.dataset.entryId = entry.id;
				row.settingEl.dataset.entryKind = entry.kind;
				if (entry.kind === 'action') {
					const choice = entry.model ?? firstModel;
					row.setDesc(choice ? quickModelLabel(plugin, choice) : tr('no-available-text-models'));
				}
				else row.addExtraButton(button => button.setIcon(expanded.has(entry.id) ? 'chevron-down' : 'chevron-right')
					.setTooltip(tr('expand-or-collapse-group')).onClick(() => {
						if (expanded.has(entry.id)) expanded.delete(entry.id); else expanded.add(entry.id);
						refresh();
					}));
				row.addExtraButton(button => button.setIcon(entry.visible ? 'eye' : 'eye-off')
					.setTooltip(entry.visible ? tr('hide-from-toolbar') : tr('show-in-toolbar'))
					.onClick(() => save(({ entries }) => {
						const found = findQuickEntry(entries, entry.id);
						if (found) found.entry.visible = !found.entry.visible;
					})));
				row.addExtraButton(button => button.setIcon('pencil').setTooltip(tr('edit-action')).onClick(() => {
					dialog = openQuickActionEditor(plugin, entry);
				}));
				row.addExtraButton(button => button.setIcon('trash-2').setTooltip(tr('delete-action')).onClick(() => {
					dialog = new DeleteAction(plugin, entry);
					dialog.open();
				}));
				const handle = new ExtraButtonComponent(row.settingEl).setIcon('grip-vertical').setTooltip(tr('drag-or-use-arrow-keys-to-reorder'));
				row.settingEl.prepend(handle.extraSettingsEl);
				handle.extraSettingsEl.addClass('scribe-quick-drag');
				handle.extraSettingsEl.tabIndex = 0;
				handle.extraSettingsEl.addEventListener('keydown', event => {
					if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
					event.preventDefault();
					reorderFocus = entry.id;
					move(entry.id, event.key === 'ArrowUp' ? -1 : 1);
				});
				if (reorderFocus === entry.id) {
					handle.extraSettingsEl.focus({ preventScroll: true });
					reorderFocus = undefined;
				}
				if (entry.kind === 'group' && expanded.has(entry.id)) {
					const children = container.createDiv({ cls: 'scribe-quick-settings-children' });
					children.dataset.ownerId = entry.id;
					sortables.push(sortable(children));
					render(entry.children, children);
				}
			}
		}
		render(entries, list);
	}
	refresh();
	const unsubscribe = plugin.subscribeSettings(refresh);
	return () => { unsubscribe(); disposeSortable(); for (const dispose of sortables) dispose(); dialog?.close(); };
}
