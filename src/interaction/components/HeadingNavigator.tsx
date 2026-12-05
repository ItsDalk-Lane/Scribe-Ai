import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { Button } from '../../ui/Button';
import { uiText } from '../uiText';
import JumpNavigator from './JumpNavigator';

const replySelector = ':scope > .scribe-assistant-turn > .scribe-answer-markdown';
// 嵌入笔记里的标题不是本轮答复写出的章节。
const embedded = (heading: HTMLHeadingElement) => Boolean(heading.closest('.internal-embed'));

interface Heading { text: string; level: number }

/** 标题嵌在回复内部：沿定位祖先把偏移累加到对话栏，与轮次行自身的 offsetTop 同一基准。 */
export function topWithin(target: HTMLElement, column: HTMLElement) {
	let top = 0;
	for (let node: HTMLElement | null = target; node && node !== column; node = node.offsetParent as HTMLElement | null) top += node.offsetTop;
	return top;
}

export default function HeadingNavigator({ content, scroll, current, onJump }: {
	content: RefObject<HTMLDivElement | null>; scroll: RefObject<HTMLDivElement | null>; current: string;
	onJump: (id: string, target: HTMLElement | undefined) => void;
}) {
	const text = uiText();
	const elements = useRef<HTMLHeadingElement[]>([]);
	const [headings, setHeadings] = useState<Heading[]>([]);
	const [active, setActive] = useState<string>();

	useLayoutEffect(() => {
		const column = content.current;
		if (!column) return;
		const collect = () => {
			const row = Array.from(column.children).find((node) => node.getAttribute('data-task-id') === current);
			elements.current = Array.from(row?.querySelector(replySelector)?.querySelectorAll<HTMLHeadingElement>('h1,h2,h3,h4,h5,h6') ?? [])
				.filter((element) => element.textContent?.trim() && !embedded(element));
			const next = elements.current.map((element) => ({ text: element.textContent?.trim(), level: Number(element.tagName[1]) }));
			setHeadings((previous) => previous.length === next.length && previous.every((heading, index) =>
				heading.text === next[index]?.text && heading.level === next[index]?.level) ? previous : next);
		};
		collect();
		// 答复由宿主异步渲染并随流式输出重绘，按对话栏的实际变化重新收集。
		const observer = new column.ownerDocument.defaultView!.MutationObserver(collect);
		observer.observe(column, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, [content, current]);

	useLayoutEffect(() => {
		const element = scroll.current;
		const column = content.current;
		if (!element || !column) return;
		const update = () => {
			const top = element.scrollTop + 16;
			let index = -1;
			for (const [position, heading] of elements.current.entries()) {
				if (topWithin(heading, column) > top) break;
				index = position;
			}
			setActive(index < 0 ? undefined : String(index));
		};
		update();
		element.addEventListener('scroll', update, { passive: true });
		return () => element.removeEventListener('scroll', update);
	}, [content, scroll, headings, current]);

	const shallowest = Math.min(...headings.map(({ level }) => level));
	if (headings.length < 2) return null;
	return <JumpNavigator entries={headings.map(({ text, level }, index) => ({ id: String(index), label: text, hasPreview: true, depth: level - shallowest }))}
		current={active} edge="end" icon="list-tree" label={text.chatHeadingNavigator}
		onJump={(id) => onJump(current, elements.current[Number(id)])}
		renderListLabel={({ label, depth }) => <span className="scribe-heading-nav-label" style={{ '--scribe-heading-depth': depth } as CSSProperties}>{label}</span>}
		renderPreview={({ label }, choose) => <Button variant="ghost" className="scribe-turn-preview-action" tabIndex={-1} aria-label={label} onClick={choose}>
			<span>{label}</span>
		</Button>} />;
}
