import { updateDisclosure } from '../../ui/Disclosure';
import { tr } from '../locales/translate';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { formatWorkingElapsed } from '../formatWorkingElapsed';
import { uiText } from '../uiText';
import { goalText } from '../useChatGoal';
import type { useChatGoal } from '../useChatGoal';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ListItem } from '../../ui/ListItem';
import { setTooltip } from '../../ui/host/tooltip';

function GoalClock({ elapsedMs, workStartedAt }: { elapsedMs: number; workStartedAt?: number }) {
	const element = useRef<HTMLTimeElement>(null);
	const nameId = useId();
	const [now, setNow] = useState(() => performance.now());
	useEffect(() => {
		const win = element.current?.ownerDocument.defaultView;
		if (!win || workStartedAt === undefined) return;
		const tick = () => setNow(performance.now());
		tick();
		const timer = win.setInterval(tick, 1000);
		return () => win.clearInterval(timer);
	}, [workStartedAt]);
	const elapsed = elapsedMs + (workStartedAt === undefined ? 0 : Math.max(0, now - workStartedAt));
	const duration = formatWorkingElapsed(elapsed, uiText());
	const label = tr('ai-work-time');
	useLayoutEffect(() => {
		if (element.current) setTooltip(element.current, label);
	}, [label, duration]);
	return <time ref={element} className="scribe-goal-status-time" dateTime={`PT${Math.floor(elapsed / 1000)}S`}
		aria-label={`${label} · ${duration}`} aria-labelledby={nameId} aria-description={label}>
		{duration}<span id={nameId} hidden children={`${label} · ${duration}`}/>
	</time>;
}

export default function ChatGoalStatus({ goal, hide = false, readOnly }: { goal: ReturnType<typeof useChatGoal>; hide?: boolean; readOnly?: boolean }) {
	const text = goalText();
	const detailsId = useId();
	const value = goal.value;
	const checks = value?.progress?.checks ?? [];
	const pending = value?.progress?.remaining ?? value?.criteria ?? [];
	function control(action: 'pause' | 'resume' | 'edit' | 'clear') {
		void goal.command(action).catch((cause: unknown) => goal.setError(cause instanceof Error ? cause.message : text.saveFailed));
	}
	return <>
		{goal.error && <div role="alert" className="scribe-chat-error">{goal.error}</div>}
		{value && !hide && <section className="scribe-goal-status" data-status={value.status} aria-label={text.title}>
			<div className="scribe-goal-status-row">
				<Button variant="ghost" className="scribe-goal-status-toggle" aria-expanded={goal.opened} aria-controls={detailsId}
					onClick={event => updateDisclosure(event.currentTarget, () => goal.setOpened(!goal.opened))}>
					<span className="scribe-goal-status-icon"><Icon name="target" /></span>
					<strong>{text[value.status]}</strong>
					<span className="scribe-goal-status-objective" ref={node => { if (node) setTooltip(node, value.objective); }}>{value.objective}</span>
					<span className="scribe-goal-status-chevron"><Icon name="chevron-down" /></span>
				</Button>
				<GoalClock elapsedMs={goal.elapsedMs} workStartedAt={goal.workStartedAt} />
				{!readOnly && <div className="scribe-goal-status-actions">
					<IconButton size="sm" variant="ghost" icon="square-pen" aria-label={text.edit} title={text.edit}
						onClick={() => control('edit')} />
					<IconButton size="sm" variant="ghost" icon="trash-2" aria-label={text.clear} title={text.clear}
						onClick={() => control('clear')} />
					{value.status === 'active' && <IconButton size="sm" variant="ghost" icon="circle-pause" aria-label={text.pause} title={text.pause}
						onClick={() => control('pause')} />}
					{value.status === 'paused' && <IconButton size="sm" variant="ghost" icon="circle-play" aria-label={text.resume} title={text.resume}
						onClick={() => control('resume')} />}
				</div>}
			</div>
			<div id={detailsId} hidden={!goal.opened} className="scribe-goal-status-details">
				<p>{value.objective}</p>
				<p>{text.current} {value.usedRounds} · {text.total} {value.totalRounds}</p>
				{value.status === 'paused' && value.reason && <p>{text.reasons[value.reason]}</p>}
				{value.progress?.blocked && value.status !== 'complete' && <p>{value.progress.blocked}</p>}
				{value.status === 'active' && !goal.error && <p>{goal.working ? text.working : text.waiting}</p>}
				{checks.length > 0 && <><strong>{text.checked}</strong><ul>{checks.map(({ criterion, evidence, notePaths }) =>
					<ListItem key={criterion}>{criterion} · {evidence}{notePaths?.length ? ` (${notePaths.join('、')})` : ''}</ListItem>)}</ul></>}
				{pending.length > 0 && value.status !== 'complete' && <><strong>{text.remaining}</strong><ul>
					{pending.map((item, index) => <ListItem key={`${item}:${index}`}>{item}</ListItem>)}
				</ul></>}
				{value.evidence && !checks.length && <p><strong>{text.proof}</strong> · {value.evidence}</p>}
			</div>
		</section>}
	</>;
}
