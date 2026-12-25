import { DisclosureSummary } from '../../ui/Disclosure';
import { tr } from '../locales/translate';
import { basename, isAbsolute } from 'node:path';
import { Platform } from 'obsidian';
import type { App, FileSystemAdapter } from 'obsidian';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { SuggestionList, SuggestionSearch } from '../../ui/Suggestions';
import { setTooltip } from '../../ui/host/tooltip';
import type { ConversationStore, ConversationSummary, NoteRef } from '../../types';
import { imageAttachmentPath } from '../../orchestration/context/fileAttachments';
import { pastedImagePreview } from '../chatMedia';
import { composerShortcut, isImeComposing, referenceQuery, removeReferenceQuery } from '../composerKeyboard';
import { conversationReference, conversationReferenceTitle } from '../conversationReference';
import { externalReferenceAt, pickExternalReference } from '../externalReferencePicker';
import type { ExternalReferenceMode } from '../externalReferencePicker';
import { uiText } from '../uiText';
import { isVaultFolder, vaultSuggestions } from '../vaultSuggestions';
import PastedImageThumbnail from './PastedImageThumbnail';

export interface ContextPickerProps {
	genericWorkspace?: boolean;
	app: App;
	conversationStore: Pick<ConversationStore, 'list' | 'load'> & Partial<Pick<ConversationStore, 'historyPage'>>;
	conversationIndex?: ConversationSummary[];
	subscribeHistory?: (listener: () => void) => () => void;
	refs: NoteRef[];
	quotes?: string[];
	disabled: boolean;
	onAdd: (ref: NoteRef) => void;
	onAddQuote: (quote: string) => void;
	onRemove: (path: string) => void;
	onRemoveQuotes: (quotes: string[]) => void;
	onFocusInput?: () => void;
	/** 按聊天界面所在位置返回活跃笔记的路径，没有时返回空。 */
	activeNote?: (host: HTMLElement) => string | null;
}

export function ContextChips({ app, refs, quotes, disabled, onRemove, onRemoveQuotes, onFocusInput }: Pick<
	ContextPickerProps, 'app' | 'refs' | 'quotes' | 'disabled' | 'onRemove' | 'onRemoveQuotes' | 'onFocusInput'
>) {
	const text = uiText();
	if (!quotes?.length && refs.length === 0) return null;
	const historyQuotes = quotes?.flatMap((quote) => {
		const title = conversationReferenceTitle(quote);
		return title ? [{ title, quotes: [quote], history: true }] : [];
	}) ?? [];
	const excerpts = quotes?.filter((quote) => !conversationReferenceTitle(quote)) ?? [];
	const quoteGroups = excerpts.length ? [
		{ title: text.chatQuotedText.replace('{n}', String(excerpts.length)), quotes: excerpts, history: false }, ...historyQuotes,
	] : historyQuotes;
	return (
		<ul className="scribe-context-chips" aria-label={text.chatContextLabel}>
			{quoteGroups.map((group) => <Badge as="li" key={group.history ? group.quotes[0] : 'excerpts'} className="scribe-context-chip scribe-chat-quote-chip">
				<details className="scribe-selection-preview" onToggle={({ currentTarget }) => {
					currentTarget.parentElement?.classList.toggle('is-open', currentTarget.open);
				}}>
					<DisclosureSummary hideIndicator><Icon name={group.history ? 'message-circle' : 'quote'} />{group.title}</DisclosureSummary>
					<pre className="scribe-chat-pre" tabIndex={0} aria-label={text.chatSelectionPreview}>{group.quotes.join('\n\n')}</pre>
				</details>
				<IconButton icon="x" variant="ghost" size="sm" className="scribe-context-chip-remove"
					aria-label={group.history ? `${text.remove} ${group.title}` : text.chatRemoveQuotes}
					disabled={disabled} onClick={() => {
						onFocusInput?.();
						onRemoveQuotes(group.quotes);
					}} />
			</Badge>)}
			{refs.map((ref) => {
				const name = basename(ref.path) || ref.path;
				const label = `${text.remove} ${ref.pastedImage ? name : ref.path}`;
				const source = pastedImagePreview(app.vault.adapter, ref);
				const fileLabel = <>
					<Icon name={ref.kind === 'folder' ? 'folder' : imageAttachmentPath(ref) ? 'image' : 'file-text'} />
					<span className="scribe-context-name" ref={node => { if (node) setTooltip(node, ref.path); }}>
						{isAbsolute(ref.path) ? ref.path : name}
					</span>
				</>;
				return (
					<Badge as="li" className="scribe-context-chip" key={ref.path}>
						{source ? <PastedImageThumbnail key={source} app={app} source={source} label={name} fallback={fileLabel} /> : fileLabel}
						<IconButton icon="x" variant="ghost" size="sm" className="scribe-context-chip-remove"
							aria-label={label}
							title={label}
							disabled={disabled}
							onClick={(event) => {
								const chip = event.currentTarget.closest('li');
								const neighbor = chip?.nextElementSibling ?? chip?.previousElementSibling;
								const removeButton = neighbor?.querySelector<HTMLButtonElement>('.scribe-context-chip-remove:not(:disabled)');
								if (removeButton) removeButton.focus({ preventScroll: true });
								else onFocusInput?.();
								onRemove(ref.path);
							}}
						/>
					</Badge>
				);
			})}
		</ul>
	);
}

export interface ReferenceSuggestionOptions extends Pick<ContextPickerProps,
	'app' | 'conversationStore' | 'conversationIndex' | 'subscribeHistory' | 'onAdd' | 'onAddQuote' | 'disabled' | 'activeNote' | 'genericWorkspace'> {
	conversationId: string | null;
	vaultOnly?: boolean;
}

export interface ReferenceLauncher {
	id: string;
	open: boolean;
	close: () => void;
}

interface ReferenceChoice {
	key: string;
	label: string;
	detail?: string;
	icon: string;
	select: () => void;
}

function referenceRank({ label, detail }: ReferenceChoice, needle: string) {
	const name = label.toLocaleLowerCase();
	if (name === needle) return 4;
	if (name.startsWith(needle)) return 3;
	if (name.includes(needle)) return 2;
	return detail?.toLocaleLowerCase().includes(needle) ? 1 : 0;
}

function ReferenceLabel({ id, 'aria-label': label }: { id: string; 'aria-label': string }) {
	return <span id={id} hidden children={label} />;
}

const focusableFields = 'input:not(:disabled), button:not(:disabled):not([role="option"])';
const RECENT_CHAT_LIMIT = 10;
const PRELOAD_CHAT_LIMIT = RECENT_CHAT_LIMIT + 1;

type HistoryCacheEntry = {
	recent?: ConversationSummary[];
	full?: ConversationSummary[];
	pendingRecent?: Promise<ConversationSummary[]>;
	pendingFull?: Promise<ConversationSummary[]>;
	dirty: boolean;
};

const historyCache = new WeakMap<object, HistoryCacheEntry>();

function getHistoryCache(store: object): HistoryCacheEntry {
	let entry = historyCache.get(store);
	if (!entry) {
		entry = { dirty: true };
		historyCache.set(store, entry);
	}
	return entry;
}

function cachedHistoryRows(store?: object): ConversationSummary[] | undefined {
	if (!store) return undefined;
	const entry = historyCache.get(store);
	return entry?.full ?? entry?.recent;
}

function byUpdatedDesc(a: ConversationSummary, b: ConversationSummary) {
	return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

function loadRecentHistory(
	store: ContextPickerProps['conversationStore'],
	force = false,
): Promise<ConversationSummary[]> | undefined {
	const entry = getHistoryCache(store);
	if (!force && !entry.dirty && (entry.recent || entry.full)) return undefined;
	if (entry.pendingRecent) return entry.pendingRecent;
	let task: Promise<ConversationSummary[]>;
	if (typeof store.historyPage === 'function') {
		const controller = new AbortController();
		task = store.historyPage({
			signal: controller.signal,
			archived: false,
			scopes: [{ limit: PRELOAD_CHAT_LIMIT }],
			omitFolders: true,
		}).then((page) => {
			const rows = [...page.rows].sort(byUpdatedDesc);
			entry.recent = rows;
			if (!page.more.length) entry.full = rows;
			else if (entry.dirty) entry.full = undefined;
			entry.dirty = false;
			return entry.full ?? rows;
		});
	} else if (typeof store.list === 'function') {
		task = store.list().then((rows) => {
			const sorted = [...rows].sort(byUpdatedDesc);
			entry.recent = sorted;
			entry.full = sorted;
			entry.dirty = false;
			return sorted;
		});
	} else {
		return undefined;
	}
	entry.pendingRecent = task;
	void task.finally(() => {
		if (entry.pendingRecent === task) entry.pendingRecent = undefined;
	}).catch(() => {});
	return task;
}

function loadFullHistory(store: ContextPickerProps['conversationStore']): Promise<ConversationSummary[]> | undefined {
	const entry = getHistoryCache(store);
	if (entry.full && !entry.dirty) return undefined;
	if (typeof store.list !== 'function') return undefined;
	if (entry.pendingFull) return entry.pendingFull;
	const task = store.list().then((rows) => {
		const sorted = [...rows].sort(byUpdatedDesc);
		entry.recent = sorted;
		entry.full = sorted;
		entry.dirty = false;
		return sorted;
	});
	entry.pendingFull = task;
	void task.finally(() => {
		if (entry.pendingFull === task) entry.pendingFull = undefined;
	}).catch(() => {});
	return task;
}

export function useReferenceSuggestions({ options, launcher, anchor, inputRef, instruction, caret, onComplete }: {
	options?: ReferenceSuggestionOptions;
	launcher?: ReferenceLauncher;
	anchor: HTMLDivElement | null;
	inputRef: RefObject<HTMLTextAreaElement | null>;
	instruction: string;
	caret: number | null;
	onComplete: (instruction: string, caret: number) => void;
}) {
	const text = uiText();
	const { app, conversationStore, conversationIndex, subscribeHistory, conversationId, onAdd, onAddQuote, vaultOnly, activeNote, genericWorkspace } = options ?? {};
	const manual = launcher?.open === true;
	const range = !genericWorkspace && !manual && caret !== null ? referenceQuery(instruction, caret) : undefined;
	const search = useRef<HTMLInputElement>(null);
	const [popover, setPopover] = useState<HTMLDivElement | null>(null);
	const startTabPosition = useRef<HTMLSpanElement>(null);
	const endTabPosition = useRef<HTMLSpanElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const pending = useRef<{ native: boolean } | null>(null);
	const generatedId = useId();
	const id = launcher?.id ?? generatedId;
	const [category, setCategory] = useState<'all' | 'vault'>('all');
	const [manualQuery, setManualQuery] = useState('');
	const [selection, setSelection] = useState<{ query: string; index: number }>();
	const [dismissed, setDismissed] = useState<{ instruction: string; caret: number | null }>();
	const [historyState, setHistoryState] = useState<{ store?: object; rows?: ConversationSummary[]; failed: boolean }>(() => ({
		store: conversationStore,
		rows: cachedHistoryRows(conversationStore),
		failed: false,
	}));
	const history = historyState.store === conversationStore ? historyState.rows : cachedHistoryRows(conversationStore);
	const historyFailed = historyState.store === conversationStore && historyState.failed;
	const [selectionError, setSelectionError] = useState('');
	const [busy, setBusy] = useState(false);
	const [outside, setOutside] = useState<ExternalReferenceMode>();
	const menuOpen = Boolean(options && !options.disabled && (manual || range
		&& (dismissed?.instruction !== instruction || dismissed.caret !== caret)));
	const typedDraft = range ? instruction : undefined;
	const typedCaret = range?.end;
	const query = manual ? manualQuery : range?.term ?? '';
	const needle = query.trim().toLocaleLowerCase();

	useLayoutEffect(() => {
		setBusy(false);
		setSelectionError('');
		return () => { pending.current = null; };
	}, [menuOpen, manual, typedDraft, typedCaret]);
	useEffect(() => {
		if (menuOpen) return;
		setCategory('all');
		setManualQuery('');
		setSelection(undefined);
		setOutside(undefined);
	}, [menuOpen]);
	useEffect(() => setDismissed(undefined), [instruction, caret]);
	// 挂载后提前预加载最近 10 条历史对话，并在索引变化时静默刷新，确保打开 @ 即可同帧显示。
	useEffect(() => {
		if (conversationIndex || !conversationStore) return;
		let current = true;
		const cached = cachedHistoryRows(conversationStore);
		if (cached) setHistoryState({ store: conversationStore, rows: cached, failed: false });
		const apply = (task?: Promise<ConversationSummary[]>) => {
			if (!task) return;
			void task.then((rows) => {
				if (current) setHistoryState({ store: conversationStore, rows, failed: false });
			}, () => {
				if (current && !cachedHistoryRows(conversationStore)) {
					setHistoryState({ store: conversationStore, rows: undefined, failed: true });
				}
			});
		};
		apply(loadRecentHistory(conversationStore));
		const unsubscribe = subscribeHistory?.(() => {
			const entry = getHistoryCache(conversationStore);
			entry.dirty = true;
			apply(loadRecentHistory(conversationStore, true));
		});
		return () => {
			current = false;
			unsubscribe?.();
		};
	}, [conversationIndex, conversationStore, subscribeHistory]);
	// 打开 @ 时不清空已有记录，仅在后台静默补新；输入搜索词时按需补拉完整列表。
	useEffect(() => {
		if (!menuOpen || conversationIndex || !conversationStore) return;
		let current = true;
		const entry = getHistoryCache(conversationStore);
		const apply = (task?: Promise<ConversationSummary[]>) => {
			if (!task) return;
			void task.then((rows) => {
				if (current) setHistoryState({ store: conversationStore, rows, failed: false });
			}, () => {
				if (current && !cachedHistoryRows(conversationStore)) {
					setHistoryState({ store: conversationStore, rows: undefined, failed: true });
				}
			});
		};
		if (needle && !entry.full) apply(loadFullHistory(conversationStore));
		else if (entry.dirty || !cachedHistoryRows(conversationStore)) apply(loadRecentHistory(conversationStore, true));
		return () => { current = false; };
	}, [menuOpen, conversationIndex, conversationStore, needle]);
	useEffect(() => {
		if (menuOpen && popover && manual && !outside) search.current?.focus({ preventScroll: true });
	}, [menuOpen, popover, manual, category, outside]);

	function dismiss(focus = false) {
		pending.current = null;
		if (range) setDismissed({ instruction, caret });
		launcher?.close();
		if (focus) inputRef.current?.focus({ preventScroll: true });
	}

	function complete(ref?: NoteRef) {
		if (ref) onAdd?.(ref);
		dismiss(true);
		if (range) {
			const next = removeReferenceQuery(instruction, range);
			onComplete(next.instruction, next.caret);
		}
	}

	function changeCategory(next: typeof category) {
		setCategory(next);
		setManualQuery('');
		setSelection(undefined);
		setSelectionError('');
	}

	async function quoteChat(conversation: ConversationSummary) {
		if (!conversationStore || pending.current) return;
		const token = { native: false };
		pending.current = token;
		setBusy(true);
		setSelectionError('');
		try {
			const snapshot = await conversationStore.load(conversation.id);
			if (pending.current !== token) return;
			const root = genericWorkspace ? (app?.vault.adapter as FileSystemAdapter | undefined)?.getBasePath() : undefined;
			const quote = conversationReference(conversation.title || text.chatUntitled, snapshot.runs, root);
			if (!quote) {
				setSelectionError(text.chatNoReferenceText);
				return;
			}
			onAddQuote?.(quote);
			complete();
		} catch {
			if (pending.current === token) setSelectionError(text.chatHistoryError);
		} finally {
			if (pending.current === token) {
				pending.current = null;
				setBusy(false);
			}
		}
	}

	async function pickOutside(mode: ExternalReferenceMode, title: string) {
		const document = inputRef.current?.ownerDocument;
		if (!document || pending.current) return;
		const token = { native: true };
		pending.current = token;
		setBusy(true);
		let ref: NoteRef | null;
		try {
			ref = await pickExternalReference(document, mode, title, tr);
		} catch {
			if (pending.current === token) {
				pending.current = null;
				setBusy(false);
				setOutside(mode);
			}
			return;
		}
		if (pending.current === token) {
			if (ref) complete(ref);
			else dismiss(true);
		}
	}

	const browsing = category !== 'all' || Boolean(needle);
	const vaultItems = useMemo(() => menuOpen && !outside && browsing && app
		? vaultSuggestions(app, query, (item): item is typeof item => true) : [], [app, browsing, menuOpen, outside, query]);
	const chats = conversationIndex ?? history;
	const choices: ReferenceChoice[] = [];
	if (menuOpen && !outside) {
		if (browsing && app && !genericWorkspace) {
			for (const item of vaultItems) {
				const kind = isVaultFolder(item) ? 'folder' : 'file';
				choices.push({ key: item.path, label: item.name, detail: item.path !== item.name ? item.path : undefined,
					icon: kind === 'folder' ? 'folder' : 'file-text', select: () => complete({ path: item.path, kind }) });
			}
		} else if (!browsing) {
			if (!genericWorkspace) choices.push({ key: 'vault', label: text.chatVaultReference, icon: 'folder-open', select: () => changeCategory('vault') });
			const note = inputRef.current ? activeNote?.(inputRef.current) : null;
			if (!genericWorkspace && note) choices.push({ key: 'active-note', label: text.chatAddActiveNote, detail: note, icon: 'file-text',
				select: () => complete({ path: note, kind: 'file' }) });
			if (!vaultOnly) {
				const external = (mode: ExternalReferenceMode, label: string, icon: string) => ({
					key: mode, label, icon, select: () => void pickOutside(mode, label),
				});
				if (Platform.isMacOS) choices.push(external('path', genericWorkspace ? tr('workspace-add-path') : text.chatAddExternalPath, 'folder-plus'));
				else choices.push(external('file', genericWorkspace ? tr('workspace-add-file') : text.chatPickExternalFile, 'file-text'), external('folder', genericWorkspace ? tr('workspace-add-folder') : text.chatPickExternalFolder, 'folder'));
			}
		}
		if (category === 'all' && chats) {
			const eligible = chats.filter((chat) => !chat.archived && chat.id !== conversationId);
			const displayedChats = needle ? eligible : [...eligible].sort(byUpdatedDesc).slice(0, RECENT_CHAT_LIMIT);
			for (const chat of displayedChats) {
				choices.push({ key: `chat:${chat.id}`, label: chat.title || text.chatUntitled,
					detail: new Date(chat.updatedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
					icon: 'message-circle', select: () => void quoteChat(chat) });
			}
		}
	}
	const rows = (needle ? choices.map((choice) => ({ choice, rank: referenceRank(choice, needle) }))
		.filter(({ rank }) => rank).sort((a, b) => b.rank - a.rank).map(({ choice }) => choice) : choices).slice(0, 40);
	const active = Math.min(selection?.query === query ? selection.index : 0, rows.length - 1);
	const activeKey = rows[active]?.key;
	useEffect(() => {
		if (activeKey) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}, [activeKey, popover]);
	const searchLabel = category === 'vault' ? text.chatPickVaultItem : text.chatSearchReferences;
	const showHistoryStatus = category === 'all' && !chats;
	const activeId = active >= 0 && !busy ? `${id}-${active}` : undefined;

	function onKeyDown(event: KeyboardEvent<HTMLElement>): boolean {
		if (!menuOpen || event.defaultPrevented || isImeComposing(event.nativeEvent)) return false;
		if (composerShortcut(event.nativeEvent) === 'escape') {
			event.preventDefault();
			event.stopPropagation();
			dismiss(true);
			return true;
		}
		if (outside || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
			|| (event.target !== inputRef.current && event.target !== search.current)) return false;
		if (event.key === 'Enter' || (event.key === 'Tab' && !manual && active >= 0 && !busy)) {
			event.preventDefault();
			if (!busy && !event.repeat) rows[active]?.select();
		} else if (rows.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
			event.preventDefault();
			const step = event.key === 'ArrowDown' ? 1 : -1;
			if (!busy) setSelection({ query, index: (active + step + rows.length) % rows.length });
		} else return false;
		return true;
	}

	function tabStops() {
		return Array.from(popover?.querySelectorAll<HTMLElement>(focusableFields) ?? []);
	}

	function prepareTab(event: KeyboardEvent<HTMLElement>) {
		if (!menuOpen || !popover || event.key !== 'Tab' || event.defaultPrevented
			|| event.ctrlKey || event.metaKey || isImeComposing(event.nativeEvent)) return;
		const controls = tabStops();
		const source = event.shiftKey ? controls[0] : controls.at(-1) ?? inputRef.current;
		const position = (event.shiftKey ? startTabPosition : endTabPosition).current;
		if (!source || event.target !== source || position?.ownerDocument !== source.ownerDocument) return;
		// The next native tab stop belongs to the composer, even when the popup lives in a portal.
		const doc = source.ownerDocument;
		position.focus({ preventScroll: true });
		doc.defaultView?.requestAnimationFrame(() => {
			if (doc.activeElement === position && doc.hasFocus() && source.isConnected && source.ownerDocument === doc) {
				source.focus({ preventScroll: true });
			}
		});
	}

	const hasTabStops = manual || outside !== undefined || (category !== 'all' && !busy);
	const direction = menuOpen && anchor?.ownerDocument.defaultView?.getComputedStyle(anchor).direction === 'rtl' ? 'rtl' : 'ltr';
	return {
		visible: menuOpen,
		optionsId: menuOpen && !outside ? `${id}-options` : undefined,
		activeId,
		dismiss,
		onKeyDown,
		prepareTab,
		contains: (target: Node | null) => popover?.contains(target) ?? false,
		keepOnBlur: () => pending.current?.native === true,
		menu: menuOpen && anchor && <>
			{popover && hasTabStops && <span className="scribe-reference-tab-position" ref={startTabPosition} tabIndex={0} aria-hidden="true"
				onFocus={event => {
					if (event.relatedTarget === inputRef.current) tabStops()[0]?.focus();
				}} />}
			<Popover raised ref={setPopover} anchor={anchor} open id={id} className="scribe-reference-menu"
				role="group" aria-labelledby={`${id}-label`} dir={direction} initialFocus={false} finalFocus={false}
				side="top" align="center" sideOffset={10} collisionPadding={{ top: 2 }}
				collisionAvoidance={{ side: 'none', align: 'shift' }}
				surfaceKey={outside ? 'path' : manual ? 'search' : category} onAnchorHidden={() => dismiss()}
				passEscape={event => event.repeat}
				onOpenChange={(next, detail) => {
					if (!next && (detail.reason === 'imperative-action'
						|| (detail.reason === 'escape-key' && composerShortcut(detail.event) === 'escape'))) dismiss(true);
					else detail.cancel();
				}}>
				<ReferenceLabel id={`${id}-label`} aria-label={text.chatAddContext} />
				{outside ? <ExternalPathFallback mode={outside} onAdd={complete} /> : <>
					{(manual || category !== 'all') && <div className="scribe-reference-search">
						{category !== 'all' && <IconButton icon="arrow-left" variant="ghost" aria-label={text.back} disabled={busy}
							onMouseDown={(event) => event.preventDefault()} onClick={() => changeCategory('all')} />}
						{manual && <SuggestionSearch ref={search} optionsId={`${id}-options`} activeId={activeId}
							aria-label={searchLabel} placeholder={searchLabel} value={manualQuery} readOnly={busy}
							onChange={(event) => {
								setManualQuery(event.currentTarget.value);
								setSelection(undefined);
								setSelectionError('');
							}} />}
					</div>}
					{selectionError && <p className="scribe-chat-error" role="alert">{selectionError}</p>}
					{showHistoryStatus ? <p className="scribe-chat-loading" role="status">
						{historyFailed ? text.chatHistoryError : text.chatLoadingHistory}
					</p> : !rows.length && <EmptyState className="scribe-chat-loading" role="status">{text.chatNoReferences}</EmptyState>}
					<SuggestionList ref={list} id={`${id}-options`} labelId={`${id}-options-label`} aria-label={searchLabel}>
						{rows.map((row, index) => <ListItem as="div" role="presentation" key={row.key}>
							<Button variant="ghost" role="option" id={`${id}-${index}`} tabIndex={-1}
								aria-selected={active === index} disabled={busy} onMouseDown={(event) => event.preventDefault()} onClick={row.select}>
								<Icon name={row.icon} size="sm" /><span>{row.label}</span>{row.detail && <small>{row.detail}</small>}
							</Button>
						</ListItem>)}
					</SuggestionList>
				</>}
			</Popover>
			{popover && <span className="scribe-reference-tab-position" ref={endTabPosition} tabIndex={0} aria-hidden="true"
				onFocus={event => {
					if (popover.contains(event.relatedTarget) || event.relatedTarget === inputRef.current) return;
					(tabStops().at(-1) ?? inputRef.current)?.focus();
				}} />}
		</>,
	};
}

function ExternalPathFallback({ mode, onAdd }: Pick<ContextPickerProps, 'onAdd'> & { mode: ExternalReferenceMode }) {
	const text = uiText();
	const [path, setPath] = useState('');
	const [invalidPath, setInvalidPath] = useState(false);
	const id = useId();
	const pathInput = useRef<HTMLInputElement>(null);
	useEffect(() => pathInput.current?.focus(), []);

	async function addPath() {
		const entered = path.trim();
		const input = pathInput.current;
		if (!entered || !input) return;
		input.focus();
		const firstCharacter = entered[0];
		const fullPath = firstCharacter && ['"', "'"].includes(firstCharacter) && entered.endsWith(firstCharacter)
			? entered.slice(1, -1)
			: entered;
		try {
			const ref = await externalReferenceAt(fullPath, mode, tr);
			if (pathInput.current === input && input.value.trim() === entered) onAdd(ref);
		} catch {
			if (pathInput.current === input && input.value.trim() === entered) setInvalidPath(true);
		}
	}

	return (
		<div className="scribe-context-path">
			<div className="scribe-chat-error" role="alert" id={`${id}-failed`}>{text.chatExternalPickerFailed}</div>
			<Input
				ref={pathInput}
				type="text"
				value={path}
				placeholder={text.chatAbsolutePath}
				aria-label={text.chatAbsolutePath}
				aria-invalid={invalidPath}
				aria-describedby={invalidPath ? `${id}-failed ${id}-error` : `${id}-failed`}
				onChange={(event) => {
					setPath(event.currentTarget.value);
					setInvalidPath(false);
				}}
				onKeyDown={(event) => {
					if (event.key !== 'Enter' || isImeComposing(event.nativeEvent)) return;
					event.preventDefault();
					if (composerShortcut(event.nativeEvent) === 'send') void addPath();
				}}
			/>
			<Button disabled={!path.trim()} onClick={() => void addPath()}>{text.add}</Button>
			{invalidPath && <div id={`${id}-error`} className="scribe-chat-error" role="alert">{text.chatInvalidPath}</div>}
		</div>
	);
}
