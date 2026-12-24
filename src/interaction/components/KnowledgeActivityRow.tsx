import { Notice } from 'obsidian';
import type { App } from 'obsidian';
import { memo, useEffect, useMemo, useState } from 'react';
import type { KnowledgeHost } from '../../orchestration/knowledgeHost';
import { parseKnowledgeLookupRecord, type KnowledgeLookupRecord } from '../../orchestration/knowledge/chatRun';
import type { RunStatus, ToolCall, ToolResult } from '../../types';
import { Icon } from '../../ui/Icon';
import { Button } from '../../ui/Button';
import ActivityDisclosure from './ActivityDisclosure';
import { toolTextField } from '../toolCardDetails';
import { knowledgeLocatorText, openKnowledgeOriginal } from '../knowledgeNavigation';
import { knowledgeUiAccess, type KnowledgeCardRequest } from '../knowledgeToolUi';
import { tr } from '../locales/translate';
import { uiText } from '../uiText';

const statusIcons = {
	running: 'loader-circle',
	waiting: 'clock',
	success: 'check',
	error: 'x',
	resolved: 'check',
	skipped: 'circle-stop',
	stopped: 'circle-stop',
} as const;

function stageLabel(name: string): string {
	switch (name) {
		case 'index-snapshot': return tr('knowledge-stage-index-snapshot');
		case 'embed-query': return tr('knowledge-stage-embed-query');
		case 'deep-entities': return tr('knowledge-stage-deep-entities');
		case 'keyword-recall': return tr('knowledge-stage-keyword-recall');
		case 'entity-title-recall': return tr('knowledge-stage-entity-title-recall');
		case 'graph-expand': return tr('knowledge-stage-graph-expand');
		case 'content-rank': return tr('knowledge-stage-content-rank');
		case 'deep-rerank': return tr('knowledge-stage-deep-rerank');
		case 'keyword-fallback': return tr('knowledge-stage-keyword-fallback');
		default: return name;
	}
}

function degradedLabel(reason: string): string {
	switch (reason) {
		case 'keyword-only': return tr('knowledge-degraded-keyword-only');
		case 'embedding-unavailable': return tr('knowledge-degraded-embedding-unavailable');
		case 'query-embedding-failed': return tr('knowledge-degraded-query-embedding-failed');
		case 'vector-dimension-mismatch': return tr('knowledge-degraded-vector-dimension-mismatch');
		case 'deep-unauthorized': return tr('knowledge-degraded-deep-unauthorized');
		case 'deep-entities-failed': return tr('knowledge-degraded-deep-entities-failed');
		case 'deep-rerank-failed': return tr('knowledge-degraded-deep-rerank-failed');
		case 'budget-exhausted': return tr('knowledge-degraded-budget-exhausted');
		case 'scope-changed': return tr('knowledge-degraded-scope-changed');
		case 'index-incomplete': return tr('knowledge-degraded-index-incomplete');
		default: return reason;
	}
}

function reasonText(record: KnowledgeLookupRecord): string | undefined {
	switch (record.reason) {
		case undefined: return undefined;
		case 'disabled': return tr('knowledge-tool-reason-disabled');
		case 'unauthorized': return tr('knowledge-tool-reason-unauthorized');
		case 'building': return tr('knowledge-tool-reason-building');
		case 'empty': return tr('knowledge-tool-reason-empty');
		case 'no-authorized-documents': return tr('knowledge-tool-reason-no-authorized-documents');
		case 'no-matches': return tr('knowledge-tool-reason-no-matches');
		case 'not-ready': return tr('knowledge-tool-reason-not-ready');
		case 'not-authorized': return tr('knowledge-tool-reason-not-authorized');
		case 'invalid-argument': return tr('knowledge-tool-reason-invalid-argument');
		default: return record.status === 'failed' ? record.message ?? tr('knowledge-tool-reason-failed') : record.message;
	}
}

function statusText(record: KnowledgeLookupRecord | undefined, fallback: string): string {
	if (!record) return fallback;
	switch (record.status) {
		case 'ok': return tr('knowledge-tool-status-ok');
		case 'no-hit': return tr('knowledge-tool-status-no-hit');
		case 'not-ready': return tr('knowledge-tool-status-not-ready');
		case 'failed': return tr('knowledge-tool-status-failed');
	}
}

function KnowledgeEvidence({ app, host, request, record, expanded }: {
	app: App; host?: KnowledgeHost; request?: KnowledgeCardRequest; record: KnowledgeLookupRecord; expanded: boolean;
}) {
	const [revision, setRevision] = useState(0);
	useEffect(() => {
		if (!expanded || !host || typeof host.subscribe !== 'function') return;
		return host.subscribe(() => setRevision((value) => value + 1));
	}, [expanded, host]);
	const read = useMemo(() => {
		if (!expanded || record.status !== 'ok') return undefined;
		if (!record.receipt) return { missingReceipt: true as const };
		if (!host) return { unavailable: true as const };
		try {
			return { result: host.readReceipt(record.receipt, { access: knowledgeUiAccess(app, request, host.memoryRoots?.()) }) };
		} catch {
			return { unavailable: true as const };
		}
	}, [expanded, host, request, app, record, revision]);
	if (!expanded || record.status !== 'ok') return null;
	if (!read) return null;
	if ('missingReceipt' in read) return <p className="scribe-source-help" role="status">{tr('knowledge-tool-evidence-no-receipt')}</p>;
	if ('unavailable' in read) return <p className="scribe-source-help" role="status">{tr('knowledge-tool-verification-unavailable')}</p>;
	const result = read.result;
	if (result.status === 'not-ready' || result.status === 'failed') {
		return <p className="scribe-source-help" role="status">{tr('knowledge-tool-verification-unavailable')}</p>;
	}
	const verified = result.items.filter((item) => item.state === 'verified' && item.hit);
	const invalid = result.items.filter((item) => item.state !== 'verified');
	if (!verified.length) {
		return <p className="scribe-source-help" role="status">
			{invalid.length ? tr('knowledge-tool-evidence-expired') : tr('knowledge-tool-evidence-empty')}
		</p>;
	}
	return <>
		{invalid.length > 0 && <p className="scribe-source-help" role="status">
			{tr('knowledge-tool-evidence-partial', { n: invalid.length })}
		</p>}
		{verified.map((item, index) => {
			const hit = item.hit!;
			return <article key={`${item.documentPath}:${item.chunkIndex}:${item.contentHash}:${index}`} className="scribe-memory-row">
				<div className="scribe-source-controls">
					<strong><bdi>{hit.documentPath}</bdi></strong>
					<span className="scribe-source-help">{knowledgeLocatorText(hit.locator, { kind: hit.documentKind, blockIndexes: hit.blockIndexes }) || '—'}</span>
					<Button size="sm" variant="ghost" onClick={() => {
						void openKnowledgeOriginal(app, hit.documentPath, hit.locator).catch(() => new Notice(tr('knowledge-manager-open-failed')));
					}}>{tr('knowledge-manager-open-original')}</Button>
				</div>
				<pre className="scribe-chat-pre" tabIndex={0} aria-label={tr('knowledge-tool-evidence-item')}>{hit.text}</pre>
			</article>;
		})}
	</>;
}

function KnowledgeToolBody({ app, host, request, call, result, record, expanded, statusLabel }: {
	app: App; host?: KnowledgeHost; request?: KnowledgeCardRequest; call: ToolCall; result?: ToolResult;
	record: KnowledgeLookupRecord | undefined; expanded: boolean; statusLabel: string;
}) {
	if (!record) {
		if (result) return <section aria-label={tr('knowledge-tool-status')}>
			<pre className="scribe-chat-pre" tabIndex={0}>{result.content}</pre>
		</section>;
		return <p className="scribe-source-help">{statusLabel}</p>;
	}
	const scope = record.scope
		? record.scope.kind === 'vault' ? tr('knowledge-scope-vault') : tr('knowledge-tool-scope-directory', { path: record.scope.path ?? '' })
		: '—';
	const reason = reasonText(record);
	const indexing = [
		record.indexing.building ? tr('knowledge-tool-indexing-building') : '',
		record.indexing.pending > 0 ? tr('knowledge-tool-indexing-pending', { n: record.indexing.pending }) : '',
	].filter(Boolean).join(' · ');
	return <>
		<ul className="scribe-knowledge-detail-list">
			<li><strong>{tr('knowledge-tool-question')}</strong>: <bdi>{record.query || toolTextField(call.input, 'query') || '—'}</bdi></li>
			<li><strong>{tr('knowledge-tool-scope')}</strong>: {scope}</li>
			<li><strong>{tr('knowledge-tool-mode')}</strong>: {record.mode === 'deep' ? tr('knowledge-mode-deep') : tr('knowledge-mode-fast')}</li>
			<li><strong>{tr('knowledge-tool-results')}</strong>: {tr('knowledge-tool-results-value', { hits: record.hitCount, files: record.fileCount })}</li>
			<li><strong>{tr('knowledge-tool-duration')}</strong>: {tr('knowledge-tool-duration-value', { ms: Math.round(record.durationMs) })}</li>
			<li><strong>{tr('knowledge-tool-status')}</strong>: {statusText(record, statusLabel)}{reason ? ' · ' + reason : ''}</li>
			{indexing && <li>{indexing}</li>}
		</ul>
		{record.status !== 'ok' && record.status !== 'no-hit' && record.message && <p className="scribe-source-help" dir="auto">{record.message}</p>}
		{record.stages.length > 0 && <section>
			<div className="scribe-source-help"><strong>{tr('knowledge-tool-stages')}</strong></div>
			<ul className="scribe-knowledge-detail-list">
				{record.stages.map((stage, index) => <li key={index} className="scribe-source-help">
					{stageLabel(stage.name)} · {tr('knowledge-tool-duration-value', { ms: Math.round(stage.durationMs) })}
				</li>)}
			</ul>
		</section>}
		{record.degraded.length > 0 && <section>
			<div className="scribe-source-help"><strong>{tr('knowledge-tool-degraded')}</strong></div>
			<ul className="scribe-knowledge-detail-list">
				{record.degraded.map((item) => <li key={item} className="scribe-source-help">{degradedLabel(item)}</li>)}
			</ul>
		</section>}
		{record.status === 'ok' && <section>
			<div className="scribe-source-help"><strong>{tr('knowledge-tool-evidence-item')}</strong></div>
			<p className="scribe-source-help">{tr('knowledge-tool-evidence-note')}</p>
			<KnowledgeEvidence app={app} host={host} request={request} record={record} expanded={expanded} />
		</section>}
	</>;
}

export const KnowledgeActivityRow = memo(function KnowledgeActivityRow({
	app, call, result, skipped, resolved, status, statusLabel, expanded, onToggle, knowledgeHost, request,
}: {
	app: App; call: ToolCall; result?: ToolResult; skipped?: boolean; resolved?: boolean; status: RunStatus; statusLabel: string;
	expanded: boolean; onToggle: () => void; knowledgeHost?: KnowledgeHost; request?: KnowledgeCardRequest;
}) {
	const text = uiText();
	const record = useMemo(() => result ? parseKnowledgeLookupRecord(result.content) ?? undefined : undefined, [result]);
	const query = toolTextField(call.input, 'query') ?? record?.query ?? '';
	const label = tr('knowledge-tool-name');
	const fallback = result ? (result.isError ? text.phaseError : text.phaseDone) : status === 'running' ? statusLabel : text.chatToolSkipped;
	const outcome = record ? statusText(record, fallback) : fallback;
	const state = resolved ? 'resolved' : skipped ? 'skipped'
		: result ? (result.isError || record?.status === 'failed' ? 'error' : record?.status === 'not-ready' ? 'waiting' : 'success')
			: status === 'running' ? 'running' : status === 'awaiting-approval' ? 'waiting' : 'stopped';
	const title = [label, query, outcome].filter(Boolean).join(' · ');
	return (
		<ActivityDisclosure className="scribe-tool-card" state={state} icon="book-open" label={label}
			labelContent={query ? <span className="scribe-tool-heading"><span>{label}</span><bdi>{query}</bdi></span> : undefined}
			expanded={expanded} onToggle={onToggle} title={title} accessibilityLabel={title}
			end={<span className="scribe-tool-status" aria-hidden="true">
				<Icon name={statusIcons[state]} />{outcome}
			</span>}>
			<div className="scribe-tool-body">
				<KnowledgeToolBody app={app} host={knowledgeHost} request={request} call={call} result={result}
					record={record} expanded={expanded} statusLabel={outcome} />
			</div>
		</ActivityDisclosure>
	);
});