import { useEffect, useMemo, useState } from 'react';
import { Modal, Notice } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { ChunkLocator, KnowledgeConfigPatch, KnowledgeFileDetail, KnowledgeFileSummary } from '../orchestration/knowledge';
import { restoreExclusionPatch } from '../orchestration/knowledgeHost';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { DialogActions, DialogBody, DialogLayout } from '../ui/DialogLayout';
import { EmptyState } from '../ui/EmptyState';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/IconButton';
import { Input } from '../ui/Input';
import { SegmentedRadio, SegmentedRadioGroup } from '../ui/SegmentedRadio';
import { Spinner } from '../ui/Spinner';
import { Tab, TabList, TabPanel, Tabs } from '../ui/Tabs';
import { createModalContentRoot } from '../ui/host/createModalContentRoot';
import { requestKnowledgeChange } from './KnowledgeDialogs';
import { openKnowledgeTranscribe } from './KnowledgeTranscribe';
import { formatByteSize } from './knowledgeFormat';
import { knowledgeLocatorText, openKnowledgeOriginal } from './knowledgeNavigation';
import { tr } from './locales/translate';

const PAGE_SIZE = 20;
const STATUS_VALUES = ['all', 'indexed', 'partial', 'failed'] as const;
type StatusFilter = typeof STATUS_VALUES[number];
type DetailTab = 'chunks' | 'points' | 'entities' | 'relations' | 'diagnostics';

const STATUS_LABELS: Record<StatusFilter, 'knowledge-manager-status-all' | 'knowledge-manager-status-indexed' | 'knowledge-manager-status-partial' | 'knowledge-manager-status-failed'> = {
	all: 'knowledge-manager-status-all',
	indexed: 'knowledge-manager-status-indexed',
	partial: 'knowledge-manager-status-partial',
	failed: 'knowledge-manager-status-failed',
};

function statusLabel(status: 'indexed' | 'partial' | 'failed'): string {
	return tr(STATUS_LABELS[status]);
}

function statusTone(status: 'indexed' | 'partial' | 'failed') {
	return status === 'indexed' ? 'done' : status === 'failed' ? 'error' : 'stopped';
}

export interface KnowledgeManagerProps {
	plugin: ScribeAiPlugin;
	close?: () => void;
	performChange?: (patch: KnowledgeConfigPatch) => Promise<boolean>;
	openOriginal?: (path: string, locator?: ChunkLocator) => Promise<void>;
	openTranscribe?: (path: string) => void;
}

export function KnowledgeManagerContent({ plugin, close, performChange, openOriginal, openTranscribe }: KnowledgeManagerProps) {
	const host = plugin.services.knowledge;
	const [query, setQuery] = useState('');
	const [status, setStatus] = useState<StatusFilter>('all');
	const [page, setPage] = useState(0);
	const [version, setVersion] = useState(0);
	const [files, setFiles] = useState<KnowledgeFileSummary[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState('');
	const [selected, setSelected] = useState('');
	const [detail, setDetail] = useState<KnowledgeFileDetail>();
	const [detailError, setDetailError] = useState('');
	const [detailTab, setDetailTab] = useState<DetailTab>('chunks');
	const [excluded, setExcluded] = useState<string[]>([]);
	const [showExcluded, setShowExcluded] = useState(false);
	const [busy, setBusy] = useState(false);
	const change = performChange ?? ((patch: KnowledgeConfigPatch) => requestKnowledgeChange(plugin, patch));
	const open = openOriginal ?? ((path: string, locator?: ChunkLocator) => openKnowledgeOriginal(plugin.app, path, locator));

	useEffect(() => {
		let live = true;
		const load = async () => {
			if (!host) return;
			try {
				await host.start();
				const list = host.listFiles({
					...(status !== 'all' ? { status } : {}),
					...(query.trim() ? { query: query.trim() } : {}),
				});
				if (!live) return;
				setFiles(list);
				const nextExcluded = host.config()?.excludeFiles ?? [];
				setExcluded(nextExcluded);
				if (!nextExcluded.length) setShowExcluded(false);
				setSelected((current) => current && list.some((file) => file.path === current) ? current : list[0]?.path ?? '');
				setError('');
			} catch (cause) {
				if (live) setError(cause instanceof Error ? cause.message : tr('knowledge-manager-error'));
			} finally {
				if (live) setLoading(false);
			}
		};
		setLoading(true);
		const timer = window.setTimeout(() => { void load(); }, 120);
		return () => { live = false; window.clearTimeout(timer); };
	}, [host, query, status, version]);

	useEffect(() => {
		if (!host || !selected) {
			setDetail(undefined);
			setDetailError('');
			return;
		}
		try {
			const next = host.getFileDetail(selected);
			setDetail(next);
			setDetailError('');
			if (next && next.document.status === 'failed' && next.chunks.length === 0 && next.failures.length > 0) {
				setDetailTab('diagnostics');
			}
		} catch (cause) {
			setDetail(undefined);
			setDetailError(cause instanceof Error ? cause.message : tr('knowledge-manager-error'));
		}
	}, [host, selected, version]);

	const pageCount = Math.max(1, Math.ceil(files.length / PAGE_SIZE));
	const safePage = Math.min(page, pageCount - 1);
	const visible = useMemo(() => files.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE), [files, safePage]);
	const relations = useMemo(() => {
		if (!detail) return [];
		const entities = new Map(detail.entities.map((entity) => [entity.key, entity.name]));
		const points = new Map(detail.knowledgePoints.map((point) => [point.key, point.title]));
		return detail.relations.map((relation) => ({
			...relation,
			sourceLabel: relation.sourceKind === 'entity' ? entities.get(relation.sourceKey) ?? relation.sourceKey : points.get(relation.sourceKey) ?? relation.sourceKey,
			targetLabel: relation.targetKind === 'entity' ? entities.get(relation.targetKey) ?? relation.targetKey : points.get(relation.targetKey) ?? relation.targetKey,
		}));
	}, [detail]);

	const run = async (action: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		try {
			await action();
			setVersion((current) => current + 1);
		} catch (cause) {
			const message = cause instanceof Error && cause.message ? cause.message : tr('knowledge-operation-failed');
			setError(message);
			new Notice(message);
		} finally {
			setBusy(false);
		}
	};

	const exclude = (path: string) => run(async () => {
		if (!host) return;
		await host.excludeFile(path);
		setSelected((current) => current === path ? '' : current);
	});
	const restore = (path: string) => run(async () => {
		if (!host) return;
		const config = host.config();
		if (!config) return;
		const patch = restoreExclusionPatch(config, { file: path });
		await change(patch);
	});
	const retry = (path: string) => run(async () => {
		if (!host) return;
		await host.retryDocument(path);
	});
	const openAt = async (path: string, locator?: ChunkLocator) => {
		try { await open(path, locator); }
		catch (cause) { new Notice(cause instanceof Error ? cause.message : tr('knowledge-manager-open-failed')); }
	};

	const hasDiagnosticsIssue = Boolean(detail && (detail.failures.length > 0 || detail.vectorStatus.some((vector) => vector.missing.length > 0)));
	// 扫描版 PDF（解析失败且诊断为无文字层）提供逐文档授权的转写入口。
	const scannedPdf = Boolean(detail && detail.document.kind === 'pdf'
		&& detail.failures.some((failure) => failure.code === 'no-extractable-text' && failure.details.scanned === true));
	const transcribe = openTranscribe ?? ((path: string) => {
		void openKnowledgeTranscribe(plugin, path).then((result) => {
			if (result) setVersion((current) => current + 1);
		});
	});

	const renderDetail = detail && <section className="scribe-knowledge-detail-content">
		<div className="scribe-knowledge-detail-header">
			<div className="scribe-knowledge-detail-top">
				<div className="scribe-knowledge-detail-heading">
					<h3><bdi>{detail.document.path}</bdi></h3>
					<Badge tone={statusTone(detail.document.status)}>{statusLabel(detail.document.status)}</Badge>
				</div>
				<div className="scribe-knowledge-detail-actions">
					{scannedPdf && <Button size="sm" variant="primary" disabled={busy} onClick={() => transcribe(detail.document.path)}>
						{tr('knowledge-transcribe-button')}
					</Button>}
					<Button size="sm" disabled={busy} onClick={() => void openAt(detail.document.path, detail.chunks[0]?.locator)}>
						{tr('knowledge-manager-open-original')}
					</Button>
					<Button size="sm" disabled={busy} onClick={() => void retry(detail.document.path)}>
						{tr('knowledge-manager-reprocess')}
					</Button>
					<Button size="sm" variant="danger" disabled={busy} onClick={() => void exclude(detail.document.path)}>
						{tr('knowledge-manager-exclude-file')}
					</Button>
				</div>
			</div>
			<div className="scribe-source-help scribe-knowledge-detail-meta">
				<span>{detail.document.kind} · {detail.document.title}</span>
				<span>·</span>
				<span>{detail.document.charCount.toLocaleString()} chars · {formatByteSize(detail.document.sourceSize)}</span>
				<span>·</span>
				<span>{tr('knowledge-manager-updated', { time: new Date(detail.document.updatedAt).toLocaleString() })}</span>
				<span>·</span>
				<span>{tr('knowledge-manager-indexed', { time: new Date(detail.document.indexedAt).toLocaleString() })}</span>
			</div>
		</div>

		<Tabs className="scribe-knowledge-detail-tabs-root" value={detailTab}
			onValueChange={(value: DetailTab) => setDetailTab(value)}>
			<TabList className="scribe-settings-tabs scribe-knowledge-detail-tabs" aria-label={detail.document.path}>
				<Tab value="chunks" className="scribe-settings-tab">
					{tr('knowledge-manager-chunks')} <span className="scribe-knowledge-tab-count">{detail.chunks.length}</span>
				</Tab>
				<Tab value="points" className="scribe-settings-tab">
					{tr('knowledge-manager-points')} <span className="scribe-knowledge-tab-count">{detail.knowledgePoints.length}</span>
				</Tab>
				<Tab value="entities" className="scribe-settings-tab">
					{tr('knowledge-manager-entities')} <span className="scribe-knowledge-tab-count">{detail.entities.length}</span>
				</Tab>
				<Tab value="relations" className="scribe-settings-tab">
					{tr('knowledge-manager-relations')} <span className="scribe-knowledge-tab-count">{relations.length}</span>
				</Tab>
				<Tab value="diagnostics" className="scribe-settings-tab">
					{tr('knowledge-manager-diag-tab')}
					{hasDiagnosticsIssue && <span className="scribe-knowledge-status-dot" data-tone="error" aria-hidden="true" />}
				</Tab>
			</TabList>

			<TabPanel value="chunks" className="scribe-knowledge-detail-scroll">
				{detail.chunks.length > 0
					? detail.chunks.map((chunk) => <article key={chunk.id} className="scribe-knowledge-detail-card">
						<div className="scribe-knowledge-detail-card-head">
							<div className="scribe-knowledge-detail-card-title">
								<strong>#{chunk.index + 1}</strong>
								{chunk.headingPath.length > 0 && <span><bdi>{chunk.headingPath.join(' › ')}</bdi></span>}
								<span className="scribe-source-help">{knowledgeLocatorText(chunk.locator, { kind: detail.document.kind, blockIndexes: chunk.blockIndexes })}</span>
							</div>
							<Button size="sm" variant="ghost" onClick={() => void openAt(detail.document.path, chunk.locator)}>
								{tr('knowledge-manager-open-original')}
							</Button>
						</div>
						<p className="scribe-memory-text">{chunk.text}</p>
					</article>)
					: <EmptyState>{tr('knowledge-manager-empty-chunks')}</EmptyState>}
			</TabPanel>

			<TabPanel value="points" className="scribe-knowledge-detail-scroll">
				{detail.knowledgePoints.length > 0
					? <ul className="scribe-knowledge-detail-list">
						{detail.knowledgePoints.map((point) => <li key={point.id} className="scribe-knowledge-detail-card">
							<div className="scribe-knowledge-detail-card-head">
								<div className="scribe-knowledge-detail-card-title">
									<strong><bdi>{point.title}</bdi></strong>
									{point.category && <Badge>{point.category}</Badge>}
								</div>
								{point.keywords.length > 0 && <span className="scribe-source-help">{point.keywords.join(' · ')}</span>}
							</div>
							{point.summary && <p className="scribe-memory-text">{point.summary}</p>}
							{point.content && <p className="scribe-memory-text">{point.content}</p>}
						</li>)}
					</ul>
					: <EmptyState>{tr('knowledge-manager-empty-points')}</EmptyState>}
			</TabPanel>

			<TabPanel value="entities" className="scribe-knowledge-detail-scroll">
				{detail.entities.length > 0
					? <ul className="scribe-knowledge-detail-list">
						{detail.entities.map((entity) => <li key={entity.id} className="scribe-knowledge-detail-card">
							<div className="scribe-knowledge-detail-card-head">
								<div className="scribe-knowledge-detail-card-title">
									<strong><bdi>{entity.name}</bdi></strong>
									<Badge>{entity.type}</Badge>
								</div>
								{entity.aliases.length > 0 && <span className="scribe-source-help">{entity.aliases.join(' · ')}</span>}
							</div>
							{entity.description && <p className="scribe-memory-text">{entity.description}</p>}
						</li>)}
					</ul>
					: <EmptyState>{tr('knowledge-manager-empty-entities')}</EmptyState>}
			</TabPanel>

			<TabPanel value="relations" className="scribe-knowledge-detail-scroll">
				{relations.length > 0
					? <ul className="scribe-knowledge-detail-list">
						{relations.map((relation) => <li key={relation.id} className="scribe-knowledge-detail-card">
							<div className="scribe-knowledge-detail-card-head">
								<div className="scribe-knowledge-detail-card-title">
									<strong><bdi>{relation.sourceLabel}</bdi></strong>
									<span className="scribe-source-help">→</span>
									<strong><bdi>{relation.targetLabel}</bdi></strong>
								</div>
								<Badge>{relation.type}</Badge>
							</div>
							{relation.description && <p className="scribe-source-help">{relation.description}</p>}
						</li>)}
					</ul>
					: <EmptyState>{tr('knowledge-manager-empty-relations')}</EmptyState>}
			</TabPanel>

			<TabPanel value="diagnostics" className="scribe-knowledge-detail-scroll">
				<div className="scribe-knowledge-review-card">
					<div className="scribe-knowledge-review-card-head">
						<span>{tr('knowledge-manager-vectors')}</span>
					</div>
					<table className="scribe-knowledge-table scribe-knowledge-review-table">
						<thead>
							<tr>
								<th>{tr('knowledge-manager-vector-col-kind')}</th>
								<th>{tr('knowledge-manager-vector-col-model')}</th>
								<th>{tr('knowledge-manager-vector-col-status')}</th>
							</tr>
						</thead>
						<tbody>
							{detail.vectorStatus.map((vector) => <tr key={vector.kind}>
								<td>{vector.kind}</td>
								<td className="scribe-source-help">{vector.model ?? '—'}</td>
								<td className="scribe-knowledge-col-num">
									<span>{vector.present} / {vector.expected}</span>
									{vector.missing.length > 0 && <> <Badge tone="error">
										{tr('knowledge-manager-missing-vectors', { missing: vector.missing.length })}
									</Badge></>}
								</td>
							</tr>)}
						</tbody>
					</table>
				</div>
				<div className="scribe-knowledge-diag-section">
					<h4>{tr('knowledge-manager-failures')}</h4>
					{detail.failures.length > 0
						? <ul className="scribe-knowledge-detail-list">
							{detail.failures.map((failure) => <li key={failure.id} className="scribe-knowledge-review-warn">
								<Icon name="alert-circle" />
								<div>
									<div>{tr('knowledge-manager-failure-line', { stage: failure.stage, message: failure.message })}</div>
									<div className="scribe-source-help">{new Date(failure.createdAt).toLocaleString()}</div>
								</div>
							</li>)}
						</ul>
						: <p className="scribe-source-help">{tr('knowledge-manager-no-failures')}</p>}
				</div>
			</TabPanel>
		</Tabs>
	</section>;

	return <DialogLayout className="scribe-ui scribe-source-dialog scribe-knowledge-manager-dialog">
		<div className="scribe-knowledge-manager-toolbar">
			<Input type="search" className="scribe-knowledge-manager-search"
				aria-label={tr('knowledge-manager-search')} placeholder={tr('knowledge-manager-search')}
				value={query} onChange={(event) => { setQuery(event.currentTarget.value); setPage(0); }} />
			<SegmentedRadioGroup className="scribe-knowledge-segments" aria-label={tr('knowledge-manager-status-all')}>
				{STATUS_VALUES.map((value) => <SegmentedRadio key={value} value={value} checked={status === value}
					onChange={() => { setStatus(value); setPage(0); }}>
					{tr(STATUS_LABELS[value])}
				</SegmentedRadio>)}
			</SegmentedRadioGroup>
			{excluded.length > 0 && <Button size="sm" variant={showExcluded ? 'primary' : 'default'}
				aria-expanded={showExcluded}
				onClick={() => setShowExcluded((openDrawer) => !openDrawer)}>
				{tr('knowledge-manager-excluded-count', { n: excluded.length })}
			</Button>}
			<IconButton icon="refresh-cw" size="sm" variant="ghost"
				aria-label={tr('knowledge-manager-refresh')} title={tr('knowledge-manager-refresh')}
				onClick={() => setVersion((current) => current + 1)} />
		</div>
		{error && <p className="scribe-knowledge-error-line" role="alert">{error}</p>}
		{showExcluded && excluded.length > 0 && <section className="scribe-knowledge-excluded">
			<span className="scribe-source-help">{tr('knowledge-manager-excluded')}</span>
			<div className="scribe-source-chips">
				{excluded.map((path) => <Button key={path} size="sm" disabled={busy}
					aria-label={tr('knowledge-manager-restore') + ' ' + path}
					onClick={() => void restore(path)}>
					<bdi>{path}</bdi><Icon name="rotate-ccw" /><span>{tr('knowledge-manager-restore')}</span>
				</Button>)}
			</div>
		</section>}
		<DialogBody className="scribe-knowledge-manager-split" aria-busy={loading}>
			<div className="scribe-knowledge-manager-list-pane">
				<div className="scribe-knowledge-manager-list-scroll">
					{loading
						? <p className="scribe-knowledge-state-note" role="status"><Spinner /> {tr('knowledge-manager-loading')}</p>
						: files.length > 0
							? <ul className="scribe-knowledge-file-list">
								{visible.map((file) => <li key={file.path}>
									<Button className="scribe-knowledge-file-row"
										data-selected={selected === file.path ? 'true' : undefined}
										size="sm" variant="ghost"
										aria-label={tr('knowledge-manager-select', { path: file.path })}
										onClick={() => setSelected(file.path)}>
										<span className="scribe-knowledge-file-main">
											<span className="scribe-knowledge-file-name"><bdi>{file.path}</bdi></span>
											<small>{file.kind} · {file.chunkCount} {tr('knowledge-manager-chunks')} · {
												tr('knowledge-manager-updated', { time: new Date(file.updatedAt).toLocaleString() })
											}</small>
										</span>
										<span className="scribe-knowledge-file-status">
											{file.missingVectors > 0 && <Badge tone="error">
												{tr('knowledge-manager-missing-vectors', { missing: file.missingVectors })}
											</Badge>}
											{file.failedAttempts > 0 && <Badge tone="error">
												{tr('knowledge-manager-failed-attempts', { n: file.failedAttempts })}
											</Badge>}
											<span className="scribe-knowledge-status-dot" data-tone={statusTone(file.status)} title={statusLabel(file.status)} />
										</span>
									</Button>
								</li>)}
							</ul>
							: <EmptyState>{tr('knowledge-manager-empty')}</EmptyState>}
				</div>
				<div className="scribe-knowledge-manager-pager">
					<Button size="sm" disabled={safePage <= 0} onClick={() => setPage(safePage - 1)}>
						{tr('knowledge-manager-prev')}
					</Button>
					<span className="scribe-source-help" role="status">
						{tr('knowledge-manager-page', { page: safePage + 1, pages: pageCount, total: files.length })}
					</span>
					<Button size="sm" disabled={safePage >= pageCount - 1} onClick={() => setPage(safePage + 1)}>
						{tr('knowledge-manager-next')}
					</Button>
				</div>
			</div>
			<div className="scribe-knowledge-manager-detail-pane">
				{detailError && <p className="scribe-knowledge-error-line" role="alert">{detailError}</p>}
				{detail
					? renderDetail
					: !detailError && <EmptyState>{tr('knowledge-manager-no-selection')}</EmptyState>}
			</div>
		</DialogBody>
		<DialogActions>
			{close && <Button onClick={close}>{tr('knowledge-manager-close')}</Button>}
		</DialogActions>
	</DialogLayout>;
}

export function openKnowledgeManager(plugin: ScribeAiPlugin) {
	const modal = new Modal(plugin.app).setTitle(tr('knowledge-manager-title'));
	modal.modalEl.addClass('scribe-knowledge-modal');
	modal.modalEl.addClass('scribe-knowledge-manager');
	const root = createModalContentRoot(modal, plugin.app.keymap);
	modal.onOpen = () => root.render(<KnowledgeManagerContent plugin={plugin} close={() => modal.close()} />);
	modal.onClose = () => root.unmount();
	modal.open();
}
