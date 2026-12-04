import { ExtraButtonComponent, Modal, Notice, Setting } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { quickActionModels } from '../../orchestration/quickAction';
import { findQuickEntry, type QuickEntry } from '../../orchestration/settings/quickActions';
import { errorText, tr } from '../skills/dialog';
import { openQuickActionEditor, quickModelLabel } from './actionEditor';

class DeleteAction extends Modal {
	constructor(private plugin: ScribeAiPlugin, private entry: QuickEntry) { super(plugin.app); }

	onOpen(): void {
		this.setTitle(tr('删除操作', 'Delete action'));
		this.contentEl.createEl('p', { text: tr(`删除「${this.entry.name}」？`, `Delete “${this.entry.name}”?`) });
		if (this.entry.kind === 'group') this.contentEl.createEl('p', { text: tr('组内成员会移回上一级。', 'Group members move up one level.') });
		new Setting(this.contentEl).addButton(button => button.setButtonText(tr('取消', 'Cancel')).onClick(() => this.close()))
			.addButton(button => button.setButtonText(tr('删除', 'Delete')).setClass('mod-warning').onClick(async () => {
				button.setDisabled(true);
				try {
					await this.plugin.saveQuickActions(({ entries }) => {
						const found = findQuickEntry(entries, this.entry.id);
						if (found) found.siblings.splice(found.siblings.indexOf(found.entry), 1, ...(found.entry.kind === 'group' ? found.entry.children : []));
					});
					this.close();
				} catch (cause) { new Notice(errorText(cause)); }
				finally { button.setDisabled(false); }
			}));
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
	let dragged: string | undefined;
	let reorderFocus: string | undefined;
	let showPrefs = () => {};
	new Setting(group).setName(tr('启用快捷操作', 'Enable quick actions'))
		.setDesc(tr('在 Markdown 编辑器中选中文字时显示工具栏。', 'Show a toolbar when text is selected in the Markdown editor.'))
		.addToggle(toggle => {
			showPrefs = () => { toggle.setValue(current()?.enabled !== false); };
			showPrefs();
			toggle.onChange(value => save(settings => { settings.enabled = value; }));
		});
	new Setting(group).setName(tr('工具栏直接显示个数', 'Visible toolbar items'))
		.setDesc(tr('复制和剪切固定显示。点击 AI 操作会把提示词和选区发送给所用模型。', 'Copy and Cut are always visible. AI actions send the prompt and selection to their model.'))
		.addSlider(slider => {
			const refreshEnabled = showPrefs;
			showPrefs = () => { refreshEnabled(); slider.setValue(current()?.limit ?? 4); };
			slider.setLimits(2, 12, 1).onChange(value => save(settings => { settings.limit = value; }));
			showPrefs();
		});
	new Setting(group).setName(tr('操作管理', 'Manage actions')).setHeading()
		.addButton(button => button.setButtonText(tr('添加操作', 'Add action')).setCta().onClick(() => {
			dialog = openQuickActionEditor(plugin);
		}));
	const list = group.createDiv({ cls: 'scribe-quick-settings-list' });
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
	function refresh() {
		list.empty();
		showPrefs();
		const entries = current()?.entries ?? [];
		const firstModel = entries.length ? quickActionModels(plugin.services.settings, plugin.services.communication.models)[0] : undefined;
		if (!entries.length) list.createDiv({ cls: 'scribe-settings-description', text: tr('还没有配置快捷操作。', 'No quick actions yet.') });
		function render(items: QuickEntry[], container: HTMLElement) {
			for (const entry of items) {
				const row = new Setting(container).setName(entry.name);
				if (entry.kind === 'action') {
					const choice = entry.model ?? firstModel;
					row.setDesc(choice ? quickModelLabel(plugin, choice) : tr('没有可用的文本模型', 'No available text models'));
				}
				else row.addExtraButton(button => button.setIcon(expanded.has(entry.id) ? 'chevron-down' : 'chevron-right')
					.setTooltip(tr('展开或收起组内操作', 'Expand or collapse group')).onClick(() => {
						if (expanded.has(entry.id)) expanded.delete(entry.id); else expanded.add(entry.id);
						refresh();
					}));
				row.addExtraButton(button => button.setIcon(entry.visible ? 'eye' : 'eye-off')
					.setTooltip(entry.visible ? tr('从工具栏隐藏', 'Hide from toolbar') : tr('显示在工具栏', 'Show in toolbar'))
					.onClick(() => save(({ entries }) => {
						const found = findQuickEntry(entries, entry.id);
						if (found) found.entry.visible = !found.entry.visible;
					})));
				row.addExtraButton(button => button.setIcon('pencil').setTooltip(tr('编辑操作', 'Edit action')).onClick(() => {
					dialog = openQuickActionEditor(plugin, entry);
				}));
				row.addExtraButton(button => button.setIcon('trash-2').setTooltip(tr('删除操作', 'Delete action')).onClick(() => {
					dialog = new DeleteAction(plugin, entry);
					dialog.open();
				}));
				const handle = new ExtraButtonComponent(row.settingEl).setIcon('grip-vertical').setTooltip(tr('拖拽或用方向键排序', 'Drag or use arrow keys to reorder'));
				row.settingEl.prepend(handle.extraSettingsEl);
				handle.extraSettingsEl.addClass('scribe-quick-drag');
				handle.extraSettingsEl.tabIndex = 0;
				handle.extraSettingsEl.draggable = true;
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
				handle.extraSettingsEl.addEventListener('dragstart', event => {
					dragged = entry.id;
					event.dataTransfer?.setData('text/plain', entry.id);
				});
				handle.extraSettingsEl.addEventListener('dragend', () => { dragged = undefined; });
				row.settingEl.addEventListener('dragover', event => { if (dragged) event.preventDefault(); });
				row.settingEl.addEventListener('drop', event => {
					if (!dragged) return;
					event.preventDefault();
					move(dragged, entry.id);
					dragged = undefined;
				});
				if (entry.kind === 'group' && expanded.has(entry.id)) render(entry.children, container.createDiv({ cls: 'scribe-quick-settings-children' }));
			}
		}
		render(entries, list);
	}
	refresh();
	const unsubscribe = plugin.subscribeSettings(refresh);
	return () => { unsubscribe(); dialog?.close(); };
}
