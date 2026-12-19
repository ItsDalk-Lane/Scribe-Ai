import type { App, TAbstractFile, TFile } from 'obsidian';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { SuggestionList } from '../../ui/Suggestions';
import { composerShortcut, insertWikilink, isImeComposing, wikilinkQuery } from '../composerKeyboard';
import { selectUiText } from '../uiLanguage';
import { isPublicVaultItem, isVaultFolder, vaultSuggestions } from '../vaultSuggestions';

function wikilinkMenuText() {
	return selectUiText([
		{ title: 'Link a note', empty: 'No matching notes' },
		{ title: '双链笔记', empty: '没有匹配的笔记' },
		{ title: '雙鏈筆記', empty: '沒有符合的筆記' },
	]);
}

function isMarkdownNote(item: TAbstractFile): item is TFile {
	if (isVaultFolder(item)) return false;
	const extension = 'extension' in item && typeof item.extension === 'string' ? item.extension : '';
	return extension.toLowerCase() === 'md' || /\.md$/iu.test(item.name);
}

function noteTitle(item: TFile): string {
	return item.name.replace(/\.md$/iu, '') || item.name;
}

function collectNoteCandidates(app: App, query: string, limit = 40): TFile[] {
	const initial = vaultSuggestions(app, query, isMarkdownNote, limit);
	if (query.trim() || initial.length >= limit || typeof app.vault.getMarkdownFiles !== 'function') return initial;
	const seen = new Map<string, TFile>(initial.map((file) => [file.path, file]));
	for (const file of app.vault.getMarkdownFiles()) {
		if (seen.size >= limit) break;
		if (!seen.has(file.path) && isPublicVaultItem(app.vault, file)) seen.set(file.path, file);
	}
	return [...seen.values()];
}

export function useWikilinkSuggestions({ app, anchor, inputRef, instruction, caret, onComplete }: {
	app?: App;
	anchor: HTMLDivElement | null;
	inputRef: RefObject<HTMLTextAreaElement | null>;
	instruction: string;
	caret: number | null;
	onComplete: (instruction: string, caret: number) => void;
}) {
	const text = wikilinkMenuText();
	const id = useId();
	const list = useRef<HTMLDivElement>(null);
	const [popover, setPopover] = useState<HTMLDivElement | null>(null);
	const [selection, setSelection] = useState<{ query: string; index: number }>();
	const [dismissed, setDismissed] = useState<{ instruction: string; caret: number | null }>();
	const range = app && caret !== null ? wikilinkQuery(instruction, caret) : undefined;
	const menuOpen = Boolean(app && range && (dismissed?.instruction !== instruction || dismissed.caret !== caret));
	const query = range?.term ?? '';

	useEffect(() => setDismissed(undefined), [instruction, caret]);
	useEffect(() => {
		if (!menuOpen) setSelection(undefined);
	}, [menuOpen]);

	const notes = useMemo(
		() => (menuOpen && app ? collectNoteCandidates(app, query) : []),
		[app, menuOpen, query],
	);
	const active = notes.length ? Math.min(selection?.query === query ? selection.index : 0, notes.length - 1) : -1;
	const activeKey = notes[active]?.path;
	useEffect(() => {
		if (activeKey) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}, [activeKey, popover]);

	function dismiss(focus = false) {
		if (range) setDismissed({ instruction, caret });
		if (focus) inputRef.current?.focus({ preventScroll: true });
	}

	function select(file: TFile) {
		if (!range) return;
		const next = insertWikilink(instruction, range, file.path);
		setDismissed({ instruction: next.instruction, caret: next.caret });
		onComplete(next.instruction, next.caret);
		if (inputRef.current && inputRef.current.ownerDocument.activeElement !== inputRef.current) {
			inputRef.current.focus({ preventScroll: true });
		}
	}

	function onKeyDown(event: KeyboardEvent<HTMLElement>): boolean {
		if (!menuOpen || event.defaultPrevented || isImeComposing(event.nativeEvent)) return false;
		if (composerShortcut(event.nativeEvent) === 'escape') {
			event.preventDefault();
			event.stopPropagation();
			dismiss(true);
			return true;
		}
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target !== inputRef.current) return false;
		if ((event.key === 'Enter' || event.key === 'Tab') && active >= 0) {
			event.preventDefault();
			if (!event.repeat) {
				const chosen = notes[active];
				if (chosen) select(chosen);
			}
			return true;
		}
		if (notes.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
			event.preventDefault();
			const step = event.key === 'ArrowDown' ? 1 : -1;
			setSelection({ query, index: (active + step + notes.length) % notes.length });
			return true;
		}
		return false;
	}

	const activeId = active >= 0 ? `${id}-${active}` : undefined;
	const direction = menuOpen && anchor?.ownerDocument.defaultView?.getComputedStyle(anchor).direction === 'rtl' ? 'rtl' : 'ltr';
	return {
		visible: menuOpen,
		optionsId: menuOpen ? `${id}-options` : undefined,
		activeId,
		dismiss,
		onKeyDown,
		contains: (target: Node | null) => popover?.contains(target) ?? false,
		menu: menuOpen && anchor && (
			<Popover raised ref={setPopover} anchor={anchor} open id={id} className="scribe-reference-menu"
				role="group" aria-labelledby={`${id}-label`} dir={direction} initialFocus={false} finalFocus={false}
				side="top" align="center" sideOffset={10} collisionPadding={{ top: 2 }}
				collisionAvoidance={{ side: 'none', align: 'shift' }}
				surfaceKey="wikilink" onAnchorHidden={() => dismiss()}
				passEscape={event => event.repeat}
				onOpenChange={(next, detail) => {
					if (!next && (detail.reason === 'imperative-action'
						|| (detail.reason === 'escape-key' && composerShortcut(detail.event) === 'escape'))) dismiss(true);
					else detail.cancel();
				}}>
				<span id={`${id}-label`} hidden>{text.title}</span>
				{!notes.length && <EmptyState className="scribe-chat-loading" role="status">{text.empty}</EmptyState>}
				<SuggestionList ref={list} id={`${id}-options`} labelId={`${id}-options-label`} aria-label={text.title}>
					{notes.map((file, index) => (
						<ListItem as="div" role="presentation" key={file.path}>
							<Button variant="ghost" role="option" id={`${id}-${index}`} tabIndex={-1}
								aria-selected={active === index} onMouseDown={(event) => event.preventDefault()} onClick={() => select(file)}>
								<Icon name="file-text" size="sm" /><span>{noteTitle(file)}</span><small>{file.path}</small>
							</Button>
						</ListItem>
					))}
				</SuggestionList>
			</Popover>
		),
	};
}
