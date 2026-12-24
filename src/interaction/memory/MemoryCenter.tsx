import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Notice } from 'obsidian';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { EmptyState } from '../../ui/EmptyState';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import { Spinner } from '../../ui/Spinner';
import { Tab, TabList, TabPanel, Tabs } from '../../ui/Tabs';
import type { MemoryCategory, MemoryEntry, MemoryStatus } from '../../orchestration/memory/types';
import { normalizeMemoryRecallSettings, normalizeMemoryRetrospectiveSettings } from '../../orchestration/memory/settings';
import { tr } from '../locales/translate';
import {
	confirmMemoryAction,
	openCrossWorkspacePicker,
	openEntryEditor,
	openMemoryModal,
	openSourceOriginal,
} from './MemoryDialogs';
import { HistoryRetrospectiveContent } from './MemoryHistoryPreview';
import { MemoryHistoryTab } from './MemoryHistoryTab';
import { MemoryChangesPanel, MemorySuggestionsPanel } from './MemorySuggestionsTab';
import {
	categoryLabel,
	entrySourceSummary,
	formatDateTime,
	listMemoryWorkspaces,
	memoryErrorText,
	memoryFieldLabel,
	memoryWorkspaceRoot,
	messageOf,
	scopeLabel,
	sourceKindLabel,
	statusLabel,
	statusTone,
	type MemoryHost,
	type WorkspaceEntry,
} from './memoryCommon';

export type MemoryCenterTab = 'preferences' | 'decisions' | 'experiences' | 'history' | 'pending' | 'suggestions' | 'changes';

const TAB_ORDER: readonly MemoryCenterTab[] = ['preferences', 'decisions', 'experiences', 'history', 'pending', 'suggestions', 'changes'];
const CATEGORY_BY_TAB: Partial<Record<MemoryCenterTab, MemoryCategory>> = {
	preferences: 'preference', decisions: 'decision', experiences: 'experience',
};
const PENDING_STATUSES: readonly MemoryStatus[] = ['pending', 'pending-validation', 'conflict'];

function tabForCategory(category: MemoryCategory): MemoryCenterTab {
	return category === 'preference' ? 'preferences' : category === 'decision' ? 'decisions' : 'experiences';
}

function tabLabel(tab: MemoryCenterTab): string {
	const keys = {
		preferences: 'memory-tab-preferences', decisions: 'memory-tab-decisions', experiences: 'memory-tab-experiences',
		history: 'memory-tab-history', pending: 'memory-tab-pending', suggestions: 'memory-tab-suggestions', changes: 'memory-tab-changes',
	} as const;
	return tr(keys[tab]);
}

function statusFilterValues() {
	return ['all', 'active', 'pending', 'disabled', 'deleted', 'invalid'] as const;
}

type StatusFilter = ReturnType<typeof statusFilterValues>[number];

function statusesFor(filter: StatusFilter): MemoryStatus[] | undefined {
	if (filter === 'all') return undefined;
	if (filter === 'pending') return [...PENDING_STATUSES];
	if (filter === 'invalid') return ['invalid', 'superseded'];
	return [filter];
}

function matchesLocal(entry: MemoryEntry, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return [
		entry.title, entry.summary, entry.tags.join(' '), entry.conditions.join(' '), entry.experience.success,
		entry.experience.steps.join(' '), entry.failures.join(' '), entry.result, entry.verification, entry.notes, entry.id,
	].join('\n').toLowerCase().includes(needle);
}

function monthKey(at: number): string {
	const date = new Date(at);
	return `${date.getFullYear()}-${date.getMonth()}`;
}

interface MemoryFeedback {
	active: number;
	pending: number;
	disabled: number;
	recallBudget: number;
	recallLimit: number;
	learning: string;
	consolidation: string;
	monthCalls: number;
	monthTokens: number;
	totalCalls: number;
	totalTokens: number;
	monthCost: number;
	totalCost: number;
	monthCostKnown: boolean;
	totalCostKnown: boolean;
}

function useMemoryFeedback(host: MemoryHost, workspacePath: string, revision: number): MemoryFeedback | undefined {
	const [feedback, setFeedback] = useState<MemoryFeedback>();
	useEffect(() => {
		let live = true;
		const services = host.services;
		const store = services.longTermMemory;
		const retro = normalizeMemoryRetrospectiveSettings(services.settings.memory?.retrospective);
		const masterEnabled = services.settings.memory?.enabled === true;
		const recall = normalizeMemoryRecallSettings(services.settings.memory?.recall);
		setFeedback(undefined);
		void (async () => {
			let active = 0, pending = 0, disabled = 0;
			if (store) {
				try {
					const memoryStore = await store.storeFor(workspacePath);
					const entries = await memoryStore.list({ includeDeleted: true });
					for (const entry of entries) {
						if (entry.status === 'active') active += 1;
						else if (entry.status === 'disabled') disabled += 1;
						else if (PENDING_STATUSES.includes(entry.status)) pending += 1;
					}
				} catch { /* 统计失败不影响管理操作。 */ }
			}
			const retroStatus = services.memoryRetrospective?.status();
			let learning = tr('memory-feedback-learning-off');
			if (masterEnabled && retro.enabled) {
				if (!retro.authorized) learning = tr('memory-feedback-learning-unauthorized');
				else if (retro.paused || retroStatus?.paused) learning = tr('memory-feedback-learning-paused');
				else if (retroStatus?.quota) learning = tr('memory-feedback-learning-quota');
				else if (retroStatus && !retroStatus.active && !retroStatus.processing) learning = tr('memory-retro-status-inactive');
				else learning = tr('memory-feedback-learning-line', {
					pending: retroStatus?.queue.pending ?? 0, failed: retroStatus?.queue.failed ?? 0,
					day: retroStatus?.usage.dayCalls ?? 0, month: retroStatus?.usage.monthCalls ?? 0,
				});
			}
			let consolidation = tr('memory-feedback-not-run');
			try {
				const consolidationStatus = await services.memoryConsolidation?.status({ workspacePath });
				if (consolidationStatus) consolidation = tr('memory-feedback-consolidation-line', {
					pending: consolidationStatus.pending, merges: consolidationStatus.merges,
					confirmed: consolidationStatus.confirmed, ignored: consolidationStatus.ignored,
				});
			} catch { /* 整理状态读取失败保持默认文案。 */ }
			let monthCalls = 0, monthTokens = 0, totalCalls = 0, totalTokens = 0;
			let monthCost = 0, totalCost = 0, monthCostKnown = true, totalCostKnown = true;
			try {
				const records = (await services.usageLedger?.load() ?? []).filter(record => record.kind === 'memory-retro');
				const currentMonth = monthKey(Date.now());
				for (const record of records) {
					totalCalls += 1;
					totalTokens += record.total ?? 0;
					if (record.cost === undefined) totalCostKnown = false;
					else totalCost += record.cost;
					if (monthKey(record.at) === currentMonth) {
						monthCalls += 1;
						monthTokens += record.total ?? 0;
						if (record.cost === undefined) monthCostKnown = false;
						else monthCost += record.cost;
					}
				}
			} catch { monthCostKnown = false; totalCostKnown = false; }
			if (live) setFeedback({
				active, pending, disabled, recallBudget: recall.budgetTokens, recallLimit: recall.limit,
				learning, consolidation, monthCalls, monthTokens, totalCalls, totalTokens,
				monthCost, totalCost, monthCostKnown, totalCostKnown,
			});
		})();
		return () => { live = false; };
	}, [host, workspacePath, revision]);
	return feedback;
}

function EntryDetail({ host, workspacePath, entry, readOnly, onChanged, onOpenEditor }: {
	host: MemoryHost; workspacePath: string; entry: MemoryEntry; readOnly: boolean;
	onChanged: () => void | Promise<void>; onOpenEditor: (entry: MemoryEntry) => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [superseded, setSuperseded] = useState<MemoryEntry[]>([]);
	const [supersededLoading, setSupersededLoading] = useState(() => !readOnly && entry.supersedes.length > 0);
	const services = host.services;
	useEffect(() => {
		let live = true;
		setSuperseded([]);
		if (readOnly || !entry.supersedes.length || !services.longTermMemory) { setSupersededLoading(false); return; }
		setSupersededLoading(true);
		void services.longTermMemory.storeFor(workspacePath).then(store => Promise.all(entry.supersedes.map(id => store.get(id).catch(() => undefined))))
			.then(rows => { if (live) setSuperseded(rows.filter((row): row is MemoryEntry => Boolean(row))); })
			.catch(() => { if (live) setSuperseded([]); })
			.finally(() => { if (live) setSupersededLoading(false); });
		return () => { live = false; };
	}, [entry, workspacePath, services, readOnly]);
	const run = async (action: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		setError('');
		try {
			await action();
		} catch (cause) {
			setError(memoryErrorText(cause));
		} finally {
			await Promise.resolve(onChanged()).catch(() => undefined);
			setBusy(false);
		}
	};
	const expectation = () => ({ expectedVersion: entry.version, expectedHash: entry.fileHash });
	const store = async () => {
		if (!services.longTermMemory) throw new Error(tr('memory-unavailable'));
		return services.longTermMemory.storeFor(workspacePath);
	};
	const afterRemoval = async (id: string) => {
		try { await services.memoryConsolidation?.cleanup({ workspacePath, entryIds: [id] }); } catch { /* 清理失败如实显示在下一步。 */ }
		try { await services.memoryConsolidation?.reconcile({ workspacePath }); } catch { /* 来源重算失败不吞掉删除结果。 */ }
		try { await services.longTermMemory?.pruneVectors(); } catch { /* 向量清理失败不影响记忆删除。 */ }
	};
	const confirmEntry = () => run(async () => {
		const expectedCandidate = expectation();
		let supersedeExpectations: Record<string, { expectedVersion: number; expectedHash: string }> | undefined;
		if (entry.supersedes.length) {
			if (supersededLoading) throw new Error(tr('memory-supersedes-loading'));
			const byId = new Map(superseded.map(old => [old.id, old]));
			supersedeExpectations = {};
			for (const id of entry.supersedes) {
				const old = byId.get(id);
				if (!old || old.status !== 'active' || old.supersededBy) {
					throw new Error(tr('memory-supersedes-changed'));
				}
				supersedeExpectations[id] = { expectedVersion: old.version, expectedHash: old.fileHash };
			}
			const titles = superseded.map(item => item.title).join(' · ') || entry.supersedes.join(' · ');
			const ok = await confirmMemoryAction(host, tr('memory-confirm-supersede-title'),
				tr('memory-confirm-supersede-message', { replace: titles }), tr('memory-confirm-supersede-action'));
			if (!ok) return;
		}
		await (await store()).confirm(entry.id, expectedCandidate, supersedeExpectations ? { supersede: supersedeExpectations } : undefined);
		void services.memoryConsolidation?.run({ workspacePath }).catch(() => undefined);
	});
	const togglePinned = () => run(async () => {
		if (entry.category === 'experience') return;
		await (await store()).update(entry.id, { pinned: !entry.pinned }, expectation());
	});
	const rejectEntry = () => run(async () => {
		if (!await confirmMemoryAction(host, tr('memory-reject-title'), tr('memory-reject-confirm'), tr('memory-reject'))) return;
		await (await store()).reject(entry.id, expectation());
		await afterRemoval(entry.id);
		void services.memoryConsolidation?.run({ workspacePath }).catch(() => undefined);
	});
	const disableEntry = () => run(async () => {
		await (await store()).disable(entry.id, expectation());
		void services.memoryConsolidation?.run({ workspacePath }).catch(() => undefined);
	});
	const restoreEntry = () => run(async () => {
		await (await store()).restore(entry.id, expectation());
		void services.memoryConsolidation?.run({ workspacePath }).catch(() => undefined);
	});
	const deleteEntry = () => run(async () => {
		if (!await confirmMemoryAction(host, tr('memory-delete-title'), tr('memory-delete-confirm-new'), tr('memory-delete'))) return;
		await (await store()).delete(entry.id, expectation());
		await afterRemoval(entry.id);
	});
	const purgeEntry = () => run(async () => {
		if (!await confirmMemoryAction(host, tr('memory-purge-title'), tr('memory-purge-confirm'), tr('memory-purge'))) return;
		await (await store()).purge(entry.id, expectation());
		await afterRemoval(entry.id);
	});
	const openMarkdown = async () => {
		try {
			const file = host.app.vault.getFileByPath?.(entry.path);
			if (!file) { new Notice(tr('memory-open-missing')); return; }
			await host.app.workspace.getLeaf(false).openFile(file);
		} catch (cause) { new Notice(messageOf(cause, tr('memory-open-failed'))); }
	};
	return <article className="scribe-memory-detail" aria-label={entry.title}>
		<div className="scribe-source-row">
			<h3><bdi>{entry.title}</bdi></h3>
			<div className="scribe-source-controls">
				<Badge tone={statusTone(entry.status)}>{statusLabel(entry.status)}</Badge>
				<Badge>{categoryLabel(entry.category)}</Badge>
				<Badge>{scopeLabel(entry)}</Badge>
				{entry.pinned && <Badge tone="active">{tr('memory-pinned-badge')}</Badge>}
				{readOnly && <Badge tone="stopped">{tr('memory-cross-readonly-badge')}</Badge>}
			</div>
		</div>
		<p className="scribe-source-help">
			{tr('memory-entry-meta', { version: entry.version, time: formatDateTime(entry.updatedAt) })} · <bdi>{entry.path}</bdi>
		</p>
		{error && <p className="scribe-source-help" role="alert">{error}</p>}
		<div className="scribe-source-controls">
			{!readOnly && <Button size="sm" disabled={busy || !services.longTermMemory} onClick={() => onOpenEditor(entry)}>{tr('memory-edit')}</Button>}
			{!readOnly && entry.category !== 'experience' && <Button size="sm" disabled={busy || !services.longTermMemory}
				aria-pressed={Boolean(entry.pinned)} onClick={() => void togglePinned()}>
				{entry.pinned ? tr('memory-unpin') : tr('memory-pin')}
			</Button>}
			<Button size="sm" disabled={busy} onClick={() => void openMarkdown()}>{tr('memory-open-markdown')}</Button>
			{!readOnly && (entry.status === 'pending' || entry.status === 'pending-validation') && <>
				<Button size="sm" variant="primary" disabled={busy} onClick={() => void confirmEntry()}>{tr('memory-confirm')}</Button>
				<Button size="sm" variant="danger" disabled={busy} onClick={() => void rejectEntry()}>{tr('memory-reject')}</Button>
			</>}
			{!readOnly && entry.status === 'active' && <Button size="sm" disabled={busy} onClick={() => void disableEntry()}>{tr('memory-disable')}</Button>}
			{!readOnly && entry.status === 'disabled' && <Button size="sm" disabled={busy} onClick={() => void restoreEntry()}>{tr('memory-restore')}</Button>}
			{!readOnly && entry.status !== 'deleted' && <Button size="sm" variant="danger" disabled={busy} onClick={() => void deleteEntry()}>{tr('memory-delete')}</Button>}
			{!readOnly && <Button size="sm" variant="danger" disabled={busy} onClick={() => void purgeEntry()}>{tr('memory-purge')}</Button>}
		</div>
		{(entry.status === 'conflict' || (PENDING_STATUSES.includes(entry.status) && /冲突/u.test(entry.notes))) && <p className="scribe-source-help" role="status">{tr('memory-conflict-hint')}</p>}
		<section className="scribe-memory-detail-section">
			{entry.summary && <p className="scribe-memory-text">{entry.summary}</p>}
			{entry.tags.length > 0 && <p className="scribe-source-help">{tr('memory-field-tags')}: {entry.tags.join(' · ')}</p>}
			{entry.conditions.length > 0 && <p className="scribe-source-help">{tr('memory-field-conditions')}: {entry.conditions.join(' · ')}</p>}
			{entry.experience.success && <p><strong>{tr('memory-field-success')}</strong> {entry.experience.success}</p>}
			{entry.experience.steps.length > 0 && <p><strong>{tr('memory-field-steps')}</strong> {entry.experience.steps.join(' → ')}</p>}
			{entry.failures.length > 0 && <p><strong>{tr('memory-field-failures')}</strong> {entry.failures.join(' · ')}</p>}
			{entry.result && <p><strong>{tr('memory-field-result')}</strong> {entry.result}</p>}
			{entry.verification && <p><strong>{tr('memory-field-verification')}</strong> {entry.verification}</p>}
			{entry.notes && <p className="scribe-memory-text"><strong>{tr('memory-field-notes')}</strong> {entry.notes}</p>}
		</section>
		{entry.supersedes.length > 0 && <section className="scribe-memory-detail-section scribe-memory-supersedes">
			<h4>{tr('memory-supersedes-title')}</h4>
			<p className="scribe-source-help">{tr('memory-supersedes-note')}</p>
			{superseded.map(old => <div key={old.id} className="scribe-memory-superseded-old">
				<strong><bdi>{old.title}</bdi></strong>
				<p className="scribe-memory-text">{old.summary}</p>
				{[
					['title', old.title, entry.title], ['summary', old.summary, entry.summary],
					['conditions', old.conditions.join(' · '), entry.conditions.join(' · ')],
					['success', old.experience.success, entry.experience.success],
					['steps', old.experience.steps.join(' → '), entry.experience.steps.join(' → ')],
					['result', old.result, entry.result], ['verification', old.verification, entry.verification],
					['notes', old.notes, entry.notes],
				].filter(([, before, after]) => before !== after).map(([field, before, after]) => <p key={field} className="scribe-source-help">
					<strong>{memoryFieldLabel(String(field))}</strong>: {before || '—'} → {after || '—'}
				</p>)}
			</div>)}
			{supersededLoading && <p className="scribe-source-help" role="status"><Spinner /> {tr('memory-loading')}</p>}
			{!supersededLoading && superseded.length < entry.supersedes.length && <p className="scribe-source-help">{tr('memory-supersedes-missing', { ids: entry.supersedes.join(' · ') })}</p>}
		</section>}
		<section className="scribe-memory-detail-section">
			<h4>{tr('memory-sources-title')} · {entrySourceSummary(entry)}</h4>
			{!entry.evidence.length && <p className="scribe-source-help">{tr('memory-sources-none')}</p>}
			{entry.evidence.map(item => <div key={item.id} className="scribe-memory-source-row">
				<div className="scribe-source-controls">
					<Badge tone={item.active ? 'done' : 'stopped'}>{item.active ? tr('memory-source-active') : tr('memory-source-withdrawn')}</Badge>
					<span className="scribe-source-help">{sourceKindLabel(item.source.kind)} · <bdi>{item.source.conversationId}</bdi>
						{item.source.taskId ? ' · ' + item.source.taskId : ''}{item.source.messageId ? ' · ' + item.source.messageId : ''}
					</span>
					<Button size="sm" variant="ghost" onClick={() => openSourceOriginal(host, item.source)}>{tr('memory-source-view')}</Button>
					{item.active && host.openLinkedConversation && item.source.taskId && <Button size="sm" variant="ghost"
						onClick={() => host.openLinkedConversation?.({ conversationId: item.source.conversationId }, item.source.taskId)}>
						{tr('memory-locate')}
					</Button>}
				</div>
				{item.withdrawnReason && <p className="scribe-source-help">{tr('memory-source-withdrawn-reason', { reason: item.withdrawnReason })}</p>}
			</div>)}
		</section>
	</article>;
}

export function MemoryCenterContent({ host, close, initialTab = 'preferences', initialWorkspacePath, initialEntryId }: {
	host: MemoryHost; close?: () => void; initialTab?: MemoryCenterTab;
	initialWorkspacePath?: string; initialEntryId?: string;
}) {
	const idPrefix = useId();
	const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
	const [workspacePath, setWorkspacePath] = useState(() => {
		try { return initialWorkspacePath ? initialWorkspacePath : memoryWorkspaceRoot(host.app); }
		catch { return initialWorkspacePath ?? ''; }
	});
	const [tab, setTab] = useState<MemoryCenterTab>(initialTab);
	const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialTab === 'pending' ? 'pending' : 'all');
	const [query, setQuery] = useState('');
	const [entries, setEntries] = useState<MemoryEntry[]>([]);
	const [selectedId, setSelectedId] = useState(initialEntryId ?? '');
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState('');
	const [actionError, setActionError] = useState('');
	const [targetError, setTargetError] = useState('');
	const [revision, setRevision] = useState(0);
	const [crossPaths, setCrossPaths] = useState<string[]>();
	const [undoing, setUndoing] = useState(false);
	const refreshWaiters = useRef<Array<() => void>>([]);
	const refresh = useCallback(() => setRevision(value => value + 1), []);
	const refreshEntries = useCallback(() => new Promise<void>(resolve => {
		refreshWaiters.current.push(resolve);
		setRevision(value => value + 1);
	}), []);
	const settleRefreshWaiters = () => {
		for (const resolve of refreshWaiters.current.splice(0)) resolve();
	};
	const initialWorkspaceRef = useRef(workspacePath);
	const workspaceRef = useRef(workspacePath);
	workspaceRef.current = workspacePath;
	const initialEntryDone = useRef(false);
	const targetRef = useRef<{ id: string; workspace: string; category?: MemoryCategory; missing: boolean } | null>(
		initialEntryId ? { id: initialEntryId, workspace: initialWorkspaceRef.current, missing: false } : null,
	);
	const lastContextKey = useRef('');
	const resetContext = (nextWorkspace?: string) => {
		targetRef.current = null;
		if (nextWorkspace !== undefined) setWorkspacePath(nextWorkspace);
		setEntries([]);
		setSelectedId('');
		setLoadError('');
		setActionError('');
		setTargetError('');
		setLoading(true);
	};

	// 工作区列表只初始化一次；用户之后切换上下文时不得被迟到的列表结果改回初始值。
	useEffect(() => {
		let live = true;
		void listMemoryWorkspaces(host.services, initialWorkspaceRef.current || host.workspacePath).then((rows) => {
			if (!live) return;
			setWorkspaces(rows);
			setWorkspacePath(current => {
				if (rows.some(row => row.path === current)) return current;
				const requested = initialWorkspaceRef.current;
				if (requested) {
					const match = rows.find(row => row.path === requested);
					if (match) return match.path;
				}
				return rows[0]?.path ?? current;
			});
		}).catch(() => undefined);
		return () => { live = false; };
	}, [host]);

	// 聊天入口的初始条目只定位一次，后续切换工作区不能被过期异步结果拉回。
	useEffect(() => {
		if (!initialEntryId || initialEntryDone.current || !host.services.longTermMemory) return;
		const target = targetRef.current;
		if (!target) return;
		initialEntryDone.current = true;
		let live = true;
		const targetWorkspace = target.workspace;
		const markMissing = () => {
			target.missing = true;
			setTargetError(tr('memory-center-target-missing'));
			setSelectedId('');
		};
		void host.services.longTermMemory.storeFor(targetWorkspace).then(store => store.get(initialEntryId)).then((entry) => {
			if (!live || workspaceRef.current !== targetWorkspace) return;
			if (!entry) { markMissing(); return; }
			target.category = entry.category;
			setTab(tabForCategory(entry.category));
			setStatusFilter('all');
			setSelectedId(entry.id);
			setTargetError('');
		}).catch(() => { if (live && workspaceRef.current === targetWorkspace) markMissing(); });
		return () => { live = false; };
	}, [host, initialEntryId, workspacePath]);

	const category = CATEGORY_BY_TAB[tab];
	const crossMode = Boolean(crossPaths?.length);
	const visibleTabs = useMemo(() => crossMode ? TAB_ORDER.filter(value => value !== 'pending') : TAB_ORDER, [crossMode]);
	useEffect(() => {
		if (!crossMode) return;
		if (tab === 'pending') setTab('preferences');
		if (statusFilter !== 'all') setStatusFilter('all');
	}, [crossMode, tab, statusFilter]);
	const contextKey = JSON.stringify([workspacePath, crossPaths ?? null, tab]);
	useEffect(() => {
		if (tab === 'history' || tab === 'suggestions' || tab === 'changes') {
			lastContextKey.current = contextKey;
			setLoading(false);
			setEntries([]);
			setSelectedId('');
			setLoadError('');
			settleRefreshWaiters();
			return;
		}
		const contextChanged = lastContextKey.current !== contextKey;
		lastContextKey.current = contextKey;
		if (contextChanged) {
			setEntries([]);
			const target = targetRef.current;
			const preservingTarget = Boolean(target?.category && tabForCategory(target.category) === tab);
			if (!preservingTarget) setSelectedId('');
			setLoadError('');
			setLoading(true);
		}
		const controller = new AbortController();
		let live = true;
		const statuses = tab === 'pending' ? [...PENDING_STATUSES] : statusesFor(statusFilter);
		const timer = window.setTimeout(() => {
			void (async () => {
				try {
					let rows: MemoryEntry[] = [];
					if (crossMode && crossPaths?.length) {
						if (!host.services.longTermMemory) throw new Error(tr('memory-unavailable'));
						const result = await host.services.longTermMemory.readExplicit({
							workspacePaths: crossPaths,
							authorize: path => crossPaths.includes(path),
							...(category ? { categories: [category] } : {}),
							...(query.trim() ? { query: query.trim() } : {}),
							limit: 100,
							signal: controller.signal,
						});
						rows = result.entries;
					} else {
						if (!host.services.longTermMemory) throw new Error(tr('memory-unavailable'));
						const store = await host.services.longTermMemory.storeFor(workspacePath);
						await store.refresh().catch(() => undefined);
						rows = await store.list({
							...(category ? { categories: [category] } : {}),
							...(statuses ? { statuses } : { includeDeleted: true }),
							...(query.trim() ? { text: query.trim() } : {}),
						});
					}
					if (!live || controller.signal.aborted) return;
					const filtered = rows.filter(entry => matchesLocal(entry, query));
					setEntries(filtered);
					setLoadError('');
					const target = targetRef.current;
					if (target) {
						if (target.missing) { setSelectedId(''); return; }
						if (!target.category) { setSelectedId(current => current === target.id ? current : ''); return; }
						const targetTab = tabForCategory(target.category);
						if (tab === targetTab) {
							if (filtered.some(entry => entry.id === target.id)) {
								targetRef.current = null;
								setTargetError('');
								setSelectedId(target.id);
								return;
							}
							targetRef.current = null;
							setTargetError(tr('memory-center-target-missing'));
							setSelectedId('');
							return;
						}
						setSelectedId(current => current === target.id ? current : '');
						return;
					}
					setSelectedId(current => current && filtered.some(entry => entry.id === current) ? current : filtered[0]?.id ?? '');
				} catch (cause) {
					if (live && !controller.signal.aborted) {
						// 读取失败时清空旧列表与选择，避免残留上一上下文的编辑入口。
						setEntries([]);
						setSelectedId('');
						setLoadError(memoryErrorText(cause));
					}
				} finally {
					if (live && !controller.signal.aborted) {
						setLoading(false);
						settleRefreshWaiters();
					}
				}
			})();
		}, 120);
		return () => { live = false; window.clearTimeout(timer); controller.abort(); };
	}, [host, workspacePath, tab, category, statusFilter, query, revision, crossMode, crossPaths, initialEntryId]);

	const selected = useMemo(() => entries.find(entry => entry.id === selectedId), [entries, selectedId]);
	const feedback = useMemoryFeedback(host, workspacePath, revision);
	const historyWorkspacesSlot = crossMode ? undefined : <div className="scribe-source-controls">
		<Button size="sm" variant="primary" disabled={!host.services.memoryRetrospective}
			onClick={() => openMemoryModal(host, tr('memory-retro-title'), 'scribe-memory-manager', (dialogClose) =>
				<HistoryRetrospectiveContent host={host} close={dialogClose} defaultWorkspace={workspacePath}
					workspaces={workspaces} onQueued={refresh} />)}>
			{tr('memory-retro-open')}
		</Button>
		<span className="scribe-source-help">{tr('memory-history-note')}</span>
	</div>;
	const tabContent = (value: MemoryCenterTab) => <>
			{value === 'history' && <MemoryHistoryTab host={host} workspacePath={workspacePath}
				workspacePaths={crossMode ? crossPaths : undefined} readOnly={crossMode}
				workspaces={workspaces} workspacesSlot={historyWorkspacesSlot} />}
			{value === 'suggestions' && <MemorySuggestionsPanel host={host} workspacePath={workspacePath}
				workspacePaths={crossMode ? crossPaths : undefined} readOnly={crossMode}
				revision={revision} onChanged={refresh} />}
			{value === 'changes' && <MemoryChangesPanel host={host} workspacePath={workspacePath}
				workspacePaths={crossMode ? crossPaths : undefined} revision={revision} />}
			{['preferences', 'decisions', 'experiences', 'pending'].includes(value) && <>
				<div className="scribe-source-controls">
					<Input type="search" aria-label={tr('memory-center-search')} placeholder={tr('memory-center-search')}
						value={query} onChange={event => setQuery(event.currentTarget.value)} />
					{!crossMode && value !== 'pending' && <Select aria-label={tr('memory-center-status-filter')} value={statusFilter}
						onValueChange={(next) => {
							const accepted = statusFilterValues().find(item => item === next);
							if (accepted) setStatusFilter(accepted);
						}}>
						<SelectOption value="all">{tr('memory-center-status-all')}</SelectOption>
						<SelectOption value="active">{tr('memory-status-active')}</SelectOption>
						<SelectOption value="pending">{tr('memory-center-status-pending')}</SelectOption>
						<SelectOption value="disabled">{tr('memory-status-disabled')}</SelectOption>
						<SelectOption value="invalid">{tr('memory-center-status-invalid')}</SelectOption>
						<SelectOption value="deleted">{tr('memory-status-deleted')}</SelectOption>
					</Select>}
					{!crossMode && <Button size="sm" variant="primary" disabled={!host.services.longTermMemory}
						onClick={() => openEntryEditor(host, workspacePath, undefined, () => { refresh(); })}>
						{tr('memory-create')}
					</Button>}
				</div>
				<DialogBody aria-busy={loading} className="scribe-memory-center-body">
					{loading ? <p role="status"><Spinner /> {tr('memory-loading')}</p> : <>
						{!entries.length && <EmptyState>{crossMode ? tr('memory-cross-empty') : tr('memory-center-empty')}</EmptyState>}
						<div className="scribe-memory-center-layout">
							<ul className="scribe-memory-list" aria-label={tr('memory-center-list')}>
								{entries.map(entry => <li key={entry.id}>
									<Button size="sm" variant={entry.id === selectedId ? 'primary' : 'ghost'}
										className="scribe-memory-list-row" aria-label={entry.title}
										aria-pressed={entry.id === selectedId}
										onClick={() => { targetRef.current = null; setTargetError(''); setSelectedId(entry.id); }}>
										<span className="scribe-memory-list-main">
											<bdi>{entry.title}</bdi>
											<small>{categoryLabel(entry.category)} · {formatDateTime(entry.updatedAt)}</small>
										</span>
										<div className="scribe-memory-list-badges">
											{entry.pinned && <Badge tone="active">{tr('memory-pinned-badge')}</Badge>}
											<Badge tone={statusTone(entry.status)}>{statusLabel(entry.status)}</Badge>
										</div>
									</Button>
								</li>)}
							</ul>
							<div className="scribe-memory-detail-panel">
								{selected
									? <EntryDetail key={`${workspacePath}:${selected.id}:${crossMode}`} host={host} workspacePath={workspacePath} entry={selected} readOnly={crossMode}
										onChanged={refreshEntries} onOpenEditor={(entry) => openEntryEditor(host, workspacePath, entry, () => refresh())} />
									: !loading && <EmptyState>{tr('memory-center-select')}</EmptyState>}
							</div>
						</div>
					</>}
				</DialogBody>
			</>}
		</>;

	const undoLast = async () => {
		if (undoing || !host.services.longTermMemory) return;
		setUndoing(true);
		setActionError('');
		try {
			const store = await host.services.longTermMemory.storeFor(workspacePath);
			const preview = await store.lastUndo();
			if (!preview || !preview.entries.length) { new Notice(tr('memory-undo-none')); return; }
			const ok = await confirmMemoryAction(host, tr('memory-undo-title'),
				tr('memory-undo-confirm', { n: preview.entries.length }), tr('memory-undo'));
			if (!ok) return;
			await store.undo({ operationId: preview.operationId, versions: preview.versions });
			void host.services.memoryConsolidation?.run({ workspacePath }).catch(() => undefined);
			refresh();
		} catch (cause) {
			setActionError(memoryErrorText(cause));
			refresh();
		} finally { setUndoing(false); }
	};

	const chooseCrossWorkspace = async () => {
		const picked = await openCrossWorkspacePicker(host, workspaces, crossPaths ?? [workspacePath], true);
		if (picked === undefined) return;
		resetContext();
		setCrossPaths(picked.length ? picked : undefined);
	};

	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-memory-center">
		<div className="scribe-memory-center-header">
			<div className="scribe-source-controls">
				<label className="scribe-memory-workspace-picker">
					<span>{tr('memory-center-workspace')}</span>
					<Select aria-label={tr('memory-center-workspace')} value={workspacePath} disabled={crossMode}
						onValueChange={(value) => {
							if (typeof value === 'string' && workspaces.some(row => row.path === value) && value !== workspacePath) {
								setCrossPaths(undefined);
								resetContext(value);
							}
						}}>
						{workspaces.map(row => <SelectOption key={row.path} value={row.path}>
							{row.root ? tr('memory-workspace-root', { path: row.path }) : row.path}
						</SelectOption>)}
						{!workspaces.some(row => row.path === workspacePath) && workspacePath && <SelectOption value={workspacePath}>{workspacePath}</SelectOption>}
					</Select>
				</label>
				<Button size="sm" variant={crossMode ? 'primary' : 'default'} onClick={() => void chooseCrossWorkspace()}>
					{crossMode ? tr('memory-cross-edit') : tr('memory-cross-open')}
				</Button>
				{crossMode && <Button size="sm" onClick={() => { setCrossPaths(undefined); resetContext(); }}>{tr('memory-cross-exit')}</Button>}
				{!crossMode && <Button size="sm" disabled={undoing || !host.services.longTermMemory}
					onClick={() => void undoLast()}>{tr('memory-undo')}</Button>}
			</div>
			{crossMode && <p className="scribe-source-help" role="status">
				{tr('memory-cross-reading', { paths: crossPaths?.join(' · ') ?? '' })}
			</p>}
			{feedback && !crossMode && <div className="scribe-memory-feedback" aria-label={tr('memory-feedback-title')}>
				<span>{tr('memory-feedback-counts', { active: feedback.active, pending: feedback.pending, disabled: feedback.disabled })}</span>
				<span>{tr('memory-feedback-recall', { budget: feedback.recallBudget, limit: feedback.recallLimit })}</span>
				<span>{feedback.learning}</span>
				<span>{feedback.consolidation}</span>
				<span>{tr('memory-feedback-cost', {
					monthCalls: feedback.monthCalls, monthTokens: feedback.monthTokens.toLocaleString(),
					monthCost: feedback.monthCostKnown ? feedback.monthCost.toFixed(4) : tr('memory-feedback-cost-unknown'),
					totalCalls: feedback.totalCalls, totalTokens: feedback.totalTokens.toLocaleString(),
					totalCost: feedback.totalCostKnown ? feedback.totalCost.toFixed(4) : tr('memory-feedback-cost-unknown'),
				})}</span>
			</div>}
		</div>
		{loadError && <p className="scribe-source-help" role="alert">{loadError}</p>}
		{actionError && <p className="scribe-source-help" role="alert">{actionError}</p>}
		{targetError && <p className="scribe-source-help" role="alert">{targetError}</p>}
		<Tabs className="scribe-memory-center-tabs-root" value={tab} onValueChange={(value: MemoryCenterTab) => {
			if (!visibleTabs.includes(value) || value === tab) return;
			targetRef.current = null;
			setTargetError('');
			setActionError('');
			setTab(value);
			setStatusFilter(value === 'pending' ? 'pending' : statusFilter === 'pending' ? 'all' : statusFilter);
			setEntries([]);
			setSelectedId('');
		}}>
			<div className="scribe-ui">
				<TabList className="scribe-settings-tabs scribe-memory-center-tabs" aria-label={tr('memory-center-tabs')}>
					{visibleTabs.map(value => <Tab key={value} value={value} id={`${idPrefix}-tab-${value}`}
						aria-controls={`${idPrefix}-panel-${value}`} className="scribe-settings-tab"
						render={<div />} nativeButton={false} tabIndex={tab === value ? 0 : -1}>
						{tabLabel(value)}
					</Tab>)}
				</TabList>
			</div>
			{TAB_ORDER.map(value => <TabPanel key={value} value={value} id={`${idPrefix}-panel-${value}`}
				aria-labelledby={`${idPrefix}-tab-${value}`} hidden={value !== tab} keepMounted
				className="scribe-memory-tab-panel" tabIndex={-1}>
				{value === tab && tabContent(value)}
			</TabPanel>)}
		</Tabs>
		{close && <DialogActions><Button onClick={close}>{tr('close')}</Button></DialogActions>}
	</DialogLayout>;
}

export function openMemoryCenter(host: MemoryHost, options: {
	tab?: MemoryCenterTab; workspacePath?: string; entryId?: string;
} = {}) {
	return openMemoryModal(host, tr('memory-center-title'), 'scribe-memory-manager scribe-memory-center-modal', (close) =>
		<MemoryCenterContent host={host} close={close} initialTab={options.tab} initialWorkspacePath={options.workspacePath}
			initialEntryId={options.entryId} />);
}