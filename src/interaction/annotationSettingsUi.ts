import { tr } from './locales/translate';
import { Setting } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { annotationSettings, type AnnotationSettings } from '../orchestration/annotations/settings';
import { quickActionModels } from '../orchestration/quickAction';
import { chatModelKey } from '../orchestration/settings/thinking';
import { errorText } from './skills/dialog';

/** 服务设置里的「评论与备注」页：边框颜色、AI 模型和聊天附带开关，沿用原生设置行。说明文字写在各自的行上，和其他页一样由设置页统一改成标题旁的帮助图标。 */
export function renderAnnotationSettings(panel: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const group = panel.createDiv({ cls: 'scribe-settings-group' });
	const status = group.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	const { settings, communication: { models } } = plugin.services;
	const current = () => annotationSettings(settings);
	let disposed = false;
	const save = async (update: (value: AnnotationSettings) => AnnotationSettings) => {
		try {
			await plugin.saveAnnotationSettings(update);
			if (!disposed) status.empty();
			return true;
		} catch (error) {
			if (!disposed) status.setText(errorText(error));
			return false;
		}
	};

	const color = (name: string, field: 'commentColor' | 'remarkColor') => new Setting(group).setName(name)
		.addColorPicker((picker) => {
			picker.setValue(current()[field]).onChange(async (value) => { await save(config => ({ ...config, [field]: value })); });
		});
	color(tr('annotations-comment-color'), 'commentColor');
	color(tr('annotations-remark-color'), 'remarkColor');

	new Setting(group).setName(tr('annotations-ai-model')).setDesc(tr('annotations-ai-usage')).addDropdown((dropdown) => {
		// 首项跟随聊天模型；只列出当前可用的文本模型，所选模型不可用时保留并注明。
		const options = new Map<string, NonNullable<AnnotationSettings['model']>>();
		dropdown.addOption('', tr('annotations-follow-chat-model'));
		const providerLabels = new Map(models.providers().map(({ id, label }) => [id, label]));
		for (const choice of quickActionModels(settings, models)) {
			const key = chatModelKey(choice.providerId, choice.model);
			options.set(key, choice);
			dropdown.addOption(key, (settings.communication.providerNames[choice.providerId] ?? providerLabels.get(choice.providerId) ?? choice.providerId)
				+ ' / ' + choice.model);
		}
		const selection = () => {
			const chosen = current().model;
			return chosen ? chatModelKey(chosen.providerId, chosen.model) : '';
		};
		const saved = selection();
		if (saved && !options.has(saved)) dropdown.addOption(saved, tr('saved-model-unavailable'));
		dropdown.selectEl.setAttribute('aria-label', tr('annotations-ai-model'));
		dropdown.setValue(saved).onChange(async (key) => {
			if (key === selection() || (key && !options.has(key))) return;
			dropdown.setDisabled(true);
			try {
				if (!await save(config => ({ ...config, model: options.get(key) }))) dropdown.setValue(selection());
			} finally {
				dropdown.setDisabled(false);
			}
		});
	});
	const send = new Setting(group).setName(tr('annotations-send-with-notes')).setDesc(tr('annotations-chat-usage'));
	send.addToggle((toggle) => toggle.setValue(current().sendWithNotes)
		.onChange(async (sendWithNotes) => {
			if (!await save(config => ({ ...config, sendWithNotes }))) toggle.setValue(current().sendWithNotes);
		}));

	return () => {
		disposed = true;
		group.remove();
	};
}
