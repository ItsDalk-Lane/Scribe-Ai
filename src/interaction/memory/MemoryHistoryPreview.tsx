import { useEffect, useMemo, useState } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { EmptyState } from '../../ui/EmptyState';
import { Input } from '../../ui/Input';
import { Spinner } from '../../ui/Spinner';
import type { RetrospectiveHistoryPreview, RetrospectiveHistoryPreviewItem, MemoryRetrospectiveStatus } from '../../orchestration/memory/retrospective';
import { normalizeMemoryRetrospectiveSettings } from '../../orchestration/memory/settings';
import { tr } from '../locales/translate';
import { formatUsd } from '../knowledgeFormat';
import { formatDateTime, memoryWorkspaceRoot, messageOf, retrospectiveReceiverDisplay, type MemoryHost, type WorkspaceEntry, workspaceDisplay } from './memoryCommon';

interface ConversationRow {
	id: string;
	title: string;
	workspacePath: string;
}

function receiverSnapshot(host: MemoryHost): string {
	const settings = host.services.settings;
	const retro = normalizeMemoryRetrospectiveSettings(settings.memory?.retrospective);
	const communication = settings.communication;
	return JSON.stringify([
		retro.enabled, retro.authorized, retro.paused, retro.model, retro.dailyLimit, retro.monthlyLimit, retro.maxInputBytes,
		communication?.baseUrls ?? {}, communication?.protocols ?? {}, communication?.credentialIds ?? {},
		communication?.proxyUrl ?? '', communication?.proxyCredentialId ?? '', settings.customProviders ?? {},
		settings.modelOverrides ?? {}, settings.providerModels ?? {}, settings.providerId, settings.model,
	]);
}

function receiverLabel(host: MemoryHost): string {
	const retro = normalizeMemoryRetrospectiveSettings(host.services.settings.memory?.retrospective);
	const info = retrospectiveReceiverDisplay(host, retro.model);
	return info.label + (info.address ? ' · ' + info.address : '');
}

function itemReason(item: RetrospectiveHistoryPreviewItem): string {
	if (item.alreadyProcessed) return tr('memory-retro-reason-done');
	switch (item.reason ?? '') {
		case 'memory-not-authorized': return tr('memory-retro-reason-not-authorized');
		case 'model-unavailable': return tr('memory-retro-reason-model');
		case 'receiver-changed': return tr('memory-retro-reason-receiver');
		case 'source-missing': return tr('memory-retro-reason-source-missing');
		case 'source-unavailable': return tr('memory-retro-reason-source-unavailable');
		case 'source-deleted':
		case 'source-excluded': return tr('memory-retro-reason-source-removed');
		case 'source-version-changed': return tr('memory-retro-reason-source-changed');
		case 'not-significant':
		case 'no-verification-or-decision': return tr('memory-retro-reason-insignificant');
		case 'not-completed': return tr('memory-retro-reason-incomplete');
		case 'excluded-task-kind': return tr('memory-retro-reason-excluded-kind');
		case 'not-queueable': return tr('memory-retro-reason-not-queueable');
		default: return item.reason || tr('memory-retro-reason-not-queueable');
	}
}

export function HistoryRetrospectiveContent({ host, close, defaultWorkspace, workspaces, onQueued }: {
	host: MemoryHost; close: () => void; defaultWorkspace: string; workspaces: readonly WorkspaceEntry[];
	onQueued?: () => void | Promise<void>;
}) {
	const [workspaceSet, setWorkspaceSet] = useState<Set<string>>(() => new Set([defaultWorkspace]));
	const [conversations, setConversations] = useState<ConversationRow[]>([]);
	const [conversationSet, setConversationSet] = useState<Set<string>>(new Set());
	const [preview, setPreview] = useState<RetrospectiveHistoryPreview>();
	const [selectedTasks, setSelectedTasks] = useState<Set<string>>(new Set());
	const [previewBase, setPreviewBase] = useState('');
	const [previewTasks, setPreviewTasks] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [result, setResult] = useState<{ enqueued: number; skipped: number }>();
	const [status, setStatus] = useState<MemoryRetrospectiveStatus | undefined>(() => host.services.memoryRetrospective?.status());
	const [conversationQuery, setConversationQuery] = useState('');

	useEffect(() => {
		let live = true;
		const conversationsStore = host.services.orchestration?.conversations;
		if (!conversationsStore?.list) return;
		void conversationsStore.list().then((rows) => {
			if (!live) return;
			setConversations(rows.map(row => ({
				id: row.id,
				title: row.title || row.id,
				workspacePath: row.workspacePath || memoryWorkspaceRoot(host.app),
			})));
		}).catch(() => undefined);
		return () => { live = false; };
	}, [host, defaultWorkspace]);

	useEffect(() => {
		const service = host.services.memoryRetrospective;
		if (!service?.subscribe) return;
		return service.subscribe(() => setStatus(service.status()));
	}, [host]);
	const retro = normalizeMemoryRetrospectiveSettings(host.services.settings.memory?.retrospective);
	const receiver = receiverLabel(host);
	const receiverKey = receiverSnapshot(host);
	const paused = Boolean(retro.paused || status?.paused);
	const ready = retro.enabled && retro.authorized && !paused;
	const visibleConversations = useMemo(() => {
		const query = conversationQuery.trim().toLowerCase();
		return conversations.filter(row => workspaceSet.has(row.workspacePath)
			&& (!query || row.title.toLowerCase().includes(query) || row.id.toLowerCase().includes(query))).slice(0, 40);
	}, [conversations, workspaceSet, conversationQuery]);
	const baseSignature = JSON.stringify([[...workspaceSet].sort(), [...conversationSet].sort(), receiverKey]);
	const taskSignature = JSON.stringify([...selectedTasks].sort());
	const stale = Boolean(preview) && (baseSignature !== previewBase || taskSignature !== previewTasks);
	const queueableById = useMemo(() => new Map((preview?.items ?? []).filter(item => item.queueable).map(item => [item.taskId, item])), [preview]);
	const queueableSelected = [...selectedTasks].filter(id => queueableById.has(id));
	const calls = queueableSelected.length;
	const attempts = preview?.maxAttempts ?? status?.maxAttempts ?? 3;
	const inputTokensPerCall = preview?.estimate?.inputTokensPerCall ?? retro.maxInputBytes;
	const outputTokensPerCall = preview?.estimate?.outputTokensPerCall ?? 1_500;
	const totalTokens = calls * (inputTokensPerCall + outputTokensPerCall) * attempts;
	const priceFor = (choice: { providerId: string; model: string } | undefined) => {
		if (!choice) return undefined;
		try {
			const price = host.services.communication?.models?.modelPrice?.({ providerId: choice.providerId, model: choice.model });
			if (!price || !Number.isFinite(price.input) || !Number.isFinite(price.output) || price.input < 0 || price.output < 0) return undefined;
			return price;
		} catch { return undefined; }
	};
	const selectedCosts = queueableSelected.map((id) => {
		const item = queueableById.get(id);
		if (item?.estimatedCostUsd !== undefined) return item.estimatedCostUsd;
		const price = priceFor(item?.receiver);
		if (!price) return undefined;
		return ((inputTokensPerCall * price.input + outputTokensPerCall * price.output) / 1_000_000) * attempts;
	});
	const costKnown = calls > 0 && selectedCosts.every(cost => cost !== undefined);
	const costTotal = selectedCosts.reduce<number>((sum, cost) => sum + (cost ?? 0), 0);
	const usage = status?.usage;
	const dayRemaining = usage ? Math.max(0, retro.dailyLimit - usage.dayCalls) : retro.dailyLimit;
	const monthRemaining = usage ? Math.max(0, retro.monthlyLimit - usage.monthCalls) : retro.monthlyLimit;

	const toggleWorkspace = (path: string, checked: boolean) => {
		setWorkspaceSet(current => {
			const next = new Set(current);
			if (checked) next.add(path); else next.delete(path);
			if (!checked) {
				setConversationSet(chosen => {
					const filtered = new Set<string>();
					for (const id of chosen) {
						const row = conversations.find(item => item.id === id);
						if (row && next.has(row.workspacePath)) filtered.add(id);
					}
					return filtered;
				});
			}
			return next;
		});
		setResult(undefined);
	};

	const runPreview = async () => {
		if (busy) return;
		if (!workspaceSet.size) { setError(tr('memory-retro-select-workspace')); return; }
		const service = host.services.memoryRetrospective;
		if (!service) { setError(tr('memory-retro-unavailable')); return; }
		setBusy(true);
		setError('');
		setResult(undefined);
		try {
			const chosenWorkspaces = [...workspaceSet];
			const chosenConversations = conversationSet.size ? [...conversationSet] : undefined;
			// 预览始终列出当前范围全部可选任务；首轮可默认勾选，之后重预览保留用户选区（清空后即为 0 项）。
			const response = await service.previewHistory({
				workspacePaths: chosenWorkspaces,
				authorize: path => chosenWorkspaces.includes(path),
				...(chosenConversations ? { conversationIds: chosenConversations } : {}),
				limit: 50,
			});
			const queueableIds = new Set(response.items.filter(item => item.queueable).map(item => item.taskId));
			const nextTasks = new Set<string>();
			if (!preview) for (const id of queueableIds) nextTasks.add(id);
			else for (const id of selectedTasks) if (queueableIds.has(id)) nextTasks.add(id);
			setPreview(response);
			setSelectedTasks(nextTasks);
			setPreviewBase(JSON.stringify([[...workspaceSet].sort(), [...conversationSet].sort(), receiverSnapshot(host)]));
			setPreviewTasks(JSON.stringify([...nextTasks].sort()));
			setStatus(service.status());
		} catch (cause) {
			setPreview(undefined);
			setError(messageOf(cause, tr('memory-retro-preview-failed')));
		} finally {
			setBusy(false);
		}
	};

	const confirm = async () => {
		if (busy || !preview) return;
		if (stale) { setError(tr('memory-retro-repreview-needed')); return; }
		if (!ready) { setError(tr('memory-retro-need-authorization')); return; }
		if (!queueableSelected.length) { setError(tr('memory-retro-none-selected')); return; }
		const service = host.services.memoryRetrospective;
		if (!service) { setError(tr('memory-retro-unavailable')); return; }
		setBusy(true);
		setError('');
		try {
			const chosenWorkspaces = [...workspaceSet];
			const chosenConversations = conversationSet.size ? [...conversationSet] : undefined;
			const outcome = await service.enqueueHistory({
				workspacePaths: chosenWorkspaces,
				authorize: path => chosenWorkspaces.includes(path),
				...(chosenConversations ? { conversationIds: chosenConversations } : {}),
				taskIds: queueableSelected,
				previewToken: preview.previewToken,
			});
			setResult({ enqueued: outcome.enqueued, skipped: outcome.skipped });
			setPreview(undefined);
			setStatus(service.status());
			await onQueued?.();
		} catch (cause) {
			setPreview(undefined);
			setError(messageOf(cause, tr('memory-retro-enqueue-failed')));
			setStatus(service.status());
		} finally {
			setBusy(false);
		}
	};

	const toggleTask = (taskId: string, checked: boolean) => {
		setSelectedTasks(current => {
			const next = new Set(current);
			if (checked) next.add(taskId); else next.delete(taskId);
			return next;
		});
	};

	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-memory-retro-dialog">
		<p className="scribe-source-help">{tr('memory-retro-intro')}</p>
		<div className="scribe-memory-retro-status">
			<Badge tone={ready ? 'done' : 'error'}>{ready ? tr('memory-retro-ready') : tr('memory-retro-not-ready')}</Badge>
			<span>{tr('memory-retro-receiver-line', { receiver })}</span>
			<span>{tr('memory-retro-limits-line', {
				input: retro.maxInputBytes, day: retro.dailyLimit, month: retro.monthlyLimit,
			})}</span>
		</div>
		{!ready && <p className="scribe-source-help" role="status">{paused && retro.enabled && retro.authorized
			? tr('memory-retro-paused-note') : tr('memory-retro-need-authorization')}</p>}
		<p className="scribe-source-help">{tr('memory-retro-fork-note')}</p>
		<p className="scribe-source-help">{tr('memory-retro-original-note')}</p>
		<DialogBody aria-busy={busy}>
			<section className="scribe-memory-retro-section">
				<h4>{tr('memory-retro-workspaces')}</h4>
				<div className="scribe-source-controls">
					{workspaces.map(workspace => <label key={workspace.path} className="scribe-source-path">
						<Checkbox checked={workspaceSet.has(workspace.path)} disabled={busy} aria-label={workspaceDisplay(workspace)}
							onChange={event => toggleWorkspace(workspace.path, event.currentTarget.checked)} />
						<bdi>{workspaceDisplay(workspace)}</bdi>
					</label>)}
				</div>
			</section>
			<section className="scribe-memory-retro-section">
				<h4>{tr('memory-retro-conversations')}</h4>
				<p className="scribe-source-help">{tr('memory-retro-conversations-note')}</p>
				{conversations.length > 8 && <Input type="search" aria-label={tr('memory-retro-conversation-search')}
					placeholder={tr('memory-retro-conversation-search')} value={conversationQuery}
					onChange={event => setConversationQuery(event.currentTarget.value)} />}
				<div className="scribe-memory-retro-conversations">
					{visibleConversations.map(row => <label key={row.id} className="scribe-source-path">
						<Checkbox checked={conversationSet.has(row.id)} disabled={busy}
							aria-label={row.title}
							onChange={event => {
								const checked = event.currentTarget.checked;
								setConversationSet(current => {
									const next = new Set(current);
									if (checked) next.add(row.id); else next.delete(row.id);
									return next;
								});
								setResult(undefined);
							}} />
						<span className="scribe-memory-legacy-item"><b><bdi>{row.title}</bdi></b>
							<small><bdi>{row.workspacePath}</bdi> · {row.id}</small></span>
					</label>)}
					{!visibleConversations.length && <p className="scribe-source-help">{tr('memory-retro-no-conversations')}</p>}
				</div>
			</section>
			<div className="scribe-source-controls">
				<Button variant="primary" disabled={busy || !workspaceSet.size} onClick={() => void runPreview()}>
					{busy ? <><Spinner /> {tr('memory-retro-previewing')}</> : preview ? tr('memory-retro-repreview') : tr('memory-retro-preview')}
				</Button>
				{preview && <span role="status" className="scribe-source-help">
					{stale ? tr('memory-retro-repreview-needed') : tr('memory-retro-selected-line', { selected: calls })}
				</span>}
			</div>
			{preview && <section className="scribe-memory-retro-section" aria-live="polite">
				<h4>{tr('memory-retro-preview-title', { total: preview.items.length })}</h4>
				{preview.truncated && <p className="scribe-source-help">{tr('memory-retro-truncated')}</p>}
				{preview.items.map(item => {
					const conversation = conversations.find(row => row.id === item.conversationId);
					return <article key={`${item.conversationId}:${item.taskId}`} className="scribe-memory-row">
						<label className="scribe-source-path">
							<Checkbox checked={selectedTasks.has(item.taskId)} disabled={busy || !item.queueable}
								aria-label={item.taskId} onChange={event => toggleTask(item.taskId, event.currentTarget.checked)} />
							<span className="scribe-memory-legacy-item">
								<b><bdi>{conversation?.title ?? item.conversationId}</bdi> · {item.taskId}</b>
								<small><bdi>{item.workspacePath}</bdi>{item.finishedAt ? ' · ' + formatDateTime(item.finishedAt) : ''}</small>
								<span className="scribe-source-help">
									{item.queueable
										? tr('memory-retro-item-ready', { n: item.verificationFacts ?? 0 })
										: itemReason(item)}
								</span>
								{item.receiver && <span className="scribe-source-help">
									{tr('memory-retro-item-receiver', {
										receiver: item.receiver.providerId + ' / ' + item.receiver.model,
										address: item.receiver.address || tr('memory-retro-receiver-address-unknown'),
									})}
								</span>}
							</span>
							<Badge tone={item.queueable ? 'done' : 'neutral'}>
								{item.alreadyProcessed ? tr('memory-retro-badge-done') : item.queueable ? tr('memory-retro-badge-ready') : tr('memory-retro-badge-blocked')}
							</Badge>
						</label>
					</article>;
				})}
				{!preview.items.length && <EmptyState>{tr('memory-retro-empty')}</EmptyState>}
				<div className="scribe-memory-retro-estimate">
					<strong>{tr('memory-retro-estimate-title')}</strong>
					<span>{tr('memory-retro-estimate-calls', { calls })}</span>
					<span>{tr('memory-retro-estimate-tokens', {
						input: inputTokensPerCall, output: outputTokensPerCall, attempts, total: totalTokens,
					})}</span>
					<span>{costKnown
						? tr('memory-retro-estimate-cost', { cost: formatUsd(costTotal) })
						: tr('memory-retro-estimate-cost-unknown')}</span>
					<span>{tr('memory-retro-estimate-quota', { day: dayRemaining, month: monthRemaining })}</span>
				</div>
			</section>}
			{result && <p role="status">{tr('memory-retro-result', { enqueued: result.enqueued, skipped: result.skipped })}</p>}
			{error && <p role="alert" className="scribe-source-help">{error}</p>}
		</DialogBody>
		<DialogActions>
			<Button onClick={close} disabled={busy}>{tr('close')}</Button>
			<Button variant="primary" disabled={busy || !preview || stale || !ready || calls === 0} onClick={() => void confirm()}>
				{tr('memory-retro-confirm', { calls })}
			</Button>
		</DialogActions>
	</DialogLayout>;
}