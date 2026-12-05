import { tr } from '../locales/translate';
import { Modal, Notice, Setting } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type { SkillSettings } from '../../types';
import { createHostDialogLayout } from '../../ui/host/nativeControls';
import { externalReferenceAt, pickExternalReference } from '../externalReferencePicker';
import { errorText } from './dialog';

export function renderSkillPreferences(plugin: ScribeAiPlugin, container: HTMLElement) {
	const { settings, orchestration } = plugin.services;
	const prefs = () => orchestration.skills.options();
	async function update(patch: Partial<SkillSettings>) {
		const old = prefs();
		const next = { ...old, ...patch };
		settings.skillSettings = next;
		try { await plugin.saveSettings(); orchestration.skills.notify(); }
		catch (cause) { if (settings.skillSettings === next) settings.skillSettings = old; new Notice(errorText(cause)); }
	}
	const roots = container.createDiv({ cls: 'scribe-settings-group scribe-skill-shared' });
	const budgets = container.createDiv({ cls: 'scribe-settings-group' });
	budgets.createDiv({ cls: 'scribe-settings-group-title', text: tr('skill-catalog-budget') });
	async function add(path: string) {
		await externalReferenceAt(path, 'folder', tr);
		const canonical = await orchestration.skills.sharedDirectory(path);
		if (!prefs().sharedDirectories.includes(canonical)) await update({ sharedDirectories: [...prefs().sharedDirectories, canonical] });
		drawRoots();
	}
	function manual() {
		const modal = new Modal(plugin.app);
		modal.setTitle(tr('add-shared-skills-folder'));
		modal.contentEl.addClass('scribe-skill-directory-content');
		const { body, actions } = createHostDialogLayout(modal.contentEl);
		let path = '';
		new Setting(body).setName(tr('full-folder-path')).addText((input) => input.onChange((value) => { path = value; }));
		const msg = body.createEl('p', { attr: { role: 'alert' } });
		new Setting(actions).addButton((button) => button.setButtonText(tr('add')).onClick(async () => {
			try { await add(path.trim()); modal.close(); } catch (e) { msg.setText(errorText(e)); }
		}));
		modal.open();
	}
	function drawRoots() {
		roots.empty();
		roots.createDiv({ cls: 'scribe-settings-group-title', text: tr('shared-skill-folders') });
		new Setting(roots).setName(tr('read-skills-from-shared-folders'))
			.setDesc(tr('select-a-folder-containing-skills-you-can-use-its'))
			.addButton((button) => button.setButtonText(tr('add-folder')).onClick(async () => {
				let selected;
				try { selected = await pickExternalReference(container.ownerDocument, 'folder', tr('choose-shared-skills-folder'), tr); }
				catch { manual(); return; }
				if (selected) { try { await add(selected.path); } catch (e) { new Notice(errorText(e)); } }
			}));
		for (const path of prefs().sharedDirectories) new Setting(roots).setName(path)
			.addExtraButton((button) => button.setIcon('x').setTooltip(tr('remove-folder')).onClick(async () => {
				await update({ sharedDirectories: prefs().sharedDirectories.filter((item) => item !== path) }); drawRoots();
			}));
	}
	drawRoots();
	const numberField = (key: 'catalogBudgetPercent' | 'catalogBudgetMaxTokens', name: string, description: string, step: string, valid: (value: number) => boolean) => {
		new Setting(budgets).setName(name).setDesc(description).addText((input) => {
			input.inputEl.type = 'number';
			input.inputEl.step = step;
			input.inputEl.min = key === 'catalogBudgetPercent' ? '0.01' : '1';
			if (key === 'catalogBudgetPercent') input.inputEl.max = '100';
			input.setValue(String(prefs()[key]));
			const save = () => {
				const value = Number(input.getValue());
				if (valid(value)) { if (prefs()[key] !== value) void update({ [key]: value }).then(() => input.setValue(String(prefs()[key]))); }
				else { input.setValue(String(prefs()[key])); new Notice(tr('enter-a-number-within-the-allowed-range')); }
			};
			input.inputEl.addEventListener('blur', save);
			input.inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.inputEl.blur(); });
		});
	};
	numberField('catalogBudgetPercent', tr('context-share-percent'), tr('share-of-the-model-context-used-for-the-catalog'), '0.5', (value) => Number.isFinite(value) && value > 0 && value <= 100);
	numberField('catalogBudgetMaxTokens', tr('absolute-token-maximum'), tr('maximum-catalog-size-even-with-a-large-context-window'), '1', (value) => Number.isSafeInteger(value) && value > 0);
}
