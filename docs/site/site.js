import { excerpt, searchSections } from './search.js';
import { locales } from './locales.js';

const lang = document.documentElement.lang;
const text = locales[lang];

document.documentElement.classList.add('js');

const menu = document.querySelector('.menu-toggle');
const navigation = document.querySelector('.guide-navigation');
const desktop = matchMedia('(min-width: 900px)');
function setMenu(open) {
	menu.setAttribute('aria-expanded', String(open));
	menu.setAttribute('aria-label', open ? text.closeNavigation : text.openNavigation);
	navigation.classList.toggle('is-open', open);
}
menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') === 'false'));
desktop.addEventListener('change', () => setMenu(false));
const currentPage = navigation.querySelector('[aria-current="page"]');
if (currentPage && desktop.matches) {
	const bounds = navigation.getBoundingClientRect();
	const current = currentPage.getBoundingClientRect();
	if (current.bottom > bounds.bottom) navigation.scrollTop = current.bottom - bounds.bottom + 24;
}

const tableOfContents = [...document.querySelectorAll('.page-contents a, .mobile-contents a')];
const sections = [...document.querySelectorAll('.article-body h2[id], .article-body h3[id]')];
function updateContents() {
	const active = sections.findLast((heading) => heading.getBoundingClientRect().top <= 124);
	for (const link of tableOfContents) {
		if (active && decodeURIComponent(link.hash.slice(1)) === active.id) link.setAttribute('aria-current', 'location');
		else link.removeAttribute('aria-current');
	}
}
let scrollFrame = 0;
function scheduleContentsUpdate() {
	if (scrollFrame) return;
	scrollFrame = requestAnimationFrame(() => {
		scrollFrame = 0;
		updateContents();
	});
}
addEventListener('scroll', scheduleContentsUpdate, { passive: true });
addEventListener('hashchange', scheduleContentsUpdate);
addEventListener('load', updateContents);
updateContents();
for (const link of document.querySelectorAll('.mobile-contents a')) {
	link.addEventListener('click', () => { link.closest('details').open = false; });
}
for (const table of document.querySelectorAll('.article-body table')) {
	const scroller = document.createElement('div');
	scroller.className = 'table-scroll';
	table.before(scroller);
	scroller.append(table);
}

const dialog = document.querySelector('.search-dialog');
const trigger = document.querySelector('.search-trigger');
const field = dialog.querySelector('input');
const results = dialog.querySelector('.search-results');
const status = dialog.querySelector('.search-status');
const keys = document.querySelector('.search-shortcut');
if (/Mac/i.test(navigator.platform)) keys.textContent = '⌘ K';
let index;
let indexRequest;

function resultItem(entry, query) {
	const item = document.createElement('li');
	const link = document.createElement('a');
	const title = document.createElement('strong');
	const path = document.createElement('span');
	const context = document.createElement('span');
	const destination = new URL('../' + entry.path, import.meta.url);
	if (entry.anchor) destination.hash = entry.anchor;
	link.href = destination.href;
	title.textContent = entry.heading || entry.title;
	path.className = 'result-path';
	path.textContent = entry.heading ? entry.title : entry.category;
	context.className = 'result-excerpt';
	context.textContent = excerpt(entry.text, query);
	link.append(path, title, context);
	item.append(link);
	return item;
}

function renderSearch() {
	const query = field.value.trim();
	results.replaceChildren();
	if (!index) return;
	if (!query) {
		status.textContent = text.searchHint;
		return;
	}
	const matches = searchSections(index, query);
	if (!matches.length) {
		status.textContent = text.searchEmpty;
		return;
	}
	const limit = 24;
	status.textContent = text.searchCount(matches.length, limit);
	results.append(...matches.slice(0, limit).map((entry) => resultItem(entry, query)));
	results.scrollTop = 0;
}

function openSearch() {
	if (dialog.open) return;
	dialog.showModal();
	field.focus();
	field.select();
	if (index) {
		renderSearch();
		return;
	}
	status.textContent = text.searchLoading;
	indexRequest ??= fetch(new URL(`./search-index-${lang}.json`, import.meta.url))
		.then((response) => {
			if (!response.ok) throw new Error(response.statusText);
			return response.json();
		}).then((data) => {
			index = data;
			renderSearch();
		}).catch(() => {
			indexRequest = undefined;
			status.textContent = text.searchError;
		});
}

trigger.addEventListener('click', openSearch);
field.addEventListener('input', (event) => {
	if (!event.isComposing) renderSearch();
});
field.addEventListener('compositionend', renderSearch);
results.addEventListener('click', (event) => {
	if (event.target.closest('a')) dialog.close();
});
dialog.addEventListener('click', (event) => {
	if (event.target === dialog) dialog.close();
});
dialog.addEventListener('keydown', (event) => {
	if (event.isComposing || event.keyCode === 229) return;
	const links = [...results.querySelectorAll('a')];
	if (event.key === 'Enter' && event.target === field) {
		event.preventDefault();
		links[0]?.click();
	}
	if (!links.length || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
	event.preventDefault();
	const current = links.indexOf(document.activeElement);
	if (event.key === 'ArrowUp' && current <= 0) field.focus();
	else links[Math.min(current + (event.key === 'ArrowUp' ? -1 : 1), links.length - 1)]?.focus();
});

document.addEventListener('keydown', (event) => {
	if (event.isComposing || event.keyCode === 229) return;
	if (event.key === 'Escape' && !dialog.open && navigation.classList.contains('is-open')) {
		setMenu(false);
		menu.focus();
	}
	if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !event.altKey) {
		event.preventDefault();
		openSearch();
	}
});
