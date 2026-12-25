import { approvalLabel } from '../toolLanguage';
import { workspaceWording } from '../../orchestration/context/workspacePrompt';
import { tr } from '../locales/translate';
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { ChatApproval } from '../context';
import type { ApprovalResult, ExecutionMode } from '../../types';
import { isImeComposing } from '../composerKeyboard';
import { uiText } from '../uiText';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Select, SelectOption } from '../../ui/Select';
import { Textarea } from '../../ui/Textarea';
import FileChanges from './FileChanges';
import { applyDraftInput } from '../approvalDiff';
import { commandRule } from '../../tools/support/commandApproval';

function preserveApprovalFocus(card: HTMLElement | null) {
	if (!card) return;
	const app = card.closest('.scribe-app');
	const doc = card.ownerDocument;
	return () => {
		if (!card.contains(doc.activeElement)) return;
		queueMicrotask(() => {
			if (!app?.isConnected || doc.activeElement !== doc.body) return;
			app.querySelector<HTMLTextAreaElement>('textarea.scribe-input')?.focus({ preventScroll: true });
		});
	};
}

type Option = { id: 'allow' | 'always' | 'switch' | 'deny' | 'tell'; label: string; detail?: string };

function focusDraft(element: HTMLTextAreaElement | null) {
	element?.focus({ preventScroll: true });
}

export default function ApprovalView({ approval, source, executionMode }: {
	approval: ChatApproval | null; source?: ReactNode; executionMode?: ExecutionMode;
}) {
	const headingId = useId();
	const warningId = useId();
	const text = uiText();
	const preview = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const instructionBox = useRef<HTMLTextAreaElement>(null);
	const [selected, setSelected] = useState(0);
	const [mode, setMode] = useState<ExecutionMode>(executionMode === 'auto-review' ? 'full-access' : 'auto-review');
	const [telling, setTelling] = useState(false);
	const [instruction, setInstruction] = useState('');
	const [draft, setDraft] = useState<string>();
	if (!approval) return null;
	const multiline = approval.target.includes('\n');
	const shell = approval.kind === 'shell' || approval.kind === 'vault-shell';
	const access = approval.kind === 'access';
	const mcp = approval.kind === 'mcp';
	const webSearch = approval.kind === 'web-search';
	const webFetch = approval.kind === 'web-fetch';
	const browser = approval.kind === 'browser';
	const media = approval.kind === 'media';
	const memoryDeep = approval.kind === 'memory-deep';
	const command = commandRule(approval);
	const title = access ? approval.workspace ? workspaceWording(text.chatApprovalAccess) : text.chatApprovalAccess : (approval.title === '创建文件' || approval.title === 'Create file') ? text.chatApprovalCreate
		: (approval.title === '修改文件' || approval.title === 'Modify file') ? text.chatApprovalEdit : approvalLabel(approval.title);
	const modeLabel = mode === 'full-access' ? text.chatModeFullAccess : text.chatModeAutoReview;
	const revised = draft !== undefined && draft !== approval.after;
	const options: Option[] = [
		{ id: 'allow', label: revised ? tr('save-edited-draft') : text.chatApprovalAllow, detail: text.chatApprovalAllowDetail },
		...(command ? [{ id: 'always' as const, label: text.chatApprovalAlways, detail: text.chatApprovalAlwaysDetail }] : []),
		{ id: 'switch', label: text.chatApprovalAllowSwitch, detail: text.chatApprovalSwitchDetail },
		{ id: 'deny', label: text.chatDeny, detail: text.chatApprovalDenyDetail },
		{ id: 'tell', label: text.chatApprovalTellModel },
	];
	const current = options[Math.min(selected, options.length - 1)]!;

	useEffect(() => {
		(preview.current ?? list.current)?.focus({ preventScroll: true });
	}, []);

	const stopInteraction = (event: ReactPointerEvent | ReactMouseEvent) => event.stopPropagation();

	function choose(option: Option) {
		switch (option.id) {
			case 'allow': return decide({ allow: true });
			case 'always': return decide({ allow: true, remember: true });
			case 'switch': return decide({ allow: true, switchMode: mode });
			case 'deny': return decide({ allow: false });
			case 'tell':
				setSelected(options.indexOf(option));
				setTelling(true);
				queueMicrotask(() => instructionBox.current?.focus({ preventScroll: true }));
		}
	}

	function decide(result: Exclude<ApprovalResult, boolean>) {
		approval!.decide(result.allow && revised ? { ...result, editedContent: draft } : result);
	}

	function submitInstruction() {
		decide({ allow: false, ...(instruction.trim() && { instruction: instruction.trim() }) });
	}

	function move(offset: number) {
		const next = Math.max(0, Math.min(options.length - 1, selected + offset));
		setSelected(next);
		if (options[next]?.id !== 'tell') setTelling(false);
	}

	function onListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		if (event.defaultPrevented || isImeComposing(event.nativeEvent)) return;
		if ((event.target as Element).closest('.scribe-approval-interactive')) return;
		if (event.key === 'Tab') {
			if (approval?.editableNote && (event.shiftKey ? selected === 0 : selected === options.length - 1)) return;
			event.preventDefault();
			move(event.shiftKey ? -1 : 1);
			return;
		}
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			move(event.key === 'ArrowDown' ? 1 : -1);
			return;
		}
		if (event.key === 'Enter') {
			event.preventDefault();
			choose(current);
		}
	}

	function onInstructionKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (isImeComposing(event.nativeEvent)) return;
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			submitInstruction();
		}
	}

	return (
		<section className="scribe-approval-view scribe-approval-permission" ref={preserveApprovalFocus}
			aria-labelledby={headingId} aria-describedby={warningId}>
			<div className="scribe-approval-label">{text.chatApprovalLabel}</div>
			<div className="scribe-approval-warning" id={warningId}>
				<Icon name="shield-question" />
				<span>{text.chatApprovalHeading}</span>
				{source}
			</div>
			<div className="scribe-approval-body" ref={multiline ? preview : undefined} tabIndex={multiline ? 0 : undefined}>
				<h3 id={headingId}>{title}</h3>
				{approval.intent && <p className="scribe-chat-disclosure" dir="auto">{approval.intent}</p>}
				{shell && <div>{text.chatWorkingFolder}</div>}
				<div className="scribe-chat-path" dir="auto">{approval.title === 'Review skill' ? approvalLabel(approval.target) : approval.target}</div>
				{approval.destination && <p className="scribe-chat-path" dir="auto">{approval.title === 'Fork conversation' && approval.destination === 'Current vault' ? approvalLabel(approval.destination) : approval.destination}</p>}
				{approval.reason && <p className="scribe-chat-disclosure">{approvalLabel(approval.reason)}</p>}
				{approval.kind === 'shell' && <p className="scribe-chat-disclosure">{approval.workspace ? workspaceWording(text.chatShellDisclosure) : text.chatShellDisclosure}</p>}
				{shell && approval.background && <p className="scribe-chat-disclosure">{text.chatBackgroundApproval}</p>}
				{access && <p className="scribe-chat-disclosure">{text.chatApprovalPathDisclosure}</p>}
				{approval.after !== undefined && (shell || mcp || webSearch || webFetch || browser || media || memoryDeep
					? <div className="scribe-approval-content" data-kind={shell ? 'command' : 'parameters'}>
						{!shell && <strong>{webSearch ? tr('search-query-to-send')
							: webFetch ? tr('link-to-fetch') : tr('operation-parameters')}</strong>}
						<pre className="scribe-chat-pre" tabIndex={0} dir="auto">{approval.after}</pre>
						{webSearch && approval.originalQuestion && <>
							<strong>{tr('original-question-sent-with-the-search')}</strong>
							<pre className="scribe-chat-pre" tabIndex={0} dir="auto">{approval.originalQuestion}</pre>
						</>}
					</div>
					: <div className="scribe-approval-content">
						{approval.editableNote && <>
							<Button size="sm" variant="ghost" className="scribe-approval-edit-draft"
								onClick={() => {
									setSelected(0);
									setTelling(false);
									setDraft(draft === undefined ? approval.after : undefined);
								}}>
								{draft === undefined ? tr('edit-proposed-note') : tr('cancel-draft-edits')}
							</Button>
							{draft !== undefined && <Textarea ref={focusDraft}
								aria-label={tr('proposed-note-text')} rows={5} dir="auto"
								value={draft.replace(/\r\n?/gu, '\n')}
								onChange={event => setDraft(applyDraftInput(draft, event.currentTarget.value))} />}
						</>}
						<FileChanges before={approval.before} after={draft ?? approval.after} />
					</div>)}
			</div>
			<div className="scribe-approval-options" role="radiogroup" tabIndex={0} ref={list}
				aria-labelledby={headingId} aria-activedescendant={`${headingId}-option-${Math.min(selected, options.length - 1)}`}
				onKeyDown={onListKeyDown}>
				{options.map((option, index) => <div key={option.id} role="radio" tabIndex={-1}
					id={`${headingId}-option-${index}`} aria-checked={index === selected} className="scribe-approval-option"
					onClick={() => choose(option)} onPointerDown={() => setSelected(index)}>
					<span className="scribe-approval-option-index" aria-hidden>{index + 1}.</span>
					<span className="scribe-approval-option-text">
						<span className="scribe-approval-option-label">
							{option.label}
							{option.id === 'switch' && <span className="scribe-approval-interactive"
								onClick={stopInteraction} onPointerDown={stopInteraction}>
								<Select value={mode} className="scribe-approval-mode-trigger" side="top" sideOffset={4}
									popupLabel={tr('choose-execution-mode')} onItemSelect={(next) => {
										if (next === 'auto-review' || next === 'full-access') setMode(next);
									}}
								trigger={<Button size="sm" variant="ghost" className="scribe-approval-mode"
									aria-label={`${option.label} · ${modeLabel}`}><Icon name={
										mode === 'full-access' ? 'shield-alert' : 'shield-check'} />
									<span>{modeLabel}</span><Icon name="chevron-down" /></Button>}>
									<SelectOption value="auto-review" icon="shield-check" description={approval.workspace ? workspaceWording(text.chatModeAutoReviewDescription) : text.chatModeAutoReviewDescription}>
										{text.chatModeAutoReview}
									</SelectOption>
									<SelectOption value="full-access" icon="shield-alert" description={text.chatModeFullAccessDescription}>
										{text.chatModeFullAccess}
									</SelectOption>
								</Select>
							</span>}
						</span>
						{option.detail && <span className="scribe-approval-option-detail">{option.detail}</span>}
					</span>
					</div>)}
			</div>
			{telling && <div className="scribe-approval-instruction">
				<Textarea ref={instructionBox} className="scribe-approval-instruction-input scribe-approval-interactive" rows={2}
					placeholder={text.chatApprovalTellPlaceholder} value={instruction} dir="auto"
					onChange={(event) => setInstruction(event.currentTarget.value)}
					onKeyDown={onInstructionKeyDown} />
			</div>}
			<div className="scribe-approval-footer">
				<span className="scribe-approval-hint"><Icon name="circle-help" /><span>{text.chatApprovalKeyboardHint}</span></span>
				<Button size="sm" variant="primary" className="scribe-approval-confirm" onClick={() => {
					if (telling) submitInstruction();
					else choose(current);
				}}>{revised && current.id === 'allow' && !telling ? tr('save-edited-draft') : text.chatApprovalConfirm}</Button>
			</div>
		</section>
	);
}
