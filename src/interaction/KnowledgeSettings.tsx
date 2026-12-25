import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Notice } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { KnowledgeConfigPatch, KnowledgeServiceStatus } from '../orchestration/knowledge';
import { readKnowledgeRetrievalSettings, type KnowledgeRetrievalSettings } from '../orchestration/knowledgeSettings';
import { builtinRef, sameRef } from '../orchestration/semantic/backend';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { DisclosureSummary } from '../ui/Disclosure';
import { Icon } from '../ui/Icon';
import { Input } from '../ui/Input';
import { SegmentedRadio, SegmentedRadioGroup } from '../ui/SegmentedRadio';
import { Select, SelectOption } from '../ui/Select';
import { Spinner } from '../ui/Spinner';
import { Switch } from '../ui/Switch';
import { confirmKnowledgeAction, openKnowledgeScopePicker, requestKnowledgeChange } from './KnowledgeDialogs';
import { openKnowledgeManager } from './KnowledgeManager';
import { formatByteSize } from './knowledgeFormat';
import { draftFromConfig, patchFromScopeDraft } from './knowledgeScopeUi';
import { tr } from './locales/translate';

const CATEGORY_KINDS = ['markdown', 'text', 'pdf', 'docx', 'xlsx'] as const;
const KIND_LABELS = {
	markdown: 'knowledge-kind-markdown',
	text: 'knowledge-kind-text',
	pdf: 'knowledge-kind-pdf',
	docx: 'knowledge-kind-docx',
	xlsx: 'knowledge-kind-xlsx',
} as const;
const DEEP_SAME = '__same_as_extraction__';
type AuthWarningKey =
	| 'knowledge-auth-missing'
	| 'knowledge-auth-incomplete'
	| 'knowledge-auth-model-changed'
	| 'knowledge-auth-scope-expanded'
	| 'knowledge-auth-device-mismatch';
const AUTH_WARNINGS: Partial<Record<KnowledgeServiceStatus['authorization'], AuthWarningKey>> = {
	missing: 'knowledge-auth-missing',
	incomplete: 'knowledge-auth-incomplete',
	'model-changed': 'knowledge-auth-model-changed',
	'scope-expanded': 'knowledge-auth-scope-expanded',
	'device-mismatch': 'knowledge-auth-device-mismatch',
};

function refKey(ref: { providerId: string; model: string }): string {
	return JSON.stringify([ref.providerId, ref.model]);
}

function messageOf(error: unknown, fallback: string): string {
	return error instanceof Error && error.message ? error.message : fallback;
}

function Row({ title, info, className, children }: {
	title: string;
	info?: string;
	className?: string;
	children: ReactNode;
}) {
	return <div className={className ? 'setting-item ' + className : 'setting-item'}>
		<div className="setting-item-info">
			<div className="setting-item-name">{title}</div>
			{info && <div className="setting-item-description">{info}</div>}
		</div>
		<div className="setting-item-control">{children}</div>
	</div>;
}

function NumberRow({ name, info, value, min, max, disabled, wide, onCommit }: {
	name: string;
	info?: string;
	value: number;
	min: number;
	max: number;
	disabled?: boolean;
	wide?: boolean;
	onCommit: (value: number) => Promise<void> | void;
}) {
	const [text, setText] = useState(String(value));
	useEffect(() => { setText(String(value)); }, [value]);
	const parse = (raw: string): number | undefined => {
		const number = Number(raw);
		return Number.isSafeInteger(number) && number >= min && number <= max ? number : undefined;
	};
	return <Row title={name} info={info}>
		<Input type="number" aria-label={name} min={min} max={max} step={1} disabled={disabled}
			className={wide ? 'scribe-knowledge-number-input is-wide' : 'scribe-knowledge-number-input'}
			value={text}
			onChange={(event) => {
				const raw = event.currentTarget.value;
				setText(raw);
				const parsed = parse(raw);
				if (parsed !== undefined && parsed !== value) {
					void Promise.resolve(onCommit(parsed)).catch(() => { setText(String(value)); });
				}
			}}
			onBlur={() => { if (parse(text) === undefined) setText(String(value)); }}
		/>
	</Row>;
}

function statusLabel(status: KnowledgeServiceStatus): string {
	if (!status.enabled) return tr('knowledge-status-disabled');
	if (status.issue === 'accounting') return tr('knowledge-status-accounting');
	if (status.paused || status.issue === 'paused') return tr('knowledge-status-paused');
	if (status.issue === 'authorization') return tr('knowledge-status-authorization');
	if (status.issue === 'budget') return tr('knowledge-status-budget');
	if (!status.ready || status.progress.active > 0 || status.progress.pending > 0) return tr('knowledge-status-building');
	return tr('knowledge-status-ready');
}

function statusTone(status: KnowledgeServiceStatus) {
	if (!status.enabled) return 'neutral' as const;
	if (status.issue === 'authorization' || status.issue === 'budget' || status.issue === 'accounting') return 'error' as const;
	if (status.paused || status.issue === 'paused') return 'stopped' as const;
	if (!status.ready || status.progress.active > 0 || status.progress.pending > 0) return 'active' as const;
	return 'done' as const;
}

export function KnowledgeSettings({ plugin }: { plugin: ScribeAiPlugin }) {
	const host = plugin.services.knowledge;
	const retrieval = plugin.services.retrieval;
	const builtin = plugin.services.embeddings?.builtin;
	const [revision, setRevision] = useState(0);
	const [busy, setBusy] = useState(false);
	const [bytes, setBytes] = useState<number>();
	const [usagePeriod, setUsagePeriod] = useState<'month' | 'allTime'>('month');
	const snapshot = host?.snapshot();

	useEffect(() => {
		if (!host) return;
		let live = true;
		void host.start().catch(() => {});
		const refresh = () => setRevision((value) => value + 1);
		const off = host.subscribe(refresh);
		const refreshBytes = () => {
			void host.indexBytes().then((value) => { if (live) setBytes(value); }).catch(() => {});
		};
		refreshBytes();
		const timer = window.setInterval(() => {
			if (!live) return;
			refresh();
			refreshBytes();
		}, 1100);
		return () => {
			live = false;
			off();
			window.clearInterval(timer);
		};
	}, [host]);

	useEffect(() => {
		if (!builtin) return;
		let live = true;
		const refresh = () => { if (live) setRevision((value) => value + 1); };
		const off = retrieval?.subscribe?.(refresh);
		void builtin.inspect?.().then(refresh).catch(() => {});
		const timer = builtin.downloading ? window.setInterval(refresh, 240) : undefined;
		return () => {
			live = false;
			off?.();
			if (timer !== undefined) window.clearInterval(timer);
		};
	}, [builtin, retrieval, builtin?.downloading]);

	const status = snapshot?.status;
	const config = host?.config();
	const completionChoices = useMemo(() => host?.completionChoices() ?? [], [host, revision]);
	const embeddingOptions = useMemo(() => (plugin.services.embeddings?.options?.() ?? []).filter((option) => !option.restricted), [plugin.services.embeddings, revision]);
	const retrievalSettings = useMemo(() => readKnowledgeRetrievalSettings(plugin.services.settings), [plugin.services.settings, revision]);

	const perform = async (action: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		try {
			await action();
			setRevision((value) => value + 1);
		} catch (cause) {
			new Notice(messageOf(cause, tr('knowledge-operation-failed')));
		} finally {
			setBusy(false);
		}
	};

	const change = (patch: KnowledgeConfigPatch, options: { enable?: boolean } = {}) => perform(async () => {
		await requestKnowledgeChange(plugin, patch, options);
	});

	const saveRetrieval = (update: Partial<KnowledgeRetrievalSettings>) => {
		if (!plugin.saveKnowledgeSettings) return;
		const save = plugin.saveKnowledgeSettings.bind(plugin);
		void perform(async () => {
			await save((current) => ({ ...current, ...update }));
		});
	};

	const toggleBuiltinDownload = async () => {
		if (!builtin || !retrieval) return;
		const cancelling = builtin.downloading;
		try {
			const task = cancelling ? retrieval.uninstall() : retrieval.install();
			setRevision((value) => value + 1);
			await task;
		} catch {
			if (!cancelling && !builtin.uninstalling && builtin.progress?.phase === 'failed') new Notice(tr('embedding-error'));
			else if (builtin.installed && !cancelling) new Notice(tr('source-storage'));
		} finally {
			setRevision((value) => value + 1);
		}
	};

	if (!host) {
		return <div className="scribe-ui scribe-source-panel scribe-knowledge-panel">
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('service-knowledge')}</div>
				<p className="scribe-source-help scribe-knowledge-state-note" role="status">{tr('knowledge-unavailable')}</p>
			</section>
		</div>;
	}

	if (!snapshot || snapshot.availability === 'loading') {
		return <div className="scribe-ui scribe-source-panel scribe-knowledge-panel">
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('service-knowledge')}</div>
				<p className="scribe-source-help scribe-knowledge-state-note" role="status"><Spinner /> {tr('knowledge-loading')}</p>
			</section>
		</div>;
	}

	if (snapshot.availability === 'unavailable' || !status || !config) {
		return <div className="scribe-ui scribe-source-panel scribe-knowledge-panel">
			<section className="scribe-settings-group">
				<div className="scribe-settings-group-title">{tr('service-knowledge')}</div>
				<p className="scribe-source-help scribe-knowledge-state-note" role="status">{tr('knowledge-unavailable')}</p>
				{snapshot.diagnostic?.message && <p className="scribe-source-help scribe-knowledge-state-note">{snapshot.diagnostic.message}</p>}
			</section>
		</div>;
	}

	const excluded = [...status.scope.excludeDirectories, ...status.scope.excludeFiles];
	const scopeTarget = status.scope.scope.kind === 'vault' ? tr('knowledge-scope-vault') : status.scope.scope.path;
	const scopeSummary = excluded.length > 0
		? `${scopeTarget} · ${tr('knowledge-scope-excluded-count', { n: excluded.length })}`
		: scopeTarget;
	const authWarning = status.enabled ? AUTH_WARNINGS[status.authorization] : undefined;
	const authActionLabel = status.enabled && status.authorization !== 'valid' ? tr('knowledge-auth-authorize') : '';
	const extractionKey = status.models.extraction ? refKey(status.models.extraction) : '';
	const extractionListed = completionChoices.some((item) => refKey(item.choice) === extractionKey);
	const embeddingKey = refKey(status.models.embedding);
	const embeddingListed = embeddingOptions.some((option) => refKey(option) === embeddingKey);
	const isBuiltinSelected = sameRef(status.models.embedding, builtinRef);
	const showBuiltinDownload = isBuiltinSelected && Boolean(builtin && retrieval) && (builtin?.downloading === true || builtin?.installed === false);
	const deepKey = config.deepModel ? refKey(config.deepModel) : DEEP_SAME;
	const deepListed = !config.deepModel || completionChoices.some((item) => refKey(item.choice) === deepKey);
	const lastBuild = status.lastBuild;
	const progressTotal = Math.max(1, status.progress.total);
	const progressValue = status.progress.processed + status.progress.skipped + status.progress.failed;
	const failedCount = Math.max(status.progress.failed, lastBuild?.failed ?? 0);
	const showRetryFailed = failedCount > 0 || Boolean(lastBuild?.error) || Boolean(status.issue);
	const canResume = status.paused || status.issue === 'accounting' || status.issue === 'budget' || status.issue === 'paused';
	const activeUsage = usagePeriod === 'month' ? status.usage.month : status.usage.allTime;
	const usageRows = [
		{ key: 'initial', label: tr('knowledge-usage-initial'), value: activeUsage.initial },
		{ key: 'incremental', label: tr('knowledge-usage-incremental'), value: activeUsage.incremental },
		{ key: 'query', label: tr('knowledge-usage-query'), value: activeUsage.query },
		{ key: 'deep', label: tr('knowledge-usage-deep'), value: activeUsage.deep },
		{ key: 'total', label: tr('knowledge-usage-total'), value: activeUsage.total },
	];

	const openScope = async () => {
		try {
			const draft = await openKnowledgeScopePicker(plugin, draftFromConfig(status.scope));
			if (!draft) return;
			const patch = patchFromScopeDraft(draft);
			if (JSON.stringify(patch) === JSON.stringify(patchFromScopeDraft(draftFromConfig(status.scope)))) return;
			await change(patch);
		} catch (cause) {
			new Notice(messageOf(cause, tr('knowledge-operation-failed')));
		}
	};

	const toggleCategory = (kind: typeof CATEGORY_KINDS[number], checked: boolean) => {
		void change({ categories: { ...status.scope.categories, [kind]: checked } });
	};

	const statsCells = [
		{ key: 'documents', label: tr('knowledge-index-documents'), value: status.stats.documents },
		{ key: 'chunks', label: tr('knowledge-index-chunks'), value: status.stats.chunks },
		{ key: 'points', label: tr('knowledge-index-points'), value: status.stats.knowledgePoints },
		{ key: 'entities', label: tr('knowledge-index-entities'), value: status.stats.entities },
		{ key: 'relations', label: tr('knowledge-index-relations'), value: status.stats.relations },
		{ key: 'vectors', label: tr('knowledge-index-vectors'), value: status.stats.vectors },
	];

	return <div className="scribe-ui scribe-source-panel scribe-knowledge-panel">
		{/* Card 1: Core service, scope, document types and models */}
		<section className="scribe-settings-group">
			<div className="scribe-settings-group-title scribe-knowledge-group-head">
				<span>{tr('service-knowledge')}</span>
				<span className="scribe-knowledge-status" data-tone={statusTone(status)}>
					<span className="scribe-knowledge-status-dot" aria-hidden="true" />
					<span>{statusLabel(status)}</span>
				</span>
			</div>
			{authWarning && <div className="scribe-knowledge-warning" role="alert">
				<div className="scribe-knowledge-warning-text">
					<Icon name="alert-circle" />
					<span>{tr(authWarning)}</span>
				</div>
				{authActionLabel && <Button size="sm" variant="primary" disabled={busy} onClick={() => void change({}, { enable: true })}>
					{authActionLabel}
				</Button>}
			</div>}
			<Row title={tr('knowledge-enable')} info={tr('knowledge-enable-desc')}>
				<Switch aria-label={tr('knowledge-enable')} checked={status.enabled} disabled={busy}
					onCheckedChange={(checked) => {
						if (checked) void change({}, { enable: true });
						else void perform(async () => { await host.disable(); });
					}} />
			</Row>
			<Row title={tr('knowledge-scope')} info={tr('knowledge-scope-desc')}>
				<span className="scribe-knowledge-inline-summary" title={excluded.length ? excluded.join(' · ') : scopeTarget}>
					<bdi>{scopeSummary}</bdi>
				</span>
				<Button size="sm" disabled={busy} onClick={() => void openScope()}>{tr('knowledge-choose-scope')}</Button>
			</Row>
			<Row title={tr('knowledge-category')} info={tr('knowledge-category-desc')}>
				<div className="scribe-knowledge-type-chips">
					{CATEGORY_KINDS.map((kind) => {
						const checked = status.scope.categories[kind];
						return <label key={kind} className="scribe-knowledge-type-chip" data-checked={checked ? 'true' : undefined}>
							<Checkbox checked={checked} disabled={busy}
								onChange={(event) => toggleCategory(kind, event.currentTarget.checked)} />
							<Icon name="check" className="scribe-knowledge-type-check" />
							<span>{tr(KIND_LABELS[kind])}</span>
						</label>;
					})}
				</div>
			</Row>
			<Row title={tr('knowledge-embedding-model')} info={tr('knowledge-embedding-desc')} className="scribe-knowledge-divider-row">
				{showBuiltinDownload && builtin && <Button size="sm"
					variant={builtin.downloading ? 'default' : 'primary'}
					disabled={busy || builtin.uninstalling}
					title={builtin.downloading ? tr('cancel') : tr('builtin-help')}
					onClick={() => void toggleBuiltinDownload()}>
					{builtin.downloading ? `${tr('cancel')} · ${builtin.progress?.percent ?? 0}%` : tr('builtin-download')}
				</Button>}
				<Select className="dropdown scribe-source-model-select" aria-label={tr('knowledge-embedding-model')} value={embeddingKey}
					disabled={busy} onValueChange={(value) => {
						const selected = embeddingOptions.find((option) => refKey(option) === value);
						if (selected) void change({ embeddingModel: { providerId: selected.providerId, model: selected.model } });
					}}>
					{!embeddingListed && <SelectOption value={embeddingKey} disabled>
						{`${status.models.embedding.providerId ? status.models.embedding.providerId + ' / ' : ''}${status.models.embedding.model} · ${tr('knowledge-model-unavailable')}`}
					</SelectOption>}
					{embeddingOptions.map((option) => <SelectOption key={refKey(option)} value={refKey(option)}
						icon={option.providerId ? 'boxes' : 'cpu'}>{option.label}</SelectOption>)}
				</Select>
			</Row>
			<Row title={tr('knowledge-extraction-model')} info={tr('knowledge-extraction-desc')}>
				<Select className="dropdown scribe-source-model-select" aria-label={tr('knowledge-extraction-model')} value={extractionKey}
					disabled={busy} onValueChange={(value) => {
						if (!value) return;
						const selected = completionChoices.find((item) => refKey(item.choice) === value);
						if (selected) void change({ extractionModel: selected.choice });
					}}>
					{!status.models.extraction && <SelectOption value="" disabled>{tr('knowledge-model-none')}</SelectOption>}
					{status.models.extraction && !extractionListed && <SelectOption value={extractionKey} disabled>
						{`${status.models.extraction.providerId} / ${status.models.extraction.model} · ${tr('knowledge-model-unavailable')}`}
					</SelectOption>}
					{completionChoices.map((item) => <SelectOption key={refKey(item.choice)} value={refKey(item.choice)}>
						{item.label}
					</SelectOption>)}
				</Select>
			</Row>
			<Row title={tr('knowledge-deep-model')} info={tr('knowledge-deep-desc')}>
				<Select className="dropdown scribe-source-model-select" aria-label={tr('knowledge-deep-model')} value={deepKey}
					disabled={busy} onValueChange={(value) => {
						if (value === DEEP_SAME) void change({ deepModel: null });
						else {
							const selected = completionChoices.find((item) => refKey(item.choice) === value);
							if (selected) void change({ deepModel: selected.choice });
						}
					}}>
					<SelectOption value={DEEP_SAME}>{tr('knowledge-deep-same')}</SelectOption>
					{!deepListed && config.deepModel && <SelectOption value={deepKey} disabled>
						{`${config.deepModel.providerId} / ${config.deepModel.model} · ${tr('knowledge-model-unavailable')}`}
					</SelectOption>}
					{completionChoices.map((item) => <SelectOption key={refKey(item.choice)} value={refKey(item.choice)}>
						{item.label}
					</SelectOption>)}
				</Select>
			</Row>
			<Row title={tr('knowledge-batching')} info={tr('knowledge-batching-desc')}>
				<Switch aria-label={tr('knowledge-batching')} checked={config?.extractionBatching !== 'off'} disabled={busy}
					onCheckedChange={(checked) => void change({ extractionBatching: checked ? 'auto' : 'off' })} />
			</Row>
		</section>

		{/* Card 2: Index progress, compact stats, maintenance and collapsible usage */}
		<section className="scribe-settings-group">
			<div className="scribe-settings-group-title scribe-knowledge-group-head">
				<span>{tr('knowledge-index-title')}</span>
				<span className="scribe-knowledge-group-meta">{tr('knowledge-index-size', { size: formatByteSize(bytes ?? 0) })}</span>
			</div>
			<div className="scribe-index-progress scribe-knowledge-progress">
				<div className="scribe-knowledge-progress-head" role="status">
					<span>{tr('knowledge-progress-summary', { processed: status.progress.processed, total: status.progress.total })}</span>
					<span className="scribe-knowledge-progress-count">{progressValue} / {status.progress.total}</span>
				</div>
				<progress className="scribe-knowledge-progress-bar" aria-label={tr('knowledge-progress', {
					processed: status.progress.processed, skipped: status.progress.skipped, failed: status.progress.failed,
					pending: status.progress.pending, total: status.progress.total,
				})} value={progressValue} max={progressTotal} />
				<div className="scribe-knowledge-progress-meta">
					<span>{tr('knowledge-progress-meta', {
						skipped: status.progress.skipped, failed: status.progress.failed, pending: status.progress.pending,
					})}</span>
					{lastBuild && <span>{' · '}{tr('knowledge-last-build', {
						status: lastBuild.status,
						time: new Date(lastBuild.finishedAt ?? lastBuild.updatedAt).toLocaleString(),
					})}</span>}
				</div>
				{lastBuild?.error && <p className="scribe-knowledge-error-line" role="alert">
					{tr('knowledge-build-error', { message: lastBuild.error })}
				</p>}
			</div>
			<div className="scribe-knowledge-stat-strip" aria-label={tr('knowledge-stats')}>
				{statsCells.map((cell) => <div key={cell.key} className="scribe-knowledge-stat-cell">
					<span className="scribe-knowledge-stat-label">{cell.label}</span>
					<span className="scribe-knowledge-stat-value">{cell.value.toLocaleString()}</span>
				</div>)}
			</div>
			<Row title={tr('knowledge-file-management')} info={tr('knowledge-manage-desc')}>
				<Button size="sm" disabled={busy} onClick={() => openKnowledgeManager(plugin)}>
					{tr('knowledge-manage')}
				</Button>
			</Row>
			<Row title={tr('knowledge-maintenance')} info={tr('knowledge-maintenance-desc')}>
				<Button size="sm" disabled={!status.enabled || busy}
					onClick={() => void perform(async () => {
						if (canResume) await host.resume();
						else await host.pause();
					})}>
					{canResume ? tr('knowledge-resume') : tr('knowledge-pause')}
				</Button>
				{showRetryFailed && <Button size="sm" disabled={!status.enabled || busy}
					onClick={() => void perform(async () => {
						const queued = await host.retryFailed();
						new Notice(tr('knowledge-retry-queued', { n: queued }));
					})}>
					{failedCount > 0 ? `${tr('knowledge-retry-failed')} (${failedCount})` : tr('knowledge-retry-failed')}
				</Button>}
				<Button size="sm" disabled={!status.enabled || status.authorization !== 'valid' || busy}
					onClick={() => void perform(async () => {
						if (await confirmKnowledgeAction(plugin, tr('knowledge-confirm-rebuild'), tr('knowledge-rebuild-hint'), tr('knowledge-rebuild'))) {
							await host.rebuild();
						}
					})}>
					{tr('knowledge-rebuild')}
				</Button>
				<Button size="sm" variant="danger" disabled={busy}
					onClick={() => void perform(async () => {
						if (await confirmKnowledgeAction(plugin, tr('knowledge-confirm-clear'), tr('knowledge-clear-hint'), tr('knowledge-clear'))) {
							await host.clear();
						}
					})}>
					{tr('knowledge-clear')}
				</Button>
			</Row>
			<details className="scribe-knowledge-disclosure">
				<DisclosureSummary hideIndicator className="scribe-knowledge-disclosure-summary">
					<span className="scribe-knowledge-disclosure-label">
						<Icon name="chevron-right" className="scribe-knowledge-disclosure-chev" />
						<span>{tr('knowledge-usage-details')}</span>
					</span>
					<span className="scribe-knowledge-disclosure-meta">{tr('knowledge-usage-month', {
						used: status.usage.monthUsed.toLocaleString(), limit: status.usage.monthLimit.toLocaleString(),
					})}</span>
				</DisclosureSummary>
				<div className="scribe-knowledge-disclosure-body">
					<div className="scribe-knowledge-usage-head">
						<span className="scribe-source-help">{tr('knowledge-usage')}</span>
						<SegmentedRadioGroup className="scribe-knowledge-segments" aria-label={tr('knowledge-usage-period')}>
							<SegmentedRadio value="month" checked={usagePeriod === 'month'} onChange={() => setUsagePeriod('month')}>
								{tr('knowledge-usage-this-month')}
							</SegmentedRadio>
							<SegmentedRadio value="allTime" checked={usagePeriod === 'allTime'} onChange={() => setUsagePeriod('allTime')}>
								{tr('knowledge-usage-all-time')}
							</SegmentedRadio>
						</SegmentedRadioGroup>
					</div>
					<table className="scribe-knowledge-table">
						<thead>
							<tr>
								<th>{tr('knowledge-usage-col-stage')}</th>
								<th>{tr('knowledge-usage-col-calls')}</th>
								<th>{tr('knowledge-usage-col-input')}</th>
								<th>{tr('knowledge-usage-col-output')}</th>
							</tr>
						</thead>
						<tbody>
							{usageRows.map((row) => <tr key={row.key}>
								<td>{row.label}</td>
								<td>{row.value.calls.toLocaleString()}</td>
								<td>{row.value.inputTokens.toLocaleString()}</td>
								<td>{row.value.outputTokens.toLocaleString()}</td>
							</tr>)}
						</tbody>
					</table>
					{!!activeUsage.total.estimatedCalls && <p className="scribe-source-help">{tr('knowledge-usage-estimates', {
						count: activeUsage.total.estimatedCalls,
					})}</p>}
					{usagePeriod === 'month' && status.usage.monthReserved > 0 && <p className="scribe-source-help">{tr('knowledge-usage-reserved', {
						tokens: status.usage.monthReserved.toLocaleString(),
					})}</p>}
				</div>
			</details>
		</section>

		{/* Card 3: Retrieval preferences and collapsible rate limits */}
		<section className="scribe-settings-group">
			<div className="scribe-settings-group-title">{tr('knowledge-retrieval-limits-title')}</div>
			<Row title={tr('knowledge-allow-model-search')} info={tr('knowledge-allow-model-search-desc')}>
				<Switch aria-label={tr('knowledge-allow-model-search')} checked={retrievalSettings.allowModelSearch} disabled={busy}
					onCheckedChange={(checked) => saveRetrieval({ allowModelSearch: checked })} />
			</Row>
			<Row title={tr('knowledge-default-mode')} info={tr('knowledge-default-mode-desc')}>
				<SegmentedRadioGroup className="scribe-knowledge-segments" aria-label={tr('knowledge-default-mode')}>
					<SegmentedRadio value="fast" checked={retrievalSettings.defaultMode === 'fast'} disabled={busy}
						onChange={() => saveRetrieval({ defaultMode: 'fast' })}>
						{tr('knowledge-mode-fast')}
					</SegmentedRadio>
					<SegmentedRadio value="deep" checked={retrievalSettings.defaultMode === 'deep'} disabled={busy}
						onChange={() => saveRetrieval({ defaultMode: 'deep' })}>
						{tr('knowledge-mode-deep')}
					</SegmentedRadio>
				</SegmentedRadioGroup>
			</Row>
			<NumberRow name={tr('knowledge-result-limit')} info={tr('knowledge-result-limit-desc')}
				value={retrievalSettings.resultLimit} min={1} max={20} disabled={busy}
				onCommit={(value) => saveRetrieval({ resultLimit: value })} />
			<details className="scribe-knowledge-disclosure">
				<DisclosureSummary hideIndicator className="scribe-knowledge-disclosure-summary">
					<span className="scribe-knowledge-disclosure-label">
						<Icon name="chevron-right" className="scribe-knowledge-disclosure-chev" />
						<span>{tr('knowledge-limits')}</span>
					</span>
					<span className="scribe-knowledge-disclosure-meta">{tr('knowledge-limits-summary', {
						concurrency: status.limits.concurrency,
						rpm: status.limits.requestsPerMinute,
						tokens: status.limits.monthlyTokens.toLocaleString(),
					})}</span>
				</DisclosureSummary>
				<div className="scribe-knowledge-disclosure-body">
					<NumberRow name={tr('knowledge-concurrency')} info={tr('knowledge-concurrency-desc')}
						value={status.limits.concurrency} min={1} max={8} disabled={busy}
						onCommit={(value) => change({ limits: { ...status.limits, concurrency: value } })} />
					<NumberRow name={tr('knowledge-rpm')} info={tr('knowledge-rpm-desc')}
						value={status.limits.requestsPerMinute} min={1} max={600} disabled={busy}
						onCommit={(value) => change({ limits: { ...status.limits, requestsPerMinute: value } })} />
					<NumberRow name={tr('knowledge-monthly-tokens')} info={tr('knowledge-monthly-tokens-desc')}
						value={status.limits.monthlyTokens} min={1} max={1_000_000_000} disabled={busy} wide
						onCommit={(value) => change({ limits: { ...status.limits, monthlyTokens: value } })} />
					<p className="scribe-source-help scribe-knowledge-limits-note">{tr('knowledge-limits-hint')}</p>
				</div>
			</details>
		</section>
	</div>;
}
