import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ItemView, Modal, Notice, type WorkspaceLeaf } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { localDay, newRule, type AutomationRule } from '../../orchestration/automation/rules';
import { automationRunning, type AutomationRun, type AutomationTask } from '../../orchestration/automation/service';
import { hookUsesPrompt, newHook } from '../../orchestration/automation/hookRules';
import { rewriteDirectory } from '../../orchestration/automation/rewriteHistory';
import type { ConversationSummary } from '../../types';
import { Button } from '../../ui/Button';
import { DisclosureSummary } from '../../ui/Disclosure';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { ListItem } from '../../ui/ListItem';
import { Menu, MenuItem, Submenu } from '../../ui/Menu';
import { Spinner } from '../../ui/Spinner';
import { Tab, TabList, TabPanel, Tabs } from '../../ui/Tabs';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { confirmAction } from '../ConfirmModal';
import { chatStatusBarSpace } from '../components/chatStatusBarSpace';
import { tr } from '../locales/translate';
import { openSystemDirectory } from '../openSystemDirectory';
import { uiLanguage } from '../uiLanguage';
import { uiText } from '../uiText';
import { openAutomationEditor } from './AutomationEditor';
import { dateTime, dayLabel, idleMessage, idleQueue, kindIcon, nextIdleNotice, runFailure, scheduleLabel, taskSummary, templates, timeOfDay } from './presentation';

export const AUTOMATION_VIEW = 'scribe-automation-view';
export const AUTOMATION_ICON = 'alarm-clock';

const types = ['all', 'scheduled', 'idle', 'note'] as const;
const statuses = ['all', 'active', 'paused', 'ended'] as const;
const sorts = ['default', 'next', 'updated', 'name'] as const;
type TypeFilter = typeof types[number];
type StatusFilter = typeof statuses[number];
type Sort = typeof sorts[number];
const filterLabels = { all: 'all', active: 'automation-active', paused: 'automation-paused', ended: 'automation-ended',
	scheduled: 'automation-scheduled', idle: 'automation-idle', note: 'automation-note' } as const;
const sortLabels = { default: 'automation-sort-default', next: 'automation-sort-next',
	updated: 'automation-sort-updated', name: 'automation-sort-name' } as const;
const filterLabel = (value: keyof typeof filterLabels) => tr(filterLabels[value]);
const sortLabel = (value: Sort) => tr(sortLabels[value]);
const pageSize = 20;
type TaskChange = 'pause' | 'resume' | 'cancel' | 'requeue';
type DetailsTab = 'rule' | 'records';

function TaskAction({ task, disabled, onChange }: { task: AutomationTask; disabled?: boolean; onChange: (action: TaskChange) => void }) {
	if (task.status === 'ended') return null;
	const action = task.rule.kind === 'idle' ? 'cancel' : task.status === 'paused' ? 'resume' : 'pause';
	return <IconButton size="sm" variant="ghost" icon={action === 'cancel' ? 'x' : action === 'pause' ? 'pause' : 'play'}
		aria-label={tr(task.hookRuntime?.pausedBy ? 'automation-hook-reset' : action === 'cancel' ? 'automation-cancel-queue' : `automation-${action}`)}
		disabled={disabled || !!task.running} onClick={() => onChange(action)} />;
}

function FilterRow({ label, caption, options, value, onChange }: {
	label: string; caption: string; options: readonly { value: string; label: string }[]; value: string; onChange: (value: string) => void;
}) {
	return <Submenu className="scribe-automation-filter-submenu" aria-label={label}
		trigger={<div className="scribe-automation-filter-row">
			<span className="scribe-automation-filter-label">{label}</span>
			<span className="scribe-automation-filter-current">{caption}</span>
			<Icon name="chevron-right" />
		</div>}>
		{options.map(option => <MenuItem key={option.value} className="scribe-automation-filter-option" onClick={() => onChange(option.value)}>
			<span>{option.label}</span>{option.value === value && <Icon name="check" />}
		</MenuItem>)}
	</Submenu>;
}

function FilterMenu({ type, status, sort, onType, onStatus, onSort }: {
	type: TypeFilter; status: StatusFilter; sort: Sort;
	onType: (value: TypeFilter) => void; onStatus: (value: StatusFilter) => void; onSort: (value: Sort) => void;
}) {
	const active = type !== 'all' || status !== 'all' || sort !== 'default';
	return <Menu side="bottom" align="end" sideOffset={6} className="scribe-automation-filter-menu"
			aria-label={tr('automation-filter')} trigger={<Button size="sm" className="scribe-automation-filter-button"
				aria-label={tr('automation-filter')} data-active={active || undefined}><Icon name="list-filter" /></Button>}>
		<div className="scribe-automation-filter-heading" role="presentation">{tr('automation-filter')}</div>
		<FilterRow label={tr('automation-type')} caption={filterLabel(type)} value={type} onChange={value => onType(value as TypeFilter)}
			options={types.map(value => ({ value, label: filterLabel(value) }))} />
		<FilterRow label={tr('automation-status-label')} caption={filterLabel(status)} value={status} onChange={value => onStatus(value as StatusFilter)}
			options={statuses.map(value => ({ value, label: filterLabel(value) }))} />
		<FilterRow label={tr('automation-sort')} caption={sortLabel(sort)} value={sort} onChange={value => onSort(value as Sort)}
			options={sorts.map(value => ({ value, label: sortLabel(value) }))} />
	</Menu>;
}

function Records({ task, now, onOpen, onOpenNote, onOpenRewrite }: {
	task: AutomationTask; now: number; onOpen: (id: string) => void; onOpenNote: (path: string) => void; onOpenRewrite: (id: string) => void;
}) {
	const [limit, setLimit] = useState(pageSize);
	let day = '';
	if (!task.runs.length) return <EmptyState role="status">{tr('automation-run-empty')}</EmptyState>;

	function recordDetails(run: AutomationRun) {
		const duration = Math.floor(Math.max(0, (run.finishedAt ?? run.startedAt) - run.startedAt) / 1000);
		const minutes = Math.floor(duration / 60), seconds = duration % 60;
		return [
			run.hookTrigger && tr(`automation-hook-${run.hookTrigger}`),
			run.notePath,
			(!run.ok || run.incomplete) && runFailure(run),
			minutes ? tr('automation-run-duration', { minutes, seconds }) : tr('automation-run-seconds', { seconds }),
			run.tokens !== undefined && tr(run.partialUsage ? 'automation-run-partial' : 'automation-run-tokens',
				{ value: new Intl.NumberFormat(uiLanguage(), { notation: 'compact' }).format(run.tokens) }),
			run.steps !== undefined && tr('automation-run-steps', { steps: run.steps }),
		].filter(Boolean).join(' · ');
	}
	return <>
		<ul className="scribe-automation-records">
			{task.runs.slice(0, limit).map(run => {
				const key = localDay(run.startedAt);
				const title = dayLabel(run.startedAt, now);
				const heading = key !== day;
				day = key;
				return <Fragment key={run.id}>
					{heading && <li className="scribe-automation-day" role="presentation">{title}</li>}
					<li className="scribe-automation-record" data-ok={run.ok === true && !run.incomplete}>
						<Icon name={run.incomplete ? 'circle-alert' : run.ok ? 'circle-check' : 'circle-x'} />
						<div>
							<p className="scribe-automation-record-title">
								<b>{tr(run.draft ? 'automation-hook-draft' : run.incomplete ? 'automation-hook-incomplete' : run.ok ? 'automation-run-success' : 'automation-run-failure')}</b>
								<time dateTime={new Date(run.startedAt).toISOString()}>{timeOfDay(run.startedAt)}</time>
							</p>
							<p className="scribe-automation-record-meta">{recordDetails(run)}</p>
							{run.rewriteId && <Button variant="ghost" size="sm" className="scribe-automation-record-link"
								onClick={() => onOpenRewrite(run.rewriteId!)}>{tr(run.draft ? 'automation-open-draft' : 'automation-open-original')}<Icon name="arrow-up-right" /></Button>}
							{run.conversationId && <Button variant="ghost" size="sm" className="scribe-automation-record-link"
								onClick={() => onOpen(run.conversationId!)}>{tr('automation-run-open')}<Icon name="arrow-up-right" /></Button>}
							{run.outputPath && (run.outputPath.startsWith('.scribe-ai/') ? <p className="scribe-automation-record-meta">{run.outputPath}</p>
								: <Button variant="ghost" size="sm" className="scribe-automation-record-link"
									onClick={() => onOpenNote(run.outputPath!)}>{run.outputPath}<Icon name="arrow-up-right" /></Button>)}
							{run.response && <details><DisclosureSummary className="scribe-automation-record-response">{tr('automation-hook-result')}</DisclosureSummary>
								<p className="scribe-automation-summary-prompt">{run.response}</p>
							</details>}
						</div>
					</li>
				</Fragment>;
			})}
		</ul>
		{limit < task.runs.length && <Button variant="ghost" className="scribe-automation-record-more"
			onClick={() => setLimit(value => value + pageSize)}>{tr('automation-load-more')}</Button>}
	</>;
}

function SummaryRow({ label, value }: { label: string; value: string }) {
	return <div className="scribe-automation-setting" data-static>
		<span className="scribe-automation-setting-label">{label}</span>
		<span className="scribe-automation-setting-value">{value}</span>
	</div>;
}

function RuleSummary({ task, now, queue, conversations, pending, onEdit }: {
	task: AutomationTask; now: number; queue: AutomationTask[]; conversations: ConversationSummary[];
	pending: boolean; onEdit: () => void;
}) {
	const { rule } = task;
	const text = uiText();
	const conversation = conversations.find(row => row.id === rule.conversationId);
	const target = tr(`automation-target-${rule.target}`);
	const mode = rule.mode === 'full-access' ? text.chatModeFullAccess : text.chatModeAutoReview;
	const model = rule.model?.model ?? tr('automation-model-default');
	const hook = rule.kind === 'hook' ? rule.hook : undefined;
	const usesChat = rule.kind === 'scheduled' || rule.kind === 'idle';
	const pauseReason = task.hookRuntime?.pausedBy;
	return <div className="scribe-automation-summary">
		<div className="scribe-automation-summary-actions">
			<Button size="sm" onClick={onEdit} disabled={pending || !!task.running} aria-label={tr('automation-edit-rule')}
				title={task.running ? tr('automation-running-lock') : undefined}>
				<Icon name="pencil" /><span className="scribe-automation-summary-action-label">{tr('automation-edit-rule')}</span>
			</Button>
		</div>
		{rule.prompt && (!hook || hookUsesPrompt(hook.action)) && <section className="scribe-automation-summary-block" aria-label={tr('description')}>
			<h5>{tr('description')}</h5>
			<p className="scribe-automation-summary-prompt">{rule.prompt}</p>
		</section>}
		<div className="scribe-automation-group" role="group" aria-label={tr('automation-schedule')}>
			{rule.kind === 'scheduled' ? <>
				<SummaryRow label={tr('automation-schedule')} value={scheduleLabel(rule.schedule)} />
				<SummaryRow label={tr('automation-zone')} value={rule.schedule.zone === 'UTC' ? 'UTC'
					: tr('automation-system-zone', { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })} />
				{task.status === 'active' && <SummaryRow label={tr('automation-next-run-label')}
					value={task.nextAt !== undefined ? dateTime(task.nextAt, now, rule.schedule.zone) : tr('automation-next-placeholder')} />}
				<SummaryRow label={tr('automation-status-label')} value={filterLabel(task.status)} />
			</> : rule.kind === 'note' ? <SummaryRow label={tr('automation-folder')} value={rule.folder} /> : rule.kind === 'hook' ? <>
				<SummaryRow label={tr('automation-hook-trigger')} value={tr(`automation-hook-${rule.hook.trigger}`)} />
				<SummaryRow label={tr('automation-hook-action')} value={tr(`automation-hook-${rule.hook.action}`)} />
				{rule.hook.trigger !== 'agent-turn-ended' && rule.hook.folder && <SummaryRow label={tr('automation-folder')} value={rule.hook.folder} />}
				{rule.hook.action === 'command' && rule.hook.commandId && <SummaryRow label={tr('automation-hook-command-id')} value={rule.hook.commandId} />}
				<SummaryRow label={tr('automation-status-label')} value={pauseReason
					? tr(pauseReason === 'loop' ? 'automation-hook-loop' : 'automation-hook-failures', { title: rule.title }) : filterLabel(task.status)} />
			</> : <>
				<SummaryRow label={tr('automation-idleMinutes')} value={`${rule.idle.minutes} ${tr('automation-minute')}`} />
				<SummaryRow label={tr('automation-idle-repeat')} value={tr(rule.idle.repeat === 'daily' ? 'automation-idle-daily' : 'automation-frequency-once')} />
				{rule.idle.window && <SummaryRow label={tr('automation-window')}
					value={`${rule.idle.start} ${tr('automation-window-to')} ${rule.idle.end}`} />}
				<SummaryRow label={tr('automation-status-label')} value={taskSummary(task, now, queue)} />
			</>}
		</div>
		<div className="scribe-automation-group" role="group" aria-label={tr('automation-runtime')}>
			{usesChat && <SummaryRow label={tr('automation-target')} value={target} />}
			{usesChat && rule.target === 'conversation' && <SummaryRow label={tr('automation-conversation')}
				value={conversation?.title ?? tr('automation-conversation-unavailable')} />}
			{(usesChat || hook?.action === 'agent-task') && <SummaryRow label={tr('automation-mode')} value={mode} />}
			{hook?.action !== 'command' && <SummaryRow label={tr('model')} value={model} />}
		</div>
	</div>;
}

function TaskDetail({ task, now, queue, conversations, pending, tab, onTab, onBack, onChange, onRun, onEdit, onDuplicate, onDelete, onOpenConversation, onOpenNote, onOpenRewrite }: {
	task: AutomationTask; now: number; queue: AutomationTask[]; conversations: ConversationSummary[]; pending: boolean;
	tab: DetailsTab; onTab: (tab: DetailsTab) => void; onBack: () => void;
	onChange: (action: TaskChange) => void; onRun: () => void; onEdit: () => void;
	onDuplicate: () => void; onDelete: () => void; onOpenConversation: (id: string) => void; onOpenNote: (path: string) => void;
	onOpenRewrite: (id: string) => void;
}) {
	const running = !!task.running;
	return <section className="scribe-automation-detail" aria-label={tr('automation-detail-title')}>
		<header className="scribe-automation-detail-head">
			<IconButton icon="arrow-left" variant="ghost" className="scribe-automation-back" aria-label={tr('automation-back')} onClick={onBack} />
			<Icon className="scribe-automation-kind" name={kindIcon[task.rule.kind]} />
			<h2 className="scribe-automation-detail-title" title={task.rule.title}>{task.rule.title}</h2>
			<div className="scribe-automation-detail-actions">
				<Button size="sm" onClick={onEdit} disabled={pending || running} aria-label={tr('automation-edit-rule')}
					title={running ? tr('automation-running-lock') : tr('automation-edit-rule')}>
					<Icon name="pencil" /><span className="scribe-automation-action-label">{tr('automation-edit-rule')}</span>
				</Button>
				{task.status !== 'ended' && (task.rule.kind === 'scheduled' ? <>
					<TaskAction task={task} disabled={pending} onChange={onChange} />
					<Button size="sm" aria-label={tr('automation-run-now')} disabled={running || pending} onClick={onRun}>
						<Icon name="play" /><span className="scribe-automation-action-label">{tr('automation-run-now')}</span>
					</Button>
				</> : task.rule.kind !== 'idle' ? <TaskAction task={task} disabled={pending} onChange={onChange} /> : !running && <Button size="sm" disabled={pending} onClick={() => onChange('cancel')}>
					{tr('automation-cancel-queue')}
				</Button>)}
				<Menu align="end" sideOffset={4} className="scribe-automation-menu" aria-label={tr('automation-more')}
					trigger={<IconButton icon="ellipsis" size="sm" variant="ghost" aria-label={tr('automation-more')} disabled={pending} />}>
					{task.rule.kind === 'idle' && (task.status === 'ended' || !running) &&
						<MenuItem onClick={() => onChange(task.status === 'ended' ? 'requeue' : 'cancel')}>
							<Icon name={task.status === 'ended' ? 'rotate-ccw' : 'x'} />
							{tr(task.status === 'ended' ? 'automation-requeue' : 'automation-cancel-queue')}
						</MenuItem>}
					<MenuItem onClick={onDuplicate}><Icon name="copy" />{tr('automation-duplicate')}</MenuItem>
					<div className="scribe-ui-popup-sep" role="separator" />
					<MenuItem onClick={onDelete}><Icon name="trash-2" />{tr('automation-delete')}</MenuItem>
				</Menu>
			</div>
		</header>
		<Tabs className="scribe-automation-detail-tabs" value={tab}
			onValueChange={(next: unknown) => { if (next === 'rule' || next === 'records') onTab(next); }}>
			<TabList className="scribe-automation-tabs" aria-label={tr('automation-detail-title')}>
				<Tab value="rule">{tr('automation-rule')}</Tab><Tab value="records">{tr('automation-records')}</Tab>
			</TabList>
			<TabPanel value="rule" className="scribe-automation-detail-body">
				<RuleSummary task={task} now={now} queue={queue} conversations={conversations} pending={pending} onEdit={onEdit} />
			</TabPanel>
			<TabPanel value="records" className="scribe-automation-detail-body">
				<Records key={task.id} task={task} now={now} onOpen={onOpenConversation} onOpenNote={onOpenNote} onOpenRewrite={onOpenRewrite} />
			</TabPanel>
		</Tabs>
	</section>;
}

export function AutomationPanel({ plugin, onNavigate }: { plugin: ScribeAiPlugin; onNavigate?: () => void }) {
	const service = plugin.automation;
	const state = useSyncExternalStore(service.subscribe, service.snapshot);
	const sessions = plugin.services.orchestration.sessions;
	const [conversations, setConversations] = useState<ConversationSummary[]>([]);
	const [type, setType] = useState<TypeFilter>('all');
	const [status, setStatus] = useState<StatusFilter>('all');
	const [sort, setSort] = useState<Sort>('default');
	const [query, setQuery] = useState('');
	const [detailId, setDetailId] = useState<string>();
	const [tab, setTab] = useState<DetailsTab>('rule');
	const [pending, setPending] = useState(false);
	const pendingRef = useRef(false);
	const search = useRef<HTMLInputElement>(null);
	const ready = state.status === 'ready';
	const selected = detailId ? state.tasks.find(task => task.id === detailId) : undefined;
	const ended = state.tasks.filter(task => task.status === 'ended');
	const queue = idleQueue(state.tasks);

	useEffect(() => {
		let active = true;
		void sessions.listConversations().then(rows => {
			if (active) setConversations(rows.filter(row => !row.archived && !row.kind));
		}, () => {});
		return () => { active = false; };
	}, [sessions]);

	async function perform<T>(action: () => Promise<T>, onSuccess?: (value: T) => void, failure = tr('automation-action-failed')) {
		if (pendingRef.current) return;
		pendingRef.current = true;
		setPending(true);
		try { onSuccess ? onSuccess(await action()) : await action(); }
		catch { new Notice(failure); }
		finally { pendingRef.current = false; setPending(false); }
	}

	function changeTask(task: AutomationTask, action: TaskChange) {
		void perform(() => service.change(task.id, action), updated => {
			if (action === 'resume' && updated.status === 'ended') new Notice(tr('automation-end-expired'));
			else new Notice(tr(({ pause: 'automation-paused', resume: 'automation-active', cancel: 'automation-queue-cancelled',
				requeue: 'automation-requeued' } as const)[action]));
		});
	}

	function removeTask(task: AutomationTask) {
		confirmAction(plugin.app, {
			title: tr('automation-delete-title'), message: tr('automation-delete-help', { title: task.rule.title }),
			cancelText: tr('cancel'), confirmText: tr('delete'),
			onConfirm: () => perform(() => service.remove(task.id), () => { setDetailId(undefined); new Notice(tr('automation-deleted')); }),
		});
	}

	function clearEnded() {
		confirmAction(plugin.app, {
			title: tr('automation-clear-ended-title'), message: tr('automation-clear-ended-help', { count: ended.length }),
			cancelText: tr('cancel'), confirmText: tr('delete'),
			onConfirm: () => perform(() => service.clearEnded(ended.map(task => task.id)), () => {
				if (selected?.status === 'ended') setDetailId(undefined);
				new Notice(tr('automation-cleared'));
			}),
		});
	}

	function createTask(next: AutomationRule) {
		openAutomationEditor(plugin, { rule: structuredClone(next) }, {
			onSaved: (_task, created) => {
				if (!created) return;
				setType('all');
				setStatus('all');
				setQuery('');
			},
		});
	}

	function editTask(task: AutomationTask) {
		openAutomationEditor(plugin, { rule: structuredClone(task.rule), taskId: task.id });
	}

	function duplicateTask(task: AutomationTask) {
		const rule = task.rule;
		const duplicate = rule.kind === 'note' ? { ...newRule('hook'), title: rule.title, model: rule.model,
			hook: { ...newHook(), folder: rule.folder } } : structuredClone(rule);
		const suffix = tr('automation-duplicate-suffix');
		duplicate.title = [...duplicate.title].slice(0, 120 - [...suffix].length).join('') + suffix;
		createTask(duplicate);
	}

	function runTask(task: AutomationTask) {
		void perform(() => service.run(task.id), started => {
			if (started) new Notice(tr('automation-started', { title: task.rule.title }));
		});
	}

	function openChat() {
		onNavigate?.();
		void plugin.openAutomationChat().catch(() => new Notice(tr('automation-action-failed')));
	}

	useEffect(() => {
		if (detailId && !selected) setDetailId(undefined);
	}, [detailId, selected]);

	const filtered = state.tasks.filter(task => (type === 'all' || task.rule.kind === type || type === 'note' && task.rule.kind === 'hook')
		&& (status === 'all' || task.status === status)
		&& (!query.trim() || [task.rule.title, task.rule.prompt].some(value => value.toLowerCase().includes(query.trim().toLowerCase()))));
	const updatedAt = (task: AutomationTask) => Math.max(task.running?.startedAt ?? 0, task.endedAt ?? 0,
		task.hookRuntime?.running.at(-1)?.startedAt ?? 0, task.runs[0]?.startedAt ?? 0, task.queuedAt);
	const statusRank = (task: AutomationTask) => automationRunning(task) ? 0 : task.status === 'active' ? 1 : task.status === 'paused' ? 2 : 3;
	filtered.sort(sort === 'name' ? (a, b) => a.rule.title.localeCompare(b.rule.title, uiLanguage())
		: sort === 'next' ? (a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) || updatedAt(b) - updatedAt(a)
			: sort === 'updated' ? (a, b) => updatedAt(b) - updatedAt(a)
				: (a, b) => statusRank(a) - statusRank(b) || (a.rule.kind === 'scheduled' ? 0 : 1) - (b.rule.kind === 'scheduled' ? 0 : 1)
					|| (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) || (b.endedAt ?? 0) - (a.endedAt ?? 0) || a.queuedAt - b.queuedAt);
	const waiting = ready && (type === 'all' || type === 'idle') && (status === 'active' || status === 'all') && !query.trim() ? nextIdleNotice(queue, state.now) : undefined;
	const pristine = !state.tasks.length && !query.trim() && type === 'all' && status === 'all';
	const emptyLabel = type === 'all' ? status === 'all' ? tr('automation-no-filtered') : tr('automation-no-status', { status: filterLabel(status) })
		: status === 'all' ? tr('automation-no-type', { type: filterLabel(type) })
			: tr('automation-no-type-status', { status: filterLabel(status), type: filterLabel(type) });

	const taskList = <section className="scribe-automation-list" aria-label={tr('automation-tasks')}>
		<header className="scribe-automation-head">
			<h1 className="scribe-automation-title">{tr('automation-title')}</h1>
			<div className="scribe-automation-head-actions">
				<FilterMenu type={type} status={status} sort={sort} onType={setType} onStatus={setStatus} onSort={setSort} />
				<div className="scribe-automation-search">
					<Icon name="search" />
					<Input ref={search} type="search" aria-label={tr('automation-search')} placeholder={tr('automation-search')}
						value={query} onChange={event => setQuery(event.target.value)} />
					{query && <IconButton variant="ghost" size="sm" icon="x" aria-label={tr('automation-clear-search')}
						onClick={() => { setQuery(''); search.current?.focus(); }} />}
				</div>
					<Menu align="end" sideOffset={4} className="scribe-automation-menu" aria-label={tr('add')}
						trigger={<Button size="sm" variant="primary" disabled={!ready || pending}><Icon name="plus" />{tr('add')}</Button>}>
						<MenuItem onClick={() => createTask(newRule('scheduled'))}>
							<Icon name={kindIcon.scheduled} /><span>{tr('automation-create-scheduled')}<small>{tr('automation-scheduled-help')}</small></span>
						</MenuItem>
						<MenuItem onClick={() => createTask({ ...newRule('hook'), title: tr('automation-note') })}>
							<Icon name={kindIcon.hook} /><span>{tr('automation-create-note')}<small>{tr('automation-note-help')}</small></span>
						</MenuItem>
						<MenuItem onClick={() => createTask(newRule('idle'))}>
							<Icon name={kindIcon.idle} /><span>{tr('automation-create-idle')}<small>{tr('automation-idle-help')}</small></span>
						</MenuItem>
						<div className="scribe-ui-popup-sep" role="separator" />
						<MenuItem onClick={openChat}>
							<Icon name="message-square-text" /><span>{tr('automation-chat')}<small>{tr('automation-chat-help')}</small></span>
						</MenuItem>
					</Menu>
					{ended.length > 0 && <Menu align="end" sideOffset={4} className="scribe-automation-menu" aria-label={tr('automation-more')}
						trigger={<IconButton icon="ellipsis" size="sm" variant="ghost" aria-label={tr('automation-more')} disabled={!ready || pending} />}>
						<MenuItem onClick={clearEnded}><Icon name="trash-2" />{tr('automation-clear-ended')}</MenuItem>
					</Menu>}
			</div>
		</header>
		{waiting && <div className="scribe-automation-idle"><Icon name="coffee" /><span>{idleMessage(waiting, state)}</span></div>}
		<div className="scribe-automation-scroll">
			<div className="scribe-automation-stream">
				{state.status === 'loading' ? <EmptyState role="status"><Spinner />{tr('automation-loading')}</EmptyState>
					: state.status === 'error' ? <div className="scribe-automation-empty" role="alert">
						<h4>{tr('automation-load-error')}</h4><p>{tr('automation-load-error-help')}</p>
						<div className="scribe-automation-empty-actions"><Button size="sm" disabled={pending} onClick={() => void perform(service.load)}>
							<Icon name="refresh-cw" />{tr('automation-retry')}
						</Button></div>
					</div>
					: pristine ? <div className="scribe-automation-empty is-pristine">
						<div className="scribe-automation-hero">
							<Icon className="scribe-automation-hero-icon" name="alarm-clock" size="md" />
							<h2>{tr('automation-empty-heading')}</h2>
							<p>{tr('automation-empty-subtitle')}</p>
						</div>
						<ul className="scribe-automation-reco">
							{templates().map(template => <li key={template.key}>
								<Button variant="ghost" onClick={() => createTask(template.rule)}>
									<Icon name={template.icon} size="md" className="scribe-automation-kind" />
									<b>{template.rule.title}</b><p>{template.description}</p>
								</Button>
							</li>)}
						</ul>
					</div>
					: filtered.length ? <ul className="scribe-automation-rows">
						{filtered.map(task => <ListItem className="scribe-automation-row" key={task.id}>
							<Button variant="ghost" className="scribe-automation-row-main" title={task.rule.title}
								aria-label={`${task.rule.title} · ${taskSummary(task, state.now, queue)}`}
								onClick={() => { setTab('rule'); setDetailId(task.id); }}>
								<Icon className="scribe-automation-kind" name={kindIcon[task.rule.kind]} />
								<span className="scribe-automation-row-text">
									<span className="scribe-automation-row-title">{task.rule.title}</span>
									<span className="scribe-automation-row-meta">{taskSummary(task, state.now, queue)}</span>
								</span>
								<Icon className="scribe-automation-row-chevron" name="chevron-right" />
							</Button>
						</ListItem>)}
					</ul>
					: <div className="scribe-automation-empty" role="status">
						<h4>{query.trim() ? tr('automation-no-match') : emptyLabel}</h4>
						<p>{query.trim() ? tr('automation-no-match-help', { query: query.trim() })
							: tr(status === 'ended' ? 'automation-no-ended-help' : 'automation-no-filtered-help')}</p>
						<div className="scribe-automation-empty-actions">{query.trim()
							? <Button size="sm" onClick={() => setQuery('')}>{tr('automation-clear-search')}</Button>
							: <Button size="sm" onClick={() => { setStatus('all'); setType('all'); }}>{tr('automation-show-all')}</Button>}</div>
					</div>}
			</div>
		</div>
	</section>;

	const detail = selected && <TaskDetail key={selected.id} task={selected} now={state.now} queue={queue} conversations={conversations}
		pending={pending} tab={tab} onTab={setTab} onBack={() => setDetailId(undefined)}
		onChange={action => changeTask(selected, action)} onRun={() => runTask(selected)} onEdit={() => editTask(selected)}
		onDuplicate={() => duplicateTask(selected)} onDelete={() => removeTask(selected)}
		onOpenConversation={id => { onNavigate?.(); void plugin.openLinkedConversation({ conversationId: id }); }}
		onOpenRewrite={id => { void rewriteDirectory(plugin.services.paths.data, id).then(openSystemDirectory)
			.catch(() => new Notice(tr('the-data-directory-is-unavailable-check-the-vault'))); }}
		onOpenNote={path => { onNavigate?.(); void plugin.app.workspace.openLinkText(path, '', false); }} />;
	return <div ref={onNavigate ? undefined : chatStatusBarSpace} className="scribe-automation-stage">
		<div className="scribe-automation" data-pane={detail ? 'detail' : 'list'}>
			{detail ?? taskList}
		</div>
	</div>;
}

export function openAutomationModal(plugin: ScribeAiPlugin, onClose: () => void): Modal {
	const modal = new Modal(plugin.app);
	modal.modalEl.addClass('scribe-automation-modal');
	modal.setTitle(tr('automation-title'));
	const root = createModalContentRoot(modal, plugin.app.keymap);
	modal.onClose = () => { root.unmount(); onClose(); };
	modal.open();
	root.render(<AutomationPanel plugin={plugin} onNavigate={() => modal.close()} />);
	return modal;
}

export class AutomationView extends ItemView {
	private root?: ReturnType<typeof createHostContentRoot>;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: ScribeAiPlugin) { super(leaf); }

	override getViewType() { return AUTOMATION_VIEW; }
	override getDisplayText() { return tr('automation-title'); }
	override getIcon() { return AUTOMATION_ICON; }

	override async onOpen() {
		this.root = createHostContentRoot(this.contentEl, {
			root: this.contentEl,
			keyboard: { keymap: this.plugin.app.keymap, parentScope: this.scope ?? this.plugin.app.scope },
		});
		this.root.render(<AutomationPanel plugin={this.plugin} />);
	}

	override async onClose() { this.root?.unmount(); this.root = undefined; }
}
