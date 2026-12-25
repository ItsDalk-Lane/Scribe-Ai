import { recordIsCurrent } from '../../../orchestration/novel/records';
import { Button } from '../../../ui/Button';
import { DisclosureSummary } from '../../../ui/Disclosure';
import { Icon } from '../../../ui/Icon';
import { text } from './copy';
import { a } from '../assistantCopy';
import type { ActiveReview } from './state';

export function Trace({ card, book, onOpen }: ActiveReview) {
	const reported = card.usage?.reportedUsage;
	const usage = reported ?? card.usage?.estimatedUsage;
	const sent = !!card.dispatched || !!card.firstToken || card.status === 'complete';
	const tokens = [
		[text('input'), usage?.prompt ?? reported?.input ?? (!reported ? card.inputTokens : undefined)],
		[text('output'), usage?.output],
	].filter(([, value]) => value !== undefined).map(row => row.join(' '));
	return <details className="scribe-novel-trace">
		<DisclosureSummary><Icon name="book-open"/>{text('sourceList', { n: card.sources.length })}</DisclosureSummary>
		<div className="scribe-novel-receipt">
			<div>{text(sent ? 'sent' : 'unverified')}</div>
			<div>{text('model')} · {card.model}</div>
			<div>{text('receiver')} · {card.receiver}</div>
			{card.viewpoints?.length ? <div>{a('pov')} · {card.viewpoints.join('、')}</div> : null}
			{card.coverage && <div>{a('whole')} {card.coverage.full} / {card.coverage.chapters}
				{' · '}{a('partial')} {card.coverage.excerpts} · {a('grounded')} {card.coverage.records}</div>}
			<div>{text(reported ? 'usage' : 'estimate')} · {tokens.join(' / ') || usage?.total || '—'} tokens</div>
			{card.usage?.cost !== undefined && <div>{text('cost')} · {card.usage.cost}</div>}
			{card.firstToken && <div>{text('firstToken')} · {Math.max(0, (card.firstToken - card.started) / 1000).toFixed(1)} s</div>}
			{card.ended && <div>{text('elapsed')} · {Math.max(0, (card.ended - card.started) / 1000).toFixed(1)} s</div>}
		</div>
		{!!card.history?.length && <details>
			<DisclosureSummary>
				{text(sent ? 'sentHistory' : 'plannedHistory')} · {card.history.length}
			</DisclosureSummary>
			{card.history.map((turn, index) => <div key={index}>
				<small>{text(turn.role)}</small>
				<div className="scribe-novel-passage">{turn.text}</div>
			</div>)}
		</details>}
		{card.sources.map((source, index) => {
			const note = source.noteId && book.notes.find(item => item.id === source.noteId);
			return <details key={index}>
				<DisclosureSummary>{text(source.source)} · {source.label}</DisclosureSummary>
				{note && <Button variant="ghost" size="sm" onClick={() => onOpen(note.id)}>
					{note.path}<Icon name="arrow-up-right"/>
				</Button>}
				{source.noteId && !note && <small>{text('missing')}</small>}
				{note && note.kind === 'memory' && !recordIsCurrent(book, note) && <small>{text('outdated')}</small>}
				{source.version && <small title={source.version}>{source.version.slice(0, 12)}</small>}
				<div className="scribe-novel-passage">{source.text}</div>
				{note && note.version !== source.version && <>
					<small>{text('version')} · {text('current')}</small>
					<div className="scribe-novel-passage">{note.fields[source.field] ?? '—'}</div>
				</>}
			</details>;
		})}
		{card.omitted.length > 0 && <details>
			<DisclosureSummary>{text('omitted')} · {card.omitted.length}</DisclosureSummary>
			{card.omitted.map((item, i) => <div key={i}>{item}</div>)}
		</details>}
	</details>;
}
