import { Modal, Notice, Setting } from 'obsidian';
import type { FileSystemAdapter } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { createHostDialogContainer, createHostDialogLayout } from '../ui/host/nativeControls';
import { dialogClass, emptyStateClass } from '../ui/presentation';
import { createLongTermMemory, type MemoryEntry, type MemoryRun } from '../orchestration/context/longTermMemory';
import { tr } from './skills/dialog';

function editMemory(plugin: ScribeAiPlugin, memory: MemoryRun, entry: MemoryEntry, refresh: () => void) {
	const modal = new Modal(plugin.app).setTitle(entry.topic);
	modal.contentEl.addClass('scribe-memory-content', 'scribe-memory-editor');
	const { body, actions } = createHostDialogLayout(modal.contentEl);
	let summary = entry.summary;
	let content = entry.content;
	new Setting(body).setName(tr('摘要', 'Summary')).addText((input) =>
		input.setValue(summary).onChange((value) => { summary = value; }));
	new Setting(body).setName(tr('正文', 'Notes')).addTextArea((input) =>
		input.setValue(content).onChange((value) => { content = value; }));
	const error = body.createEl('p', { attr: { role: 'alert' } });
	const controls = new Setting(actions);
	controls.addButton((button) => button.setButtonText(tr('保存', 'Save')).setCta().onClick(async () => {
		button.setDisabled(true);
		try {
			await memory.save(entry.topic, summary, content, entry, true);
			modal.close();
			refresh();
		} catch (failure) {
			error.setText(failure instanceof Error ? failure.message : String(failure));
		} finally {
			button.setDisabled(false);
		}
	}));
	controls.addButton((button) => button.setButtonText(tr('删除', 'Delete')).onClick(() => {
		const confirm = new Modal(plugin.app).setTitle(tr('删除这条记忆？', 'Delete this memory?'));
		confirm.contentEl.addClass('scribe-memory-content');
		const confirmActions = createHostDialogContainer(confirm.contentEl).createDiv({ cls: dialogClass('actions') });
		const controls = new Setting(confirmActions);
		controls.addButton((cancel) => cancel.setButtonText(tr('取消', 'Cancel')).onClick(() => confirm.close()));
		controls.addButton((remove) => remove.setButtonText(tr('删除', 'Delete')).onClick(async () => {
			remove.setDisabled(true);
			try {
				await memory.remove(entry.topic, entry, true);
				confirm.close();
				modal.close();
				refresh();
			} catch (failure) {
				confirm.close();
				error.setText(failure instanceof Error ? failure.message : String(failure));
			}
		}));
		confirm.open();
	}));
	modal.open();
}

function manageMemory(plugin: ScribeAiPlugin, memory: MemoryRun) {
	const modal = new Modal(plugin.app).setTitle(tr('管理长期记忆', 'Manage long-term memory'));
	modal.contentEl.addClass('scribe-memory-content');
	const body = createHostDialogContainer(modal.contentEl).createDiv({ cls: dialogClass('body') });
	function refresh() {
		body.empty();
		void Promise.all([memory.list(), memory.hasLegacy()]).then(([entries, hasLegacy]) => {
			if (!body.isConnected) return;
			if (hasLegacy) new Setting(body).setName(tr('旧版长期记忆', 'Memories from the previous version'))
				.setDesc(tr('合并旧版记忆，保留现有同名主题。导入后仍由你决定是否启用长期记忆。',
					'Merge memories, keeping current topics with the same names. Long-term memory remains under your control.'))
				.addButton((button) => button.setButtonText(tr('导入', 'Import')).onClick(async () => {
					button.setDisabled(true);
					try { await memory.restoreLegacy(); refresh(); }
					catch (error) { new Notice(error instanceof Error ? error.message : String(error)); button.setDisabled(false); }
				}));
			if (!entries.length) body.createEl('p', { cls: emptyStateClass(), text: tr('还没有已保存的记忆。', 'No memories saved yet.') });
			for (const { topic, summary, updatedAt } of entries) new Setting(body).setName(topic)
				.setDesc(summary + ' · ' + updatedAt.slice(0, 10)).addButton((button) =>
					button.setButtonText(tr('打开', 'Open')).onClick(async () => {
						try {
							const entry = await memory.read(topic, true);
							if (entry) editMemory(plugin, memory, entry, refresh);
							else refresh();
						} catch (error) { new Notice(error instanceof Error ? error.message : String(error)); }
					}));
		}).catch((error: unknown) => {
			if (body.isConnected) body.createEl('p', { text: error instanceof Error ? error.message : String(error) });
		});
	}
	modal.open();
	refresh();
}

export function renderContextPreferences(container: HTMLElement, plugin: ScribeAiPlugin) {
	const { localState } = plugin.services;
	const group = container.createDiv({ cls: 'scribe-settings-group' });
	function toggle(name: string, description: string, get: () => boolean, save: (enabled: boolean) => Promise<void>) {
		new Setting(group).setName(name).setDesc(description).addToggle((input) =>
			input.setValue(get()).onChange(async (enabled) => {
				input.setDisabled(true);
				try { await save(enabled); } catch { new Notice(tr('无法保存设置。', 'Could not save this setting.')); }
				finally { input.setValue(get()).setDisabled(false); }
			}));
	}
	toggle(tr('信任目录规则', 'Trust folder instructions'), tr(
		'允许将此库相关目录中的 AGENTS.md 随当前任务发送给所用模型。请先核对这些文件的来源。',
		'Allow AGENTS.md files in relevant vault folders to be sent to the current model. Review the sources before enabling.',
	), localState.directoryRulesTrusted, localState.saveDirectoryRulesTrust);
	toggle(tr('长期记忆', 'Long-term memory'), tr(
		'在此库保存经你确认的记忆。索引和按需读取的记忆会发给当前模型。文件随笔记库存放。',
		'Save memories you approve in this vault. The index and requested entries are sent to the current model. Memory files are stored with the vault.',
	), localState.memoryEnabled, localState.saveMemoryEnabled);
	toggle(tr('检索此库其他对话', 'Search other conversations in this vault'), tr(
		'开启长期记忆时，允许按关键词将其他已保存对话的短摘录发送给当前模型。',
		'While long-term memory is enabled, allow short keyword-matched excerpts from other saved conversations to be sent to the current model.',
	), localState.vaultHistoryEnabled, localState.saveVaultHistoryEnabled);
	new Setting(group).setName(tr('已保存的记忆', 'Saved memories')).addButton((button) =>
		button.setButtonText(tr('管理', 'Manage')).onClick(() => {
			const root = (plugin.app.vault.adapter as FileSystemAdapter).getBasePath();
			manageMemory(plugin, createLongTermMemory(root, localState));
		}));
}
