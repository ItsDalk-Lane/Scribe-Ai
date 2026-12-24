import { testWindow } from '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { flushSync } from 'react-dom';
import { within } from '@testing-library/react/pure';
import type { App } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type { MediaSettings } from '../../orchestration/settings/mediaSettings';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { normalizeCompletionSettings } from '../../orchestration/completion/settings';
import { chatModelKey } from '../../orchestration/settings/thinking';
import { normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import type { ScribeSettings } from '../../types';
import type { LibrarySkill, ManagedSkillLibrary } from '../../skills/library/contracts';
import type { SkillPageHandle } from '../skills/skillUi';
import { mockModalHost } from './modalHost';

const sections = ['general', 'personalization', 'models', 'services', 'skills', 'subagents', 'mcp', 'advanced'];
const mediaFolders = [['Image output folder', 'imageDirectory'], ['Video output folder', 'videoDirectory'],
	['Generated speech output folder', 'speechDirectory']] as const;
const document = testWindow.document as unknown as Document;
const event = (type: string) => new testWindow.Event(type, { bubbles: true }) as unknown as Event;
const set = (control: HTMLInputElement | HTMLSelectElement, value: string | boolean) => {
	if (typeof value === 'string') control.value = value;
	else (control as HTMLInputElement).checked = value;
	control.dispatchEvent(event('change'));
	return (control as typeof control & { changeResult?: Promise<void> }).changeResult;
};
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
	return { promise, resolve, reject };
}

const rowFor = (panel: HTMLElement, name: string) => Array.from(panel.querySelectorAll('.setting-item'))
	.find(row => row.querySelector('.setting-item-name')?.textContent === name);

void test('both settings entries use the same Base UI navigation and native settings', async (t) => {
	mockModalHost(t);
	const { ScribeAiSettingTab } = await import('../SettingsTab');
	const { SkillEditorSession } = await import('../skills/editorDraft');
	const { Setting: SettingStub } = await import('obsidian');
	const settings = normalizeSettings({
		webSearch: normalizeWebSearchSettings({ provider: 'exa' }),
		media: { imageDirectory: 'Assets/Images', videoDirectory: 'Assets/Videos', speechDirectory: 'Assets/Speech' },
	});
	settings.communication.providerNames.pc = 'Provider';
	let saved = 0;
	let clearedModelCatalogs = 0;
	let rejectPdfSave = false;
	let rejectPanelSave = false;
	const unload: Array<() => void> = [];
	const host = document.body.createDiv();
	t.after(() => host.remove());
	const app = { settingsHost: host, secretStorage: { getSecret: () => null }, vault: { configDir: 'plugin-config', getAllFolders: () => [] } } as unknown as App;
	let probeSignal: AbortSignal | undefined;
	let probe = deferred<[]>();
	let warning = deferred<LibrarySkill[]>();
	let nextWarning: typeof warning | undefined = warning;
	const plugin = {
		app,
		subscribeSettings: () => () => {},
		register(dispose: () => void) { unload.push(dispose); },
		saveSettings() { saved++; },
		async savePanelSettings(update: Partial<ScribeSettings>) {
			if (rejectPanelSave) throw new Error('Save failed');
			Object.assign(settings, update);
		},
		saveMediaSettings(update: (current: MediaSettings) => MediaSettings) {
			settings.media = update(settings.media ?? {});
			return Promise.resolve();
		},
		saveCompletionSettings(update: (current: NonNullable<ScribeSettings['completion']>) => NonNullable<ScribeSettings['completion']>) {
			settings.completion = update(normalizeCompletionSettings(settings.completion));
			return Promise.resolve();
		},
		saveFileParsingSettings() { return Promise.resolve(); },
		async savePdfModel(pdfModel: ScribeSettings['pdfModel']) {
			if (rejectPdfSave) throw new Error('Save failed');
			settings.pdfModel = normalizeSettings({ pdfModel }).pdfModel;
		},
		manifest: { name: 'Scribe Ai', version: '1.0.2' },
		services: { settings, paths: { cache: '', data: '', logs: '' }, logs: { size: () => 0 },
			communication: { models: { providers: () => [],
				modelCapabilities: (_provider: string, model: string) => ({ pdfAnalysis: model !== 'text-only' }),
				modelType: (_provider: string, model: string) => model === 'image-model' ? 'image' : 'text' },
				modelCatalog: { clearSettings: () => { clearedModelCatalogs++; } } },
			webSearch: { test: (_provider: string, signal: AbortSignal) => { probeSignal = signal; return probe.promise; } },
			completion: { available: () => false, canUsePromptModel: () => false,
				metrics: () => ({ total: 0, lengthShare: 0, cacheHitRate: 0, medianMs: 0, p95Ms: 0, discards: [] }),
				subscribe: () => () => {} },
			orchestration: { skills: {
				library: { list: () => { const next = nextWarning; nextWarning = undefined; return next?.promise ?? Promise.resolve([]); },
					builtinStatus: async () => [] },
				budgetStatus: () => ({ omitted: [], shortened: false }),
				options: () => ({ sharedDirectories: [], catalogBudgetPercent: 2, catalogBudgetMaxTokens: 10000 }),
				subscribe: () => () => {},
			} } },
	} as unknown as ScribeAiPlugin;

	for (const native of [false, true]) {
		const tab = new ScribeAiSettingTab(app, plugin);
		let container: HTMLElement = host;
		const lifecycle: { cleanup?: () => void } = {};
		const open = () => {
			if (!native) {
				const legacyHost: { display(): void } = tab;
				legacyHost.display();
				return;
			}
			const [group] = tab.getSettingDefinitions();
			assert.ok(group && 'type' in group && group.type === 'group');
			assert.equal(group.cls, 'scribe-settings-native');
			const [definition] = group.items ?? [];
			assert.ok(definition && 'render' in definition && definition.render);
			assert.equal(definition.name, 'Scribe Ai');
			for (const alias of ['Proxy URL', 'Web search', 'PDF analysis', 'Media output folders', 'Usage view location', 'Smooth caret']) {
				assert.ok(definition.aliases?.includes(alias));
			}
			const shell = new SettingStub(host);
			const release = definition.render(shell, {} as Parameters<typeof definition.render>[1]);
			if (release) lifecycle.cleanup = release;
			container = shell.controlEl.firstElementChild as HTMLElement;
			assert.ok(shell.settingEl.classList.contains('scribe-settings-host'));
		};
		open();
		t.after(() => tab.hide());
		const tabs = () => Array.from(container.querySelectorAll<HTMLElement>('.scribe-settings-tabs:not(.scribe-settings-subtabs) [role=tab]'));
		const button = (section: string) => container.querySelector<HTMLElement>('#scribe-ai-settings-tab-' + section)!;
		const panel = (section: string) => container.querySelector<HTMLDivElement>('#scribe-ai-settings-' + section)!;
		const current = (section: string) => {
			assert.deepEqual(tabs().filter(el => el.tabIndex === 0).map(el => el.id), [button(section).id]);
			assert.deepEqual(tabs().filter(el => el.getAttribute('aria-selected') === 'true').map(el => el.id), [button(section).id]);
			assert.deepEqual(sections.filter(key => !panel(key).hidden), [section]);
		};
		const click = (section: string) => flushSync(() => button(section).click());
		const press = async (section: string, key: string) => {
			const ctrl = button(section);
			const keyEvent = new testWindow.KeyboardEvent('keydown', { key, cancelable: true, bubbles: true }) as unknown as KeyboardEvent;
			flushSync(() => ctrl.dispatchEvent(keyEvent));
			await Promise.resolve(); // Base UI moves composite focus in a microtask.
			await Promise.resolve(); // The old tab takes focus back while a skills leave is pending.
			assert.ok(keyEvent.defaultPrevented);
		};
		assert.deepEqual(tabs().map(el => el.id), sections.map(key => 'scribe-ai-settings-tab-' + key));
		assert.deepEqual(tabs().map(el => el.textContent), ['General', 'Personalization', 'Models', 'Services', 'Skills', 'Subagents', 'MCP', 'Advanced']);
		for (const key of sections) {
			assert.equal(button(key).getAttribute('aria-controls'), panel(key).id);
			assert.equal(panel(key).getAttribute('aria-labelledby'), button(key).id);
			assert.equal(Boolean(panel(key).childElementCount), key === 'general');
		}
		current('general');
		const general = panel('general');
		const location = general.querySelector('select')!;
		await set(location, native ? 'editor-tab' : 'left-sidebar');
		assert.equal(settings.chatLocation, native ? 'editor-tab' : 'left-sidebar');
		const usageLocation = rowFor(general, 'Usage view location')?.querySelector('select');
		assert.ok(usageLocation);
		assert.deepEqual(Array.from(usageLocation.options).map(option => option.value), ['right-sidebar', 'left-sidebar', 'editor-tab', 'modal']);
		assert.equal(usageLocation.value, native ? 'modal' : 'right-sidebar');
		await set(usageLocation, native ? 'editor-tab' : 'modal');
		assert.equal(settings.usageLocation, native ? 'editor-tab' : 'modal');
		assert.equal(settings.annotationLocation, 'right-sidebar');
		rejectPanelSave = true;
		await set(usageLocation, 'left-sidebar');
		assert.equal(usageLocation.value, settings.usageLocation);
		rejectPanelSave = false;
		const caret = rowFor(general, 'Smooth caret')?.querySelector('input');
		assert.ok(caret, 'Smooth caret is rendered in General');
		assert.equal(caret.checked, false, '默认关闭，沿用系统光标');
		await set(caret, true);
		assert.equal(settings.smoothCaret, true);
		await set(caret, false);
		assert.equal(settings.smoothCaret, false);
		const browserModeSelect = rowFor(general, 'Agent browser mode')?.querySelector('select');
		assert.ok(browserModeSelect, 'Agent browser mode is rendered in General');
		assert.equal(browserModeSelect.value, settings.browserMode);
		await set(browserModeSelect, 'split-pane');
		assert.equal(settings.browserMode, 'split-pane');
		await set(browserModeSelect, 'headless');
		assert.equal(settings.browserMode, 'headless');
		for (const [label, key] of mediaFolders) {
			const input = rowFor(general, label)?.querySelector('input');
			assert.ok(input, `${label} is rendered in General`);
			assert.ok('suggest' in input, `${label} offers vault folders`);
			assert.equal(input.value, settings.media?.[key]);
			const updated = `${settings.media?.[key]}/New`;
			await set(input, updated);
			assert.equal(settings.media?.[key], updated);
		}

		button('general').focus();
		await press('general', 'End');
		current('advanced');
		assert.ok(document.activeElement === button('advanced'));
		await press('advanced', 'ArrowRight');
		current('general');
		assert.ok(document.activeElement === button('general'));
		await press('general', 'ArrowLeft');
		current('advanced');
		await press('advanced', 'Home');
		current('general');
		assert.ok(document.activeElement === button('general'));
		for (const key of ['Enter', ' ']) {
			button('advanced').focus();
			current('general');
			await press('advanced', key);
			current('advanced');
			await press('advanced', 'Home');
			current('general');
		}
		assert.ok(panel('general') === general && general.contains(location));

		settings.providerModels = { pc: ['reads-pdf', 'text-only', 'image-model'], disabled: ['reads-pdf'] };
		settings.disabledProviderIds = ['disabled'];
		click('services');
		const services = panel('services');
		const pdf = services.querySelector<HTMLSelectElement>('[aria-label="PDF analysis model"]')!;
		const fileKeyRow = Array.from(services.querySelectorAll('.setting-item'))
			.find((row) => row.querySelector('.setting-item-name')?.textContent === 'File parsing API key');
		const model = chatModelKey('pc', 'reads-pdf');
		assert.deepEqual(Array.from(pdf.options).map(({ value, text }) => [value, text]), [['', 'Not configured'], [model, 'Provider / reads-pdf']]);
		assert.ok(fileKeyRow?.querySelector('.scribe-secret-button'), 'file parsing uses a credential link, not a model picker');
		assert.equal(pdf.value, native ? model : '');
		const staleOption = pdf.createEl('option', { value: chatModelKey('pc', 'text-only') });
		await set(pdf, staleOption.value);
		staleOption.remove();
		pdf.value = native ? model : '';
		assert.equal(settings.pdfModel?.model, native ? 'reads-pdf' : undefined);
		rejectPdfSave = native;
		await set(pdf, native ? '' : model);
		assert.deepEqual(settings.pdfModel, { providerId: 'pc', model: 'reads-pdf' });
		if (native) {
			assert.equal(pdf.value, model);
			rejectPdfSave = false;
			await set(pdf, '');
			assert.equal(settings.pdfModel, undefined);
		}
		settings.providerModels = {};
		settings.disabledProviderIds = [];
		probe = deferred<[]>();
		const testSearch = rowFor(services, 'Test search')?.querySelector('button');
		assert.ok(testSearch);
		testSearch.click();
		assert.ok(probeSignal && !probeSignal.aborted);
		click('advanced');
		assert.ok(probeSignal.aborted);
		assert.equal(services.childElementCount, 0);
		probe.resolve([]);
		await probe.promise;
		assert.equal(services.childElementCount, 0);

		const advanced = panel('advanced');
		assert.equal(rowFor(advanced, 'Require approval for elevated actions in full access'), undefined);
		assert.ok(rowFor(advanced, 'Current plugin version'));
		for (const [label] of mediaFolders) {
			assert.equal(rowFor(advanced, label), undefined, `${label} no longer renders in Advanced`);
		}
		const clearedBefore = clearedModelCatalogs;
		click('models');
		assert.equal(clearedModelCatalogs, clearedBefore);
		click('advanced');
		assert.equal(clearedModelCatalogs, clearedBefore + 1);
		assert.equal(panel('models').childElementCount, 0);

		// A late warning and a rejected leave stay local to the current settings instance.
		warning.resolve([{ error: 'synthetic failure' } as LibrarySkill]);
		await warning.promise;
		if (!native) {
			const warnedTab = within(container).getByRole('tab', { name: 'Skills · Some skills failed to load' });
			assert.ok(warnedTab === button('skills'));
			assert.equal(warnedTab.dataset.testTooltip, 'Some skills failed to load');
			assert.ok(!warnedTab.hasAttribute('title'));
			assert.ok(warnedTab.classList.contains('has-skill-warning'));
		}
		click('skills');
		current('skills');
		const skills = panel('skills');
		const page = (tab as unknown as { skillPage: SkillPageHandle }).skillPage;
		assert.ok(page);
		let leave = deferred<void>();
		let leaveSkills = () => leave.promise;
		const beforeLeave = t.mock.method(page, 'beforeLeave', () => leaveSkills());
		await press('skills', 'ArrowRight');
		current('skills');
		assert.ok(document.activeElement === button('skills'));
		await press('skills', 'End');
		assert.ok(document.activeElement === button('skills'));
		leave.reject(new Error('save rejected'));
		await leave.promise.catch(() => {});
		await Promise.resolve();
		assert.equal(beforeLeave.mock.callCount(), 2);
		current('skills');

		leave = deferred<void>();
		await press('skills', 'ArrowLeft');
		assert.equal(beforeLeave.mock.callCount(), 3);
		current('skills');
		assert.ok(document.activeElement === button('skills'));
		leave.resolve();
		await leave.promise;
		await Promise.resolve();
		current('services');
		assert.ok(document.activeElement === button('services'));
		assert.ok(panel('skills') === skills);
		assert.ok(within(container).getByRole('tab', { name: 'Skills' }) === button('skills'));
		assert.equal(button('skills').dataset.testTooltip, undefined);
		assert.ok(services.contains(services.querySelector('[aria-label="PDF analysis model"]')));
		assert.ok(!services.contains(pdf));

		click('skills');
		const started = deferred<void>();
		const write = deferred<string>();
		const writes: string[][] = [];
		const library = { saveFile: (...args: string[]) => {
			writes.push(args);
			started.resolve();
			return write.promise;
		} } as unknown as ManagedSkillLibrary;
		const draft = new SkillEditorSession(library, 'fixture');
		draft.doc = { file: 'SKILL.md', original: 'original body', text: 'edited body' };
		let requests = 0;
		let beforeSecond = '';
		leaveSkills = () => {
			const request = ++requests;
			return draft.flush().then(() => {
				if (request === 2) beforeSecond = document.activeElement?.id ?? '';
			});
		};
		click('models');
		click('advanced');
		await started.promise;
		current('skills');
		assert.ok(document.activeElement === button('skills'));
		const expectedWrite = ['fixture', 'SKILL.md', 'edited body', 'original body'];
		assert.deepEqual(writes, [expectedWrite]);
		write.resolve('fixture');
		await new Promise<void>(resolve => setImmediate(resolve));
		current('advanced');
		assert.ok(document.activeElement === button('advanced'));
		assert.equal(beforeSecond, button('models').id);
		assert.equal(panel('models').childElementCount, 0);
		assert.equal(clearedModelCatalogs, clearedBefore + 2);
		assert.deepEqual(writes, [expectedWrite]);

		click('skills');
		leave = deferred<void>();
		leaveSkills = () => leave.promise;
		click('models');
		click('advanced');
		const oldSkills = button('skills');
		const earlierCleanup = lifecycle.cleanup;
		warning = deferred<LibrarySkill[]>();
		nextWarning = warning;
		open();
		if (native) earlierCleanup?.();
		const newSkills = button('skills');
		assert.ok(oldSkills !== newSkills && !oldSkills.isConnected);
		const latest = deferred<LibrarySkill[]>();
		nextWarning = latest;
		open();
		warning.resolve([{ error: 'stale failure' } as LibrarySkill]);
		leave.resolve();
		await Promise.all([warning.promise, leave.promise]);
		await Promise.resolve();
		current('skills');
		assert.ok(!button('skills').classList.contains('has-skill-warning'));
		latest.resolve([]);
		await latest.promise;
		click('models');
		const activeSkills = (tab as unknown as { skillPage: SkillPageHandle }).skillPage;
		if (activeSkills) await activeSkills.beforeLeave();
		await Promise.resolve();
		current('models');
		if (native) lifecycle.cleanup?.();
		else tab.hide();
		assert.equal(clearedModelCatalogs, clearedBefore + 3);
		assert.equal(tabs().length, 0);
		open();
		current('models');
		click('skills');
		const aborted = deferred<void>();
		const closingSkills = (tab as unknown as { skillPage: SkillPageHandle }).skillPage;
		assert.ok(closingSkills);
		const pendingLeave = t.mock.method(closingSkills, 'beforeLeave', () => aborted.promise);
		click('advanced');
		assert.equal(pendingLeave.mock.callCount(), 1);
		unload.at(-1)?.();
		aborted.resolve();
		await aborted.promise;
		assert.equal(tabs().length, 0);
		assert.equal(clearedModelCatalogs, clearedBefore + 4);
		open();
		current('skills');
		tab.hide();
		host.replaceChildren();
		warning = deferred<LibrarySkill[]>();
		nextWarning = warning;
	}
	assert.equal(saved, 10);
});
