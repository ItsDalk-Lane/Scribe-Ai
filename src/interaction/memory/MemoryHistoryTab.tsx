import { useEffect, useState, type ReactNode } from 'react';
import { Notice } from 'obsidian';
import type { MemoryFilter, MemoryRow } from '../../orchestration/semantic/messageLedger';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { DialogBody } from '../../ui/DialogLayout';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import { Spinner } from '../../ui/Spinner';
import { tr } from '../locales/translate';
import { confirmMemoryAction, openCrossWorkspacePicker } from './MemoryDialogs';
import { messageOf, type MemoryHost, type WorkspaceEntry } from './memoryCommon';

type Group = { id: string; title: string; rows: MemoryRow[] };
type Action = Parameters<MemoryHost['services']['retrieval']['manage']>[1];
const states = ['ready', 'excluded', 'pending', 'failed'] as const;

export function MemoryHistoryTab({ host, workspacePath, workspacePaths, readOnly = false, workspaces, workspacesSlot }: {
	host: MemoryHost;
	workspacePath: string;
	/** 跨区只读或用户显式展开的其他工作区范围；缺省仅当前管理工作区。 */
	workspacePaths?: readonly string[];
	readOnly?: boolean;
	workspaces?: readonly WorkspaceEntry[];
	workspacesSlot?: ReactNode;
}) {
	const { memory, retrieval } = host.services;
	const [scopePaths, setScopePaths] = useState<string[] | undefined>(() => workspacePaths ? [...workspacePaths] : undefined);
	const selectedPaths = workspacePaths ?? scopePaths ?? [workspacePath];
	const scopeKey = selectedPaths.join('\0');
	const scopedReadOnly = readOnly || selectedPaths.some(path => path !== workspacePath);
	const [query, setQuery] = useState('');
	const [status, setStatus] = useState<MemoryFilter['status']>();
	const [role, setRole] = useState<MemoryFilter['role']>();
	const [start, setStart] = useState('');
	const [end, setEnd] = useState('');
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const [open, setOpen] = useState<string>();
	const [original, setOriginal] = useState<string>();
	const [groups, setGroups] = useState<Group[]>([]);
	const [version, refresh] = useState(0);
	const [limit, setLimit] = useState(12);
	const [more, setMore] = useState(false);
	const [rows, setRows] = useState(24);
	useEffect(() => {
		if (!workspacePaths) setScopePaths(undefined);
	}, [workspacePath, workspacePaths]);
	useEffect(() => {
		setGroups([]);
		setOpen(undefined);
		setOriginal(undefined);
		setLimit(12);
		setRows(24);
	}, [workspacePath, scopeKey]);
	useEffect(() => {
		// Re-read the visible page when a restore, exclusion or new message finishes indexing.
		let timer: number | undefined;
		const off = retrieval.subscribe(() => {
			window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				if (!memory.status.busy) refresh(n => n + 1);
			}, 100);
		});
		return () => { off(); window.clearTimeout(timer); };
	}, [memory, retrieval]);
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		const options: MemoryFilter = {
			query, status, role,
			workspacePaths: selectedPaths,
			after: start ? new Date(start + 'T00:00:00').getTime() : undefined,
			before: end ? new Date(end + 'T23:59:59.999').getTime() : undefined,
		};
		const load = async () => {
			const items: Group[] = [];
			let remaining = false;
			for await (const item of memory.memories(options, signal)) {
				if (items.length === limit) { remaining = true; break; }
				items.push(item);
				if (items.length === 1 || items.length % 10 === 0) setGroups([...items]);
			}
			if (signal.aborted) return;
			setGroups(items);
			setMore(remaining);
			setOpen(current => current === '' || items.some(item => item.id === current) ? current : items[0]?.id);
		};
		setLoading(true);
		const timer = window.setTimeout(() => {
			void load().catch(() => {
				if (signal.aborted) return;
				setGroups([]);
				setOpen(undefined);
				setOriginal(undefined);
				new Notice(tr('source-storage'));
			}).finally(() => { if (!signal.aborted) setLoading(false); });
		}, 150);
		return () => { controller.abort(); window.clearTimeout(timer); };
	}, [memory, query, status, role, start, end, limit, version, scopeKey]);

	const change = async (row: MemoryRow, action: Action) => {
		if (busy) return;
		// 跨区或展开查看其他工作区时，回调本身也拒绝任何写入操作。
		if (scopedReadOnly || row.workspacePath !== workspacePath) return;
		setBusy(true);
		try {
			if (action === 'delete' && !await confirmMemoryAction(host, tr('memory-delete'),
				tr('memory-delete-confirm'), tr('memory-delete'))) return;
			// 恢复会扩大资料范围。接收方变化后尚未确认时，要到服务页点“确认授权”，这里不代为同意。
			if (action.startsWith('restore') && memory.config.enabled && !memory.target?.local && !memory.authorized) {
				new Notice(tr('source-authorization'));
				return;
			}
			await retrieval.manage(row, action);
			setOriginal(undefined);
			setGroups([]);
			refresh(n => n + 1);
		} catch { new Notice(tr('source-save-error')); }
		finally { setBusy(false); }
	};

	const locate = (row: MemoryRow) => {
		host.openLinkedConversation?.({ conversationId: row.conversationId }, row.task, row.role);
	};
	const chooseScope = async () => {
		if (!workspaces?.length) return;
		const picked = await openCrossWorkspacePicker(host, workspaces, selectedPaths, true);
		if (picked === undefined) return;
		setScopePaths(picked.length ? picked : [workspacePath]);
	};
	const renderMessage = (row: MemoryRow) => <article className="scribe-memory-row" key={row.id}>
		<div className="scribe-source-controls">
			<b>{tr(`local-search-${row.role}`)}</b>
			<time>{new Date(row.time).toLocaleString()}</time>
			<Badge tone={row.status === 'ready' ? 'done' : row.status === 'failed' ? 'error' : 'neutral'}>
				{tr(`memory-${row.status}`)} · {row.vectors} / {row.count}
			</Badge>
			{row.archived && <Badge>{tr('memory-archived')}</Badge>}
			{row.recalled && <span>{tr('memory-recalled', { date: new Date(row.recalled).toLocaleString() })}</span>}
		</div>
		<p className="scribe-memory-text">{original === row.id ? row.text : row.text.trim().length <= 175
			? row.text.trim() : row.text.trim().slice(0, 175) + '…'}</p>
		{row.workspacePath && row.workspacePath !== workspacePath && <p className="scribe-source-help"><bdi>{row.workspacePath}</bdi></p>}
		<div className="scribe-source-controls">
			<Button size="sm" variant="ghost" aria-expanded={original === row.id}
				onClick={() => setOriginal(original === row.id ? undefined : row.id)}>
				{original === row.id ? tr('close') : tr('memory-read')}
			</Button>
			{!row.archived && <Button size="sm" variant="ghost" disabled={!host.openLinkedConversation}
				onClick={() => locate(row)}>{tr('memory-locate')}</Button>}
			{!scopedReadOnly && row.workspacePath === workspacePath && <>
				<Button size="sm" disabled={busy || row.conversationExcluded}
					onClick={() => void change(row, row.excluded ? 'restore' : 'exclude')}>
					{row.excluded ? tr('restore') : tr('memory-exclude')}
				</Button>
				<Button size="sm" variant="danger" disabled={busy} onClick={() => void change(row, 'delete')}>
					{tr('memory-delete')}
				</Button>
			</>}
		</div>
	</article>;
	const groupsEditable = !scopedReadOnly;
	return <>
		{!scopedReadOnly && workspacesSlot}
		{!workspacePaths && <div className="scribe-source-controls">
			<Button size="sm" disabled={!workspaces?.length} onClick={() => void chooseScope()}>{tr('memory-history-scope')}</Button>
			{scopePaths && <Button size="sm" variant="ghost" onClick={() => setScopePaths(undefined)}>{tr('memory-history-scope-current')}</Button>}
			{scopedReadOnly && <span className="scribe-source-help" role="status">{tr('memory-history-scope-readonly', { paths: selectedPaths.join(' · ') })}</span>}
		</div>}
		<p className="scribe-source-help">{tr('memory-actions')}</p>
		<Input type="search" placeholder={tr('memory-find')} aria-label={tr('memory-find')} value={query}
			onChange={event => setQuery(event.currentTarget.value)} />
		<div className="scribe-source-controls">
			<Select aria-label={tr('memory-all-status')} value={status ?? 'all'}
				onValueChange={value => setStatus(states.find(state => state === value))}>
				<SelectOption value="all">{tr('memory-all-status')}</SelectOption>
				{states.map(state => <SelectOption key={state} value={state}>{tr(`memory-${state}`)}</SelectOption>)}
			</Select>
			<Select aria-label={tr('memory-all-roles')} value={role ?? 'all'}
				onValueChange={value => setRole(value === 'user' || value === 'assistant' ? value : undefined)}>
				<SelectOption value="all">{tr('memory-all-roles')}</SelectOption>
				<SelectOption value="user">{tr('local-search-user')}</SelectOption>
				<SelectOption value="assistant">{tr('local-search-assistant')}</SelectOption>
			</Select>
			<Input type="date" aria-label={tr('memory-after')} title={tr('memory-after')} value={start} max={end}
				onChange={event => setStart(event.currentTarget.value)} />
			<Input type="date" aria-label={tr('memory-before')} title={tr('memory-before')} value={end} min={start}
				onChange={event => setEnd(event.currentTarget.value)} />
		</div>
		<DialogBody aria-busy={loading}>
			{groups.map(group => {
				const first = group.rows[0]!;
				const expanded = group.id === open;
				return <section key={group.id} className="scribe-memory-group">
					<header className="scribe-source-row">
						<Button variant="ghost" aria-expanded={expanded}
							onClick={() => { setOpen(expanded ? '' : group.id); setRows(24); }}>
							<Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
							<bdi>{group.title || tr('memory-untitled')}</bdi><Badge>{group.rows.length}</Badge>
						</Button>
						{groupsEditable && first.workspacePath === workspacePath && <Button size="sm" disabled={busy}
							onClick={() => void change(first, first.conversationExcluded ? 'restore-chat' : 'exclude-chat')}>
							{first.conversationExcluded ? tr('memory-restore-chat') : tr('local-search-forget')}
						</Button>}
					</header>
					{expanded && group.rows.slice(0, rows).map(renderMessage)}
					{expanded && group.rows.length > rows && <Button size="sm" onClick={() => setRows(rows + 24)}>{tr('source-more')}</Button>}
				</section>;
			})}
			{loading ? <p role="status"><Spinner /> {tr('source-indexing')}</p> : !groups.length && <EmptyState>{tr('memory-none')}</EmptyState>}
			{more && !loading && <Button onClick={() => setLimit(limit + 12)}>{tr('source-more')}</Button>}
		</DialogBody>
	</>;
}

export function notifyHistoryError(error: unknown) {
	new Notice(messageOf(error, tr('source-storage')));
}