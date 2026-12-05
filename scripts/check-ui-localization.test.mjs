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
