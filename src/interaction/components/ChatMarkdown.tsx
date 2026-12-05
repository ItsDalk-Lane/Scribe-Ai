import { tr } from '../locales/translate';
import { Component, Keymap, MarkdownRenderer, Notice, parseLinktext } from 'obsidian';
import type { App } from 'obsidian';
import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { deferChatMediaEmbeds } from '../chatMedia';
import { parseInteractiveViewParts, type InteractiveViewPart } from '../interactiveViewReferences';
import { renderChatMedia } from '../renderChatMedia';
import { splitMarkdownBlocks } from '../markdownBlocks';
import { resolveInlineNote } from '../noteCitations';
import { uiText } from '../uiText';
import { EmptyState } from '../../ui/EmptyState';
import { Spinner } from '../../ui/Spinner';
import InteractiveViewCard, { InteractiveViewContext } from './InteractiveViewCard';

const wikilinkSource = /\\[\\[!]|(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|!?\[\[(?<wiki>[^\][\r\n]+)\]\]/gu;

// 渲染后的链接会去掉双链两端的空格，从原文取回失效双链的完整写法。
function originalWikilinks(markdown: string): Map<string, string[]> {
	const originals = new Map<string, string[]>();
	for (const { 0: raw, groups } of markdown.matchAll(wikilinkSource)) {
		if (!groups?.wiki || !raw.startsWith('[[')) continue;
		const separator = groups.wiki.indexOf('|');
		const href = (separator < 0 ? groups.wiki : groups.wiki.slice(0, separator).replace(/\\$/u, '')).trim();
		const alias = separator < 0 ? null : groups.wiki.slice(separator + 1).trim();
		const key = JSON.stringify([href, alias]);
		const matches = originals.get(key);
		if (matches) matches.push(raw);
		else originals.set(key, [raw]);
	}
	return originals;
}

function replaceMissingLinks(element: HTMLElement, markdown: string, resolves: (href: string) => boolean) {
	let originals: Map<string, string[]> | undefined;
	for (const link of Array.from(element.querySelectorAll<HTMLAnchorElement>('a.internal-link[data-href]'))) {
		const href = link.dataset.href;
		if (!href || link.closest('.internal-embed') || resolves(href)) continue;
		originals ??= originalWikilinks(markdown);
		const alias = link.hasAttribute('aria-label') ? link.textContent : null;
		const raw = originals.get(JSON.stringify([href, alias]))?.shift();
		link.replaceWith(raw ?? link.textContent ?? '');
	}
}

function linkInlineNotes(app: App, element: HTMLElement, host: Component) {
	for (const code of Array.from(element.querySelectorAll('code'))) {
		if (code.closest('pre, a, button, .internal-embed')) continue;
		const candidate = code.textContent ?? '';
		const note = resolveInlineNote(app.vault, candidate);
		if (!note) continue;
		const link = element.createEl('a', { cls: 'internal-link', href: '#', title: note.file.path + note.subpath });
		code.replaceWith(link);
		link.append(code);
		const open = async (event: MouseEvent) => {
			if (event.defaultPrevented || event.button > 1) return;
			event.preventDefault();
			try {
				const exact = resolveInlineNote(app.vault, candidate);
				if (!exact) throw new Error();
				await app.workspace.getLeaf('tab').openFile(exact.file, {
					active: true, eState: exact.subpath ? { subpath: exact.subpath } : undefined,
				});
			} catch {
				new Notice(uiText().chatCitationUnavailable);
			}
		};
		host.registerDomEvent(link, 'click', (event) => void open(event));
		host.registerDomEvent(link, 'auxclick', (event) => void open(event));
	}
}

export const WorkspaceMarkdown = createContext(false);

const MarkdownBlock = memo(function MarkdownBlock({ app, markdown, sourcePath, media, generic }: { app: App; markdown: string; sourcePath: string; media: boolean; generic: boolean }) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const slot = ref.current;
		if (!slot) return;
		const rendered = slot.createDiv({ cls: 'scribe-markdown-block markdown-rendered' });
		const host = new Component();
		host.load();
		const resolves = (href: string) => Boolean(app.metadataCache.getFirstLinkpathDest(parseLinktext(href).path, sourcePath));
		// 静态渲染器生成链接，点击时由 Obsidian 工作区处理笔记路径和锚点。
		const openLink = (event: MouseEvent) => {
			if (event.defaultPrevented || event.button > 1) return;
			const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a.internal-link[data-href]');
			const href = link?.dataset.href;
			if (!href || link?.closest('.internal-embed')) return;
			event.preventDefault();
			if (!generic && resolves(href)) void app.workspace.openLinkText(href, sourcePath, Keymap.isModEvent(event) || 'tab');
		};
		host.registerDomEvent(rendered, 'click', openLink);
		host.registerDomEvent(rendered, 'auxclick', openLink);
		void (async () => {
			try {
				const source = generic ? markdown.replace(wikilinkSource, (...match: unknown[]) => {
					const raw = String(match[0]);
					const groups = match.at(-1) as { wiki?: string } | undefined;
					return groups?.wiki ? raw.replaceAll('[', '\\[').replaceAll(']', '\\]') : raw;
				}) : markdown;
				await MarkdownRenderer.render(app, deferChatMediaEmbeds(source), rendered, sourcePath, host);
				if (rendered.parentNode === slot) {
					if (generic) {
						for (const link of Array.from(rendered.querySelectorAll('a.internal-link, a[href^="obsidian:"], .internal-embed'))) {
							link.replaceWith(link.textContent || link.getAttribute('src') || '');
						}
					} else {
						replaceMissingLinks(rendered, markdown, resolves);
						linkInlineNotes(app, rendered, host);
						if (media) renderChatMedia(app, rendered, sourcePath, host);
					}
				}
			} catch {
				if (rendered.parentNode === slot) rendered.textContent = markdown;
			}
		})();
		return () => {
			host.unload();
			rendered.remove();
		};
	}, [app, markdown, sourcePath, media, generic]);
	return <div ref={ref} />;
});

export type InteractiveViewMode = false | 'pending' | 'ready';

// views 只在主聊天助手最终答复里开启；流式输出中为 pending，本轮完成后才以 ready 运行页面。
export default memo(function ChatMarkdown({ app, content, media = false, views = false }: {
	app: App;
	content: string;
	media?: boolean;
	views?: InteractiveViewMode;
}) {
	// 固定这条消息的相对链接来源，流式追加时保留之前的渲染块。
	const generic = useContext(WorkspaceMarkdown);
	const [sourcePath] = useState(() => generic ? '' : app.workspace.getActiveFile()?.path ?? '');
	const viewContext = useContext(InteractiveViewContext);
	const enableViews = Boolean(views && viewContext);
	const parts = useMemo<InteractiveViewPart[]>(() => {
		if (!enableViews) {
			return splitMarkdownBlocks(content).map((block) => ({ kind: 'text' as const, text: block.text }));
		}
		return parseInteractiveViewParts(content, views === 'ready').flatMap<InteractiveViewPart>((part) => part.kind !== 'text' ? [part]
			: splitMarkdownBlocks(part.text).map((block) => ({ kind: 'text' as const, text: block.text })));
	}, [content, enableViews, views]);
	return (
		<div className="scribe-answer-markdown">
			{parts.map((part, index) => part.kind === 'view'
				? <InteractiveViewCard key={`${part.offset}:${part.reference.path}`} app={app} reference={part.reference} />
				: part.kind === 'pending'
					? <p key={index} className="scribe-view-pending" role="status"><Spinner />{tr('preparing-interactive-view')}</p>
				: part.kind === 'invalid'
					? <div key={index} className="scribe-view scribe-view-error"><EmptyState className="scribe-view-status" role="status">{tr('invalid-interactive-view-reference')}</EmptyState></div>
				: <MarkdownBlock key={index} app={app} markdown={part.text} sourcePath={sourcePath} media={media} generic={generic} />)}
		</div>
	);
});
