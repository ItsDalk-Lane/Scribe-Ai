import { Notice, Setting } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { tr } from './locales/translate';
import { openMemories, openMemorySettings } from './MemoryManager';
import { selectUiText } from './uiLanguage';
import { memoryRolledBackFromV2 } from '../orchestration/memoryV2/runtime';

export function renderContextPreferences(container: HTMLElement, plugin: ScribeAiPlugin) {
	const { localState, settings } = plugin.services;
	const group = container.createDiv({ cls: 'scribe-settings-group' });
	const disabled = memoryRolledBackFromV2(settings);
	new Setting(group).setName(tr('long-term-memory')).setDesc(disabled
		? selectUiText(['Memory is off. Both stores are retained.','记忆已停用，已保留两版数据。','記憶已停用，已保留兩版資料。'])
		: selectUiText(['Use the memory settings below to manage memory and its permissions.',
			'请在下方的记忆设置中管理记忆总开关与各项授权。','請在下方的記憶設定中管理記憶總開關與各項授權。']));
	new Setting(group).setName(tr('trust-folder-instructions')).setDesc(tr('allow-agents-md-files-in-relevant-vault-folders-to'))
		.addToggle(input => input.setValue(localState.directoryRulesTrusted()).onChange(async enabled => {
			input.setDisabled(true);
			try { await localState.saveDirectoryRulesTrust(enabled); } catch { new Notice(tr('could-not-save-this-setting')); }
			finally { input.setValue(localState.directoryRulesTrusted()).setDisabled(false); }
		}));
	new Setting(group)
		.setName(tr('memory-settings-entry'))
		.setDesc(selectUiText(['Records, sent requests, history and model permissions','管理条目、本轮发送、整理与历史以及模型授权。','管理項目、本輪傳送、整理與歷史及模型授權。']))
		.addButton(button => button.setButtonText(tr('memory-center-open')).onClick(() => {
			try { openMemories(plugin); } catch { new Notice(tr('memory-open-failed')); }
		}))
		.addButton(button => button.setButtonText(tr('memory-settings-open')).onClick(() => {
			try { openMemorySettings(plugin, () => { if (group.parentElement === container) { group.remove(); renderContextPreferences(container,plugin); } }); } catch { new Notice(tr('memory-open-failed')); }
		}));
}
