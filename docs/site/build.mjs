import { copyFileSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { locales } from './locales.js';
import { escape, renderPage, renderSectionLinks } from './layout.mjs';

const site = dirname(fileURLToPath(import.meta.url));
const repository = resolve(site, '../..');
const guide = join(repository, 'docs', 'guide');
const output = join(site, 'dist');
const github = 'https://github.com/ItsDalk-Lane/Scribe-Ai';
const markdown = new MarkdownIt();
const homeKey = 'README.md';
const normalizePath = (path) => path.split(sep).join('/');
const plainText = (token) => token.children
	? token.children.map(plainText).join('')
	: ['text', 'code_inline', 'code_block', 'fence'].includes(token.type) ? token.content
		: ['softbreak', 'hardbreak'].includes(token.type) ? ' ' : '';

const imageOnly = (token) => token?.type === 'inline' && token.children.length === 1 && token.children[0].type === 'image';
markdown.renderer.rules.paragraph_open = (tokens, index, options, _env, renderer) =>
	imageOnly(tokens[index + 1]) ? '<figure>' : renderer.renderToken(tokens, index, options);
markdown.renderer.rules.paragraph_close = (tokens, index, options, _env, renderer) => {
	const inline = tokens[index - 1];
	return imageOnly(inline)
		? `<figcaption>${escape(plainText(inline))}</figcaption></figure>\n`
		: renderer.renderToken(tokens, index, options);
};
const renderImage = markdown.renderer.rules.image;
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
	const token = tokens[index];
	const html = renderImage(tokens, index, options, env, renderer);
	return `<a class="figure-image" href="${escape(token.attrGet('src'))}" target="_blank" rel="noopener">${html}</a>`;
};

function readGuide(lang, text) {
	const directory = join(guide, text.source);
	const files = globSync('**/*.md', { cwd: directory, exclude: (path) => !text.source && path === 'en' }).sort();
	const pages = new Map(files.map((file) => {
		const key = normalizePath(file);
		const source = join(directory, file);
		const tokens = markdown.parse(readFileSync(source, 'utf8'), {});
		const heading = tokens.findIndex(({ tag, nesting }) => tag === 'h1' && nesting === 1);
		if (heading === -1) throw new Error(`Missing document title in ${source}`);
		const title = plainText(tokens[heading + 1]);
		const path = text.prefix + (key === homeKey ? 'index.html' : key.replace(/\.md$/u, '/index.html'));
		return [key, { key, source, path, title, tokens: tokens.slice(heading + 3), headings: [] }];
	}));
	const home = pages.get(homeKey);
	if (!home) throw new Error(`The ${lang} guide index is missing.`);
	const groups = [];
	const homeTables = new Map();
	let sectionTitle = '';
	for (let index = 0; index < home.tokens.length; index++) {
		const token = home.tokens[index];
		if (token.type === 'heading_open' && token.tag === 'h2') sectionTitle = plainText(home.tokens[index + 1]);
		if (token.type !== 'table_open') continue;
		const end = home.tokens.findIndex(({ type }, next) => next > index && type === 'table_close');
		const group = { title: sectionTitle, pages: [] };
		let cells = [];
		for (const row of home.tokens.slice(index + 1, end)) {
			if (row.type === 'tr_open') cells = [];
			if (row.type === 'inline') cells.push(row);
			if (row.type !== 'tr_close') continue;
			const linkCell = cells.find((cell) => cell.children.some(({ type }) => type === 'link_open'));
			if (!linkCell) continue;
			const href = linkCell.children.find(({ type }) => type === 'link_open').attrGet('href');
			const page = pages.get(href);
			if (!page || page === home || page.group) throw new Error(`Invalid ${lang} index entry: ${href}`);
			page.group = group.title;
			const description = cells.filter((cell) => cell !== linkCell).map(plainText).join(' ');
			group.pages.push({ page, description });
		}
		groups.push(group);
		homeTables.set(index, { end, group });
		index = end;
	}
	const sequence = [home, ...groups.flatMap((group) => group.pages.map(({ page }) => page))];
	if (sequence.length !== pages.size) throw new Error(`Every ${lang} guide must appear in an index table.`);
	return { lang, text, pages, home, groups, homeTables, sequence };
}

function readableId(label) {
	return label.toLowerCase().trim().replace(/[^\p{L}\p{N}_\- ]/gu, '').replace(/\s+/gu, '-') || 'section';
}

function indexGuide({ sequence, text }) {
	const entries = [];
	for (const page of sequence) {
		const usedIds = new Set();
		let section;
		const addSection = (label, id) => {
			section = { title: page.title, category: page.group || text.home, heading: label, anchor: id,
				path: page.path.replace(/index\.html$/u, ''), text: '' };
			entries.push(section);
		};
		for (let index = 0; index < page.tokens.length; index++) {
			const token = page.tokens[index];
			if (token.type === 'heading_open') {
				const label = plainText(page.tokens[index + 1]);
				const base = readableId(label);
				let id = base;
				for (let number = 2; usedIds.has(id); number++) id = `${base}-${number}`;
				usedIds.add(id);
				token.attrSet('id', id);
				const level = Number(token.tag.slice(1));
				if (level <= 3) page.headings.push({ label, id, level });
				addSection(label, id);
				index++;
				continue;
			}
			const text = plainText(token).trim();
			if (!text) continue;
			if (!section) addSection('', '');
			section.text += (section.text ? '\n' : '') + text;
		}
		page.ids = usedIds;
	}
	return entries;
}

const guides = Object.entries(locales).map(([lang, labels]) => readGuide(lang, labels));
const pagesBySource = new Map(guides.flatMap(({ sequence }) => sequence.map((page) => [page.source, page])));
const assets = new Map();

function pageLink(from, to, anchor = '') {
	const hash = anchor ? '#' + encodeURIComponent(anchor) : '';
	if (from === to && hash) return hash;
	const directory = posix.relative(posix.dirname(from.path), posix.dirname(to.path));
	return (directory ? directory + '/' : './') + hash;
}

function assetLink(page, path) {
	return posix.relative(posix.dirname(page.path), path).split('/').map(encodeURIComponent).join('/');
}

function localLink(page, href) {
	const url = new URL(href, 'https://guide.local/' + normalizePath(relative(repository, page.source)));
	if (url.origin !== 'https://guide.local') return href;
	const source = resolve(repository, decodeURIComponent(url.pathname.slice(1)));
	const anchor = decodeURIComponent(url.hash.slice(1));
	const linkedPage = pagesBySource.get(source);
	if (linkedPage) {
		if (anchor && !linkedPage.ids.has(anchor)) throw new Error(`Unknown section ${href} in ${page.source}`);
		return pageLink(page, linkedPage, anchor);
	}
	if (source === join(repository, 'README.zh-CN.md') || source === join(repository, 'README.md')) return github;
	const relativePath = normalizePath(relative(join(repository, 'docs', 'readme'), source));
	if (relativePath.startsWith('../') || !/\.(?:png|jpe?g|gif|webp|mp4)$/iu.test(relativePath)) {
		throw new Error(`Unknown local link ${href} in ${page.source}`);
	}
	const destination = 'assets/demos/' + relativePath;
	assets.set(destination, source);
	return assetLink(page, destination) + url.hash;
}

function rewriteLinks(page, tokens) {
	for (const token of tokens) {
		if (token.children) rewriteLinks(page, token.children);
		const attribute = token.type === 'image' ? 'src' : token.type === 'link_open' ? 'href' : undefined;
		const value = attribute && token.attrGet(attribute);
		if (value) token.attrSet(attribute, localLink(page, value));
		if (token.type === 'image') token.attrSet('loading', 'lazy');
	}
}

function bodyHtml(page, tables, start) {
	let html = '';
	let cursor = start;
	for (const [index, { end, group }] of tables) {
		html += markdown.renderer.render(page.tokens.slice(cursor, index), markdown.options, {});
		html += renderSectionLinks(group, (target) => pageLink(page, target), cursor === start);
		cursor = end + 1;
	}
	return html + markdown.renderer.render(page.tokens.slice(cursor), markdown.options, {});
}

rmSync(output, { recursive: true, force: true });
function save(path, content) {
	const file = join(output, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

for (const guide of guides) save(`assets/search-index-${guide.lang}.json`, JSON.stringify(indexGuide(guide)));
for (const { lang, text, home, groups, homeTables, sequence, pages } of guides) {
	const alternative = guides.find((guide) => guide.lang !== lang);
	for (const [index, page] of sequence.entries()) {
		const translated = alternative.pages.get(page.key);
		if (!translated) throw new Error(`Missing ${alternative.lang} translation for ${page.key}`);
		rewriteLinks(page, page.tokens);
		const firstParagraph = page === home ? page.tokens.findIndex(({ type }) => type === 'paragraph_close') + 1 : 0;
		const intro = markdown.renderer.render(page.tokens.slice(0, firstParagraph), markdown.options, {});
		save(page.path, renderPage({
			page, home, groups, github, intro, lang, text, install: pages.get('start/install.md'),
			translation: { href: pageLink(page, translated), lang: alternative.lang, label: alternative.text.language },
			previous: sequence[index - 1], next: sequence[index + 1],
			content: bodyHtml(page, page === home ? homeTables : [], firstParagraph),
			link: (target, anchor) => pageLink(page, target, anchor),
			asset: (path) => assetLink(page, path),
		}));
	}
}

const pathsToCopy = [
	...['site.css', 'site.js', 'search.js', 'locales.js'].map((file) => ['assets/' + file, join(site, file)]),
	['assets/scribe-mark.svg', join(repository, 'docs', 'brand', 'scribe-ai-mark-v2.svg')],
	...assets,
];
for (const [path, source] of pathsToCopy) {
	const target = join(output, path);
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(source, target);
}
console.log(`Built ${pagesBySource.size} guide pages in ${guides.length} languages.`);
