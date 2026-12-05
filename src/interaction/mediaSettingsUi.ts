import { tr } from './locales/translate';
import { AbstractInputSuggest, Setting } from 'obsidian';
import type { App, TFolder } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { SCRIBE_DATA_DIRECTORY } from '../orchestration/storage/paths';
import { availableMediaSelections, selectedMedia, AGENT_PLAN_PROVIDER_ID, type MediaSelection, type MediaSettings } from '../orchestration/settings/mediaSettings';
import { errorText } from './skills/dialog';

type SaveMedia = (update: (current: MediaSettings) => MediaSettings) => Promise<boolean>;

function saveWithStatus(plugin: ScribeAiPlugin, status: HTMLElement): SaveMedia {
	return async (update) => {
		try {
			await plugin.saveMediaSettings(update);
			status.empty();
			return true;
		} catch (error) {
			status.setText(errorText(error));
			return false;
		}
		};
}

/** 点击输入框即列出仓库目录；选中后与手动输入走同一个保存入口。 */
class VaultFolderSuggest extends AbstractInputSuggest<TFolder> {
	/** 用户正在操作这个输入框。窗口重新激活时补发的 focus 不算，否则列表会先在上次聚焦的输入框下弹一次。 */
	private armed = false;
	private listed = false;

	constructor(app: App, private inputEl: HTMLInputElement) {
		super(app, inputEl);
		const arm = () => { this.armed = true; };
		inputEl.addEventListener('pointerdown', arm);
		inputEl.addEventListener('keydown', arm);
		inputEl.addEventListener('blur', () => { this.armed = this.listed = false; });
		// 焦点已在输入框上时点击不会再触发 focus，主动请求列表。
		inputEl.addEventListener('click', () => { if (!this.listed) inputEl.trigger('input'); });
	}

	protected override getSuggestions(query: string): TFolder[] {
		if (!this.armed) return [];
		const search = query.trim().toLowerCase();
		const reserved = [this.app.vault.configDir, SCRIBE_DATA_DIRECTORY].map((name) => name.toLowerCase());
		const folders = this.app.vault.getAllFolders()
			// 不列出配置目录、私有存储和其他隐藏目录。
			.filter(({ path }) => {
				const top = path.split('/')[0]!;
				return path.toLowerCase().includes(search) && !top.startsWith('.') && !reserved.includes(top.toLowerCase());
			})
			.sort((a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		this.listed = folders.length > 0;
		return folders;
	}

	override renderSuggestion({ path }: TFolder, el: HTMLElement): void {
		el.setText(path);
	}

	override selectSuggestion({ path }: TFolder): void {
		this.setValue(path);
		this.inputEl.trigger('change');
		this.close();
	}

	override open(): void {
		super.open();
		// 有的主题给所有弹出层加了 CSS 淡入，与 Obsidian 内置的淡入叠加会先变实再变虚地闪一下，只保留内置的那个。
		const popup = (this as unknown as { suggestEl?: HTMLElement }).suggestEl;
		for (const animation of popup?.getAnimations() ?? []) if ('animationName' in animation) animation.cancel();
	}

	override close(): void {
		super.close();
		this.listed = false;
	}
}

function textValue(plugin: ScribeAiPlugin, row: Setting, read: () => string, write: (value: string) => Promise<boolean>, placeholder: string): void {
	row.addText((input) => {
		input.setPlaceholder(placeholder).setValue(read());
		new VaultFolderSuggest(plugin.app, input.inputEl);
		let saving = false;
		input.inputEl.addEventListener('change', () => {
			const value = input.getValue().trim();
			if (saving || value === read()) return;
			saving = true;
			input.setDisabled(true);
			void write(value).then((saved) => { if (saved) input.setValue(read()); }).finally(() => {
				input.setDisabled(false);
				saving = false;
			});
		});
	});
}

export function renderMediaSettings(group: HTMLElement, plugin: ScribeAiPlugin): HTMLElement {
	const { settings } = plugin.services;
	const providers = new Map(plugin.services.communication?.models.providers().map(({ id, label }) => [id, label]));
	const status = group.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	const save = saveWithStatus(plugin, status);
	for (const [kind, name] of [
		['image', tr('image-generation-model')],
		['video', tr('video-generation-model')],
		['speech-synthesis', tr('speech-synthesis-model')],
		['speech-recognition', tr('speech-recognition-model')],
		['image-edit', tr('image-editing-model')],
		['video-edit', tr('video-editing-model')],
	] as const) {
		const key = ({ providerId, model }: MediaSelection) => providerId === AGENT_PLAN_PROVIDER_ID ? model : JSON.stringify([providerId, model]);
		const choices = new Map(availableMediaSelections(settings, kind).map((entry) => [key(entry), entry]));
		const selection = () => {
			const selected = selectedMedia(settings, kind) ?? settings.media?.selections?.[kind];
			return selected ? key(selected) : '';
		};
		new Setting(group).setName(name).addDropdown((input) => {
			input.selectEl.setAttribute('aria-label', name);
			for (const [value, { providerId, model }] of choices) {
				const label = settings.communication?.providerNames[providerId] ?? providers.get(providerId) ?? providerId;
				input.addOption(value, `${label} / ${model}`);
			}
			if (selection() && !choices.has(selection())) input.addOption(selection(), tr('saved-model-unavailable'));
			else if (!choices.size) input.addOption('', tr('add-a-model-in-model-settings'));
			if (!choices.size) input.setDisabled(true);
			input.setValue(selection()).onChange(async (selected) => {
				const choice = choices.get(selected);
				if (!choice || selected === selection()
					|| !availableMediaSelections(settings, kind).some((entry) => key(entry) === selected)) return;
				input.setDisabled(true);
				try {
					await save((media) => ({ ...media, selections: { ...media.selections, [kind]: choice } }));
					input.setValue(selection());
				} finally { input.setDisabled(false); }
			});
		});
	}
	return status;
}

export function renderMediaDirectorySettings(panel: HTMLElement, plugin: ScribeAiPlugin): void {
	const group = panel.createDiv({ cls: 'scribe-settings-group' });
	group.createDiv({ cls: 'scribe-settings-group-title', text: tr('media-output-folders') });
	const status = group.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	const save = saveWithStatus(plugin, status);
	for (const [field, name] of [['imageDirectory', tr('image-output-folder')],
		['videoDirectory', tr('video-output-folder')],
		['speechDirectory', tr('generated-speech-output-folder')]] as const) {
		textValue(plugin, new Setting(group).setName(name)
			.setDesc(tr('enter-a-vault-relative-folder-path-leave-blank-to')),
			() => plugin.services.settings.media?.[field] ?? '', (value) => save((media) => ({ ...media, [field]: value })),
			tr('media'));
	}
}
