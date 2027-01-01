import { DisclosureSummary } from '../../ui/Disclosure';
import { tr } from '../locales/translate';
import type { App } from 'obsidian';
import { useState } from 'react';
import { Button } from '../../ui/Button';
import { ListItem } from '../../ui/ListItem';
import { Textarea } from '../../ui/Textarea';
import type { ChatPlan } from '../../orchestration/chatPlan';
import ChatMarkdown from './ChatMarkdown';

export default function ChatPlanCard({ app, plan, disabled, onRevise, onSave, onExecute }: {
	app: App; plan: ChatPlan; disabled: boolean; onRevise: () => void;
	onSave: (markdown: string, revision: string) => Promise<void>;
	onExecute: (mode: 'continue' | 'fresh') => void;
}) {
	const heading = tr('review-proposed-plan');
	const [draft, setDraft] = useState<{ markdown: string; revision: string }>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState('');
	async function save() {
		if (!draft || saving || disabled) return;
		setSaving(true);
		setError('');
		try {
			await onSave(draft.markdown, draft.revision);
			setDraft(undefined);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally { setSaving(false); }
	}
	return <section className="scribe-task-card" aria-label={heading}>
		<details open={draft ? true : undefined}>
			<DisclosureSummary>{heading}</DisclosureSummary>
			<div className="scribe-task-card-plan">
				{draft ? <Textarea aria-label={tr('edit-plan-text')} rows={12}
					value={draft.markdown} disabled={saving} onChange={(event) => setDraft({ ...draft, markdown: event.target.value })} />
					: <ChatMarkdown app={app} content={plan.markdown} />}
				{plan.request.refs.length > 0 && <>
					<strong>{tr('attached-material')}</strong>
					<ul>{plan.request.refs.map(({ path }, index) => <ListItem key={`${path}:${index}`}>{path}</ListItem>)}</ul>
				</>}
			</div>
		</details>
		{error && <p role="alert">{error}</p>}
		<div className="scribe-modal-actions">
			{draft ? <>
				<Button size="sm" disabled={saving} onClick={() => { setDraft(undefined); setError(''); }}>{tr('cancel')}</Button>
				<Button size="sm" disabled={disabled || saving} variant="primary" onClick={() => void save()}>{tr('save-changes')}</Button>
			</> : <>
				<Button size="sm" disabled={disabled} onClick={() => setDraft({ markdown: plan.markdown, revision: plan.revision })}>{tr('edit-plan')}</Button>
			<Button size="sm" disabled={disabled} onClick={onRevise}>{tr('revise')}</Button>
			<Button size="sm" disabled={disabled} onClick={() => onExecute('fresh')}>{tr('execute-in-a-fresh-context')}</Button>
				<Button size="sm" disabled={disabled} variant="primary" onClick={() => onExecute('continue')}>{tr('execute-plan')}</Button>
			</>}
		</div>
	</section>;
}
