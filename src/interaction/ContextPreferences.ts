import { Notice, Setting } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { tr } from './locales/translate';
import { openMemories, openMemorySettings } from './MemoryManager';

export function renderContextPreferences(container: HTMLElement, plugin: ScribeAiPlugin) {
	const { localState, settings } = plugin.services;
	const group = container.createDiv({ cls: 'scribe-settings-group' });
	new Setting(group).setName(tr('long-term-memory')).setDesc(tr('long-term-memory-description'))
		.addToggle(input => input.setValue(settings.memory?.enabled === true).onChange(async enabled => {
			input.setDisabled(true);
			try { await plugin.saveMemorySettings(enabled); } catch { new Notice(tr('could-not-save-this-setting')); }
			finally { input.setValue(plugin.services.settings.memory?.enabled === true).setDisabled(false); }
		}));
	new Setting(group).setName(tr('trust-folder-instructions')).setDesc(tr('allow-agents-md-files-in-relevant-vault-folders-to'))
		.addToggle(input => input.setValue(localState.directoryRulesTrusted()).onChange(async enabled => {
			input.setDisabled(true);
			try { await localState.saveDirectoryRulesTrust(enabled); } catch { new Notice(tr('could-not-save-this-setting')); }
			finally { input.setValue(localState.directoryRulesTrusted()).setDisabled(false); }
		}));
	new Setting(group)
		.setName(tr('memory-settings-entry'))
		.setDesc(tr('memory-settings-entry-note'))
		.addButton(button => button.setButtonText(tr('memory-center-open')).onClick(() => {
			try { openMemories(plugin); } catch { new Notice(tr('memory-open-failed')); }
		}))
		.addButton(button => button.setButtonText(tr('memory-settings-open')).onClick(() => {
			try { openMemorySettings(plugin); } catch { new Notice(tr('memory-open-failed')); }
		}));
}
