import { useEffect, useMemo, useState } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Input } from '../../ui/Input';
import { Select, SelectOption } from '../../ui/Select';
import { Spinner } from '../../ui/Spinner';
import { Textarea } from '../../ui/Textarea';
import type { MemoryDraft, MemorySuggestion, MemoryMergeRecord, MemoryChangeEvent, MemoryDiffPreview } from '../../orchestration/memory/consolidationState';
import type { MemorySkillTargetSummary } from '../../orchestration/memory/skillPort';
import { tr } from '../locales/translate';
import { formatDateTime, memoryChangeStatusLabel, memoryFieldLabel, messageOf, type MemoryHost } from './memoryCommon';

function kindLabel(kind: MemorySuggestion['kind']): string {
	return tr(kind === 'conflict' ? 'memory-suggestion-kind-conflict'
		: kind === 'distill' ? 'memory-suggestion-kind-distill'
			: kind === 'induction' ? 'memory-suggestion-kind-induction' : 'memory-suggestion-kind-skill');
}

function suggestionStatusLabel(status: MemorySuggestion['status']): string {
	return tr(status === 'pending' ? 'memory-suggestion-status-pending'
		: status === 'confirmed' ? 'memory-suggestion-status-confirmed'
			: status === 'ignored' ? 'memory-suggestion-status-ignored'
				: status === 'invalidated' ? 'memory-suggestion-status-invalidated' : 'memory-suggestion-status-expired');
}

function changeLabel(type: MemoryChangeEvent['type']): string {
	switch (type) {
		case 'suggestion-created': return tr('memory-change-suggestion-created');
		case 'suggestion-updated': return tr('memory-change-suggestion-updated');
		case 'suggestion-confirmed': return tr('memory-change-suggestion-confirmed');
		case 'suggestion-ignored': return tr('memory-change-suggestion-ignored');
		case 'suggestion-invalidated': return tr('memory-change-suggestion-invalidated');
		case 'suggestion-expired': return tr('memory-change-suggestion-expired');
		case 'merge-applied': return tr('memory-change-merge-applied');
		case 'merge-undone': return tr('memory-change-merge-undone');
		case 'skill-confirmed': return tr('memory-change-skill-confirmed');
	}
}

function draftDiff(diff: MemoryDiffPreview | undefined) {
	if (!diff) return [];
	return diff.fields.filter(field => field.differs);
}

function MemoryDraftEditor({ draft, disabled, busy, onSave, onCancel }: {
	draft: MemoryDraft; disabled?: boolean; busy?: boolean; onSave: (draft: MemoryDraft) => void; onCancel: () => void;
}) {
	const [value, setValue] = useState<MemoryDraft>(() => structuredClone(draft));
	const set = <K extends keyof MemoryDraft>(key: K, next: MemoryDraft[K]) => setValue(current => ({ ...current, [key]: next }));
	const lines = (text: string) => [...new Set(text.split(/\r?\n/gu).map(item => item.trim()).filter(Boolean))];
	return <div className="scribe-memory-form scribe-memory-draft-editor">
		<label>{tr('memory-field-title')}
			<Input aria-label={tr('memory-field-title')} value={value.title} disabled={busy} maxLength={200}
				onChange={event => set('title', event.currentTarget.value)} />
		</label>
		<label>{tr('memory-field-summary')}
			<Textarea aria-label={tr('memory-field-summary')} rows={2} value={value.summary} disabled={busy}
				onChange={event => set('summary', event.currentTarget.value)} />
		</label>
		<label>{tr('memory-field-tags')}
			<Textarea aria-label={tr('memory-field-tags')} rows={2} value={value.tags.join('\n')} disabled={busy}
				onChange={event => set('tags', lines(event.currentTarget.value))} />
		</label>
		<label>{tr('memory-field-conditions')}
			<Textarea aria-label={tr('memory-field-conditions')} rows={2} value={value.conditions.join('\n')} disabled={busy}
				onChange={event => set('conditions', lines(event.currentTarget.value))} />
		</label>
		<label>{tr('memory-field-success')}
			<Textarea aria-label={tr('memory-field-success')} rows={2} value={value.experience.success} disabled={busy}
				onChange={event => set('experience', { ...value.experience, success: event.currentTarget.value })} />
		</label>
		<label>{tr('memory-field-steps')}
			<Textarea aria-label={tr('memory-field-steps')} rows={2} value={value.experience.steps.join('\n')} disabled={busy}
				onChange={event => set('experience', { ...value.experience, steps: lines(event.currentTarget.value) })} />
		</label>
		<label>{tr('memory-field-failures')}
			<Textarea aria-label={tr('memory-field-failures')} rows={2} value={value.failures.join('\n')} disabled={busy}
				onChange={event => set('failures', lines(event.currentTarget.value))} />
		</label>
		<label>{tr('memory-field-result')}
			<Textarea aria-label={tr('memory-field-result')} rows={2} value={value.result} disabled={busy}
				onChange={event => set('result', event.currentTarget.value)} />
		</label>
		<label>{tr('memory-field-verification')}
			<Textarea aria-label={tr('memory-field-verification')} rows={2} value={value.verification} disabled={busy}
				onChange={event => set('verification', event.currentTarget.value)} />
		</label>
		<label>{tr('memory-field-notes')}
			<Textarea aria-label={tr('memory-field-notes')} rows={2} value={value.notes} disabled={busy}
				onChange={event => set('notes', event.currentTarget.value)} />
		</label>
		<div className="scribe-source-controls">
			<Button size="sm" onClick={onCancel} disabled={busy}>{tr('cancel')}</Button>
			<Button size="sm" variant="primary" disabled={disabled || busy} onClick={() => onSave(value)}>{tr('save')}</Button>
		</div>
	</div>;
}

function SkillDraftEditor({ suggestion, busy, onSave, onTarget, onCancel }: {
	suggestion: MemorySuggestion; busy?: boolean;
	onSave: (content: string) => void;
	onTarget: (target: { mode: 'create' | 'update'; name: string; destination: string }) => void;
	onCancel: () => void;
}) {
	const [content, setContent] = useState(suggestion.skillDraft ?? '');
	const [mode, setMode] = useState<'create' | 'update'>(suggestion.skillTarget?.mode ?? 'create');
	const [name, setName] = useState(suggestion.skillTarget?.name ?? suggestion.title);
	const [destination, setDestination] = useState(suggestion.skillTarget?.destination ?? '');
	return <div className="scribe-memory-form scribe-memory-draft-editor">
		<div className="scribe-memory-draft-target">
			<label>{tr('memory-skill-target-mode')}
				<Select aria-label={tr('memory-skill-target-mode')} value={mode} disabled={busy}
					onValueChange={(value) => { if (value === 'create' || value === 'update') setMode(value); }}>
					<SelectOption value="create">{tr('memory-skill-target-create')}</SelectOption>
					<SelectOption value="update">{tr('memory-skill-target-update')}</SelectOption>
				</Select>
			</label>
			<label>{tr('memory-skill-target-name')}
				<Input aria-label={tr('memory-skill-target-name')} value={name} disabled={busy} maxLength={64}
					onChange={event => setName(event.currentTarget.value)} />
			</label>
			<label>{tr('memory-skill-target-destination')}
				<Input aria-label={tr('memory-skill-target-destination')} value={destination} disabled={busy}
					placeholder={tr('memory-skill-target-local')} onChange={event => setDestination(event.currentTarget.value)} />
			</label>
			<Button size="sm" disabled={busy || !name.trim()} onClick={() => onTarget({ mode, name: name.trim(), destination: destination.trim() })}>
				{tr('memory-skill-target-apply')}
			</Button>
		</div>
		<label>{tr('memory-skill-draft')}
			<Textarea aria-label={tr('memory-skill-draft')} rows={10} value={content} disabled={busy}
				spellCheck={false} onChange={event => setContent(event.currentTarget.value)} />
		</label>
		<div className="scribe-source-controls">
			<Button size="sm" onClick={onCancel} disabled={busy}>{tr('cancel')}</Button>
			<Button size="sm" variant="primary" disabled={busy || !content.trim()} onClick={() => onSave(content)}>{tr('save')}</Button>
		</div>
	</div>;
}

function SuggestionCard({ host, workspacePath, suggestion, readOnly = false, onChanged }: {
	host: MemoryHost; workspacePath: string; suggestion: MemorySuggestion; readOnly?: boolean; onChanged: () => void | Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	const [editing, setEditing] = useState(false);
	const service = host.services.memoryConsolidation;
	const run = async (action: () => Promise<string | undefined>) => {
		if (busy || !service || readOnly) return;
		setBusy(true);
		setError('');
		try {
			const message = await action();
			if (message) setError(message);
			else await onChanged();
		} catch (cause) {
			setError(messageOf(cause, tr('memory-operation-failed')));
		} finally {
			setBusy(false);
		}
	};
	const confirm = () => run(async () => {
		if (!service) return;
		const result = await service.confirmSuggestion(suggestion.id, {
			workspacePath, expectedRevision: suggestion.revision,
			...(suggestion.draftHash ? { expectedDraftHash: suggestion.draftHash } : {}),
		});
		if (!result.ok) return result.message || tr('memory-suggestion-confirm-failed');
		return undefined;
	});
	const ignore = () => run(async () => {
		if (!service) return;
		const result = await service.ignoreSuggestion(suggestion.id, suggestion.revision, workspacePath);
		return result.ok ? undefined : result.message || tr('memory-suggestion-ignore-failed');
	});
	const saveDraft = (memoryDraft: MemoryDraft) => run(async () => {
		if (!service) return;
		const result = await service.editDraft(suggestion.id, { memoryDraft }, suggestion.revision, workspacePath);
		if (!result.ok) return result.message || tr('memory-suggestion-save-failed');
		setEditing(false);
		return undefined;
	});
	const saveSkill = (skillContent: string) => run(async () => {
		if (!service) return;
		const result = await service.editDraft(suggestion.id, { skillContent }, suggestion.revision, workspacePath);
		if (!result.ok) return result.message || tr('memory-suggestion-save-failed');
		setEditing(false);
		return undefined;
	});
	const applyTarget = (target: { mode: 'create' | 'update'; name: string; destination: string }) => run(async () => {
		if (!service) return;
		const result = await service.setSkillTarget(suggestion.id, target, suggestion.revision, workspacePath);
		return result.ok ? undefined : result.message || tr('memory-suggestion-target-failed');
	});
	const diff = draftDiff(suggestion.diff);
	const skill = suggestion.kind === 'skill' || Boolean(suggestion.skillDraft);
	return <article className="scribe-memory-row scribe-memory-suggestion">
		<div className="scribe-source-controls">
			<Badge tone={suggestion.kind === 'skill' ? 'active' : 'neutral'}>{kindLabel(suggestion.kind)}</Badge>
			<Badge>{suggestionStatusLabel(suggestion.status)}</Badge>
			<b><bdi>{suggestion.title}</bdi></b>
			<span className="scribe-source-help">{tr('memory-suggestion-sources', { n: suggestion.independentSources })}</span>
			{suggestion.expiresAt > 0 && <span className="scribe-source-help">{tr('memory-suggestion-expires', { time: formatDateTime(suggestion.expiresAt) })}</span>}
		</div>
		{suggestion.reason && <p className="scribe-source-help">{suggestion.reason}</p>}
		<div className="scribe-source-help">
			{tr('memory-suggestion-origins', { n: suggestion.originEntries.length })} · {
				suggestion.originEntries.map(ref => ref.title || ref.id).join(' / ')
			}
		</div>
		{suggestion.evidence.length > 0 && <div className="scribe-source-help">
			{tr('memory-suggestion-evidence', { n: suggestion.evidence.length })} · {
				suggestion.evidence.slice(0, 4).map(source => source.conversationId + (source.taskId ? '/' + source.taskId : '')).join(' · ')
			}
		</div>}
		{diff.length > 0 && <div className="scribe-memory-diff">
			{diff.map(field => <div key={field.field} className="scribe-memory-diff-field">
				<strong>{memoryFieldLabel(field.field)}</strong>
				{field.values.map(item => <p key={item.entryId} className="scribe-memory-text">
					<small>{suggestion.originEntries.find(ref => ref.id === item.entryId)?.title || item.entryId}</small> {item.value}
				</p>)}
			</div>)}
		</div>}
		{!skill && suggestion.memoryDraft && !editing && <div className="scribe-memory-draft-preview">
			<strong><bdi>{suggestion.memoryDraft.title}</bdi></strong>
			<p className="scribe-memory-text">{suggestion.memoryDraft.summary}</p>
			{suggestion.memoryDraft.experience.success && <p className="scribe-source-help">{suggestion.memoryDraft.experience.success}</p>}
		</div>}
		{skill && suggestion.skillDiff && <pre className="scribe-memory-diff-text">{suggestion.skillDiff}</pre>}
		{skill && suggestion.skillTarget && !editing && <p className="scribe-source-help">
			{tr('memory-skill-current-target', {
				mode: tr(suggestion.skillTarget.mode === 'create' ? 'memory-skill-target-create' : 'memory-skill-target-update'),
				name: suggestion.skillTarget.name,
				destination: suggestion.skillTarget.destination || tr('memory-skill-target-local'),
			})}
		</p>}
		{editing && !skill && suggestion.memoryDraft && <MemoryDraftEditor draft={suggestion.memoryDraft} busy={busy}
			onCancel={() => setEditing(false)} onSave={(draft) => { void saveDraft(draft); }} />}
		{editing && skill && <SkillDraftEditor suggestion={suggestion} busy={busy}
			onCancel={() => setEditing(false)} onSave={(content) => { void saveSkill(content); }} onTarget={(target) => { void applyTarget(target); }} />}
		{error && <p className="scribe-source-help" role="alert">{error}</p>}
		{!readOnly && <div className="scribe-source-controls">
			{suggestion.status === 'pending' && <>
				<Button size="sm" variant="primary" disabled={busy} onClick={() => void confirm()}>{tr('memory-suggestion-confirm')}</Button>
				{(suggestion.memoryDraft || suggestion.skillDraft) && <Button size="sm" disabled={busy}
					onClick={() => setEditing(value => !value)}>{editing ? tr('close') : tr('memory-suggestion-edit')}</Button>}
				<Button size="sm" variant="danger" disabled={busy} onClick={() => void ignore()}>{tr('memory-suggestion-ignore')}</Button>
			</>}
			{skill && suggestion.status === 'pending' && !editing && <Button size="sm" disabled={busy}
				onClick={() => setEditing(true)}>{tr('memory-skill-target-edit')}</Button>}
		</div>}
	</article>;
}

export function MemorySuggestionsPanel({ host, workspacePath, workspacePaths, readOnly = false, revision, onChanged }: {
	host: MemoryHost; workspacePath: string; workspacePaths?: readonly string[]; readOnly?: boolean;
	revision: number; onChanged: () => void | Promise<void>;
}) {
	const service = host.services.memoryConsolidation;
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState('');
	const [suggestions, setSuggestions] = useState<MemorySuggestion[]>([]);
	const [merges, setMerges] = useState<MemoryMergeRecord[]>([]);
	const [targets, setTargets] = useState<MemorySkillTargetSummary[]>([]);
	const [busy, setBusy] = useState(false);
	const [local, setLocal] = useState(0);
	const scopePaths = workspacePaths?.length ? [...workspacePaths] : [workspacePath];
	const scopeKey = scopePaths.join('\0');
	useEffect(() => {
		let live = true;
		// 每次切换工作区或读取失败都先清空旧列表，避免残留上一上下文的操作按钮。
		setSuggestions([]);
		setMerges([]);
		setTargets([]);
		setError('');
		if (!service) { setLoading(false); return; }
		setLoading(true);
		const uniqueSuggestions = new Map<string, MemorySuggestion>();
		const uniqueMerges = new Map<string, MemoryMergeRecord>();
		void Promise.all([
			Promise.all(scopePaths.map(path => service.listSuggestions({ workspacePath: path, statuses: ['pending'] }))),
			Promise.all(scopePaths.map(path => service.listMerges({ workspacePath: path }))),
			readOnly ? Promise.resolve([]) : service.skillTargets().catch(() => []),
		]).then(([listed, records, skillTargets]) => {
			if (!live) return;
			for (const result of listed) for (const item of result.suggestions) uniqueSuggestions.set(item.id, item);
			for (const result of records) for (const item of result) uniqueMerges.set(item.id, item);
			setSuggestions([...uniqueSuggestions.values()].sort((a, b) => b.updatedAt - a.updatedAt));
			setMerges([...uniqueMerges.values()].sort((a, b) => b.createdAt - a.createdAt));
			setTargets(skillTargets);
		}).catch((cause) => {
			if (!live) return;
			setSuggestions([]);
			setMerges([]);
			setTargets([]);
			setError(messageOf(cause, tr('memory-operation-failed')));
		}).finally(() => { if (live) setLoading(false); });
		return () => { live = false; };
	}, [service, scopeKey, revision, local, readOnly]);
	const refresh = async () => {
		setLocal(value => value + 1);
		await onChanged();
	};
	const run = async (action: () => Promise<string | undefined>) => {
		if (busy || readOnly) return;
		setBusy(true);
		setError('');
		try {
			const message = await action();
			if (message) setError(message); else await refresh();
		} catch (cause) {
			setError(messageOf(cause, tr('memory-operation-failed')));
		} finally { setBusy(false); }
	};
	const runNow = () => run(async () => {
		if (!service) return;
		await service.run({ workspacePath });
		return undefined;
	});
	const reconcile = () => run(async () => {
		if (!service) return;
		await service.reconcile({ workspacePath });
		return undefined;
	});
	const undoMerge = (id: string) => run(async () => {
		if (!service) return;
		const result = await service.undoMerge(id, { workspacePath });
		return result.ok ? undefined : result.message || tr('memory-merge-undo-failed');
	});
	const pendingMerges = useMemo(() => merges.filter(item => item.status === 'applied'), [merges]);
	return <div className="scribe-memory-suggestions">
		<div className="scribe-source-controls">
			{!readOnly && <>
				<Button size="sm" disabled={busy || !service} onClick={() => void runNow()}>{tr('memory-consolidation-run')}</Button>
				<Button size="sm" disabled={busy || !service} onClick={() => void reconcile()}>{tr('memory-consolidation-reconcile')}</Button>
			</>}
			<span className="scribe-source-help">{tr('memory-suggestion-count', { n: suggestions.length })}</span>
			{readOnly && <span className="scribe-source-help">{tr('memory-cross-readonly-note')}</span>}
		</div>
		{error && <p className="scribe-source-help" role="alert">{error}</p>}
		{loading ? <p role="status"><Spinner /> {tr('memory-loading')}</p> : <>
			{!suggestions.length && <EmptyState>{tr('memory-suggestion-none')}</EmptyState>}
			{suggestions.map(suggestion => <SuggestionCard key={`${suggestion.id}:${suggestion.revision}`} host={host}
				workspacePath={workspacePath} suggestion={suggestion} readOnly={readOnly} onChanged={refresh} />)}
			{targets.length > 0 && <section className="scribe-memory-skill-targets">
				<h4>{tr('memory-skill-targets-title')}</h4>
				<ul className="scribe-knowledge-detail-list">
					{targets.map(target => <li key={target.name} className="scribe-source-help">
						<b><bdi>{target.name}</bdi></b> · {target.version}{target.editable ? '' : ' · ' + tr('memory-skill-target-readonly')}
						{target.description ? ' · ' + target.description : ''}
					</li>)}
				</ul>
			</section>}
			{pendingMerges.length > 0 && <section className="scribe-memory-merges">
				<h4>{tr('memory-merges-title')}</h4>
				{pendingMerges.map(merge => <article key={merge.id} className="scribe-memory-row">
					<div className="scribe-source-controls">
						<b><bdi>{merge.title}</bdi></b>
						<Badge>{tr('memory-merge-entries', { n: merge.mergedEntryIds.length })}</Badge>
						<span className="scribe-source-help">{formatDateTime(merge.createdAt)}</span>
						{!readOnly && <Button size="sm" disabled={busy} onClick={() => void undoMerge(merge.id)}>{tr('memory-merge-undo')}</Button>}
					</div>
				</article>)}
			</section>}
		</>}
	</div>;
}

export function MemoryChangesPanel({ host, workspacePath, workspacePaths, revision }: {
	host: MemoryHost; workspacePath: string; workspacePaths?: readonly string[]; revision: number;
}) {
	const service = host.services.memoryConsolidation;
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState('');
	const [changes, setChanges] = useState<MemoryChangeEvent[]>([]);
	const [revisionValue, setRevisionValue] = useState(0);
	const scopePaths = workspacePaths?.length ? [...workspacePaths] : [workspacePath];
	const scopeKey = scopePaths.join('\0');
	useEffect(() => {
		let live = true;
		setChanges([]);
		setRevisionValue(0);
		setError('');
		if (!service) { setLoading(false); return; }
		setLoading(true);
		void Promise.all(scopePaths.map(path => service.changes({ workspacePath: path, limit: 100 }))).then((results) => {
			if (!live) return;
			const unique = new Map<string, MemoryChangeEvent>();
			for (const result of results) for (const change of result.changes) unique.set(change.id, change);
			setChanges([...unique.values()].sort((a, b) => a.revision - b.revision));
			setRevisionValue(Math.max(0, ...results.map(result => result.revision)));
		}).catch((cause) => {
			if (!live) return;
			setChanges([]);
			setRevisionValue(0);
			setError(messageOf(cause, tr('memory-operation-failed')));
		}).finally(() => { if (live) setLoading(false); });
		return () => { live = false; };
	}, [service, scopeKey, revision]);
	return <div className="scribe-memory-changes">
		{error && <p className="scribe-source-help" role="alert">{error}</p>}
		{loading ? <p role="status"><Spinner /> {tr('memory-loading')}</p> : <>
			<p className="scribe-source-help">{tr('memory-changes-revision', { n: revisionValue })}</p>
			{!changes.length && <EmptyState>{tr('memory-changes-none')}</EmptyState>}
			{changes.slice().reverse().map(change => <article key={change.id} className="scribe-memory-row">
				<div className="scribe-source-controls">
					<Badge>{changeLabel(change.type)}</Badge>
					<span className="scribe-source-help">{formatDateTime(change.at)}</span>
					{change.status && <Badge>{memoryChangeStatusLabel(change.status)}</Badge>}
					{change.suggestionId && <span className="scribe-source-help">{change.suggestionId}</span>}
					{change.entryIds && <span className="scribe-source-help">{change.entryIds.join(' / ')}</span>}
				</div>
				{change.reason && <p className="scribe-source-help">{change.reason}</p>}
			</article>)}
		</>}
	</div>;
}