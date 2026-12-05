import { tr } from '../locales/translate';
import { selectUiText } from '../uiLanguage';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { SIDE_CHAT_ICON } from '../../constants';
import { retainDraftImages } from '../../orchestration/storage/retainedImages';
import { userImageReferences } from '../../orchestration/context/imageAttachments';
import { pdfAttachmentPath } from '../../orchestration/context/pdfAttachments';
import { fileAttachmentPath } from '../../orchestration/context/fileAttachments';
import type { ExecutionMode, SkillInfo, SkillMention, SkillRegistry, TaskTarget } from '../../types';
import { clipboardImages, saveClipboardImage } from '../composerImages';
import { hasDroppableReferences, resolveDroppedReferences } from '../droppedReferences';
import { isImageFile, MAX_IMAGES } from '../../tools/support/imageData';
import { composerShortcut, sideChatCommand } from '../composerKeyboard';
import { parseSlashCommand, readSlashDraft, slashCommandAcceptsArgs, slashCommandAllowed, slashTargetCommand, slashTargetMatches } from '../slashCommands';
import type { SlashCommand, SlashCommandName, SlashCommandSurface, SlashSubcommand, SlashTargetChoice } from '../slashCommands';
import type { SlashUi } from '../slashUi';
import { slashCommandText } from '../slashCommandText';
import type { Preset } from '../slashPresets';
import { uiText } from '../uiText';
import type { ChatModelGroup } from '../useChatModel';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import ChatModelPicker from './ChatModelPicker';
import ExecutionModePicker from './ExecutionModePicker';
import type { ThinkingSelection } from './ThinkingSlider';
import { ContextChips } from './ContextPicker';
import type { ContextPickerProps } from './ContextPicker';
import SkillTextArea, { skillMenuText } from './SkillTextArea';
import SlashSkillPanel from './SlashSkillPanel';
import { composerTargetPrefix, editSkillText, insertSkill, prepareSkillMentions } from './skillMentionText';

export interface SlashCommandUi {
	openSkills: () => Promise<boolean>;
	ui: SlashUi;
}

interface TaskInputProps {
	workspaceUnavailable?: boolean;
	inputRef: RefObject<HTMLTextAreaElement | null>;
	busy: boolean;
	disabled: boolean;
	suspended?: boolean;
	visible?: boolean;
	conversationId: string | null;
	context: Omit<ContextPickerProps, 'disabled'>;
	contextMetric?: ReactNode;
	workspacePicker?: ReactNode;
	executionMode?: {
		value: ExecutionMode;
		queuePending: boolean;
		onChange: (mode: ExecutionMode, trigger: HTMLButtonElement) => void;
	};
	composerMode?: { kind: 'plan' | 'goal'; onClose: () => void };
	vaultOnly?: boolean;
	placeholder?: string;
	modelGroups: ChatModelGroup[];
	modelValue: string;
	modelSaving?: boolean;
	modelSelecting?: boolean;
	documentAnalysisSupported?: boolean;
	pdfAnalysisModelLabel?: string;
	fileAnalysisModelLabel?: string;
	/** 主模型不支持图片时，本地图像附件改走文件解析。 */
	imageAnalysisFallback?: boolean;
	thinking: ThinkingSelection;
	error: string;
	instruction: string;
	skillMentions: SkillMention[];
	skills: SkillRegistry;
	dialog?: boolean;
	skillScope?: string[];
	target?: TaskTarget;
	onRemoveTarget?: () => void;
	onChange: (instruction: string, skillMentions: SkillMention[], scope?: string[]) => void;
	onModelChange: (value: string) => Promise<boolean>;
	onThinkingChange: (level: string) => void;
	onSubmit: (instruction: string, mentions: SkillMention[], scope: string[]) => void | Promise<void>;
	onStop: () => void;
	queueDuringRun?: boolean;
	onContinueQueue?: () => void;
	queueContinuingDisabled?: boolean;
	onClose?: () => void;
	onResume?: () => void;
	slashCommands?: {
		surface: SlashCommandSurface;
		goalActions?: boolean;
		hiddenCommands?: readonly SlashCommandName[];
		getPresets?: () => readonly (Preset | undefined)[];
		getSubcommands?: () => readonly SlashSubcommand[];
		getTargets?: () => readonly SlashTargetChoice[];
		subscribeTargets?: (listener: () => void) => (() => void) | undefined;
		selectTarget?: (target: TaskTarget) => void;
		unavailable?: (name: SlashCommandName, args: string) => string | undefined;
		run: (command: SlashCommand, ui: SlashCommandUi) => Promise<boolean | void> | boolean | void;
	};
}

export default function TaskInput({
	inputRef, busy, disabled, workspaceUnavailable = false, suspended = false, visible = true, conversationId, context, contextMetric, executionMode, workspacePicker, composerMode, vaultOnly, placeholder,
	modelGroups, modelValue, modelSaving = false, modelSelecting = false, documentAnalysisSupported = false, pdfAnalysisModelLabel, fileAnalysisModelLabel,
	imageAnalysisFallback = false,
	thinking, error, instruction, skills, skillScope, skillMentions, dialog,
	target, onRemoveTarget, onChange, onModelChange, onThinkingChange, onSubmit, onStop, queueDuringRun = false,
	onContinueQueue, queueContinuingDisabled, onClose, onResume, slashCommands,
}: TaskInputProps) {
	const text = uiText();
	const slashText = slashCommandText();
	const modeKind = composerMode?.kind;
	const inputPlaceholder = placeholder ?? (modeKind === 'goal' ? tr('describe-the-goal-and-what-counts-as-done')
		: modeKind === 'plan' ? tr('describe-the-task-to-plan') : text.taskPlaceholder);
	const provider = modelGroups.find(({ models }) => models.some(({ value }) => value === modelValue))?.label;
	const vision = modelGroups.flatMap(({ models }) => models).find(({ value }) => value === modelValue)?.vision;
	const disclosure = provider
		? text.chatSubmitDisclosure.replace('{provider}', () => provider)
		: text.chatModelMissing;
	const locked = busy || disabled || suspended;
		const [checking, setChecking] = useState(false);
		const [pasting, setPasting] = useState(false);
		const [dragging, setDragging] = useState(false);
		const [commandRunning, setCommandRunning] = useState(false);
		const [slashMenuOpen, setSlashMenuOpen] = useState(false);
		const [referenceMenuOpen, setReferenceMenuOpen] = useState(false);
		const referenceMenuId = useId();
		const slashMenuId = useId();
		const [skillError, setSkillError] = useState('');
		const pending = useRef(false);
		const runningCommand = useRef(false);
		const draftRevision = useRef(0);
		const mounted = useRef(false);
		const pastePending = useRef(false);
		const dropPending = useRef(false);
	useLayoutEffect(() => retainDraftImages(context.conversationStore, conversationId, context.refs), [context.conversationStore, conversationId, context.refs]);
	const pasteConversation = useRef(conversationId);
	useLayoutEffect(() => { pasteConversation.current = conversationId; }, [conversationId]);
	useLayoutEffect(() => { draftRevision.current++; }, [conversationId, instruction, skillMentions, skillScope]);
	useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
	const busyWithoutQueue = busy && !queueDuringRun;
	const draftLocked = suspended || checking || disabled || (busyWithoutQueue && !slashCommands);
	const contextLocked = draftLocked || busyWithoutQueue;
		const referencesDisabled = contextLocked || commandRunning;
		const restrictToVault = Boolean(!context.genericWorkspace && (vaultOnly || modeKind === 'goal'));
		useEffect(() => {
			if (referencesDisabled) {
				setReferenceMenuOpen(false);
				setDragging(false);
			}
		}, [referencesDisabled]);
	const slashDraft = slashCommands ? readSlashDraft(instruction) : undefined;
	const subscribeTargets = slashCommands?.subscribeTargets;
	const searchingTargets = Boolean(slashDraft);
	const [, refreshTargets] = useState(0);
	useEffect(() => searchingTargets ? subscribeTargets?.(() => refreshTargets((value) => value + 1)) : undefined,
		[searchingTargets, subscribeTargets]);
	const command = slashDraft && parseSlashCommand(instruction);
	const isSideCommand = command?.name === 'side' || (!slashCommands && queueDuringRun && sideChatCommand(instruction) !== null);
	const isSkillMenu = command?.name === 'skills' || (!slashCommands && instruction.trim() === '/skills');
	const menu = useRef<(() => void) | null>(null);
	const closeMenu = useRef<(() => void) | null>(null);
	const slashUi = useRef<SlashUi | null>(null);
	const modelTrigger = useRef<HTMLButtonElement>(null);
	const permissionsTrigger = useRef<HTMLButtonElement>(null);
	const selectionBeforeQuestion = useRef<{ start: number; end: number; direction: HTMLTextAreaElement['selectionDirection'] }>(undefined);
	useLayoutEffect(() => {
		const field = inputRef.current;
		if (!field) return;
		if (suspended) {
			selectionBeforeQuestion.current ??= { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection };
			closeMenu.current?.();
			setReferenceMenuOpen(false);
			setSlashMenuOpen(false);
		} else if (selectionBeforeQuestion.current) {
			const { start, end, direction } = selectionBeforeQuestion.current;
			selectionBeforeQuestion.current = undefined;
			field.setSelectionRange(start, end, direction);
			if (visible && field.ownerDocument.activeElement === field.ownerDocument.body) field.focus({ preventScroll: true });
		}
	}, [suspended, visible, inputRef]);
	const attachedImages = context.refs.filter(({ kind, lines, path }) => kind !== 'folder' && !lines && isImageFile(path));
	const hasPdf = context.refs.some(pdfAttachmentPath);
	const hasFile = context.refs.some(fileAttachmentPath) || imageAnalysisFallback && attachedImages.length > 0;
	const documentIssue = !hasPdf && !hasFile ? undefined : !documentAnalysisSupported || isSideCommand
		? tr('send-document-attachments-in-a-regular-chat')
		: hasFile && !fileAnalysisModelLabel ? tr('link-a-deepseek-api-key-for-file-parsing-in')
			: hasPdf && !pdfAnalysisModelLabel && !fileAnalysisModelLabel ? tr('select-a-pdf-analysis-model-or-link-a-file') : undefined;
	const missingPrompt = !instruction.trim() && (modeKind === 'goal' || (!attachedImages.length && !hasPdf && !hasFile));
	// 命令自身不可用时（例如空白聊天里的侧聊）发送按钮置灰并说明原因。
	const sideIssue = isSideCommand ? commandUnavailable({ name: 'side', args: '', argsStart: 0 }) : undefined;
	const blocked = disabled || workspaceUnavailable || commandRunning || pasting || Boolean(sideIssue)
		|| (slashDraft ? draftLocked : Boolean(documentIssue && !isSkillMenu)
			|| (!isSideCommand && (contextLocked || (!isSkillMenu && (modelSaving || !modelValue || missingPrompt)))));
	const actionLabel = busy ? text.chatStop : isSkillMenu ? skillMenuText().title : isSideCommand ? text.sideChatOpen : slashDraft ? slashText.run : text.submit;
	const queueHint = busy && queueDuringRun && !slashDraft ? text.queueEnterHint : undefined;
	const commandDescription = command ? slashText.describe(command.name) : slashDraft ? slashText.label : undefined;
	const actionDescription = busy ? queueHint : commandDescription ?? (isSkillMenu ? undefined : disclosure);
	const focusInput = () => inputRef.current?.focus({ preventScroll: true });

	function commandUnavailable({ name, args }: SlashCommand): string | undefined {
		if (!slashCommands) return undefined;
		if (!slashCommandAllowed(name, slashCommands.surface)) return dialog ? tr('dialog-command-unavailable') : slashText.mainOnly(name);
		if (args && !slashCommandAcceptsArgs(name)) return slashText.noArgs(name);
		return slashCommands.unavailable?.(name, args);
	}

	function selectSlashTarget(choice: TaskTarget, tokenEnd: number) {
		if (!slashCommands?.selectTarget || draftLocked || pending.current || runningCommand.current) return;
		const current = slashCommands.getTargets?.().find(({ target }) => target.kind === choice.kind && target.id === choice.id);
		if (!current) { setSkillError(slashText.unknown(choice.label)); return; }
		const unavailable = commandUnavailable({ name: slashTargetCommand(choice), args: '', argsStart: tokenEnd }) ?? current.reason;
		if (unavailable) { setSkillError(unavailable); return; }
		const remaining = instruction.slice(tokenEnd).trimStart();
		const selection = inputRef.current ? inputRef.current.selectionStart - composerTargetPrefix(target).length : instruction.length;
		const cursor = Math.max(0, selection - (instruction.length - remaining.length));
		const next = editSkillText({ instruction, skillMentions }, remaining, cursor);
		slashCommands.selectTarget(current.target);
		setSkillError('');
		onChange(next.instruction, next.skillMentions ?? [], skillScope);
		focusInput();
		inputRef.current?.ownerDocument.defaultView?.requestAnimationFrame(() => {
			const prefix = composerTargetPrefix(current.target);
			const field = inputRef.current;
			if (field?.value === prefix + remaining) field.setSelectionRange(prefix.length + cursor, prefix.length + cursor);
		});
	}

	async function runSlash(command: SlashCommand, ui?: SlashUi, preserveDraft = false) {
		if (!slashCommands || draftLocked || pending.current || runningCommand.current) return;
		const unavailable = commandUnavailable(command);
		if (unavailable) { setSkillError(unavailable); return; }
		const panel = ui ?? slashUi.current;
		if (!panel) return;
		const revision = draftRevision.current;
		runningCommand.current = true;
		setCommandRunning(true);
		setSkillError('');
		try {
			const result = await slashCommands.run(command, {
				openSkills: async () => {
					const scope = skillScope ?? skills.scope(context.refs);
					const chosen = await panel.custom<SkillInfo>(skillMenuText().title, (host, done) => {
						const root = createHostContentRoot(host);
						root.render(<SlashSkillPanel registry={skills} scope={scope} onChoose={(item) => done(item)} />);
						return () => root.unmount();
					});
					if (!chosen) return false;
					if (!mounted.current || draftRevision.current !== revision) return false;
					const draft = preserveDraft ? { instruction, skillMentions } : { instruction: '' };
					const next = insertSkill(draft, 0, 0, chosen);
					onChange(next.instruction, next.skillMentions, scope);
					closeMenu.current?.();
					return false;
				},
				ui: panel,
			});
			if (!preserveDraft && result !== false && mounted.current && draftRevision.current === revision) onChange('', []);
		} catch (cause) {
			if (mounted.current && draftRevision.current === revision) setSkillError(cause instanceof Error ? cause.message : text.chatFailed);
		} finally {
			runningCommand.current = false;
			if (mounted.current) setCommandRunning(false);
		}
	}

	async function submit() {
		if (pending.current || runningCommand.current || blocked) return;
		if (slashDraft) {
			if (command) await runSlash(command, slashUi.current ?? undefined);
			else {
				const matches = slashTargetMatches(instruction, instruction.length, slashCommands?.getTargets?.() ?? [])
					.filter(({ exact }) => exact);
				if (matches.length === 1 && matches[0]) selectSlashTarget(matches[0].choice.target, matches[0].tokenEnd);
				else setSkillError(matches.length > 1
					? tr('choose-from-the-matching-suggestions')
					: slashText.unknown(slashDraft.token));
			}
			return;
		}
		if (isSkillMenu) { menu.current?.(); onChange('', []); return; }
		if (!isSideCommand && vision === false && userImageReferences({ instruction, refs: context.refs }).length) {
			setSkillError(tr('choose-a-model-that-supports-image-input'));
			return;
		}
		pending.current = true;
		setChecking(true);
		setSkillError('');
		try {
			const scope = dialog ? [] : skillScope ?? skills.scope(context.refs);
			const mentions = dialog ? [] : await prepareSkillMentions({ instruction, skillMentions }, skills, scope);
			const prompt = instruction.trim() ? instruction : hasPdf ? (attachedImages.length
				? tr('analyze-these-attachments') : tr('analyze-the-attached-pdf'))
				: tr('look-at-these-images');
			if (mounted.current) await onSubmit(prompt, mentions, scope);
		} catch (cause) {
			if (mounted.current) setSkillError(cause instanceof Error ? cause.message : text.chatFailed);
		} finally {
			pending.current = false;
			if (mounted.current) setChecking(false);
		}
	}

		return (
			<div
				className="scribe-task-input"
				data-dragging={dragging || undefined}
				hidden={suspended}
				inert={suspended || undefined}
				onDragOver={(event) => {
					if (referencesDisabled || !hasDroppableReferences(context.app, event.dataTransfer)) return;
					event.preventDefault();
					event.dataTransfer.dropEffect = 'copy';
					if (!dragging) setDragging(true);
				}}
				onDragLeave={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
				}}
				onDrop={(event) => {
					setDragging(false);
					if (!hasDroppableReferences(context.app, event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					if (referencesDisabled || pending.current) {
						setSkillError(tr('references-cannot-be-added-right-now'));
						return;
					}
					if (dropPending.current) return;
					const targetConversation = conversationId;
					dropPending.current = true;
					void resolveDroppedReferences(context.app, event.dataTransfer, event.currentTarget.ownerDocument, { vaultOnly: restrictToVault })
						.then(({ refs, error: dropError }) => {
							if (!mounted.current || pasteConversation.current !== targetConversation) return;
							for (const ref of refs) context.onAdd(ref);
							if (dropError || refs.length) setSkillError(dropError ?? '');
							if (refs.length) focusInput();
						})
						.catch((cause: unknown) => {
							if (mounted.current && pasteConversation.current === targetConversation) {
								setSkillError(cause instanceof Error ? cause.message : text.chatFailed);
							}
						})
						.finally(() => { dropPending.current = false; });
				}}
			>
			<form className="scribe-compose-form" onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}>
				<ContextChips app={context.app} refs={context.refs} quotes={context.quotes}
					disabled={contextLocked} onRemove={context.onRemove}
					onRemoveQuotes={context.onRemoveQuotes} onFocusInput={focusInput} />
				<SkillTextArea
					inputRef={inputRef} menuRef={menu} closeMenuRef={closeMenu} registry={skills} dialog={dialog} refs={context.refs} scope={skillScope}
					panelUiRef={slashUi} target={target} onRemoveTarget={onRemoveTarget}
					references={{ ...context, conversationId, disabled: referencesDisabled, vaultOnly }}
					referenceLauncher={{ id: referenceMenuId, open: referenceMenuOpen, close: () => setReferenceMenuOpen(false) }}
					slashLauncher={(slashCommands?.surface === 'main' || slashCommands?.surface === 'dialog') ? {
						id: slashMenuId, open: slashMenuOpen, close: () => setSlashMenuOpen(false), reopen: () => setSlashMenuOpen(true),
					} : undefined}
					slash={slashCommands && !commandRunning && !suspended ? {
						surface: slashCommands.surface, run: (value, ui, preserveDraft) => void runSlash(value, ui, preserveDraft),
						unavailable: commandUnavailable, hiddenCommands: slashCommands.hiddenCommands,
						getPresets: slashCommands.getPresets, goalActions: slashCommands.goalActions,
						getSubcommands: slashCommands.getSubcommands,
						getTargets: slashCommands.getTargets, selectTarget: selectSlashTarget,
						focusInput,
					} : undefined}
					draft={{ instruction, skillMentions }} onDraftChange={(draft) => {
						draftRevision.current++;
						setSkillError('');
						onChange(draft.instruction, draft.skillMentions ?? [], draft.skillScope);
					}}
					className="scribe-input"
					placeholder={inputPlaceholder}
					aria-label={inputPlaceholder}
					aria-description={commandDescription ?? (isSkillMenu ? skillMenuText().title : queueHint ? `${queueHint} ${disclosure}` : disclosure)}
					rows={3}
					readOnly={draftLocked}
					onPaste={(event) => {
						const files = clipboardImages(event.clipboardData);
						if (!files.length) return;
						event.preventDefault();
						if (!conversationId || referencesDisabled || pending.current || pastePending.current) return;
						if (files.length + attachedImages.length > MAX_IMAGES) {
							setSkillError(tr('attach-up-to-12-images'));
							return;
						}
						pastePending.current = true;
						setPasting(true);
						setSkillError('');
						void (async () => {
							for (const file of files) {
								const ref = await saveClipboardImage(context.app, conversationId, file,
									() => mounted.current && pasteConversation.current === conversationId, selectUiText);
								context.onAdd(ref);
							}
						})().catch((cause: unknown) => {
							if (mounted.current && pasteConversation.current === conversationId) setSkillError(cause instanceof Error ? cause.message : text.chatFailed);
						}).finally(() => {
							pastePending.current = false;
							if (mounted.current) setPasting(false);
						});
					}}
					onKeyDown={(event) => {
						if (event.defaultPrevented) return;
						const input = event.currentTarget;
						const shortcut = composerShortcut(event.nativeEvent);
						if (shortcut === 'send' || shortcut === 'ignore') {
							event.preventDefault();
							if (shortcut === 'send' && !blocked) input.form?.requestSubmit();
						}
					}}
				/>
				{(documentIssue || sideIssue || skillError || error) && <div className="scribe-chat-error" role="alert">{documentIssue || sideIssue || skillError || error}</div>}
				<div className="scribe-compose-toolbar">
					<IconButton icon="plus" variant="ghost" size="sm" className="scribe-compose-tool scribe-compose-reference" disabled={referencesDisabled}
						aria-label={text.chatAddContext} title={text.chatAddContext} aria-expanded={referenceMenuOpen}
						aria-controls={referenceMenuOpen ? referenceMenuId : undefined} onMouseDown={(event) => event.preventDefault()}
						onClick={() => {
							closeMenu.current?.();
							setReferenceMenuOpen(!referenceMenuOpen);
							if (referenceMenuOpen) focusInput();
						}} />
					{(slashCommands?.surface === 'main' || slashCommands?.surface === 'dialog') && <IconButton icon="square-slash" variant="ghost" size="sm" className="scribe-compose-tool scribe-compose-slash"
						disabled={draftLocked || commandRunning} aria-label={slashText.label} aria-haspopup="listbox"
						aria-expanded={slashMenuOpen} aria-controls={slashMenuOpen ? slashMenuId : undefined}
						onMouseDown={(event) => event.preventDefault()} onClick={() => {
							setReferenceMenuOpen(false);
							setSlashMenuOpen((open) => !open);
							focusInput();
						}} />}
					{executionMode && <ExecutionModePicker genericWorkspace={context.genericWorkspace} value={executionMode.value} onChange={executionMode.onChange}
						triggerRef={permissionsTrigger}
						disabled={locked || executionMode.queuePending}
						description={busy || executionMode.queuePending ? text.chatModeLocked : undefined} />}
					{workspacePicker}
					{composerMode && <Button size="sm" className="scribe-compose-tool scribe-compose-mode" disabled={draftLocked || commandRunning}
						aria-label={modeKind === 'goal' ? tr('close-goal-draft') : tr('exit-plan-mode')}
						onClick={() => { composerMode.onClose(); focusInput(); }}>
						<span className="scribe-compose-mode-icon"><Icon name={modeKind === 'goal' ? 'target' : 'lightbulb'} /><Icon name="x" /></span>
						{modeKind === 'goal' ? tr('goal') : tr('plan')}
					</Button>}
					<div className="scribe-compose-submit">
						{onClose && <IconButton icon="x" variant="ghost" size="sm" className="scribe-compose-tool" onClick={onClose}
							aria-label={text.sideChatClose} title={text.sideChatClose} />}
						{onResume && <IconButton icon="play" variant="ghost" size="sm" className="scribe-compose-tool" disabled={modelSaving}
							onClick={() => { focusInput(); onResume(); }} aria-label={text.chatResumeReview} title={text.chatResumeReview} />}
						{onContinueQueue && <Button variant="ghost" size="sm" className="scribe-compose-tool scribe-compose-queue-resume"
								disabled={locked || modelSaving || queueContinuingDisabled} onClick={() => { focusInput(); onContinueQueue(); }}>
								{text.queueResume}</Button>}
						<div className="scribe-compose-actions">
							{contextMetric && <div className="scribe-composer-context">{contextMetric}</div>}
							<ChatModelPicker groups={modelGroups} value={modelValue} disabled={locked} saving={modelSaving}
								triggerRef={modelTrigger}
								selecting={modelSelecting} thinking={thinking} onSelect={onModelChange} onThinkingChange={onThinkingChange} />
							<IconButton icon={busy ? 'square' : isSkillMenu ? 'book-open' : isSideCommand ? SIDE_CHAT_ICON : 'arrow-up'}
								type={busy ? 'button' : 'submit'} className="scribe-compose-primary"
								disabled={!busy && blocked} onClick={busy ? () => { focusInput(); onStop(); } : undefined}
								aria-label={actionLabel} aria-description={actionDescription} aria-keyshortcuts={busy ? 'Escape' : undefined}
								title={`${actionLabel} (${busy ? 'Esc' : 'Enter'})${actionDescription ? `\n${actionDescription}` : ''}`} />
						</div>
					</div>
				</div>
			</form>
		</div>
	);
}
