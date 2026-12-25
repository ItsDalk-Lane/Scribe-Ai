import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { locales } from './locales.js';
import { searchSections } from './search.js';

const site = dirname(fileURLToPath(import.meta.url));
const dist = join(site, 'dist');
const base = 'https://preview.test/Scribe-Ai/';
const output = new Map(globSync('**/index.html', { cwd: dist }).map((file) =>
	[file.split(sep).join('/'), readFileSync(join(dist, file), 'utf8')]));

function resolveLink(file, href) {
	const url = new URL(href, base + file);
	if (url.hostname !== 'preview.test') return;
	assert.ok(url.href.startsWith(base), `Link escapes the project site: ${href} in ${file}`);
	const path = decodeURIComponent(url.pathname.slice(new URL(base).pathname.length)) + (url.pathname.endsWith('/') ? 'index.html' : '');
	return { path, hash: decodeURIComponent(url.hash.slice(1)) };
}

test('all guides build, with working navigation, anchors, localized screenshots and language switches', () => {
	const sources = globSync('**/*.md', { cwd: join(site, '..', 'guide') });
	assert.equal(output.size, sources.length);
	for (const [file, html] of output) {
		assert.equal([...html.matchAll(/<h1[\s>]/gu)].length, 1, file);
		assert.match(html, /aria-current="page"/u, file);
		const lang = file.startsWith('en/') ? 'en' : 'zh-CN';
		assert.ok(html.includes(locales[lang].buildLabel), file);
		const installation = html.match(/class="build-notice">[^<]+<a href="([^"]+)"/u)?.[1];
		assert.equal(resolveLink(file, installation).path, locales[lang].prefix + 'start/install/index.html');
		const alternateLang = lang === 'en' ? 'zh-CN' : 'en';
		assert.match(html, new RegExp(`<html lang="${lang}">`, 'u'), file);
		const href = html.match(/class="language-switch"[^>]*href="([^"]+)"/u)?.[1];
		const alternate = lang === 'en' ? file.slice(3) : 'en/' + file;
		assert.equal(resolveLink(file, href).path, alternate);
		assert.ok(output.get(alternate)?.includes(`<html lang="${alternateLang}">`));
		for (const [, link] of html.matchAll(/(?:href|src)="([^"]+)"/gu)) {
			const target = resolveLink(file, link);
			if (!target) continue;
			assert.ok(existsSync(join(dist, target.path)), `${file} links to missing ${target.path}`);
			if (target.hash) assert.ok(output.get(target.path)?.includes(`id="${target.hash}"`), `${file} links to missing ${link}`);
		}
	}
	for (const [lang, { prefix }] of Object.entries(locales)) {
		const quickstart = output.get(prefix + 'start/quickstart/index.html');
		const screenshots = [...quickstart.matchAll(/src="[^"]*\/demos\/([^/]+)\/[^"]+\.png"/gu)];
		assert.ok(screenshots.length >= 4 && screenshots.every((match) => match[1] === lang));
		assert.ok(quickstart.includes('<figcaption>'));
	}
});

test('each language searches the full text of its own guides and links to the correct section', () => {
	const samples = {
		'zh-CN': ['五字段 Ｃｒｏｎ', '新建定时或闲时任务'],
		en: ['five-field Ｃｒｏｎ', 'create-a-scheduled-or-idle-task'],
	};
	for (const [lang, { prefix }] of Object.entries(locales)) {
		const sections = JSON.parse(readFileSync(join(dist, 'assets', `search-index-${lang}.json`), 'utf8'));
		for (const { path, anchor } of sections) {
			if (lang === 'en') assert.ok(path.startsWith(prefix));
			else assert.ok(!path.startsWith('en/'));
			const html = output.get(path + 'index.html');
			assert.ok(html && (!anchor || html.includes(`id="${anchor}"`)), `Invalid search entry: ${path}#${anchor}`);
		}
		const [current] = searchSections(sections, lang === 'en' ? 'memory settings' : '记忆设置');
		assert.equal(current.path, prefix + 'workflows/memory-v2/');
		const memory = searchSections(sections, lang === 'en' ? 'long-term memory' : '长期记忆');
		const archive = prefix + 'workflows/memory/';
		assert.ok(memory.some(item => item.path === archive));
		assert.ok(memory.slice(memory.findIndex(item => item.path === archive)).every(item => item.path === archive));
		assert.equal(searchSections(sections, lang === 'en' ? 'Novel studio' : '小说工作台')[0].path, prefix + 'workflows/novel/');
		const [query, expected] = samples[lang];
		const [match] = searchSections(sections, query);
		assert.equal(match.path, prefix + 'workflows/automation/');
		assert.equal(match.anchor, expected);
		assert.deepEqual(searchSections(sections, 'absent-不存在的-unique-test-value'), []);
	}
});
