import { useLayoutEffect, useRef, useState } from 'react';
import type { QuestionResponse, UserQuestion } from '../tools/askUserQuestion';
import type { RunObserver } from '../types';

interface PendingQuestion {
	id: number;
	createdAt: number;
	questions: readonly UserQuestion[];
	respond: (response: QuestionResponse) => void;
	cancel: () => void;
}

export function useQuestionRequest(open: boolean) {
	const [pending, setPending] = useState<PendingQuestion>();
	const current = useRef<PendingQuestion>(undefined);
	const nextId = useRef(0);
	const available = useRef(false);
	useLayoutEffect(() => {
		available.current = open;
		return () => {
			available.current = false;
			const request = current.current;
			// The chat's close handler cancels the run before the pending request settles.
			queueMicrotask(() => { if (!available.current) request?.cancel(); });
		};
	}, [open]);
	const observer: NonNullable<RunObserver['askUser']> = {
		available: () => available.current,
		request: (questions, signal) => new Promise((resolve, reject) => {
			const cancellation = () => signal.reason instanceof Error ? signal.reason : new Error('提问已取消。');
			if (signal.aborted) { reject(cancellation()); return; }
			if (!available.current || current.current) { reject(new Error('当前输入区无法显示新提问。')); return; }
			const settle = (response?: QuestionResponse) => {
				if (current.current !== request) return;
				current.current = undefined;
				signal.removeEventListener('abort', request.cancel);
				if (available.current) setPending(undefined);
				if (response && !signal.aborted) resolve(response);
				else reject(cancellation());
			};
			const request: PendingQuestion = {
				id: ++nextId.current,
				createdAt: Date.now(),
				questions,
				respond: settle,
				cancel: () => settle(),
			};
			current.current = request;
			signal.addEventListener('abort', request.cancel, { once: true });
			setPending(request);
		}),
	};
	useLayoutEffect(() => { if (!open) setPending(undefined); }, [open]);
	return { pending: open ? pending : undefined, current, observer };
}
