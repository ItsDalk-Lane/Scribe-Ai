const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escape = (value) => String(value).replace(/[&<>"']/gu, (character) => entities[character]);

const shapes = {
	search: '<circle cx="10.8" cy="10.8" r="6.3"/><path d="m16 16 4 4"/>',
	menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
	close: '<path d="m6 6 12 12M18 6 6 18"/>',
	home: '<path d="m3 10 9-7 9 7M5 9v11h14V9M10 20v-6h4v6"/>',
	install: '<path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/>',
	quickstart: '<path d="m13 2-8 12h6l-1 8 9-12h-6l1-8Z"/>',
	models: '<path d="m12 3 9 5-9 5-9-5 9-5Zm9 9-9 5-9-5m18 4-9 5-9-5"/>',
	github: '<path d="M9 19c-4 1-4-2-6-2m12 5v-3.9c0-1 .1-1.4-.5-2 2.9-.3 5.9-1.4 5.9-6.6 0-1.5-.5-2.7-1.4-3.6.1-.4.6-1.8-.2-3.6 0 0-1.1-.4-3.7 1.4a12.8 12.8 0 0 0-6.7 0C5.8 2 4.7 2.4 4.7 2.4c-.8 1.8-.3 3.2-.2 3.6a5.1 5.1 0 0 0-1.4 3.6c0 5.1 3 6.3 5.9 6.6-.5.5-.6 1.1-.6 2V22"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes[name]}</svg>`;
const shortcut = '<kbd class="search-shortcut" aria-hidden="true">Ctrl K</kbd>';
const startIcons = ['install', 'quickstart', 'models'];

export function renderSectionLinks(group, link, isStart) {
	return `<ul class="section-links ${isStart ? 'start-links' : ''}">${group.pages.map(({ page, description }, index) =>
		`<li><a href="${escape(link(page))}">
			${isStart && startIcons[index] ? icon(startIcons[index]) : ''}
			<strong>${escape(page.title)}</strong><span>${escape(description)}</span>
		</a></li>`).join('')}</ul>`;
}

export function renderPage({ page, home, install, groups, previous, next, github, link, asset, intro, content, lang, text, translation }) {
	const onHome = page === home;
	const title = onHome ? text.title : page.title + ' | ' + text.title;
	const navLink = (target, label = target.title, visual = '') =>
		`<a href="${escape(link(target))}"${target === page ? ' aria-current="page"' : ''}>${visual}${escape(label)}</a>`;
	const navigation = groups.map((group) => `<section class="nav-group">
		<h2>${escape(group.title)}</h2>
		<ul>${group.pages.map(({ page: target }) => `<li>${navLink(target)}</li>`).join('')}</ul>
	</section>`).join('');
	const contents = page.headings.map(({ label, id, level }) =>
		`<li class="toc-level-${level}"><a href="${escape(link(page, id))}">${escape(label)}</a></li>`).join('');

	const pageEnd = (neighbor, direction) => neighbor
		? `<a class="page-${direction}" href="${escape(link(neighbor))}" rel="${direction}">
			<span>${direction === 'prev' ? text.previous : text.next}</span><strong>${escape(neighbor.title)}</strong>
		</a>` : '';
	return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="description" content="${escape(text.siteDescription)}">
<title>${escape(title)}</title>
<link rel="alternate" hreflang="${translation.lang}" href="${escape(translation.href)}">
<link rel="icon" href="${asset('assets/scribe-mark.svg')}" type="image/svg+xml">
<link rel="stylesheet" href="${asset('assets/site.css')}">
<script type="module" src="${asset('assets/site.js')}"></script>
</head>
<body${onHome ? ' class="home-page"' : ''}>
<a class="skip-link" href="#content">${text.skip}</a>
<header class="site-header">
	<div class="header-inner">
		<button type="button" class="menu-toggle icon-button" aria-expanded="false" aria-controls="guide-navigation" aria-label="${text.openNavigation}">${icon('menu')}</button>
		<a class="brand" href="${escape(link(home))}" aria-label="Scribe Ai · ${text.home}">
			<span class="brand-mark"></span><span class="brand-name">Scribe Ai</span><span class="brand-section">${text.helpCenter}</span>
		</a>
		<button type="button" class="search-trigger" aria-haspopup="dialog">${icon('search')}<span>${text.search}</span>${shortcut}</button>
		<a class="language-switch" rel="alternate" hreflang="${translation.lang}" lang="${translation.lang}" href="${escape(translation.href)}" aria-label="${text.switchLanguage}">${translation.label}</a>
		<a class="github-link" href="${escape(github)}" aria-label="${text.viewSource}">${icon('github')}<span>GitHub</span></a>
	</div>
</header>
<div class="page-layout">
	<nav class="guide-navigation" id="guide-navigation" aria-label="${text.navigation}">
		<div class="nav-inner">
			<div class="nav-home">${navLink(home, text.home, icon('home'))}</div>
			${navigation}
		</div>
	</nav>
	<main id="content" tabindex="-1">
		<p class="build-notice">${text.buildLabel} · <a href="${escape(link(install))}">${text.versionLink}</a></p>
		${onHome ? `<div class="hero">
			<h1><span>Scribe Ai</span> ${text.headline}</h1>
			${intro}
		</div>` : `<div class="article-header">
			<nav class="breadcrumbs" aria-label="${text.breadcrumbs}"><a href="${escape(link(home))}">${text.home}</a><span aria-hidden="true">/</span><span>${escape(page.group)}</span></nav>
			<h1>${escape(page.title)}</h1>
		</div>`}
		${contents ? `<details class="mobile-contents"><summary>${text.contents}</summary><nav aria-label="${text.contents}"><ul>${contents}</ul></nav></details>` : ''}
		<article class="article-body">${content}</article>
		<nav class="page-links" aria-label="${text.adjacent}">${pageEnd(previous, 'prev')}${pageEnd(next, 'next')}</nav>
	</main>
	${contents ? `<aside class="page-contents"><nav aria-label="${text.contents}"><h2>${text.contents}</h2><ul>${contents}</ul></nav></aside>` : ''}
</div>
<dialog class="search-dialog" aria-labelledby="search-title">
	<form method="dialog" class="search-bar" role="search">
		<label for="search-input" id="search-title" class="visually-hidden">${text.searchLabel}</label>
		${icon('search')}<input id="search-input" type="search" placeholder="${text.searchPlaceholder}" autocomplete="off" autofocus>
		<button class="icon-button search-close" type="submit" aria-label="${text.searchClose}">${icon('close')}</button>
	</form>
	<p class="search-status" role="status"></p>
	<ul class="search-results" aria-label="${text.searchResults}"></ul>
</dialog>
</body>
</html>
`;
}
