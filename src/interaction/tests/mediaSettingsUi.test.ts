import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type ScribeAiPlugin from '../../main';
import { AGENT_PLAN_PROVIDER_ID, normalizeMediaSettings, type MediaSettings } from '../../orchestration/settings/mediaSettings';

type Picked = { path: string };
type Input = {
	value: string;
	suggest: { shown: Picked[]; closed: boolean; selectSuggestion(folder: Picked): void; close(): void };
	addEventListener(type: string, listener: () => void): void;
	trigger(type: string): void;
	focus(): void;
	blur(): void;
	click(): void;
};
type TextField = { inputEl: Input; setValue(value: string): TextField; getValue(): string };

class Element {
	readonly children: Element[] = [];
	readonly options: string[] = [];
	name = '';
	value = '';
	text = '';
	disabled = false;
	change?: (value: string) => Promise<void>;
	textField?: TextField;
	createDiv() {
		const child = new Element();
		this.children.push(child);
		return child;
	}
	setText(text: string) { this.text = text; }
	empty() { this.text = ''; }
}

const obsidianStub = `
	exports.getLanguage = () => 'en';
	exports.TFolder = class {};
	// 与 Obsidian 一致：聚焦和输入时取建议，写入的值落到 inputEl.value，失焦即关闭。
	exports.__cancelled = { css: 0, js: 0 };
	exports.AbstractInputSuggest = class {
		constructor(app, inputEl) {
			this.app = app; this.inputEl = inputEl; inputEl.suggest = this; this.closed = true; this.shown = [];
			const refresh = () => {
				this.shown = this.getSuggestions(inputEl.value);
				if (this.shown.length) { if (this.closed) this.open(); this.closed = false; } else this.close();
			};
			inputEl.addEventListener('input', refresh);
			inputEl.addEventListener('focus', refresh);
			inputEl.addEventListener('blur', () => this.close());
		}
		// 打开时挂接弹出层并播放内置淡入；再模拟一个主题给弹出层加的 CSS 动画。
		open() {
			this.suggestEl = { getAnimations: () => [
				{ animationName: 'op', cancel() { exports.__cancelled.css++; } },
				{ cancel() { exports.__cancelled.js++; } } ] };
		}
		setValue(value) { this.inputEl.value = value; }
		close() { this.closed = true; this.shown = []; }
	};
	exports.Setting = class {
		constructor(container) { this.row = container.createDiv(); }
		setName(name) { this.row.name = name; return this; }
		setDesc() { return this; }
		addDropdown(setup) {
			const row = this.row;
			const dropdown = {
				selectEl: { setAttribute() {} },
				addOption(value) { row.options.push(value); return this; },
				setValue(value) { row.value = value; return this; },
				setDisabled(value) { row.disabled = value; return this; },
				onChange(change) { row.change = change; return this; },
			};
			setup(dropdown);
			return this;
		}
		addText(setup) {
			const listeners = {};
			// focus() 模拟窗口激活时恢复的焦点，没有按下鼠标；click() 模拟真实点击的先后顺序。
			const inputEl = { value: '', focused: false,
				addEventListener(type, listener) { listeners[type] = listener; },
				trigger(type) { listeners[type]?.(); },
				focus() { if (this.focused) return; this.focused = true; listeners.focus?.(); },
				blur() { if (!this.focused) return; this.focused = false; listeners.blur?.(); },
				click() { listeners.pointerdown?.(); this.focus(); listeners.click?.(); } };
			const field = { inputEl, setPlaceholder: () => field, setDisabled: () => field,
				setValue: (value) => { inputEl.value = value; return field; }, getValue: () => inputEl.value };
			this.row.textField = field;
			setup(field);
			return this;
		}
	};`;

function stubObsidian(t: TestContext): void {
	const hooks = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian-media-settings' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian-media-settings'
			? { shortCircuit: true, format: 'commonjs', source: obsidianStub } : next(url, context),
	});
	t.after(() => hooks.deregister());
}

void test('media service settings select six operations and restore the saved model on reopen or failed saves', async (t) => {
	stubObsidian(t);
	const { renderMediaSettings } = await import('../mediaSettingsUi');
	const settings = { media: { imageDirectory: 'Assets/Images' } as MediaSettings, modelOverrides: {},
		disabledProviderIds: [],
		providerModels: { [AGENT_PLAN_PROVIDER_ID]: ['doubao-seedream-5.5', 'doubao-seedream-5.0-flash', 'doubao-seedance-2.5', 'doubao-seed-tts-2.0'],
			another: ['doubao-seed-asr-2.0'] } };
	let reject = false;
	const plugin = {
		services: { settings },
		async saveMediaSettings(update: (current: MediaSettings) => MediaSettings) {
			if (reject) throw new Error('Save failed');
			settings.media = normalizeMediaSettings(update(settings.media), true);
		},
	} as unknown as ScribeAiPlugin;
	const open = () => {
		const panel = new Element();
		renderMediaSettings(panel as unknown as HTMLElement, plugin);
		return panel.children[0]!.children;
	};
	const rows = open();
	const [, , image, video, synthesize, recognize] = rows;
	assert.deepEqual(rows.map((row) => row.name).filter(Boolean),
		['Image generation model', 'Video generation model', 'Speech synthesis model', 'Speech recognition model',
			'Image editing model', 'Video editing model']);
	assert.equal(image?.value, 'doubao-seedream-5.5');
	assert.deepEqual(image?.options, ['doubao-seedream-5.5', 'doubao-seedream-5.0-flash']);
	assert.equal(video?.value, 'doubao-seedance-2.5');
	assert.deepEqual(synthesize?.options, ['doubao-seed-tts-2.0']);
	assert.deepEqual(recognize?.options, ['']);
	assert.equal(recognize?.disabled, true);

	assert.ok(image?.change);
	await image.change('doubao-seedream-5.0-pro');
	assert.equal(settings.media.selections?.image, undefined);
	await image.change('doubao-seedream-5.0-flash');
	assert.deepEqual(settings.media.selections?.image, { providerId: AGENT_PLAN_PROVIDER_ID, model: 'doubao-seedream-5.0-flash' });
	assert.equal(settings.media.imageDirectory, 'Assets/Images');
	settings.media = normalizeMediaSettings(JSON.parse(JSON.stringify(settings.media)));
	const [, status, restoredImage] = open();
	assert.ok(restoredImage?.change);
	assert.equal(restoredImage.value, 'doubao-seedream-5.0-flash');
	reject = true;
	await restoredImage.change('doubao-seedream-5.5');
	assert.equal(restoredImage.value, 'doubao-seedream-5.0-flash');
	assert.equal(restoredImage.disabled, false);
	assert.equal(status?.text, 'Save failed');
});

void test('media output folders list vault folders on click, not on restored focus, and save a picked folder like typed input', async (t) => {
	stubObsidian(t);
	const { renderMediaDirectorySettings } = await import('../mediaSettingsUi');
	const folders = ['附件/语音', '.trash', '附件', '.scribe-ai/cache', '附件/视频', 'plugin-config/plugins', 'plugin-config', 'Zeta', '附件/图片']
		.map((path) => ({ path }));
	const settings = { media: {} as MediaSettings };
	const plugin = {
		app: { vault: { configDir: 'plugin-config', getAllFolders: () => folders } },
		services: { settings },
		async saveMediaSettings(update: (current: MediaSettings) => MediaSettings) { settings.media = update(settings.media); },
	} as unknown as ScribeAiPlugin;
	const panel = new Element();
	renderMediaDirectorySettings(panel as unknown as HTMLElement, plugin);
	const [image, video, speech] = panel.children[0]!.children.filter((row) => row.name);
	assert.deepEqual([image, video, speech].map((row) => row?.name),
		['Image output folder', 'Video output folder', 'Generated speech output folder']);
	const input = (row: Element) => row.textField!.inputEl;
	const paths = (row: Element) => input(row).suggest.shown.map(({ path }) => path);
	const rows = [image!, video!, speech!];
	const listed = ['Zeta', '附件', '附件/图片', '附件/视频', '附件/语音'];
	// 同一时刻只有一个输入框持有焦点。
	const click = (row: Element) => { for (const other of rows) if (other !== row) input(other).blur(); input(row).click(); };

	// 点击输入框即列出仓库目录；隐藏目录不在其中，浅层目录排在前面。
	for (const row of rows) {
		click(row);
		assert.deepEqual(paths(row), listed);
	}
	// 主题给弹出层加的 CSS 淡入与 Obsidian 内置的淡入叠加会闪一下，只取消前者。
	const { __cancelled } = await import('obsidian') as unknown as { __cancelled: { css: number; js: number } };
	assert.deepEqual({ ...__cancelled }, { css: 3, js: 0 });

	// 回到窗口时，上次聚焦的输入框只会收到恢复的焦点，列表不应在它下面先弹一次。
	click(video!);
	input(video!).blur();
	input(video!).focus();
	assert.deepEqual(paths(video!), []);
	assert.equal(input(video!).suggest.closed, true);

	// 焦点已在输入框上时点击不会再触发 focus，列表仍然要弹出。
	input(video!).click();
	assert.deepEqual(paths(video!), listed);

	// 列表关闭后（例如按 Esc），点击输入框可以重新打开。
	input(video!).suggest.close();
	input(video!).click();
	assert.deepEqual(paths(video!), listed);

	// 从上次聚焦的输入框切到另一个输入框，列表只出现在被点击的那个下面。
	click(video!);
	input(video!).blur();
	input(video!).focus();
	click(image!);
	assert.deepEqual(paths(image!), listed);
	assert.deepEqual(paths(video!), []);

	click(video!);
	video!.textField!.setValue(' 视频 ');
	video!.textField!.inputEl.trigger('input');
	assert.deepEqual(paths(video!), ['附件/视频']);
	input(video!).suggest.selectSuggestion(input(video!).suggest.shown[0]!);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(video!.textField!.getValue(), '附件/视频');
	assert.deepEqual(settings.media, { videoDirectory: '附件/视频' });
	assert.equal(input(video!).suggest.closed, true);
	assert.equal(image!.textField!.getValue(), '');
	assert.equal(speech!.textField!.getValue(), '');
});
