import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RunState } from '../../types';
import { formatWorkingElapsed } from '../formatWorkingElapsed';
import { normalizeModelIntent } from '../../runtime/responseIntent';
import { uiLanguage } from '../uiLanguage';
import { uiText } from '../uiText';
import { workingIntent } from '../workingIntent';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import ShimmerText from './ShimmerText';

/** 3×3 外环顺时针巡航（0–7）与中心核心呼吸的坐标定义。 */
const workingMatrixDots: ReadonlyArray<{ cx: number; cy: number; step?: number; core?: true }> = [
	{ cx: 4.5, cy: 4.5, step: 0 },
	{ cx: 12, cy: 4.5, step: 1 },
	{ cx: 19.5, cy: 4.5, step: 2 },
	{ cx: 4.5, cy: 12, step: 7 },
	{ cx: 12, cy: 12, core: true },
	{ cx: 19.5, cy: 12, step: 3 },
	{ cx: 4.5, cy: 19.5, step: 6 },
	{ cx: 12, cy: 19.5, step: 5 },
	{ cx: 19.5, cy: 19.5, step: 4 },
];

function WorkingPulseMatrix() {
	return <svg className="scribe-working-pulse" viewBox="0 0 24 24" fill="none" aria-hidden="true">
		{workingMatrixDots.map((dot, index) => <circle key={index} className="scribe-working-pulse-dot"
			cx={dot.cx} cy={dot.cy} r="2.2" data-step={dot.step} data-core={dot.core ? '' : undefined} />)}
	</svg>;
}

export default memo(function WorkingRow({ state, modelIntent, override }: { state: RunState; modelIntent?: string; override?: string }) {
	const text = uiText();
	const language = uiLanguage();
	const element = useRef<HTMLDivElement>(null);
	const [mountedAt] = useState(Date.now);
	const start = state.createdAt ?? mountedAt;
	const [now, setNow] = useState(Date.now);
	const waiting = state.waitingForMailbox === true;
	const elapsed = (state.mailboxWaitStartedAt ?? now) - start - (state.mailboxWaitMs ?? 0);
	const messages = state.messages;
	const pendingId = state.pendingCalls[0]?.id;
	const toolIntent = useMemo(() => pendingId ? workingIntent(messages, pendingId, language) : undefined, [messages, pendingId, language]);
	const validModelIntent = modelIntent ? normalizeModelIntent(modelIntent, language) : undefined;
	const label = waiting ? text.chatMailboxWaiting
		: override ?? (pendingId ? toolIntent ?? text.chatResponding : validModelIntent ?? text.chatWorkingThinking);

	useLayoutEffect(() => {
		const win = element.current?.ownerDocument.defaultView;
		if (!win || waiting) return;
		setNow(Date.now());
		const timer = win.setInterval(() => setNow(Date.now()), 100);
		return () => win.clearInterval(timer);
	}, [waiting]);

	return <div ref={element} className="scribe-timeline-activity" role="status">
		{waiting ? <Icon name="mail" /> : <Spinner><WorkingPulseMatrix /></Spinner>}
		<span className="scribe-working-elapsed" aria-hidden="true">{formatWorkingElapsed(Math.max(0, elapsed), text)}</span>
		<span className="scribe-working-separator" aria-hidden="true">·</span>
		{waiting ? <span aria-hidden="true">{label}</span> : <ShimmerText text={label} />}
		<span className="scribe-working-announcement">{label}</span>
	</div>;
});
