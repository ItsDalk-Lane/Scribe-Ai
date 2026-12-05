import { tr } from './locales/translate';
import { Modal, Notice, Setting } from 'obsidian';
import type { FileSystemAdapter } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { createHostDialogContainer, createHostDialogLayout } from '../ui/host/nativeControls';
import { dialogClass, emptyStateClass } from '../ui/presentation';
import { createLongTermMemory, type MemoryEntry, type MemoryRun } from '../orchestration/context/longTermMemory';

function editMemory(plugin: ScribeAiPlugin, memory: MemoryRun, entry: MemoryEntry, refresh: () => void) {
	const modal = new Modal(plugin.app).setTitle(entry.topic);
	modal.contentEl.addClass('scribe-memory-content', 'scribe-memory-editor');
	const { body, actions } = createHostDialogLayout(modal.contentEl);
	let summary = entry.summary;
	let content = entry.content;
	new Setting(body).setName(tr('summary')).addText((input) =>
		input.setValue(summary).onChange((value) => { summary = value; }));
	new Setting(body).setName(tr('notes')).addTextArea((input) =>
		input.setValue(content).onChange((value) => { content = value; }));
	const error = body.createEl('p', { attr: { role: 'alert' } });
	const controls = new Setting(actions);
	controls.addButton((button) => button.setButtonText(tr('save')).setCta().onClick(async () => {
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
	controls.addButton((button) => button.setButtonText(tr('delete')).onClick(() => {
		const confirm = new Modal(plugin.app).setTitle(tr('delete-this-memory'));
		confirm.contentEl.addClass('scribe-memory-content');
		const confirmActions = createHostDialogContainer(confirm.contentEl).createDiv({ cls: dialogClass('actions') });
		const controls = new Setting(confirmActions);
		controls.addButton((cancel) => cancel.setButtonText(tr('cancel')).onClick(() => confirm.close()));
		controls.addButton((remove) => remove.setButtonText(tr('delete')).onClick(async () => {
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
	const modal = new Modal(plugin.app).setTitle(tr('manage-long-term-memory'));
	modal.contentEl.addClass('scribe-memory-content');
	const body = createHostDialogContainer(modal.contentEl).createDiv({ cls: dialogClass('body') });
	function refresh() {
		body.empty();
		void Promise.all([memory.list(), memory.hasLegacy()]).then(([entries, hasLegacy]) => {
			if (!body.isConnected) return;
			if (hasLegacy) new Setting(body).setName(tr('memories-from-the-previous-version'))
				.setDesc(tr('merge-memories-keeping-current-topics-with-the-same-names'))
				.addButton((button) => button.setButtonText(tr('import')).onClick(async () => {
					button.setDisabled(true);
					try { await memory.restoreLegacy(); refresh(); }
					catch (error) { new Notice(error instanceof Error ? error.message : String(error)); button.setDisabled(false); }
				}));
			if (!entries.length) body.createEl('p', { cls: emptyStateClass(), text: tr('no-memories-saved-yet') });
			for (const { topic, summary, updatedAt } of entries) new Setting(body).setName(topic)
				.setDesc(summary + ' · ' + updatedAt.slice(0, 10)).addButton((button) =>
					button.setButtonText(tr('open')).onClick(async () => {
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
				try { await save(enabled); } catch { new Notice(tr('could-not-save-this-setting')); }
				finally { input.setValue(get()).setDisabled(false); }
			}));
	}
	toggle(tr('trust-folder-instructions'), tr('allow-agents-md-files-in-relevant-vault-folders-to'), localState.directoryRulesTrusted, localState.saveDirectoryRulesTrust);
	toggle(tr('long-term-memory'), tr('save-memories-you-approve-in-this-vault-the-index'), localState.memoryEnabled, localState.saveMemoryEnabled);
	new Setting(group).setName(tr('saved-memories')).addButton((button) =>
		button.setButtonText(tr('manage')).onClick(() => {
			const root = (plugin.app.vault.adapter as FileSystemAdapter).getBasePath();
			manageMemory(plugin, createLongTermMemory(root, localState));
		}));
}
