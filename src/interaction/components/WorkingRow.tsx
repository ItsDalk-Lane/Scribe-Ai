import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RunState } from '../../types';
import { formatWorkingElapsed } from '../formatWorkingElapsed';
import { uiText } from '../uiText';
import { workingIntent } from '../workingIntent';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import ShimmerText from './ShimmerText';

export default memo(function WorkingRow({ state, modelIntent, override }: { state: RunState; modelIntent?: string; override?: string }) {
	const text = uiText();
	const element = useRef<HTMLDivElement>(null);
	const [mountedAt] = useState(Date.now);
	const start = state.createdAt ?? mountedAt;
	const [now, setNow] = useState(Date.now);
	const waiting = state.waitingForMailbox === true;
	const elapsed = (state.mailboxWaitStartedAt ?? now) - start - (state.mailboxWaitMs ?? 0);
	const messages = state.messages;
	const pendingId = state.pendingCalls[0]?.id;
	const toolIntent = useMemo(() => pendingId ? workingIntent(messages, pendingId) : undefined, [messages, pendingId]);
	const label = waiting ? text.chatMailboxWaiting
		: override ?? (pendingId ? toolIntent ?? text.chatResponding : modelIntent ?? text.chatWorkingThinking);

	useLayoutEffect(() => {
		const win = element.current?.ownerDocument.defaultView;
		if (!win || waiting) return;
		setNow(Date.now());
		const timer = win.setInterval(() => setNow(Date.now()), 100);
		return () => win.clearInterval(timer);
	}, [waiting]);

	return <div ref={element} className="scribe-timeline-activity" role="status">
		{waiting ? <Icon name="mail" /> : <Spinner><Icon name="loader-circle" /></Spinner>}
		<span className="scribe-working-elapsed" aria-hidden="true">{formatWorkingElapsed(Math.max(0, elapsed), text)}</span>
		<span className="scribe-working-separator" aria-hidden="true">·</span>
		{waiting ? <span aria-hidden="true">{label}</span> : <ShimmerText text={label} />}
		<span className="scribe-working-announcement">{label}</span>
	</div>;
});
