import assert from 'node:assert/strict';
import { globSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import MarkdownIt from 'markdown-it';
import { locales } from './locales.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const pkg = JSON.parse(read('package.json'));
const md = new MarkdownIt();
const parse = file => md.parse(read(file), {});
const inline = file => parse(file).flatMap(token => token.children ?? []);

// Load the product's TypeScript contracts without starting Obsidian.
const outdir = mkdtempSync(join(tmpdir(), 'scribe-docs-'));
after(() => rmSync(outdir, { recursive: true, force: true }));
buildSync({
	absWorkingDir: root,
	entryPoints: ['src/interaction/slashCommands.ts', 'src/tools/skillAppTool.ts',
		'src/orchestration/storage/usageLedger.ts', 'src/orchestration/usageStats.ts',
		'src/tools/toolCatalog.ts', 'src/tools/toolDiscovery.ts', 'src/tools/toolWindow.ts',
		'src/skills/library/builtinSkillAssets.ts', 'src/orchestration/knowledge/transcribe/render.ts'],
	outdir, outbase: 'src', bundle: true, platform: 'node', format: 'cjs', external: ['obsidian', 'electron'],
});
const load = createRequire(join(outdir, 'entry.cjs'));
const commands = load('./interaction/slashCommands.js');
const { parseSkillAppManifest } = load('./tools/skillAppTool.js');
const { usageRecord } = load('./orchestration/storage/usageLedger.js');
const { summarizeUsage } = load('./orchestration/usageStats.js');

const { repeatedOperation } = load('./tools/toolCatalog.js');
const { defaultToolLimit } = load('./tools/toolDiscovery.js');
const { toolDeclarationHardLimit } = load('./tools/toolWindow.js');
const { default: skills } = load('./skills/library/builtinSkillAssets.js');
const { DEFAULT_MAX_PAGES, DEFAULT_MAX_IMAGE_BYTES } = load('./orchestration/knowledge/transcribe/render.js');

const surfaces = new Map([
	[['Agent'], ['main']],
	[['Agent、普通', 'Agent and regular'], ['main', 'dialog']],
	[['Agent、Agent 侧聊', 'Agent and Agent side chat'], ['main', 'side']],
	[['Agent、普通、Agent 侧聊', 'Agent, regular, and Agent side chat'], ['main', 'dialog', 'side']],
	[['Agent、普通及两种侧聊', 'Agent, regular, and their side chats'], ['main', 'dialog', 'side', 'dialog-side']],
].flatMap(([labels, modes]) => labels.map(label => [label, modes])));

const guides = globSync('docs/guide/**/*.md', { cwd: root }).map(name => name.split(sep).join('/'));
for (const [lang, { source }] of Object.entries(locales)) {
	const dir = 'docs/guide/' + source;
	test(lang + ' slash commands, aliases, arguments and chat types', () => {
		const rows = read(dir + 'reference/commands.md').split('\n').filter(line => line.startsWith('| `/'));
		const names = [];
		for (const row of rows) {
			const [, label, description, modes] = row.split('|').map(cell => cell.trim());
			const name = label.match(/^`\/(\w+)/u)?.[1];
			const allowed = surfaces.get(modes);
			assert.ok(name && allowed, row);
			names.push(name);
			assert.equal(commands.slashCommandAcceptsArgs(name), label.includes('['), row);
			for (const surface of ['main', 'dialog', 'side', 'dialog-side']) {
				assert.equal(commands.slashCommandAllowed(name, surface), allowed.includes(surface), row + ' ' + surface);
			}
			for (const [, alias] of description.matchAll(/`\/([^`\s]+)`/gu)) {
				assert.equal(commands.getSlashCommand(alias), name, row);
			}
		}
		assert.deepEqual(names.sort(), commands.slashCommandMatches('', 'main').map(item => item.name).sort());
	});

	test(lang + ' version, desktop minimum and install artifacts', () => {
		const install = read(dir + 'start/install.md');
		const readme = read(lang === 'en' ? 'README.md' : 'README.zh-CN.md');
		assert.equal(read(dir + 'README.md').match(/\*\*(\d+\.\d+\.\d+)\*\*/u)?.[1], manifest.version);
		for (const item of [manifest.minAppVersion, '.obsidian/plugins/' + manifest.id + '/', pkg.main, 'manifest.json', 'styles.css']) {
			assert.ok(install.includes(item), 'Missing from installation instructions: ' + item);
		}
		for (const item of [manifest.minAppVersion, pkg.engines.node.replace(/^>=/u, '')]) assert.ok(readme.includes(item), item);
		for (const [, name] of readme.matchAll(/npm run ([\w:-]+)/gu)) assert.ok(Object.hasOwn(pkg.scripts, name), name);
	});

	test(lang + ' screenshots use the matching interface language', () => {
		for (const file of guides.filter(name => name.startsWith('docs/guide/en/') === (lang === 'en'))) {
			for (const token of inline(file).filter(token => token.type === 'image')) {
				const src = token.attrGet('src');
				assert.ok(src.includes('/readme/' + lang + '/'), file + ' ' + src);
			}
		}
	});
}

test('guide translations link to the same pages and screenshots', () => {
	const references = file => inline(file).flatMap(token => {
		const url = token.attrGet('href') ?? token.attrGet('src');
		if (!url || url.includes('://')) return [];
		const path = url.split('#')[0];
		if (path.includes('/readme/')) return [path.split('/').at(-1)];
		return [path.replace('../../../README.md', '../../README.zh-CN.md')];
	}).sort();
	for (const file of guides.filter(file => !file.startsWith('docs/guide/en/'))) {
		const translated = file.replace('docs/guide/', 'docs/guide/en/');
		assert.deepEqual(references(file), references(translated), file);
	}
});

test('both installation guides and project READMEs identify the same published tag', () => {
	const tags = ['README.md', 'README.zh-CN.md', 'docs/guide/start/install.md', 'docs/guide/en/start/install.md']
		.map(file => read(file).match(/\/releases\/tag\/(\d+\.\d+\.\d+)\)/u)?.[1]);
	assert.ok(tags[0] && tags.every(tag => tag === tags[0]), tags.join(', '));
});

test('shared tool budgets and PDF limits agree with the product in both languages', () => {
	for (const { source } of Object.values(locales)) {
		const folder = 'docs/guide/' + source + 'workflows/';
		const definitions = read(folder + 'integrations.md').split('### ').at(-1);
		const transcription = read(folder + 'projects.md');
		for (const limit of [defaultToolLimit, toolDeclarationHardLimit]) {
			assert.ok(definitions.match(/\d+/gu).includes(String(limit)), folder + limit);
		}
		assert.ok(transcription.match(/\d+/gu).includes(String(DEFAULT_MAX_PAGES)), folder);
		assert.ok(transcription.includes(String(DEFAULT_MAX_IMAGE_BYTES / 1024 ** 2) + ' MiB'), folder);
	}
});

test('every catalog tool has exactly one row with its repeated operation strategy', () => {
	const source = read('src/tools/toolCatalog.ts');
	const catalog = [...source.matchAll(/^\s*(\w+): \{ presentation:/gmu)].map(match => match[1]);
	const section = read('docs/tool-batching.md').split('\n## ')[1];
	const names = [];
	for (const row of section.split('\n').filter(line => line.startsWith('|'))) {
		const [, category, tools] = row.split('|').map(cell => cell.trim());
		for (const [, name] of tools.matchAll(/`(\w+)`/gu)) {
			names.push(name);
			const strategy = repeatedOperation(name);
			assert.ok(strategy, name);
			if (strategy === 'single') assert.equal(category, '单独执行', name);
			else if (strategy === 'run_code') assert.equal(category, '程序化汇总', name);
			else assert.ok(category.startsWith('原生'), name);
		}
	}
	assert.deepEqual(names.sort(), catalog.sort());
	assert.ok(section.startsWith(String(catalog.length) + ' 个'));
});

test('third-party notice matches the bundled skills and the pinned visualization source', () => {
	const notice = read('THIRD_PARTY_NOTICES.md');
	const count = String(skills.length);
	assert.ok(notice.includes(count + ' bundled skills'));
	const skill = skills.find(item => item.name === 'visualize');
	assert.ok(notice.includes([skill.repository, 'tree', skill.revision, skill.upstreamPath].join('/')));
	assert.ok(notice.includes(skill.license));
});

test('guide indexes have the same page order', () => {
	const order = file => parse(file).flatMap((token, index, tokens) =>
		tokens[index - 1]?.type === 'td_open'
			? token.children.filter(t => t.type === 'link_open').map(t => t.attrGet('href'))
			: []);
	const pages = order('docs/guide/README.md');
	assert.deepEqual(pages, order('docs/guide/en/README.md'));
	assert.equal((pages.length + 1) * 2, guides.length);
});

test('local Markdown links have exact paths and valid source line ranges', () => {
	const files = globSync(['*.md', 'docs/**/*.md'], { cwd: root, exclude: ['docs/site/node_modules/**', 'docs/site/dist/**'] });
	const directories = new Map();
	const errors = [];
	for (const file of files) {
		for (const token of inline(file)) {
			const href = token.type === 'image' ? token.attrGet('src') : token.attrGet('href');
			if (!href || /^(?:[a-z][\w+.-]*:|\/\/|#)/iu.test(href)) continue;
			const [path, fragment] = href.split('#');
			const target = relative(root, resolve(root, dirname(file), decodeURIComponent(path.split('?')[0])));
			let parent = root;
			const exact = target.split(sep).every(part => {
				if (!directories.has(parent)) directories.set(parent, new Set(readdirSync(parent)));
				const exists = directories.get(parent).has(part);
				parent = join(parent, part);
				return exists;
			});
			if (!exact) errors.push(file + ' → ' + href);
			else if (/^L\d/u.test(fragment)) {
				const [, start, end = start] = /^L(\d+)(?:-L(\d+))?$/u.exec(fragment) ?? [];
				const lines = read(target).replace(/\n$/u, '').split('\n').length;
				if (!(+start > 0 && +start <= +end && +end <= lines)) errors.push(file + ' → ' + href);
			}
		}
	}
	assert.deepEqual(errors, []);
});

test('usage includes estimates but only reported prompt and cache pairs affect the hit rate', () => {
	const receipts = [
		{ estimatedUsage: { prompt: 80, output: 20, total: 100 } },
		{ reportedUsage: { prompt: 40, output: 10, total: 50, cacheRead: 10 } },
		{},
	];
	const rows = receipts.map(receipt => usageRecord({ at: 10000, providerId: 'test', model: 'mock', kind: 'main', receipt }));
	const { tokens, requests, unreported, cacheRate } = summarizeUsage(rows, { start: 0, end: 20000 }, 'hour');
	assert.deepEqual({ tokens, requests, unreported, cacheRate }, { tokens: 150, requests: 3, unreported: 1, cacheRate: 0.25 });
});

test('mini app examples exercise both manifest formats', () => {
	const samples = parse('docs/efficiency-runtime.md').filter(t => t.type === 'fence' && t.info.trim() === 'json');
	assert.deepEqual(samples.map(t => parseSkillAppManifest(t.content).node), [false, true]);
	const nodeApp = JSON.parse(samples[1].content);
	delete nodeApp.backend;
	assert.throws(() => parseSkillAppManifest(JSON.stringify(nodeApp)), /Invalid mini app manifest/u);
});
