import { permission, resetAuxiliary, SettingsError, ui, type Mutation, type SettingsPanel } from './SettingsData';
import { cancelVisible } from './SettingsRecipients';

export function auxiliaryPresent(panel: SettingsPanel) {
	const { plugin } = panel;
	return Boolean(plugin.originalTextAuthorized || plugin.deep?.originalTextAuthorized || plugin.background?.skillsEnabled);
}

export async function setMaster(panel: SettingsPanel, mutation: Mutation, enabled: boolean) {
	const { plugin, canSaveOptions } = panel;
	const { library, options } = mutation;
	if (enabled) {
		if (!canSaveOptions || auxiliaryPresent(panel)) throw new SettingsError('stale');
		await library({ masterEnabled: true, ...permission('deep', false), ...permission('extract', false), ...permission('consolidate', false) });
		return undefined;
	}
	await library({ masterEnabled: false });
	try {
		await cancelVisible(panel);
	} finally {
		if (auxiliaryPresent(panel) && canSaveOptions) await options(resetAuxiliary(plugin));
	}
	if (auxiliaryPresent(panel) && !canSaveOptions) return ui(
		'Memory is off. Reopen the plug-in settings to clear the remaining permissions before enabling it again.',
		'记忆已关闭。重新开启前请从插件设置清除残留许可。',
		'記憶已關閉。重新開啟前請從外掛設定清除殘留許可。',
	);
	return undefined;
}
