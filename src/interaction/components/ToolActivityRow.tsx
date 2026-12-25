import { updateDisclosure } from '../../ui/Disclosure';
import { tr } from '../locales/translate';
import { askUserQuestionName } from '../../tools/askUserQuestion';
import { Button } from '../../ui/Button';
import { setTooltip } from '../../ui/host/tooltip';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Keymap } from 'obsidian';
import type { App, FileSystemAdapter } from 'obsidian';
import { memo, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isApprovalDenial, toolResultText } from '../toolLanguage';
import { unwrapToolCall } from '../../tools/deferredTools';
import type { RunStatus, ShellOutputPreview, ToolCall, ToolResult } from '../../types';
import { fileTool, formatToolInput, formatToolOutput, toolHeadingTarget, toolKind, toolTarget, toolTextPreview } from '../toolCardDetails';
import { uiText } from '../uiText';
import ActivityDisclosure from './ActivityDisclosure';
import { FileDisclosure, FileName, FileOperationCard } from './FileActivity';
import { fileLocation, type FileOperation } from '../turnFileChanges';
import { Icon } from '../../ui/Icon';
import { categoryPhrase, toolPresentation } from '../toolPresentation';
import { uiLanguage } from '../uiLanguage';

const toolStatusIcons = {
	running: 'loader-circle',
	waiting: 'clock',
	success: 'check',
	error: 'x',
	resolved: 'check',
	skipped: 'circle-stop',
	stopped: 'circle-stop',
};

function findToolNote(app: App, target: string) {
	const base = (app.vault.adapter as FileSystemAdapter).getBasePath();
	const path = relative(base, resolve(base, target));
	if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) return null;
	return app.vault.getFileByPath(path.split(sep).join('/'));
}

export function ToolActivityGroup({
	call, count, shellOutput, expanded, onToggle, children,
}: { call: ToolCall; count: number; shellOutput?: ShellOutputPreview; expanded: boolean; onToggle: () => void; children: ReactNode }) {
	const text = uiText();
	const kind = toolKind(call.name);
	const question = call.name === askUserQuestionName;
	const [icon, category] = toolPresentation(call.name);
	const label = (kind === 'generic' || category === 'page') && category !== 'other'
		? categoryPhrase(category, count, uiLanguage()) : {
		read: text.chatToolGroupRead,
		search: text.chatToolGroupSearch,
		write: text.chatToolGroupWrite,
		edit: text.chatToolGroupEdit,
		notebook: text.chatToolGroupEdit,
		terminal: text.chatToolGroupRun,
		generic: text.chatToolGroupGeneric,
	}[kind].replace('{count}', count.toLocaleString()).replace('{name}', () => question ? tr('ask-the-user') : call.label ?? call.name);
	return (
		<ActivityDisclosure className="scribe-tool-group" icon={icon} label={label} expanded={expanded} onToggle={onToggle}
			plain={count === 1} keepMounted preview={shellOutput && <ShellPreview output={shellOutput} />}>
			<div className="scribe-tool-group-rows">{children}</div>
		</ActivityDisclosure>
	);
}

export const ToolActivityRow = memo(function ToolActivityRow({
	app, call, result, shellOutput, skipped, resolved, status, statusLabel, expanded, onToggle, workspaceRoot, changes,
}: {
	app: App; call: ToolCall; result?: ToolResult; skipped?: boolean; resolved?: boolean; status: RunStatus; statusLabel: string;
	shellOutput?: ShellOutputPreview; expanded: boolean; onToggle: () => void; workspaceRoot?: string; changes?: FileOperation[];
}) {
	const text = uiText();
	const kind = toolKind(call.name);
	const question = call.name === askUserQuestionName;
	const shellStatus = result?.shellStatus;
	const approvalReview = result?.approvalReview;
	const reviewLabel = approvalReview && text.chatShellReview[approvalReview];
	const reviewPrevented = !shellStatus && (approvalReview === 'denied' || approvalReview === 'incomplete');
	const toolName = unwrapToolCall(call).name;
	const notApproved = !shellStatus && result && isApprovalDenial(toolName, result);
	const request = result?.isError && result.execution?.externalRequest;
	const externalLabel = !request ? undefined : request.saved ? tr('tool-saved-undelivered')
		: request.state === 'uncertain' ? tr('tool-response-unknown') : request.state === 'not-sent' ? tr('tool-not-sent')
		: request.deliveryFailed ? tr('tool-delivery-failed') : tr('tool-received');
	const progress = result?.isError ? result.execution?.progress : undefined;
	const progressLabel = progress?.kind === 'browser'
		? tr('tool-progress-steps', { done: progress.completed, total: progress.total })
		: progress?.kind === 'publication' && progress.status === 'unknown' ? tr('tool-response-unknown')
		: progress?.kind === 'backup' ? tr('tool-backup-only')
		: progress ? tr('tool-progress-partial') : undefined;
	const executionLabel = shellStatus ? text.chatShellStatus[shellStatus]
		: reviewPrevented ? text.chatShellNotRun : notApproved ? text.chatShellNotApproved : externalLabel ?? progressLabel;
	const state = resolved ? 'resolved' : skipped || notApproved || reviewPrevented ? 'skipped' : shellStatus === 'stopped' ? 'stopped'
		: result ? (result.isError ? 'error' : 'success')
		: status === 'awaiting-approval' || question && status === 'running' ? 'waiting' : status === 'running' ? 'running' : 'stopped';
	const label = executionLabel ? (resolved ? `${executionLabel} · ${text.chatResolved}` : executionLabel)
		: resolved ? text.chatResolved : skipped ? text.chatToolSkipped
		: result ? (result.isError ? text.phaseError : text.phaseDone) : statusLabel;
	const warning = result?.execution?.completionIssues?.length ? tr('tool-record-incomplete') : undefined;
	const outcome = [reviewLabel, label, warning].filter(Boolean).join(' · ');
	const base = workspaceRoot ?? (app.vault.adapter as FileSystemAdapter).getBasePath();
	const target = toolHeadingTarget(call, base, workspaceRoot !== undefined);
	const name = question ? tr('ask-the-user') : call.label ?? call.name;
	const title = [name, target, outcome].filter(Boolean).join(' · ');
	const statusIcon = <span className="scribe-tool-status" aria-hidden="true">
		<Icon name={toolStatusIcons[state]} />{reviewLabel || warning ? outcome : executionLabel}
	</span>;
	const issue = warning && <p>{result?.execution?.fileCommitted ? tr('tool-file-committed') : tr('tool-check-result')}</p>;
	const output = result && <ToolOutput content={question && !result.isError ? questionOutput(result.content) : toolResultText(toolName, result, uiLanguage())} terminal={kind === 'terminal'} />;
	const recorded = changes?.map((operation, i) => <FileOperationCard key={i} operation={operation} />);
	if (changes?.length && fileTool(call.name)) {
		if (call.name !== 'BatchFiles' && changes.length === 1) {
			return <FileOperationCard operation={changes[0]!} expanded={expanded} onToggle={onToggle}
				warning={(warning || result?.isError) && statusIcon}>
				{issue}{result?.isError && output}
			</FileOperationCard>;
		}
		if (state === 'success' && !warning) return <>{recorded}</>;
	}
	const body = <div className="scribe-tool-body">
		{issue}
		<ToolInput app={app} call={call} generic={workspaceRoot !== undefined} />
		{workspaceRoot && result?.execution?.cwd && <section aria-label={tr('working-directory')}>
			<div className="scribe-chat-path" dir="auto">{tr('working-directory')} · {result.execution.cwd}</div>
		</section>}
		{output}
	</div>;
	if (fileTool(call.name)) {
		const paths = call.name === 'ReadFiles' ? (call.input as { paths?: unknown } | undefined)?.paths : undefined;
		const filePath = toolTarget(call)?.value;
		const targets = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string' && Boolean(path.trim()))
			: filePath ? [filePath] : [];
		if (targets.length) {
			return <FileDisclosure className="scribe-tool-card scribe-file-tool" state={state} label={title}
				heading={<><span className="scribe-file-targets">{targets.map((path, i) =>
					<span key={i} className="scribe-file-target">
						<Icon name={toolPresentation(call.name)[0]} /><span>{name}</span>
						<FileName location={fileLocation(base, path)} />
					</span>)}</span>{(state !== 'success' || warning || reviewLabel) && statusIcon}</>}
				expanded={expanded} onToggle={onToggle}>{body}</FileDisclosure>;
		}
	}
	return <>
		<ActivityDisclosure className="scribe-tool-card" state={state} icon={toolPresentation(call.name)[0]} label={name}
			labelContent={target && <span className="scribe-tool-heading">
				<span>{name}</span><bdi>{target}</bdi>
			</span>}
			expanded={expanded} onToggle={onToggle} title={title} accessibilityLabel={title}
			preview={state === 'running' && shellOutput && <ShellPreview output={shellOutput} />}
			end={statusIcon}>
			{body}
		</ActivityDisclosure>
		{recorded}
	</>;
});

function ShellPreview({ output }: { output: ShellOutputPreview }) {
	const text = uiText();
	const labels = { stdout: text.chatShellRecentOutput, stderr: text.chatShellRecentErrors };
	return (
		<div className="scribe-shell-preview">
			{(['stdout', 'stderr'] as const).map((stream) => output[stream] && (
				<section key={stream} data-stream={stream}>
					<span>{labels[stream]}</span>
					<pre className="scribe-chat-pre" tabIndex={0} aria-label={labels[stream]}>{output[stream]}</pre>
				</section>
			))}
		</div>
	);
}

function ToolInput({ app, call, generic }: { app: App; call: ToolCall; generic: boolean }) {
	const text = uiText();
	const targetNameId = useId();
	const multiSelectLabel = tr('multi-select');
	const value = useMemo(() => formatToolInput(call, multiSelectLabel), [call, multiSelectLabel]);
	const command = toolKind(call.name) === 'terminal';
	const target = command ? undefined : toolTarget(call);
	let body: ReactNode = value;
	let targetName: string | undefined;
	if (target) {
		const field = `\n  ${JSON.stringify(target.field)}: `;
		const literal = JSON.stringify(target.value);
		const start = value.indexOf(field + literal);
		const note = generic || start < 0 ? null : findToolNote(app, target.value);
		if (note) {
			const offset = start + field.length;
			const href = `obsidian://open?vault=${encodeURIComponent(app.vault.getName())}&file=${encodeURIComponent(note.path)}`;
			const targetLabel = { 'aria-label': text.chatOpenToolTarget.replace('{target}', () => target.value) };
			targetName = targetLabel['aria-label'];
			body = <>
				{value.slice(0, offset)}
				<a className="scribe-tool-target" href={href} draggable={false} aria-description={target.value}
					{...targetLabel} aria-labelledby={targetNameId}
					ref={node => { if (node) setTooltip(node, target.value); }}
					onClick={(event) => {
						event.preventDefault();
						const selection = event.currentTarget.ownerDocument.getSelection();
						if (event.detail > 0 && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
						const current = app.vault.getFileByPath(note.path);
						if (current) void app.workspace.getLeaf(Keymap.isModEvent(event.nativeEvent) || 'tab').openFile(current);
					}}>{literal}</a>
				{value.slice(offset + literal.length)}
			</>;
		}
	}
	return (
		<section aria-label={text.chatToolArguments}>
			<pre className={command ? 'scribe-chat-pre scribe-tool-command' : 'scribe-chat-pre'} tabIndex={0}>{body}</pre>
			{targetName && <span id={targetNameId} hidden children={targetName} />}
		</section>
	);
}

function questionOutput(content: string): string {
	try {
		const { status, answers } = JSON.parse(content) as {
			status?: unknown;
			answers?: { questionIndex: number; value?: string; values?: unknown }[];
		};
		if (status === 'ignored') return tr('the-user-ignored-the-questions');
		if (status === 'answered' && Array.isArray(answers)) {
			const separator = tr('separator');
			return answers.flatMap(({ questionIndex, value, values }) => {
				const list = Array.isArray(values)
					? values.filter((item): item is string => typeof item === 'string' && item.length > 0)
					: [];
				const display = list.length ? list.join(separator) : typeof value === 'string' ? value : '';
				return display ? [`${questionIndex}. ${display}`] : [];
			}).join('\n')
				|| tr('the-user-skipped-all-questions');
		}
	} catch { /* Show the original output if it cannot be read as an answer. */ }
	return content;
}

function ToolOutput({ content, terminal }: { content: string; terminal: boolean }) {
	const text = uiText();
	const id = useId();
	const [full, setFull] = useState(false);
	const body = useRef<HTMLPreElement>(null);
	const value = useMemo(() => formatToolOutput(content), [content]);
	const preview = useMemo(() => terminal ? null : toolTextPreview(value), [terminal, value]);
	return (
		<section aria-label={text.chatToolOutput}>
			<pre id={id} ref={body} className="scribe-chat-pre" tabIndex={0}>{full || preview === null ? value : preview + '\n…'}</pre>
			{preview !== null && <Button variant="ghost" size="sm" className="scribe-tool-more" aria-expanded={full} aria-controls={id}
				onClick={event => updateDisclosure(full ? event.currentTarget : body.current ?? event.currentTarget, () => setFull(!full))}>{full ? text.chatToolLessText : text.chatToolMoreText}</Button>}
		</section>
	);
}
