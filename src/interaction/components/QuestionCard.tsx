import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { QuestionDraft, QuestionResponse, UserQuestion } from '../../tools/askUserQuestion';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Textarea } from '../../ui/Textarea';
import { isImeComposing } from '../composerKeyboard';
import { tr } from '../skills/dialog';

export function QuestionCard({
	questions, respond, selected = true, hidden = false,
}: {
	questions: readonly UserQuestion[];
	respond: (response: QuestionResponse) => void;
	selected?: boolean;
	hidden?: boolean;
}) {
	const [page, setPage] = useState(0);
	const [drafts, setDrafts] = useState<(QuestionDraft | undefined)[]>([]);
	const card = useRef<HTMLElement>(null);
	const choices = useRef<HTMLDivElement>(null);
	const body = useRef<HTMLDivElement>(null);
	const composing = useRef(false);
	const submitted = useRef(false);
	const focusPage = useRef(false);
	const titleId = useId();
	const hintId = useId();
	const question = questions[page]!;
	const answer = drafts[page];
	const previous = tr('上一题', 'Previous question');
	const next = tr('下一题', 'Next question');
	const custom = tr('输入你的回答...', 'Enter your answer...');
	const first = page === 0;
	const last = page === questions.length - 1;

	useLayoutEffect(() => {
		const element = card.current;
		const active = element?.ownerDocument.activeElement;
		if (!hidden && selected && element && (!active || active === element.ownerDocument.body
			|| (element.parentElement?.contains(active) && !element.contains(active)))) {
			element.focus({ preventScroll: true });
		}
	}, [selected, hidden]);
	useLayoutEffect(() => {
		if (body.current) body.current.scrollTop = 0;
		if (focusPage.current) {
			focusPage.current = false;
			card.current?.focus({ preventScroll: true });
		}
	}, [page]);

	function setAnswer(draft: QuestionDraft) {
		setDrafts((current) => {
			const next = current.slice();
			next[page] = draft;
			return next;
		});
	}

	function finish(response: QuestionResponse) {
		if (submitted.current || composing.current) return;
		submitted.current = true;
		respond(response);
	}

	function choose(index: number) {
		if (composing.current) return;
		const answers = drafts.slice();
		answers[page] = { optionIndex: index };
		if (last) {
			finish({ status: 'answered', answers });
			return;
		}
		setDrafts(answers);
		move(page + 1);
	}

	function move(destination: number) {
		if (composing.current) return;
		focusPage.current = true;
		setPage(destination);
	}

	function onKeyDown(event: KeyboardEvent<HTMLElement>) {
		const key = event.key;
		if (composing.current || isImeComposing(event.nativeEvent)) {
			if (['Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)
				&& event.target instanceof Element && event.target.closest('button')) event.preventDefault();
			return;
		}
		if ((key !== 'ArrowUp' && key !== 'ArrowDown') || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const fields = Array.from(choices.current?.querySelectorAll<HTMLElement>('button, textarea') ?? []);
		const index = fields.findIndex((field) => field === event.target);
		if (index < 0 && event.target !== card.current) return;
		const field = fields[index];
		if (field?.tagName === 'TEXTAREA') {
			const input = field as HTMLTextAreaElement;
			if (key === 'ArrowDown' || input.selectionStart !== 0 || input.selectionEnd !== 0) return;
		}
		const step = key === 'ArrowUp' ? -1 : 1;
		const target = fields[index < 0 ? (step > 0 ? 0 : fields.length - 1) : index + step];
		if (target) {
			event.preventDefault();
			target.focus();
		}
	}

	return <section className="scribe-task-input scribe-question-card" ref={card} tabIndex={-1} hidden={hidden} inert={hidden || undefined}
		aria-labelledby={titleId} aria-describedby={hintId} onKeyDownCapture={onKeyDown}
		onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}>
		<div className="scribe-question-body" ref={body}>
			<div className="scribe-question-header">
				<h2 id={titleId}><Badge className="scribe-question-label">{question.header}</Badge> {question.question}</h2>
				<div className="scribe-question-pages">
					<IconButton icon="chevron-left" variant="ghost" size="sm" aria-label={previous} disabled={first} onClick={() => move(page - 1)} />
					<span aria-live="polite">{page + 1} / {questions.length}</span>
					<IconButton icon="chevron-right" variant="ghost" size="sm" aria-label={next} disabled={last} onClick={() => move(page + 1)} />
				</div>
			</div>
			<div className="scribe-question-choices" ref={choices} role="group" aria-labelledby={titleId}>
				{question.options.map(({ label, description }, index) => <Button key={index} variant="ghost"
					className="scribe-question-choice" aria-pressed={Boolean(answer && 'optionIndex' in answer && answer.optionIndex === index)}
					onClick={() => choose(index)}>
					<span aria-hidden="true" className="scribe-question-number">{index + 1}.</span>
					<span><strong>{label}</strong> <span className="scribe-question-description">{description}</span></span>
				</Button>)}
				<label className="scribe-question-choice scribe-question-custom">
					<span aria-hidden="true" className="scribe-question-number">{question.options.length + 1}.</span>
					<Textarea key={page} rows={1} placeholder={custom} aria-label={custom} value={answer && 'text' in answer ? answer.text : ''}
						onChange={(event) => setAnswer({ text: event.currentTarget.value })} />
				</label>
			</div>
		</div>
		<footer className="scribe-question-footer">
			<span id={hintId}><Icon name="info" size="sm" />{tr('使用 Tab / 上下键选择，回车或空格选中', 'Use Tab or ↑/↓ to move, Enter or Space to select')}</span>
			<div>
				<Button size="sm" onClick={() => finish({ status: 'ignored' })}>{tr('忽略', 'Ignore')}</Button>
				<Button size="sm" variant="primary" className="scribe-question-continue"
					onClick={() => last ? finish({ status: 'answered', answers: drafts }) : move(page + 1)}>{tr('继续', 'Continue')}</Button>
			</div>
		</footer>
	</section>;
}
