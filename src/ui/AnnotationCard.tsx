import { useCallback, useRef, type ComponentProps, type PointerEvent, type ReactNode } from 'react';
import { Button } from './Button';
import { Icon } from './Icon';
import { IconButton } from './IconButton';
import { fitPopupToAvailableSpace } from './host/usePopupBoundary';
import { Popover } from './Popover';
import { Spinner } from './Spinner';
import { Textarea } from './Textarea';

export interface AnnotationComposerProps {
	anchor: ComponentProps<typeof Popover>['anchor'];
	/** 无障碍名称，如「评论输入框」 */
	'aria-label': string;
	placeholder: string;
	aiLabel: string;
	/** 有值即在 AI 按钮正下方显示删除按钮 */
	deleteLabel?: string;
	/** 有值即显示「重新选择原文」 */
	reattachLabel?: string;
	value: string;
	/** AI 正在生成 */
	busy?: boolean;
	status?: { text: string; tone?: 'error' | 'warning' };
	collisionArea?: ComponentProps<typeof Popover>['collisionArea'];
	onChange: (value: string) => void;
	onGenerate: () => void;
	/** 生成中按 Esc：停止生成并保留已生成的内容 */
	onStop?: () => void;
	onDelete?: () => void;
	onReattach?: () => void;
	/** 点击外部或按 Esc；带上弹层给出的原因 */
	onDismiss: (reason: string) => void;
}

/** 创建和编辑批注的悬浮输入框：两列布局，文字区自己滚动，滚动条不与按钮列重合。 */
export function AnnotationComposer({ anchor, 'aria-label': label, placeholder, aiLabel, deleteLabel, reattachLabel,
	value, busy, status, collisionArea, onChange, onGenerate, onStop, onDelete, onReattach, onDismiss }: AnnotationComposerProps) {
	const input = useRef<HTMLTextAreaElement>(null);
	// 弹层内容在边界就绪后才真正挂入 DOM：用回调 ref 在输入框挂载时立即聚焦，把光标放回末尾并滚到底部。
	const bindInput = useCallback((element: HTMLTextAreaElement | null) => {
		input.current = element;
		if (!element) return;
		element.focus({ preventScroll: true });
		const end = element.value.length;
		element.setSelectionRange(end, end);
		element.scrollTop = element.scrollHeight;
		const win = element.ownerDocument.defaultView;
		if (!win) return;
		let frame: number | undefined;
		let touched = false;
		const cancel = () => {
			touched = true;
			if (frame !== undefined) {
				win.cancelAnimationFrame(frame);
				frame = undefined;
			}
		};
		element.addEventListener('pointerdown', cancel, { once: true });
		element.addEventListener('keydown', cancel, { once: true });
		element.addEventListener('wheel', cancel, { once: true });
		frame = win.requestAnimationFrame(() => {
			frame = undefined;
			if (touched || element.ownerDocument.activeElement !== element) return;
			// 弹层完成可用高度测量后可能收紧最大高度，再同步一次滚动到底部让末尾光标可见。
			if (element.selectionStart === end && element.selectionEnd === end) {
				element.scrollTop = element.scrollHeight;
			}
		});
		return () => {
			cancel();
			element.removeEventListener('pointerdown', cancel);
			element.removeEventListener('keydown', cancel);
			element.removeEventListener('wheel', cancel);
		};
	}, []);
	const dismiss = (reason: string) => {
		if (busy) { if (reason !== 'outside-press') onStop?.(); return; }
		onDismiss(reason);
	};
	// 按在框内不夺走输入框的焦点：文字区里的按下照常定位光标和选择文字，按钮只响应点击，其余留白把焦点放回输入框。
	const keepFocus = (event: PointerEvent<Element>) => {
		if (event.target === input.current) return;
		event.preventDefault();
		if (!(event.target as Element).closest?.('button')) input.current?.focus({ preventScroll: true });
	};
	// 初始焦点交由输入框自身的挂载回调接管，避免弹层异步聚焦时把光标放回内容开头。
	return <Popover open anchor={anchor} side="bottom" align="start" sideOffset={6} collisionPadding={6} collisionArea={collisionArea}
		initialFocus={false} finalFocus={false} onOpenChange={(open, detail) => { if (!open) dismiss(detail.reason); }} onPointerDown={keepFocus}
		ref={fitPopupToAvailableSpace} className="scribe-annotation-composer" role="group" aria-label={label}>
		<div className="scribe-annotation-field">
			<Textarea ref={bindInput} className="scribe-annotation-input" rows={1} value={value} placeholder={placeholder}
				aria-label={placeholder} readOnly={busy} onChange={event => onChange(event.currentTarget.value)} />
			{status && <p className="scribe-annotation-status" role="status" data-tone={status.tone}>
				{status.tone && <Icon name="circle-alert" size="sm" />}{status.text}
			</p>}
			{reattachLabel && <div className="scribe-annotation-foot">
				<Button size="sm" onClick={onReattach}>{reattachLabel}</Button>
			</div>}
		</div>
		<div className="scribe-annotation-tools">
			{/* 生成中要把图标换成进行中指示，所以用通用按钮加上图标按钮的外观，而不是只能放图标的图标按钮。 */}
			<Button variant="ghost" size="sm" className="scribe-ui-icon-button scribe-annotation-tool scribe-annotation-ai" aria-label={aiLabel}
				aria-busy={busy || undefined} disabled={busy || !value.trim()} onClick={onGenerate}>
				{busy ? <Spinner /> : <Icon name="sparkles" size="sm" />}
			</Button>
			{deleteLabel && <IconButton variant="ghost" size="sm" className="scribe-annotation-tool scribe-annotation-delete" aria-label={deleteLabel}
				disabled={busy} onClick={onDelete} icon="trash-2" />}
		</div>
	</Popover>;
}

export interface AnnotationPeerItem {
	id: string;
	note: string;
	time: string;
	body: string;
	onOpen: () => void;
}

export interface AnnotationCardProps {
	body: string;
	time: string;
	kind: 'comment' | 'remark';
	kindLabel: string;
	/** 失联批注：创建时的原文与提示 */
	quote?: { label: string; text: string };
	lostHint?: ReactNode;
	peers?: { title: string; items: AnnotationPeerItem[] };
	onClick: () => void;
}

export const annotationIconName = { comment: 'message-circle-more', remark: 'message-circle-exclamation-point' } as const;

/** 批注的悬浮卡片：上部是批注正文，底部左侧是创建时间、右侧是类型；下方列出其他笔记里的同文批注。卡片上没有按钮。 */
export function AnnotationCard({ body, time, kind, kindLabel, quote, lostHint, peers, onClick }: AnnotationCardProps) {
	return <div className="scribe-annotation-card-inner" role="group" onClick={onClick}>
		<div className="scribe-annotation-card-body">{body}</div>
		{quote && <div className="scribe-annotation-card-quote"><span>{quote.label}</span>{quote.text}</div>}
		{lostHint && <p className="scribe-annotation-card-hint"><Icon name="circle-alert" size="sm" />{lostHint}</p>}
		<div className="scribe-annotation-card-foot">
			<span className="scribe-annotation-card-time">{time}</span>
			<span className="scribe-annotation-card-kind" data-kind={kind}><Icon name={annotationIconName[kind]} size="sm" />{kindLabel}</span>
		</div>
		{peers && peers.items.length > 0 && <div className="scribe-annotation-peers">
			<div className="scribe-annotation-peers-title">{peers.title}</div>
			<div className="scribe-annotation-peer-list" role="list" tabIndex={peers.items.length > 5 ? 0 : undefined}>
				{peers.items.map(peer => <button key={peer.id} type="button" role="listitem" className="scribe-annotation-peer"
					onClick={event => { event.stopPropagation(); peer.onOpen(); }}>
					<span className="scribe-annotation-peer-head">
						<span className="scribe-annotation-peer-name"><Icon name="file-text" size="sm" /><span className="scribe-annotation-peer-note">{peer.note}</span></span>
						<span className="scribe-annotation-peer-time">{peer.time}</span>
					</span>
					<span className="scribe-annotation-peer-body">{peer.body}</span>
				</button>)}
			</div>
		</div>}
	</div>;
}
