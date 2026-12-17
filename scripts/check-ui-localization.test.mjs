import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkUiLocalization } from './check-ui-localization.mjs';

await test('three-language tables reject missing entries and different named placeholders', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-languages-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, 'src'));
	const file = path.join(root, 'src/messages.ts');
	const fixture = String.raw`
const labels = {
	valid: ['{name}: {count}', '{name}：{count}', '{count} · {name}'],
	broken: ['Have {name}', '有 {name}', '有 {name}'],
} as const satisfies Record<string, Localized<string>>;
const en = { nested: { title: 'Title', content: '{name}' } };
const zh = { nested: { title: '标题', content: '{name}' } };
const tw = { nested: { title: '標題', content: '{name}' } };
selectUiText([en, zh, tw]);
`;
	await writeFile(file, fixture);
	assert.deepEqual(await checkUiLocalization(root), []);
	await writeFile(file, fixture.replace("'Have {name}', '有 {name}', '有 {name}'", "'Have {name}', '有 {name}'")
		.replace("title: '標題', content: '{name}'", "content: '{renamed}'"));
	const errors = (await checkUiLocalization(root)).join('\n');
	assert.match(errors, /broken.*必须有英文、简体中文和繁体中文/u);
	assert.match(errors, /nested\.title.*缺少 zh-TW/u);
	assert.match(errors, /nested\.content.*占位符不一致/u);
});

await test('path-scoped rules compare forward-slash paths on every platform', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-language-paths-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const readsLanguage = "import { getLanguage } from 'obsidian';\nexport const language = getLanguage();\n";
	const put = (file, text) => writeFile(path.join(root, file), text);
	for (const folder of ['interaction', 'ui/tests', 'communication']) await mkdir(path.join(root, 'src', folder), { recursive: true });
	await put('src/interaction/uiLanguage.ts', readsLanguage);
	await put('src/ui/tests/helper.ts', readsLanguage);
	assert.deepEqual(await checkUiLocalization(root), []);
	await put('src/communication/fields.ts', "const field = { label: ['Title'] };\n");
	await put('src/other.ts', readsLanguage);
	assert.deepEqual(await checkUiLocalization(root), [
		'src/communication/fields.ts:1 界面文案「媒体字段标签」必须有英文、简体中文和繁体中文三项',
		'src/other.ts:1 界面语言只能由统一入口读取 Obsidian 设置',
		'src/other.ts:2 界面语言只能由统一入口读取 Obsidian 设置',
	]);
});

await test('lazy language tables retain key and placeholder validation', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-language-tables-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, 'src'));
	const source = `
		let en, cn, tw;
		const EN = () => en ??= { title: 'Title', hint: '{name}' };
		const CN = () => cn ??= { title: '标题', hint: '{name}' };
		const TW = () => tw ??= { title: '標題', hint: '{name}' };
		selectUiText([EN, CN, TW])();
	`;
	const file = path.join(root, 'src/text.ts');
	await writeFile(file, source);
	assert.deepEqual(await checkUiLocalization(root), []);
	await writeFile(file, source.replace("title: '標題', hint: '{name}'", "hint: '{user}'"));
	const errors = (await checkUiLocalization(root)).join('\n');
	assert.match(errors, /title.*缺少 zh-TW/u);
	assert.match(errors, /hint.*占位符不一致/u);
	await writeFile(file, source.replace("tw ??= { title: '標題', hint: '{name}' }", 'build()'));
	assert.match((await checkUiLocalization(root)).join('\n'), /必须是常量文字/u);
});
