import { skillSourceLabel } from '../skills/skillLabels';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { ListItem } from '../../ui/ListItem';
import { SuggestionList, SuggestionPopover, SuggestionSearch } from '../../ui/Suggestions';
import { Textarea } from '../../ui/Textarea';
import { useHostDocument } from '../../ui/host/PortalProvider';
import { setTooltip } from '../../ui/host/tooltip';
import type { SkillInfo, TaskTarget } from '../../types';
import { isImeComposing } from '../composerKeyboard';
import { updateOverflowTitle } from '../overflowTitle';
import { slashCommandIcons, slashCommandSubmenus } from '../slashCommandMeta';
import { slashCommandText } from '../slashCommandText';
import type { SlashCommandText } from '../slashCommandText';
import {
	completeSlashCommand, getSlashCommand, parseSlashCommand, readSlashDraft, slashCommandAllowed, slashCommandArguments,
	slashCommandMatches, slashCommandQuery, slashGoalActions, slashSearchMatch, slashTargetCommand, slashTargetMatches,
} from '../slashCommands';
import type { SlashCommand, SlashCommandName, SlashCommandSurface, SlashSubcommand, SlashTargetChoice } from '../slashCommands';
import { presetLabel } from '../slashPresets';
import type { Preset } from '../slashPresets';
import type { SlashUi } from '../slashUi';
import { uiText } from '../uiText';
import { useComposerPopoverPosition } from './useComposerPopoverPosition';
import { useSlashReadingTheme } from './useSlashReadingTheme';

export interface SlashSuggestionOptions {
	surface: SlashCommandSurface;
	run: (command: SlashCommand, ui: SlashUi, preserveDraft: boolean) => void;
	unavailable: (command: SlashCommand) => string | undefined;
	/** 当前聊天用不上的命令不进候选列表。 */
	hiddenCommands?: readonly SlashCommandName[];
	focusInput?: () => void;
	getPresets?: () => readonly (Preset | undefined)[];
	getSubcommands?: () => readonly SlashSubcommand[];
	getTargets?: () => readonly SlashTargetChoice[];
	selectTarget?: (target: TaskTarget, tokenEnd: number) => void;
	goalActions?: boolean;
}

export interface SlashLauncher {
	id: string;
	open: boolean;
	close: () => void;
	/** 子界面返回时重新展开命令菜单。 */
	reopen?: () => void;
}

interface Choice {
	label: string;
	description?: string;
	reason?: string;
	icon?: string;
	submenu?: boolean;
	command?: SlashCommand;
	complete?: () => { instruction: string; caret: number };
	apply?: () => void;
}

interface PanelBase {
	title: string;
	resolve: (value: unknown) => void;
	backValue: unknown;
	closeValue: unknown;
	/** 从命令菜单按钮打开：返回时重新展开命令菜单，而不是只剩输入框。 */
	fromLauncher?: boolean;
}

type Panel =
	| PanelBase & { kind: 'choose'; items: (query: string) => readonly unknown[]; label: (item: unknown) => string; search: boolean }
	| PanelBase & { kind: 'prompt'; initial: string; multiline: boolean }
	| PanelBase & { kind: 'confirm'; message: string; confirmText?: string }
	| PanelBase & { kind: 'info'; lines: readonly string[] }
	| PanelBase & { kind: 'panel'; draw: (host: HTMLElement) => (() => void) | void; appearance?: 'reading' }
	| PanelBase & { kind: 'custom'; draw: (host: HTMLElement, done: (value: unknown) => void) => (() => void) | void };

export function afterHostTab(event: KeyboardEvent, win: Window, resume: () => void) {
	const afterHost = (key: KeyboardEvent) => {
		if (key === event && !key.defaultPrevented) resume();
	};
	// The host may still cancel this key or move focus in its Window handlers.
	win.addEventListener('keydown', afterHost, { once: true });
	win.setTimeout(() => win.removeEventListener('keydown', afterHost), 0);
}

const panelTabStops = 'a[href], button, input, textarea, select, summary, [tabindex]';

function asDomNode(target: EventTarget | null): Node | null {
	return target && 'nodeType' in target ? target as Node : null;
}

function useSlashPanelTabOrder(popup: HTMLElement | null, open: boolean, tabPosition: RefObject<HTMLSpanElement | null>) {
	const paused = useRef(new Map<HTMLElement, string | null>());
	const hostDocument = useHostDocument();
	const controls = useCallback(() => Array.from(popup?.querySelectorAll<HTMLElement>(panelTabStops) ?? [])
		.filter(control => (control.tabIndex >= 0 || paused.current.has(control)) && !control.matches(':disabled')
			&& !control.closest('[inert]') && control.getClientRects().length
			&& control.ownerDocument.defaultView?.getComputedStyle(control).visibility === 'visible'), [popup]);

	useLayoutEffect(() => {
		const doc = hostDocument;
		const win = doc?.defaultView;
		if (!open || !popup || !doc || !win || popup.ownerDocument !== doc) return;
		let removedResult: { row: HTMLElement; group: HTMLElement } | undefined;
		const saved = paused.current;
		const restore = (control: HTMLElement, value: string | null) => {
			if (control.tabIndex !== -1) return;
			if (value === null) control.removeAttribute('tabindex');
			else control.setAttribute('tabindex', value);
		};
		const restoreSaved = (inside: boolean) => {
			for (const [control, value] of saved) {
				if (!inside && popup.contains(control)) continue;
				restore(control, value);
				saved.delete(control);
			}
		};
		const pause = () => {
			restoreSaved(false);
			// Keep an open panel out of the trailing body tab order while its editor is elsewhere.
			popup.querySelectorAll<HTMLElement>(panelTabStops).forEach(control => {
				if (control.tabIndex < 0) return;
				saved.set(control, control.getAttribute('tabindex'));
				control.tabIndex = -1;
			});
			observer.observe(popup, { childList: true, subtree: true });
		};
		const sync = () => {
			if (popup.contains(doc.activeElement)) {
				observer.disconnect();
				restoreSaved(true);
			} else pause();
		};
		const observer = new win.MutationObserver(sync);
		const focus = () => {
			removedResult = undefined;
			sync();
		};
		const leave = (event: FocusEvent) => {
			const target = asDomNode(event.target);
			if (target?.nodeType !== 1 || !popup.contains(target) || popup.contains(asDomNode(event.relatedTarget))) return;
			if (!event.relatedTarget) {
				const row = target as HTMLElement;
				const group = row.closest<HTMLElement>('.scribe-skill-command-list');
				if (group) removedResult = { row, group };
			}
			// Record the controls before the portal also removes them from sequential focus.
			pause();
		};
		const resume = (event: KeyboardEvent) => {
			const previous = removedResult;
			if (!previous || previous.row.isConnected || !popup.contains(previous.group) || doc.activeElement !== doc.body
				|| event.target !== doc.body || event.key !== 'Tab' || event.metaKey || event.ctrlKey || isImeComposing(event)) return;
			afterHostTab(event, win, () => {
				if (doc.activeElement !== doc.body || removedResult !== previous || !popup.contains(previous.group)) return;
				const candidates = controls();
				const target = event.shiftKey ? candidates.filter(control => !previous.group.contains(control)).at(-1)
					: candidates.find(control => previous.group.contains(control));
				if (target) {
					event.preventDefault();
					target.focus({ preventScroll: true });
					return;
				}
				const position = tabPosition.current;
				if (position?.ownerDocument !== doc) return;
				// Keep the marker silent while native Tab selects the next control outside the panel.
				const skipMarker = (next: FocusEvent) => {
					if (next.target === position) next.stopImmediatePropagation();
				};
				win.addEventListener('focusin', skipMarker, true);
				try { position.focus({ preventScroll: true }); }
				finally { win.removeEventListener('focusin', skipMarker, true); }
				win.requestAnimationFrame(() => {
					if (doc.activeElement === position && doc.hasFocus()) position.blur();
				});
			});
		};
		doc.addEventListener('focusin', focus, true);
		doc.addEventListener('focusout', leave, true);
		doc.addEventListener('keydown', resume);
		sync();
		return () => {
			observer.disconnect();
			doc.removeEventListener('focusin', focus, true);
			doc.removeEventListener('focusout', leave, true);
			doc.removeEventListener('keydown', resume);
			restoreSaved(true);
		};
	}, [open, popup, controls, hostDocument, tabPosition]);
	return controls;
}

function argumentKey(command: SlashCommand, prefix: string) {
	return `args:${command.name}:${prefix}:${command.args}`;
}

function suggestions(instruction: string, caret: number, options: SlashSuggestionOptions, text: SlashCommandText,
	skills: readonly SkillInfo[], onChooseSkill: (item: SkillInfo, tokenEnd: number) => void) {
	const namedTargets = (options.surface === 'main' || options.surface === 'dialog') && caret > 1 && instruction.startsWith('/')
		? slashTargetMatches(instruction, caret, options.getTargets?.() ?? []) : [];
	const targets = namedTargets.map(({ choice: { target, description, reason }, tokenEnd, exact }): Choice & { rank: number } => {
		const name = slashTargetCommand(target);
		const unavailable = options.unavailable({ name, args: '', argsStart: tokenEnd }) ?? reason;
		return {
			label: target.label, rank: exact ? 3 : 1, icon: slashCommandIcons[name],
			description: [text.commandLabel(name), description].filter(Boolean).join(' · '), reason: unavailable,
			apply: () => options.selectTarget?.(target, tokenEnd),
		};
	});
	const query = slashCommandQuery(instruction, caret);
	if (query) {
		const { prefix, tokenEnd } = query;
		const args = slashCommandArguments(instruction, tokenEnd);
		const exactCommand = getSlashCommand(prefix);
		const choices: (Choice & { rank: number })[] = slashCommandMatches(prefix, options.surface)
			.filter(({ name }) => !options.hiddenCommands?.includes(name))
			.map(({ name, token }) => {
			const command = { name, ...args };
			const label = text.commandLabel(name);
			return {
				label,
				rank: name === exactCommand ? 4 : 2,
				description: text.describe(name),
				icon: slashCommandIcons[name],
				submenu: Boolean(slashCommandSubmenus[name]),
				reason: options.unavailable(command),
				command,
				complete: () => completeSlashCommand(instruction, tokenEnd, /\s/u.test(label) ? token : label || token),
			};
		});
		if (prefix && slashCommandAllowed('skills', options.surface)) {
			const reason = options.unavailable({ name: 'skills', args: '', argsStart: tokenEnd });
			for (const item of skills) {
				if (!item.enabled || !item.manual) continue;
				const match = slashSearchMatch(prefix, item.name, item.displayName);
				if (!match) continue;
				choices.push({
					label: item.displayName || item.name, rank: match === 2 ? 3 : 1,
					description: `${text.commandLabel('skills')} · ${skillSourceLabel(item)}`,
					icon: slashCommandIcons.skills, reason, apply: () => onChooseSkill(item, tokenEnd),
				});
			}
		}
		if (prefix && !args.args && (options.surface === 'main' || options.surface === 'dialog')) {
			const add = (command: SlashCommand, label: string, keywords: readonly string[] = [], complete?: Choice['complete']) => {
				const match = slashSearchMatch(prefix, label, ...keywords);
				if (!match) return;
				choices.push({ label, rank: match === 2 ? 3 : 1, icon: slashCommandIcons[command.name],
					description: text.commandLabel(command.name), reason: options.unavailable(command), command, complete });
			};
			const presets = options.getPresets?.();
			if (presets?.includes(undefined)) add({ name: 'presets', ...args, subcommand: 'new' }, text.newPreset, ['new-preset']);
			presets?.forEach((preset, presetIndex) => {
				if (!preset || (readSlashDraft(preset.content) && !parseSlashCommand(preset.content))) return;
				const label = presetLabel(preset);
				add({ name: 'presets', ...args, presetIndex }, label, [label.replace(/^\//u, '')]);
			});
			for (const value of options.goalActions ? slashGoalActions : []) {
				add({ name: 'goal', ...args, args: value }, text.goalActionLabel(value), [value],
					() => completeSlashCommand(instruction, tokenEnd, `${text.commandLabel('goal')} ${value}`));
			}
			for (const { name, subcommand, label, keywords } of options.getSubcommands?.() ?? []) {
				add({ name, ...args, subcommand }, label, keywords);
			}
		}
		choices.push(...targets);
		choices.sort((left, right) => right.rank - left.rank);
		return { key: `name:${prefix}`, choices };
	}

	const command = parseSlashCommand(instruction);
	if (!command && targets.length) return { key: `target:${instruction.slice(0, caret)}`, choices: targets.sort((a, b) => b.rank - a.rank) };
	if (!command || !slashCommandAllowed(command.name, options.surface) || caret < command.argsStart
		|| /\s/u.test(instruction.slice(command.argsStart))) return;
	const queryArg = instruction.slice(command.argsStart, caret).toLowerCase();
	const available = command.name === 'goal' ? slashGoalActions : [];
	const matching: { value: string; description?: string }[] = available.filter((value) => value.startsWith(queryArg))
		.map((value) => ({ value, description: undefined }));
	const exact = matching.findIndex(({ value }) => value.toLowerCase() === queryArg);
	if (exact > 0) matching.unshift(...matching.splice(exact, 1));
	const choices: Choice[] = matching.map(({ value, description }) => ({
		label: value,
		description,
		complete: () => {
			const next = instruction.slice(0, command.argsStart) + value;
			return { instruction: next, caret: next.length };
		},
	}));
	return { key: argumentKey(command, queryArg), choices };
}

function SlashPanelView({ panel, anchor, focusPanel, labelId, settle, text }: {
	panel: Panel;
	anchor: HTMLElement;
	focusPanel: () => void;
	labelId: string;
	settle: (panel: Panel, value: unknown, close: boolean) => void;
	text: SlashCommandText;
}) {
	const labels = uiText();
	const [value, setValue] = useState(panel.kind === 'prompt' ? panel.initial : '');
	const [filter, setFilter] = useState('');
	const [active, setActive] = useState(0);
	const field = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
	const filterField = useRef<HTMLInputElement>(null);
	const panelList = useRef<HTMLDivElement>(null);
	const host = useRef<HTMLDivElement>(null);
	const optionsId = useId();
	const reading = panel.kind === 'panel' && panel.appearance === 'reading';
	const readingTheme = useSlashReadingTheme(reading ? anchor : null);
	const back = () => settle(panel, panel.backValue, false);
	const close = () => settle(panel, panel.closeValue, true);
	const rows = panel.kind === 'choose' ? panel.items(filter) : [];
	const selected = Math.min(active, Math.max(rows.length - 1, 0));
	const activeId = panel.kind === 'choose' && panel.search && rows.length ? `${optionsId}-${selected}` : undefined;

	useEffect(() => {
		setValue(panel.kind === 'prompt' ? panel.initial : '');
		setFilter('');
		setActive(0);
		if (panel.kind === 'prompt') {
			field.current?.focus();
			field.current?.select();
		} else if (panel.kind === 'choose' && panel.search) {
			filterField.current?.focus();
		} else {
			focusPanel();
		}
	}, [panel, focusPanel]);

	useEffect(() => {
		panelList.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}, [activeId, filter, panel]);

	/** 带搜索的选择面板与引用菜单共用建议原语：方向键循环、回车确认，候选行不进 Tab 序。 */
	function searchKeys(event: ReactKeyboardEvent<HTMLInputElement>) {
		if (isImeComposing(event.nativeEvent)) return;
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (!rows.length) return;
			const step = event.key === 'ArrowDown' ? 1 : -1;
			setActive((selected + step + rows.length) % rows.length);
		} else if (event.key === 'Enter') {
			event.preventDefault();
			if (!event.repeat && rows.length) settle(panel, rows[selected], false);
		}
	}

	useEffect(() => {
		if (!host.current) return;
		if (panel.kind === 'custom') return panel.draw(host.current, (next) => settle(panel, next, false));
		if (panel.kind === 'panel') return panel.draw(host.current);
	}, [panel, settle]);

	function accept() {
		settle(panel, panel.kind === 'prompt' && !panel.multiline ? value.trim() : value.trimEnd(), false);
	}

	return <div className="scribe-slash-panel">
		<span id={labelId} hidden aria-label={panel.title} />
		<div className="scribe-slash-panel-head">
			<IconButton icon="arrow-left" size="sm" variant="ghost" aria-label={text.back} title={text.back} onClick={back} />
			<span className="scribe-slash-panel-title">{panel.title}</span>
			<IconButton icon="x" size="sm" variant="ghost" aria-label={text.close} title={text.close} onClick={close} />
		</div>
		{panel.kind === 'choose' && <>
			{panel.search && <SuggestionSearch ref={filterField} className="scribe-slash-panel-field" type="search" value={filter}
				optionsId={optionsId} activeId={activeId} aria-label={panel.title} placeholder={panel.title}
				onChange={(event) => { setFilter(event.currentTarget.value); setActive(0); }} onKeyDown={searchKeys} />}
			{panel.search ? <SuggestionList ref={panelList} className="scribe-slash-panel-list" id={optionsId}
				labelId={`${optionsId}-label`} aria-label={panel.title}>
				{rows.map((item, index) => <ListItem as="div" role="presentation" key={index}>
					<Button variant="ghost" className="scribe-slash-row" role="option" id={`${optionsId}-${index}`} tabIndex={-1}
						aria-selected={index === selected} onMouseDown={(event) => event.preventDefault()} onClick={() => settle(panel, item, false)}>
						<span className="scribe-slash-name">{panel.label(item)}</span>
					</Button>
				</ListItem>)}
			</SuggestionList> : <div className="scribe-slash-panel-list">
				{rows.map((item, index) => <ListItem as="div" role="presentation" key={index}>
					<Button variant="ghost" className="scribe-slash-row" onClick={() => settle(panel, item, false)}>
						<span className="scribe-slash-name">{panel.label(item)}</span>
					</Button>
				</ListItem>)}
			</div>}
		</>}
		{panel.kind === 'prompt' && <>
			{panel.multiline
				? <Textarea ref={(node) => { field.current = node; }} className="scribe-slash-panel-field" rows={5}
					aria-label={panel.title} value={value} onChange={(event) => setValue(event.currentTarget.value)}
					onKeyDown={(event) => {
						if (event.key !== 'Enter' || isImeComposing(event.nativeEvent) || (!event.metaKey && !event.ctrlKey)) return;
						event.preventDefault();
						accept();
					}} />
				: <Input ref={(node) => { field.current = node; }} className="scribe-slash-panel-field" type="text"
					aria-label={panel.title} value={value} onChange={(event) => setValue(event.currentTarget.value)}
					onKeyDown={(event) => {
						if (event.key !== 'Enter' || isImeComposing(event.nativeEvent)) return;
						event.preventDefault();
						accept();
					}} />}
			<div className="scribe-slash-panel-actions">
				<Button onClick={back}>{labels.cancel}</Button>
				<Button variant="primary" onClick={accept}>{labels.save}</Button>
			</div>
		</>}
		{panel.kind === 'confirm' && <>
			<p className="scribe-slash-panel-message">{panel.message}</p>
			<div className="scribe-slash-panel-actions">
				<Button onClick={back}>{labels.cancel}</Button>
				<Button variant="primary" onClick={() => settle(panel, true, false)}>{panel.confirmText ?? labels.save}</Button>
			</div>
		</>}
		{panel.kind === 'info' && <div className="scribe-slash-panel-info">
			{panel.lines.map((line, index) => <p key={index}>{line}</p>)}
		</div>}
		{(panel.kind === 'custom' || panel.kind === 'panel') && <div ref={host} style={reading ? readingTheme : undefined}
			className={reading ? 'scribe-slash-panel-custom scribe-slash-reading' : 'scribe-slash-panel-custom'} />}
	</div>;
}

export function useSlashSuggestions({
	anchor, inputRef, instruction, caret, options, launcher, skills, onChooseSkill, onComplete,
}: {
	anchor: HTMLDivElement | null;
	inputRef: RefObject<HTMLTextAreaElement | null>;
	instruction: string;
	caret: number | null;
	options?: SlashSuggestionOptions;
	launcher?: SlashLauncher;
	skills: readonly SkillInfo[];
	onChooseSkill: (item: SkillInfo, tokenEnd: number) => void;
	onComplete: (instruction: string, caret: number) => void;
}) {
	const text = slashCommandText();
	const generatedId = useId();
	const id = launcher?.id ?? generatedId;
	const list = useRef<HTMLDivElement>(null);
	const [popup, setPopup] = useState<HTMLDivElement | null>(null);
	const setList = useCallback((element: HTMLDivElement | null) => {
		list.current = element;
		setPopup(element);
	}, []);
	const focusPanel = useCallback(() => list.current?.focus({ preventScroll: true }), []);
	const tabPosition = useRef<HTMLSpanElement>(null);
	const mounted = useRef(false);
	const focusInputRef = useRef(options?.focusInput);
	if (options?.focusInput) focusInputRef.current = options.focusInput;
	const launcherRef = useRef(launcher);
	launcherRef.current = launcher;
	const launcherOrigin = useRef(false);
	const instructionRef = useRef(instruction);
	instructionRef.current = instruction;
	const manual = launcher?.open === true;
	const queryCaret = manual ? 1 : caret;
	const current = options && queryCaret !== null
		? suggestions(manual ? '/' : instruction, queryCaret, options, text, skills, onChooseSkill) : undefined;
	const key = manual ? 'launcher' : current?.key;
	const [selection, setSelection] = useState<{ key: string | undefined; index: number; dismissed: boolean }>({
		key, index: -1, dismissed: false,
	});
	const [closedInput, setClosedInput] = useState<string | null>(null);
	const [panel, setPanel] = useState<Panel | null>(null);
	const panelRef = useRef<Panel | null>(null);
	const tabStops = useSlashPanelTabOrder(popup, panel !== null, tabPosition);
	if (selection.key !== key) setSelection({ key, index: -1, dismissed: false });
	useEffect(() => setClosedInput(null), [instruction]);

	const settlePanel = useCallback((currentPanel: Panel, value: unknown, close: boolean, focus = true) => {
		if (panelRef.current !== currentPanel) return;
		panelRef.current = null;
		setPanel(null);
		launcherOrigin.current = false;
		if (close) {
			setClosedInput(instructionRef.current);
			launcherRef.current?.close();
		} else if (currentPanel.fromLauncher) launcherRef.current?.reopen?.();
		if (focus) focusInputRef.current?.();
		currentPanel.resolve(value);
	}, []);

	useLayoutEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			const currentPanel = panelRef.current;
			panelRef.current = null;
			if (currentPanel) currentPanel.resolve(currentPanel.backValue);
		};
	}, []);

	function pushPanel(next: Panel) {
		const owner = anchor?.ownerDocument.defaultView;
		const visibility = anchor && owner?.getComputedStyle(anchor).visibility;
		if (!mounted.current || !anchor?.isConnected || !anchor.getClientRects().length || visibility === 'hidden' || visibility === 'collapse') {
			next.resolve(next.backValue);
			return;
		}
		const previous = panelRef.current;
		if (previous) settlePanel(previous, previous.backValue, false);
		const pushed = { ...next, fromLauncher: launcherOrigin.current };
		panelRef.current = pushed;
		setPanel(pushed);
	}

	const ui: SlashUi = {
		choose: <T,>(title: string, items: readonly T[] | ((query: string) => readonly T[]), label: (item: T) => string,
			search = typeof items === 'function') => new Promise<T | undefined>((resolve) => {
			pushPanel({
				kind: 'choose', title, label: (item) => label(item as T), search,
				items: typeof items === 'function' ? items : (filter) => items.filter((item) =>
					!filter || label(item).toLowerCase().includes(filter.toLowerCase())),
				backValue: undefined, closeValue: undefined, resolve: (value) => resolve(value as T | undefined),
			});
		}),
		prompt: (title, initial = '', multiline = false) => new Promise<string | undefined>((resolve) => {
			pushPanel({
				kind: 'prompt', title, initial, multiline, backValue: undefined, closeValue: undefined,
				resolve: (value) => resolve(value as string | undefined),
			});
		}),
		confirm: (title, message, confirmText) => new Promise<boolean>((resolve) => {
			pushPanel({
				kind: 'confirm', title, message, confirmText, backValue: false, closeValue: false,
				resolve: (value) => resolve(Boolean(value)),
			});
		}),
		show: (title, lines) => new Promise<boolean>((resolve) => {
			pushPanel({
				kind: 'info', title, lines, backValue: false, closeValue: true,
				resolve: (value) => resolve(Boolean(value)),
			});
		}),
		panel: (title, draw, appearance) => new Promise<boolean>((resolve) => {
			pushPanel({
				kind: 'panel', title, draw, appearance, backValue: false, closeValue: true,
				resolve: (value) => resolve(Boolean(value)),
			});
		}),
		custom: <T,>(title: string, draw: (host: HTMLElement, done: (value: T | undefined) => void) => (() => void) | void) =>
			new Promise<T | undefined>((resolve) => {
				pushPanel({
					kind: 'custom', title, draw: (host, done) => draw(host, done),
					backValue: undefined, closeValue: undefined, resolve: (value) => resolve(value as T | undefined),
				});
			}),
	};

	const visible = Boolean(panel)
		|| Boolean(current?.choices.length && (manual || (selection.key !== key || !selection.dismissed) && closedInput !== instruction));
	const choices = panel || !visible ? [] : current?.choices ?? [];
	const enabled = choices.flatMap(({ reason }, index) => reason ? [] : [index]);
	const index = selection.key === key && enabled.includes(selection.index) ? selection.index : enabled[0] ?? 0;
	const selected = choices[index];
	const activeId = visible && selected && !panel ? `${id}-${index}` : undefined;
	useEffect(() => {
		if (panel) return;
		list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}, [activeId, key, panel, popup]);
	const placement = useComposerPopoverPosition(anchor, visible);

	function dismiss(anchorHidden = false) {
		const currentPanel = panelRef.current;
		if (currentPanel) settlePanel(currentPanel, anchorHidden ? currentPanel.backValue : currentPanel.closeValue, true, !anchorHidden);
		launcher?.close();
		setSelection({ key, index: -1, dismissed: true });
		setClosedInput(instruction);
	}

	function choose(choice: Choice, complete: boolean) {
		if (choice.reason) return;
		if (choice.apply) {
			choice.apply();
			return;
		}
		if (choice.command && (!complete || choice.command.name === 'skills')) {
			launcherOrigin.current = manual;
			if (manual) dismiss();
			options?.run(choice.command, ui, manual);
			return;
		}
		const next = choice.complete?.();
		if (!next) return;
		if (manual) launcher?.close();
		onComplete(next.instruction, next.caret);
		const completed = !choice.command && parseSlashCommand(next.instruction);
		if (completed) setSelection({ key: argumentKey(completed, completed.args.toLowerCase()), index: -1, dismissed: true });
	}

	function onKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
		if (panel) {
			if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event.nativeEvent)) return false;
			event.preventDefault();
			event.stopPropagation();
			dismiss();
			return true;
		}
		if (!visible || event.defaultPrevented || isImeComposing(event.nativeEvent) || event.shiftKey || event.altKey || event.metaKey) return false;
		const up = event.ctrlKey ? event.key === 'p' : event.key === 'ArrowUp';
		const down = event.ctrlKey ? event.key === 'n' : event.key === 'ArrowDown';
		if (event.ctrlKey && !up && !down) return false;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			dismiss();
		} else if (up || down) {
			event.preventDefault();
			if (enabled.length) {
				const step = down ? 1 : -1;
				const next = enabled[(enabled.indexOf(index) + step + enabled.length) % enabled.length]!;
				setSelection({ key, index: next, dismissed: false });
			}
		} else if (selected && (event.key === 'Tab' || (event.key === 'Enter' && (selected.command || selected.apply)))) {
			if (manual && instruction && event.key === 'Tab') return false;
			if (event.key === 'Tab' && (selected.reason || !selected.complete && !selected.apply)) return false;
			event.preventDefault();
			if (!event.repeat) choose(selected, event.key === 'Tab');
		} else return false;
		return true;
	}

	function prepareTab(event: ReactKeyboardEvent<HTMLElement>) {
		const position = tabPosition.current;
		const doc = popup?.ownerDocument;
		const win = doc?.defaultView;
		if (!position || !popup || !panel || !doc || !win || event.key !== 'Tab' || event.defaultPrevented
			|| event.ctrlKey || event.metaKey || isImeComposing(event.nativeEvent)) return;
		const controls = tabStops();
		const source = event.shiftKey ? (event.target === popup ? popup : controls[0]) : controls.at(-1);
		if (!source || source !== event.target || position.ownerDocument !== doc) return;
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

	const labelId = `${id}-label`;
	const direction = visible && anchor?.ownerDocument.defaultView?.getComputedStyle(anchor).direction === 'rtl' ? 'rtl' : 'ltr';
	return {
		activeId, id: visible ? id : undefined, dismiss, onKeyDown, ui,
		prepareTab,
		/** 子界面只由返回、关闭按钮和 Esc 收起，点击别处不关。 */
		keepOnBlur: () => panelRef.current !== null,
		contains: (target: Node | null) => list.current?.contains(target) ?? false,
		menu: visible && anchor && <>
			{panel && popup && <span className="scribe-slash-tab-position" ref={tabPosition} tabIndex={0} aria-hidden="true"
				onFocus={event => {
					if (popup.contains(event.relatedTarget)) return;
					const controls = tabStops();
					(event.relatedTarget === inputRef.current ? controls[0] : controls.at(-1))?.focus({ preventScroll: true });
				}} />}
			<SuggestionPopover raised ref={setList} anchor={anchor} open preserveOnWindowMigration id={id}
				dialog={Boolean(panel)} labelId={labelId}
				className="scribe-slash-suggestions" dir={direction} side={placement.side} align="center" sideOffset={10}
				collisionPadding={{ top: 2, bottom: 2 }} collisionAvoidance={{ side: 'none', align: 'shift' }}
				style={placement.height === undefined ? undefined : {
					'--scribe-composer-popover-height': `${placement.height}px`,
				} as CSSProperties}
				onAnchorHidden={() => dismiss(true)} passEscape={event => event.repeat}
				onOpenChange={(next, detail) => {
					if (!next && (detail.reason === 'imperative-action'
						|| (detail.reason === 'escape-key' && !isImeComposing(detail.event)))) {
						if (detail.reason === 'escape-key') {
							detail.event.preventDefault();
							detail.event.stopPropagation();
						}
						dismiss();
					} else detail.cancel();
				}}
				onKeyDown={event => {
					if (!panel || event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event.nativeEvent)) return;
					event.preventDefault();
					event.stopPropagation();
					dismiss();
				}}>
				{panel ? <SlashPanelView panel={panel} anchor={anchor} focusPanel={focusPanel} labelId={labelId} settle={settlePanel} text={text} /> : <>
					<span id={labelId} hidden aria-label={panel ? undefined : text.label} />
					{choices.map((choice, row) => {
						const optionId = `${id}-${row}`;
						return <ListItem as="div" role="presentation" className="scribe-slash-option" key={`${choice.command?.name ?? choice.label}:${row}`}>
							<Button variant="ghost" tabIndex={-1} role="option" id={optionId} aria-selected={row === index}
								aria-labelledby={`${optionId}-name${choice.reason || choice.description ? ` ${optionId}-detail` : ''}`}
								aria-disabled={Boolean(choice.reason)}
								onPointerEnter={({ currentTarget }) => updateOverflowTitle(currentTarget, currentTarget.querySelector('small'), setTooltip)}
								onMouseDown={(event) => event.preventDefault()} onClick={() => choose(choice, !choice.command)}>
								{choice.icon && <Icon name={choice.icon} />}
								<span className="scribe-slash-name" id={`${optionId}-name`}>{choice.label}</span>
								{(choice.reason || choice.description) && <small id={`${optionId}-detail`}>{choice.reason || choice.description}</small>}
								{choice.submenu && <Icon name="chevron-right" className="scribe-slash-submenu-icon" />}
							</Button>
						</ListItem>;
					})}
				</>}
			</SuggestionPopover>
		</>,
	};
}
