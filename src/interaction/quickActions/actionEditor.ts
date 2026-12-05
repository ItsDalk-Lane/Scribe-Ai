import { tr } from '../locales/translate';
import { ButtonComponent, DropdownComponent, Modal, Setting } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { quickActionModels, quickActionThinking } from '../../orchestration/quickAction';
import { isModelAvailable } from '../../orchestration/settings/modelAvailability';
import { availableQuickMembers, findQuickEntry, listQuickEntries, normalizeQuickActions, QUICK_GROUP_LIMIT, saveQuickEntry, type QuickActionModel, type QuickEntry } from '../../orchestration/settings/quickActions';
import { chatModelKey } from '../../orchestration/settings/thinking';
import { mcpSegments } from '../mcpSettingsControls';
import { errorText } from '../skills/dialog';
import { thinkingLabel, uiText } from '../uiText';

const key = (choice: QuickActionModel) => chatModelKey(choice.providerId, choice.model);

export function quickModelLabel(plugin: ScribeAiPlugin, choice: QuickActionModel): string {
	const { providerId, model } = choice;
	const { settings, communication } = plugin.services;
	const provider = settings.communication.providerNames[providerId] ?? communication.models.providers().find(({ id }) => id === providerId)?.label;
	return (provider ?? providerId) + ' / ' + model;
}

interface EditorOptions {
	entry?: QuickEntry;
	kind?: QuickEntry['kind'];
	depth: number;
	candidates: () => readonly QuickEntry[];
	save: (draft: QuickEntry) => void | Promise<void>;
	closed?: () => void;
}

class ActionEditor extends Modal {
	private child?: ActionEditor;

	constructor(private plugin: ScribeAiPlugin, private options: EditorOptions) { super(plugin.app); }

	onOpen(): void {
		const { entry, depth } = this.options;
		const { settings, communication: { models } } = this.plugin.services;
		const id = entry?.id ?? crypto.randomUUID();
		let name = entry?.name ?? '';
		let kind = entry?.kind ?? this.options.kind ?? 'action';
		let prompt = entry?.kind === 'action' ? entry.prompt : '';
		let model = (entry?.kind === 'action' && entry.model) || quickActionModels(settings, models)[0];
		let thinkingLevel = entry?.kind === 'action' ? entry.thinkingLevel : undefined;
		let visible = entry?.visible ?? true;
		let children = entry?.kind === 'group' ? entry.children.slice() : [];
		const canGroup = depth < QUICK_GROUP_LIMIT;
		this.setTitle(entry ? tr('edit-action')
			: kind === 'group' ? tr('new-action-group') : tr('add-action'));
		this.modalEl.addClass('scribe-quick-settings-modal');
		new Setting(this.contentEl).setName(tr('action-name')).addText(input => {
			input.setValue(name).onChange(value => { name = value; });
			input.inputEl.maxLength = 20;
		});
		new Setting(this.contentEl).setName(tr('show-in-toolbar'))
			.addToggle(toggle => toggle.setValue(visible).onChange(value => { visible = value; }));
		const typeLabel = tr('action-type');
		const types: Array<readonly [QuickEntry['kind'], string]> = [['action', tr('action')]];
		if (canGroup) types.push(['group', tr('action-group')]);
		const type = mcpSegments(new Setting(this.contentEl).setName(typeLabel).controlEl, typeLabel, types, value => {
			kind = value;
			type.setValue(value);
			showFields();
		});
		type.setValue(kind);
		const fields = this.contentEl.createDiv();
		function canUse(choice?: QuickActionModel): choice is QuickActionModel {
			return Boolean(choice && isModelAvailable(settings, choice, models.modelType));
		}
		const candidates = () => availableQuickMembers(this.options.candidates(), children, depth);
		const openChild = (type: QuickEntry['kind']) => {
			this.child = new ActionEditor(this.plugin, {
				kind: type, depth: depth + 1, candidates,
				save: draft => { children.push(draft); showFields(); },
				closed: () => { this.child = undefined; },
			});
			this.child.open();
		};
		const showFields = () => {
			fields.empty();
			if (kind === 'group') {
				const panel = fields.createDiv({ cls: 'scribe-quick-members' });
				renderMembers(panel, children, candidates(), depth + 1 < QUICK_GROUP_LIMIT, {
					remove: id => { children = children.filter(item => item.id !== id); showFields(); },
					add: entry => { children.push(entry); showFields(); },
					create: openChild,
				});
				return;
			}
			const modelLabel = tr('model');
			const modelRow = new Setting(fields).setName(modelLabel);
			const thinkingRow = new Setting(fields).setName(uiText().thinkingLevel);
			const showThinking = () => {
				thinkingRow.controlEl.empty();
				const choice = canUse(model) ? quickActionThinking(models, model, thinkingLevel) : { levels: [] };
				thinkingLevel = 'level' in choice ? choice.level : undefined;
				thinkingRow.addDropdown(dropdown => {
					dropdown.selectEl.setAttribute('aria-label', uiText().thinkingLevel);
					if (!choice.levels.length) {
						dropdown.addOption('', tr('no-available-levels')).setDisabled(true);
						return;
					}
					for (const level of choice.levels) dropdown.addOption(level, thinkingLabel(uiText(), level));
					dropdown.setValue(thinkingLevel ?? '').onChange(level => { thinkingLevel = level; });
				});
			};
			modelRow.addDropdown(dropdown => {
				dropdown.selectEl.setAttribute('aria-label', modelLabel);
				const options = new Map(quickActionModels(settings, models).map(choice => [key(choice), choice]));
				for (const [id, choice] of options) dropdown.addOption(id, quickModelLabel(this.plugin, choice));
				if (model && !options.has(key(model))) dropdown.addOption(key(model), quickModelLabel(this.plugin, model) + tr('unavailable'));
				if (!options.size && !model) dropdown.addOption('', tr('no-available-text-models'));
				dropdown.setDisabled(!options.size).setValue(model ? key(model) : '').onChange(value => {
					model = options.get(value);
					thinkingLevel = undefined;
					showThinking();
				});
			});
			showThinking();
			const promptLabel = tr('prompt');
			const row = new Setting(fields).setClass('scribe-quick-prompt-setting').setName(promptLabel)
				.setDesc(tr('stands-for-the-selected-text-if-omitted-the-selection'));
			row.descEl.id = 'scribe-quick-prompt-help-' + crypto.randomUUID();
			row.settingEl.append(row.descEl);
			row.addTextArea(input => {
				input.inputEl.setAttribute('aria-label', promptLabel);
				input.inputEl.setAttribute('aria-describedby', row.descEl.id);
				input.setValue(prompt).onChange(value => { prompt = value; });
			});
		};
		showFields();
		const status = this.contentEl.createDiv({ attr: { role: 'alert' } });
		new Setting(this.contentEl).setClass('scribe-quick-editor-actions')
			.addButton(button => button.setButtonText(tr('cancel')).onClick(() => this.close()))
			.addButton(button => button.setButtonText(tr('save')).setCta().onClick(async () => {
				if (!name.trim() || (kind === 'action' && !prompt.trim())) {
					status.setText(kind === 'group' ? tr('enter-a-group-name')
						: tr('enter-an-action-name-and-prompt'));
					return;
				}
				if (kind === 'action' && !canUse(model)) {
					status.setText(tr('choose-an-available-text-model'));
					return;
				}
				button.setDisabled(true);
				try {
					const common = { id, name: name.trim(), visible };
					const draft: QuickEntry = kind === 'group' ? { ...common, kind, children: children.slice() }
						: { ...common, kind, prompt: prompt.trim(), model,
							thinkingLevel: model ? quickActionThinking(models, model, thinkingLevel).level : undefined };
					await this.options.save(draft);
					this.close();
				} catch (cause) { status.setText(errorText(cause)); }
				finally { button.setDisabled(false); }
			}));
	}

	onClose(): void {
		this.child?.close();
		this.child = undefined;
		this.options.closed?.();
	}
}

function renderMembers(parent: HTMLElement, children: readonly QuickEntry[], candidates: readonly QuickEntry[], canGroup: boolean,
	actions: { remove: (id: string) => void; add: (entry: QuickEntry) => void; create: (kind: QuickEntry['kind']) => void }) {
	const heading = parent.createDiv({ cls: 'scribe-quick-members-heading' });
	heading.createEl('h3', { text: tr('group-members') });
	heading.createSpan({ cls: 'scribe-settings-description', text: tr('add-an-existing-action-or-group-or-create-one') });
	for (const entry of children) {
		const row = new Setting(parent).setClass('scribe-quick-member').setName(entry.name);
		if (entry.kind === 'group') row.setDesc(tr('action-group'));
		row.addButton(button => button.setButtonText(tr('remove'))
			.setTooltip(tr('remove-name', { name: entry.name })).onClick(() => actions.remove(entry.id)));
	}
	const picker = parent.createDiv({ cls: 'scribe-quick-members-picker' });
	const placeholder = tr('select-an-action-or-group-to-add');
	const dropdown = new DropdownComponent(picker).addOption('', placeholder).setDisabled(!candidates.length);
	dropdown.selectEl.setAttribute('aria-label', placeholder);
	for (const entry of candidates) dropdown.addOption(entry.id, entry.kind === 'group' ? entry.name + tr('group') : entry.name);
	const add = new ButtonComponent(picker).setButtonText(tr('add')).setDisabled(true).onClick(() => {
		const entry = candidates.find(item => item.id === dropdown.getValue());
		if (entry) actions.add(entry);
	});
	dropdown.onChange(value => add.setDisabled(!value));
	const create = parent.createDiv({ cls: 'scribe-quick-members-create' });
	new ButtonComponent(create).setButtonText(tr('create-action')).onClick(() => actions.create('action'));
	new ButtonComponent(create).setButtonText(tr('new-group')).setDisabled(!canGroup).onClick(() => actions.create('group'));
}

export function openQuickActionEditor(plugin: ScribeAiPlugin, target?: QuickEntry): Modal {
	const entries = normalizeQuickActions(plugin.services.settings.quickActions).entries;
	const baseline = JSON.stringify(entries);
	const found = target && findQuickEntry(entries, target.id);
	const entry = found?.entry;
	const depth = found?.depth ?? 0;
	const candidates = listQuickEntries(entries).filter(candidate => !entry || !findQuickEntry([candidate], entry.id));
	const modal = new ActionEditor(plugin, {
		entry, depth, candidates: () => candidates,
		save: draft => plugin.saveQuickActions(config => {
			if (JSON.stringify(config.entries) !== baseline) {
				throw new Error(tr('the-action-list-changed-reopen-the-editor-to-continue'));
			}
			config.entries = saveQuickEntry(config.entries, draft);
		}),
	});
	modal.open();
	return modal;
}
