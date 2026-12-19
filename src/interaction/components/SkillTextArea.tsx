import { DisclosureSummary } from '../../ui/Disclosure';
import { skillDiagnostic } from '../skills/skillDiagnostics';
import { skillDescription, skillSourceLabel } from '../skills/skillLabels';
import { selectUiText } from '../uiLanguage';
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject, TextareaHTMLAttributes } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { ListItem } from '../../ui/ListItem';
import { Popover } from '../../ui/Popover';
import { SuggestionList } from '../../ui/Suggestions';
import { Switch } from '../../ui/Switch';
import { Textarea } from '../../ui/Textarea';
import { setTooltip } from '../../ui/host/tooltip';
import type { NoteRef, SkillInfo, SkillRegistry, TaskTarget } from '../../types';
import type { SkillScanIssue } from '../../skills/discovery';
import type { SlashUi } from '../slashUi';
import { slashCommandQuery } from '../slashCommands';
import { INSTALLER_ID } from '../../orchestration/context/skills';
import { isImeComposing } from '../composerKeyboard';
import { composerBodyEdit, composerTargetPrefix, deleteSkillAtCaret, editSkillText, insertSkill, skillMentionParts, skillQuery } from './skillMentionText';
import type { SkillDraft } from './skillMentionText';
import { afterHostTab, useSlashSuggestions } from './SlashSuggestions';
import type { SlashLauncher, SlashSuggestionOptions } from './SlashSuggestions';
import { useReferenceSuggestions } from './ContextPicker';
import type { ReferenceLauncher, ReferenceSuggestionOptions } from './ContextPicker';
import { useWikilinkSuggestions } from './WikilinkSuggestions';

interface Props extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> {
	inputRef: RefObject<HTMLTextAreaElement | null>;
	suggestionsRef?: RefObject<HTMLDivElement | null>;
	menuRef?: RefObject<(() => void) | null>;
	closeMenuRef?: RefObject<(() => void) | null>;
	draft: SkillDraft;
	target?: TaskTarget;
	onRemoveTarget?: () => void;
	registry: SkillRegistry;
	dialog?: boolean;
	refs: NoteRef[];
	scope?: string[];
	slash?: SlashSuggestionOptions;
	slashLauncher?: SlashLauncher;
	references?: ReferenceSuggestionOptions;
	referenceLauncher?: ReferenceLauncher;
	panelUiRef?: { current: SlashUi | null };
	onSuggestionsChange?: (visible: boolean) => void;
	onDraftChange: (draft: SkillDraft) => void;
}

export function skillMenuText() {
	return selectUiText([
		{ title: 'Skills', search: 'Search skills', empty: 'No matching skills', loading: 'Loading skills…', enable: 'Enable', disable: 'Disable', close: 'Close', choose: 'Choose a skill', fail: 'Could not load skills', manual: 'Automatic use only', retry: 'Retry', issues: 'Scan notices' },
		{ title: '技能', search: '搜索技能', empty: '没有符合的技能', loading: '正在读取技能…', enable: '启用', disable: '停用', close: '关闭', choose: '选择技能', fail: '读取技能失败', manual: '仅限自动使用', retry: '重试', issues: '扫描提示' },
		{ title: '技能', search: '搜尋技能', empty: '沒有符合的技能', loading: '正在讀取技能…', enable: '啟用', disable: '停用', close: '關閉', choose: '選擇技能', fail: '讀取技能失敗', manual: '僅限自動使用', retry: '重試', issues: '掃描提示' },
	]);
}

type SkillMenuCopy = ReturnType<typeof skillMenuText>;

function SkillMenuLabel({ id, 'aria-label': label }: { id: string; 'aria-label': string }) {
	return <span id={id} hidden children={label} />;
}

function useSkillTooltip(hint: string) {
	const ref = useCallback((element: HTMLButtonElement | null) => {
		if (element) setTooltip(element, hint);
	}, [hint]);
	return { ref, 'aria-description': hint };
}

export function SkillMenuRow({ item, text, id, selected, toggle, choosing, tabIndex, onChoose, onToggle }: {
	item: SkillInfo; text: SkillMenuCopy; id?: string; selected?: boolean; toggle: boolean;
	choosing: boolean; tabIndex?: number; onChoose: (item: SkillInfo) => void; onToggle: (item: SkillInfo) => void;
}) {
	const label = useId();
	const description = skillDescription(item);
	const source = skillSourceLabel(item);
	const choiceTooltip = useSkillTooltip([item.manual ? description : text.manual, source, item.id].join('\n'));
	const switchTooltip = useSkillTooltip(item.enabled ? text.disable : text.enable);
	return <ListItem as="div" className="scribe-skill-menu-row" role="presentation">
		<Button {...choiceTooltip} tabIndex={tabIndex} variant="ghost" id={id} role={id ? 'option' : undefined} aria-selected={id ? Boolean(selected) : undefined}
			disabled={!item.enabled || !item.manual} aria-labelledby={`${label}-name ${label}-source${description ? ` ${label}-description` : ''}`}
			onMouseDown={(event) => event.preventDefault()} onClick={() => onChoose(item)}>
			<span className="scribe-skill-menu-name" id={`${label}-name`}>{item.displayName || item.name}</span>
			<Badge className="scribe-skill-badge" id={`${label}-source`}>{source}</Badge>
			{description && <span className="scribe-skill-menu-description" id={`${label}-description`}>{description}</span>}
		</Button>
		{toggle && item.id !== INSTALLER_ID && <>
			<Switch {...switchTooltip} tabIndex={tabIndex} checked={item.enabled} disabled={choosing} aria-labelledby={`${label}-switch`}
				onCheckedChange={() => onToggle(item)}>
				<Icon name={item.enabled ? 'toggle-right' : 'toggle-left'} />
			</Switch>
			<SkillMenuLabel id={`${label}-switch`} aria-label={`${item.name} · ${source}`} />
		</>}
	</ListItem>;
}

const skillTabStops = 'input:not(:disabled), button:not(:disabled), summary';

export default function SkillTextArea({ inputRef, suggestionsRef, menuRef, closeMenuRef, registry, dialog, refs, scope, slash, slashLauncher,
	references, referenceLauncher, panelUiRef, draft, target, onRemoveTarget, onDraftChange, onSuggestionsChange, readOnly, onKeyDown, ...input }: Props) {
	const text = skillMenuText();
	const id = useId();
	const [field, setField] = useState<HTMLDivElement | null>(null);
	const [caret, setCaret] = useState<number | null>(null);
	const [manage, setManage] = useState(false);
	const [search, setSearch] = useState('');
	const [active, setActive] = useState(-1);
	const [catalog, setCatalog] = useState<{ scopeKey: string; items: SkillInfo[] }>();
	const [issues, setIssues] = useState<SkillScanIssue[]>([]);
	const [error, setError] = useState('');
	const [changing, setChanging] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const filter = useRef<HTMLInputElement>(null);
	const results = useRef<HTMLDivElement>(null);
	const [popup, setPopup] = useState<HTMLDivElement | null>(null);
	const [focusWithinPopup, setFocusWithinPopup] = useState(false);
	const livePopup = useRef<HTMLDivElement | null>(null);
	const continueAfterRefresh = useRef<{ doc: Document; fromResults: boolean } | null>(null);
	const continuingFrom = useRef<HTMLSpanElement | null>(null);
	const bindPopup = useCallback((element: HTMLDivElement | null) => {
		livePopup.current = element;
		if (suggestionsRef) suggestionsRef.current = element;
		setPopup(element);
	}, [suggestionsRef]);
	const startTabPosition = useRef<HTMLSpanElement>(null);
	const endTabPosition = useRef<HTMLSpanElement>(null);
	const layer = useRef<HTMLDivElement>(null);
	const chipped = Boolean(input.className?.includes('scribe-input'));
	const prefix = composerTargetPrefix(target);
	const bodyOffset = (position: number) => Math.max(0, position - prefix.length);

	const pendingCaret = useRef<{ value: string; position: number } | null>(null);

	function restoreCaret(value: string, position: number) {
		pendingCaret.current = { value, position };
		inputRef.current?.ownerDocument.defaultView?.requestAnimationFrame(() => {
			const pending = pendingCaret.current;
			if (pending?.value === value && pending.position === position) pendingCaret.current = null;
			const field = inputRef.current;
			if (field?.value === value) field.setSelectionRange(position, position);
		});
	}

	function trackCaret(field: HTMLTextAreaElement) {
		const pending = pendingCaret.current;
		if (pending) {
			if (field.value !== pending.value) return;
			pendingCaret.current = null;
			field.setSelectionRange(pending.position, pending.position);
			setCaret(bodyOffset(pending.position));
			return;
		}
		const { selectionStart, selectionEnd, selectionDirection } = field;
		if (selectionStart === selectionEnd) {
			if (selectionStart < prefix.length) field.setSelectionRange(prefix.length, prefix.length);
			setCaret(bodyOffset(selectionStart));
			return;
		}
		// 跨过标签的选区必须包含整个标签，确保粘贴或删除时同步取消目标。
		if (selectionStart < prefix.length && (selectionStart !== 0 || selectionEnd < prefix.length)) {
			field.setSelectionRange(0, Math.max(selectionEnd, prefix.length), selectionDirection);
		}
		setCaret(null);
	}

	function completeText(instruction: string, cursor: number) {
		onDraftChange(editSkillText(draft, instruction, cursor));
		setCaret(cursor);
		restoreCaret(prefix + instruction, prefix.length + cursor);
	}
	const wikilink = useWikilinkSuggestions({
		app: !manage && !readOnly && !referenceLauncher?.open && !slashLauncher?.open && !references?.genericWorkspace ? references?.app : undefined,
		anchor: field, inputRef, instruction: draft.instruction, caret, onComplete: completeText,
	});
	const context = useReferenceSuggestions({
		inputRef, anchor: field, instruction: draft.instruction, caret, launcher: referenceLauncher,
		options: manage || readOnly || slashLauncher?.open || wikilink.visible ? undefined : references, onComplete: completeText,
	});
	const mentionQuery = dialog || caret === null || manage || readOnly || context.visible || wikilink.visible ? undefined : skillQuery(draft.instruction, caret);
	const slashQuery = caret === null || manage || readOnly || context.visible || wikilink.visible || !slash || slashLauncher?.open
		? undefined : slashCommandQuery(draft.instruction, caret);
	const scopeKey = !dialog && !readOnly && (manage || mentionQuery || slashQuery?.prefix)
		? JSON.stringify(scope ?? registry.scope(refs)) : '';
	const items = catalog?.scopeKey === scopeKey ? catalog.items : undefined;
	const commands = useSlashSuggestions({
		anchor: field, inputRef, instruction: draft.instruction, caret, options: manage || readOnly || context.visible || wikilink.visible ? undefined : slash, launcher: slashLauncher,
		skills: items ?? [], onChooseSkill: (item, tokenEnd) => applySkill(item, 0, tokenEnd),
		onComplete: completeText,
	});
	if (panelUiRef) panelUiRef.current = commands.ui;
	const query = commands.id ? undefined : mentionQuery;
	const visible = !readOnly && Boolean(manage || query);
	const parts = chipped ? skillMentionParts(draft.instruction, draft.skillMentions) : [];
	const term = (manage ? search : query?.query ?? '').toLowerCase();
	const matches = items?.filter((item) => (manage || (item.enabled && item.manual))
		&& [item.name, item.displayName, skillDescription(item), skillSourceLabel(item)].some((part) => part?.toLowerCase().includes(term))) ?? [];
	const chosen = matches[active];

	useEffect(() => {
		if (!scopeKey) return;
		let version = 0;
		const load = () => {
			const current = ++version;
			const surface = livePopup.current;
			const focus = surface?.ownerDocument.activeElement;
			if (focus && surface?.contains(focus) && !filter.current?.parentElement?.contains(focus)) {
				continueAfterRefresh.current = {
					doc: surface.ownerDocument,
					fromResults: Boolean(results.current?.contains(focus)),
				};
				setFocusWithinPopup(false);
			}
			setError('');
			setCatalog(undefined);
			setIssues([]);
			void registry.inspect([], '', JSON.parse(scopeKey) as string[]).then((report) => {
				if (version === current) { setCatalog({ scopeKey, items: report.items }); setIssues(report.issues); }
			}, (cause: unknown) => {
				if (version === current) setError(cause instanceof Error ? cause.message : text.fail);
			});
		};
		const unsubscribe = registry.subscribe(load);
		load();
		return () => { version++; unsubscribe(); };
	}, [scopeKey, refresh, registry, text.fail]);

	useEffect(() => {
		if (manage && popup) filter.current?.focus();
	}, [manage, popup]);
	useLayoutEffect(() => {
		if (!visible || !onSuggestionsChange) return;
		onSuggestionsChange(true);
		return () => onSuggestionsChange(false);
	}, [visible, onSuggestionsChange]);
	useEffect(() => {
		if (!manage && active >= 0) popup?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}, [active, manage, popup]);

	const popupDocument = popup?.ownerDocument;
	useLayoutEffect(() => {
		const doc = popupDocument;
		const win = doc?.defaultView;
		if (!doc || !win) return;
		const clearContinuation = () => {
			if (continueAfterRefresh.current?.doc === doc) continueAfterRefresh.current = null;
		};
		const resumeTab = (event: KeyboardEvent) => {
			const previous = continueAfterRefresh.current;
			if (previous?.doc !== doc || event.target !== doc.body || doc.activeElement !== doc.body
				|| event.key !== 'Tab' || event.ctrlKey || event.metaKey || isImeComposing(event)) return;
			afterHostTab(event, win, () => {
				if (doc.activeElement !== doc.body || continueAfterRefresh.current !== previous) return;
				const controls = Array.from(livePopup.current?.querySelectorAll<HTMLElement>(skillTabStops) ?? []);
				const before = (control: HTMLElement) => previous.fromResults ? !results.current?.contains(control)
					: filter.current?.parentElement?.contains(control);
				// A removed inline subtree resumes at its boundary, even if different results are now present.
				const target = event.shiftKey ? controls.filter(before).at(-1) : controls.find(control => !before(control));
				if (target) {
					event.preventDefault();
					target.focus({ preventScroll: true });
					return;
				}
				const position = (event.shiftKey ? startTabPosition : endTabPosition).current;
				if (position?.ownerDocument !== doc) return;
				continuingFrom.current = position;
				const suppressBridgeFocus = (focus: FocusEvent) => {
					if (focus.target === position) focus.stopImmediatePropagation();
				};
				// Only real focus changes should notify other overlays.
				win.addEventListener('focusin', suppressBridgeFocus, true);
				try { position.focus({ preventScroll: true }); }
				finally { win.removeEventListener('focusin', suppressBridgeFocus, true); }
				win.requestAnimationFrame(() => {
					if (continuingFrom.current !== position) return;
					if (doc.activeElement === position && doc.hasFocus()) position.blur();
					continuingFrom.current = null;
				});
			});
		};
		doc.addEventListener('focusin', clearContinuation, true);
		doc.addEventListener('keydown', resumeTab);
		return () => {
			clearContinuation();
			doc.removeEventListener('focusin', clearContinuation, true);
			doc.removeEventListener('keydown', resumeTab);
		};
	}, [popupDocument]);

	function close(focus: boolean) {
		continueAfterRefresh.current = null;
		setFocusWithinPopup(false);
		continuingFrom.current = null;
		if (context.visible) context.dismiss();
		if (wikilink.visible) wikilink.dismiss();
		slashLauncher?.close();
		setManage(false);
		setCaret(null);
		setActive(-1);
		if (focus) inputRef.current?.focus({ preventScroll: true });
	}

	function openMenu() {
		if (readOnly) return;
		setSearch('');
		setActive(-1);
		setManage(true);
	}
	useImperativeHandle(menuRef, () => openMenu);
	useImperativeHandle(closeMenuRef, () => () => close(false));

	function choose(item: SkillInfo) {
		const field = inputRef.current;
		const start = query?.start ?? (field ? bodyOffset(field.selectionStart) : draft.instruction.length);
		const end = query?.end ?? (field ? bodyOffset(field.selectionEnd) : start);
		applySkill(item, start, end);
	}

	function applySkill(item: SkillInfo, start: number, end: number) {
		if (!scopeKey || !item.enabled || !item.manual) return;
		const next = insertSkill(draft, start, end, item);
		onDraftChange({ ...next, skillScope: JSON.parse(scopeKey) as string[] });
		close(true);
		restoreCaret(prefix + next.instruction, prefix.length + next.cursor);
	}

	async function toggle(item: SkillInfo) {
		setChanging(true);
		try {
			await registry.setEnabled(item.id, !item.enabled);
			setRefresh((n) => n + 1);
		} catch (cause) { setError(cause instanceof Error ? cause.message : text.fail); }
		finally { setChanging(false); }
	}

	function tabStops() {
		return Array.from(popup?.querySelectorAll<HTMLElement>(skillTabStops) ?? []);
	}

	function prepareSkillTab(event: ReactKeyboardEvent<HTMLElement>) {
		if (!visible || !popup || event.key !== 'Tab' || event.defaultPrevented
			|| event.ctrlKey || event.metaKey || isImeComposing(event.nativeEvent)) return;
		const controls = tabStops();
		const source = event.shiftKey ? controls[0] : controls.at(-1) ?? inputRef.current;
		const position = (event.shiftKey ? startTabPosition : endTabPosition).current;
		if (!source || event.target !== source || position?.ownerDocument !== source.ownerDocument) return;
		// Continue native traversal at the inline location of the portaled skills.
		const doc = source.ownerDocument;
		const win = doc.defaultView;
		if (!win) return;
		afterHostTab(event.nativeEvent, win, () => {
			if (doc.activeElement !== source || !position.isConnected) return;
			position.focus({ preventScroll: true });
			win.requestAnimationFrame(() => {
				if (doc.activeElement === position && doc.hasFocus() && source.isConnected && source.ownerDocument === doc) {
					source.focus({ preventScroll: true });
				}
			});
		});
	}

	const popupTabIndex = focusWithinPopup || field?.contains(field.ownerDocument.activeElement) ? undefined : -1;
	const showIssues = manage && issues.length > 0;
	const direction = visible && field?.ownerDocument.defaultView?.getComputedStyle(field).direction === 'rtl' ? 'rtl' : 'ltr';
	return <div ref={setField} className="scribe-composer-skill-field" onBlur={(event) => {
		if (event.target === continuingFrom.current) return;
		if (!event.currentTarget.contains(event.relatedTarget) && !context.contains(event.relatedTarget)
			&& !wikilink.contains(event.relatedTarget) && !commands.contains(event.relatedTarget)
			&& !popup?.contains(event.relatedTarget) && !context.keepOnBlur() && !commands.keepOnBlur()) close(false);
	}} onKeyDown={(event) => {
		if (wikilink.onKeyDown(event) || context.onKeyDown(event)) return;
		context.prepareTab(event);
		commands.prepareTab(event);
		prepareSkillTab(event);
		if (event.defaultPrevented || (!visible && !commands.id) || isImeComposing(event.nativeEvent) || event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		if (commands.id) {
			inputRef.current?.focus({ preventScroll: true });
			commands.dismiss();
		} else close(true);
	}}>
		{chipped && <div ref={layer} className="scribe-skill-mention-layer" aria-hidden="true">
			{target && <><span className="scribe-mention-text">{target.label}</span>{prefix.slice(target.label.length)}</>}
			{parts.map((part, index) => typeof part === 'string' ? part
				: <span key={index} className="scribe-mention-text">{part.text}</span>)}{'\u200b'}
		</div>}
		<Textarea {...input} ref={inputRef} value={prefix + draft.instruction} readOnly={readOnly} spellCheck={false}
			aria-autocomplete="list" aria-controls={wikilink.optionsId ?? context.optionsId ?? commands.id ?? (visible ? id : undefined)}
			aria-activedescendant={wikilink.activeId ?? context.activeId ?? commands.activeId ?? (visible && chosen ? `${id}-${active}` : undefined)}
			onScroll={(event) => { if (layer.current) layer.current.scrollTop = event.currentTarget.scrollTop; }}
			onFocus={(event) => {
				trackCaret(event.currentTarget);
				input.onFocus?.(event);
			}}
			onChange={(event) => {
				pendingCaret.current = null;
				const field = event.currentTarget;
				slashLauncher?.close();
				const edit = composerBodyEdit(field.value, field.selectionStart, prefix);
				if (edit.removedTarget) onRemoveTarget?.();
				onDraftChange(editSkillText(draft, edit.instruction, edit.caret));
				setCaret(field.selectionStart === field.selectionEnd ? edit.caret : null);
				setActive(-1);
			}}
			onSelect={(event) => trackCaret(event.currentTarget)}
			onKeyDown={(event) => {
				if (isImeComposing(event.nativeEvent)) return;
				const { selectionStart, selectionEnd } = event.currentTarget;
				if (!readOnly && prefix && event.key === 'Backspace' && selectionStart === selectionEnd && selectionStart <= prefix.length) {
					event.preventDefault();
					onRemoveTarget?.();
					setCaret(0);
					restoreCaret(draft.instruction, 0);
					return;
				}
				if (chipped && !readOnly && event.key === 'Backspace' && selectionStart === selectionEnd
					&& !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
					const deletion = deleteSkillAtCaret(draft, bodyOffset(selectionStart));
					if (deletion) {
						event.preventDefault();
						completeText(deletion.instruction, deletion.cursor);
						return;
					}
				}
				if (wikilink.onKeyDown(event) || context.onKeyDown(event) || commands.onKeyDown(event)) return;
				if (visible && !manage && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
					if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
					if (matches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
						event.preventDefault();
						setActive(event.key === 'ArrowDown' ? (active + 1) % matches.length : (active < 1 ? matches.length : active) - 1);
						return;
					}
					if ((event.key === 'Tab' || event.key === 'Enter') && (chosen || (query && matches.length === 1))) {
						event.preventDefault();
						const row = chosen ?? matches[0];
						if (row && !event.repeat) choose(row);
						return;
					}
				}
				onKeyDown?.(event);
			}} />
		{wikilink.menu}
		{context.menu}
		{commands.menu}
		{visible && field && <>
			{popup && <span className="scribe-skill-tab-position" ref={startTabPosition}
				tabIndex={manage || error || matches.length > 0 ? 0 : -1} aria-hidden="true" onFocus={event => {
					if (event.relatedTarget === inputRef.current) tabStops()[0]?.focus();
				}} />}
			<Popover raised anchor={field} ref={bindPopup} open role="group"
				className={showIssues ? 'scribe-skill-suggestions has-scan-notices' : 'scribe-skill-suggestions'}
				aria-labelledby={`${id}-title`} dir={direction} side="top" align="center" sideOffset={4}
				manageFocus={false} collisionAvoidance={{ side: 'none', align: 'shift' }}
				onFocus={() => setFocusWithinPopup(true)}
				onBlur={event => {
					if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithinPopup(false);
				}}
				onAnchorHidden={() => close(false)} passEscape={event => event.repeat}
				onOpenChange={(next, detail) => {
					if (!next && (detail.reason === 'imperative-action'
						|| (detail.reason === 'escape-key' && !isImeComposing(detail.event)))) close(true);
					else detail.cancel();
				}}>
				<SkillMenuLabel id={`${id}-title`} aria-label={text.title} />
				{manage && <div className="scribe-skill-menu-header">
					<Input ref={filter} tabIndex={popupTabIndex} aria-label={text.search} placeholder={text.search} value={search} onChange={(e) => setSearch(e.currentTarget.value)} />
					<IconButton icon="x" tabIndex={popupTabIndex} variant="ghost" title={text.close} aria-label={text.close} onClick={() => close(true)} />
				</div>}
				{error && <p role="alert">{error} <Button tabIndex={popupTabIndex} onClick={() => setRefresh((n) => n + 1)}>{text.retry}</Button></p>}
				{showIssues && <details className="scribe-skill-scan-notices">
					<DisclosureSummary tabIndex={popupTabIndex}>{text.issues} ({issues.length})</DisclosureSummary>
					<ul>{issues.map((issue) => <ListItem key={issue.path}><strong>{issue.path}</strong><div>{skillDiagnostic(issue.reason)}</div></ListItem>)}</ul>
				</details>}
				{!error && !items && <p role="status">{text.loading}</p>}
				{!error && items && !matches.length && <EmptyState role="status">{text.empty}</EmptyState>}
				<SuggestionList ref={results} id={id} group={manage} labelId={`${id}-choose`} aria-label={text.choose}>
					{matches.map((item, index) => <SkillMenuRow key={item.id} item={item} text={text} id={`${id}-${index}`}
						selected={index === active} toggle={manage} choosing={changing} tabIndex={popupTabIndex} onChoose={choose} onToggle={(row) => void toggle(row)} />)}
				</SuggestionList>
			</Popover>
			{popup && <span className="scribe-skill-tab-position" ref={endTabPosition} tabIndex={0} aria-hidden="true"
				onFocus={event => {
					if (continuingFrom.current === event.currentTarget
						|| popup.contains(event.relatedTarget) || event.relatedTarget === inputRef.current) return;
					(tabStops().at(-1) ?? inputRef.current)?.focus();
				}} />}
		</>}
	</div>;
}
