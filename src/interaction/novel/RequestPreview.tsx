import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { DisclosureSummary } from '../../ui/Disclosure';
import type { NovelBook } from '../../orchestration/novel/model';
import type { NovelPlan } from '../../orchestration/novel/ai';
import { stepName, toolName } from './text';
import { nameOf } from './requests';
import { a } from './assistantCopy';

export function RequestPreview({plan, book, exclude}: {plan: NovelPlan; book: NovelBook; exclude: (ids: string[]) => void}) {
	const {request, receiver, targets, coverage} = plan;
	const adding = [...new Set(targets.filter(target => target.create).map(t => t.noteId))];
	return <div className="scribe-novel-context">
		<div className="scribe-novel-flex"><Icon name="scan-text"/><strong>{a('context')}</strong></div>
		<p>{book.title} · {stepName(request.step)} · {request.newFact ? a('fact') : toolName(request.tool ?? request.mode)}</p>
		{request.newFact && <small>{a('factHelp')}</small>}
		<small>{a('creative')} · {a(request.creative ?? 'balanced')}
			{targets.length > 0 && <> · {a('count')} {request.count ?? 1}</>}</small>
		{plan.viewpoints?.length ? <p>{a('pov')} · {plan.viewpoints.join('、')}</p> : null}
		{request.category && <p>{a('subtype')} · {request.category}</p>}
		{coverage && <div className="scribe-novel-omitted">
			<strong>{a('bookReview')} · {a('whole')} {coverage.full} / {coverage.chapters}</strong>
			<small>{a('partial')} {coverage.excerpts} · {a('grounded')} {coverage.records}</small>
			<small>{a('allowFuture')}</small>
		</div>}
		{request.hint && <blockquote>{request.hint}</blockquote>}
		<div className="scribe-novel-destination">
			<small>{a('receiver')}</small><strong>{receiver.model}</strong><small>{new URL(receiver.baseUrl).origin}</small>
			<small>{a('budget')} · {plan.inputTokens} / {plan.maxTokens} tokens</small>
		</div>
		{targets.length > 0 && <details open>
			<DisclosureSummary>{a('target')} · {targets.length}</DisclosureSummary>
			{targets.map((row, i) => {
				const note = book.notes.find(n => n.id === row.noteId);
				const action = row.create ? a('create') + ' ' + (adding.indexOf(row.noteId) + 1) : a(row.op);
				return <div className="scribe-novel-context-target" key={i}>
					<span>{note ? nameOf(note) + ' · ' : ''}{row.label}</span><small>{action}</small>
				</div>;
			})}
		</details>}
		{plan.history && plan.history.length > 0 && <details>
			<DisclosureSummary>{a('history')} · {plan.history.length}</DisclosureSummary>
			{plan.history.map((item, i) => <p key={i}><strong>{a(item.role === 'user' ? 'request' : 'answer')}</strong><br/>{item.text}</p>)}
		</details>}
		<div className="scribe-novel-between"><strong>{a('material')} · {plan.sources.length}</strong>
			{!!request.exclude?.length && <Button size="sm" variant="ghost" onClick={() => exclude([])}>{a('resetSources')}</Button>}
		</div>
		{plan.sources.map(s => {
			const path = book.notes.find(n => n.id === s.noteId)?.path;
			return <div key={s.id} className="scribe-novel-source">
				<details><DisclosureSummary>{a(s.source === 'target' ? 'targetField' : s.source)} · {s.label}</DisclosureSummary>
					{path && <small>{path} · {s.version.slice(0, 8)}</small>}
					<p>{s.text}</p>
				</details>
				{s.source !== 'target' && <IconButton icon="x" size="sm" variant="ghost" aria-label={a('remove') + ' · ' + s.label}
					onClick={() => exclude([...request.exclude ?? [], s.id])}/>}
			</div>;
		})}
		{plan.omitted.length > 0 && <div className="scribe-novel-omitted">
			<strong>{a('omit')} · {plan.omitted.length}</strong>
			{plan.omitted.map((text, i) => <small key={i}>{text}</small>)}
		</div>}
	</div>;
}
