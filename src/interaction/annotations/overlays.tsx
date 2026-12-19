import { useCallback, useEffect, useRef, useState } from 'react';
import { AnnotationFailure, annotationTime, type Annotation, type AnnotationKind } from '../../orchestration/annotations/model';
import type { AnnotationPeer } from '../../orchestration/annotations/service';
import { AnnotationCard, AnnotationComposer, type AnnotationPeerItem } from '../../ui/AnnotationCard';
import { createHostContentRoot } from '../../ui/host/createHostContentRoot';
import { watchHoverLeave } from '../../ui/host/hoverBridge';
import { fitPopupToAvailableSpace, type PopupCollisionArea } from '../../ui/host/usePopupBoundary';
import { Button } from '../../ui/Button';
import { Popover } from '../../ui/Popover';
import type { QuickTarget } from '../quickActions/selection';
import { tr } from '../locales/translate';
import { errorText } from '../skills/dialog';

/** 一次编辑：新建时只有选区，没有记录；编辑已有批注时记录一定有。 */
export interface EditSession {
	kind: AnnotationKind;
	record?: Annotation;
	/** 新建时的选区；生成期间选区变化要停止生成 */
	target?: QuickTarget;
	anchor: AnnotationAnchor;
	/** 可保存的批注正文。提交给 AI 的指令在输入框中单独保留。 */
	value: string;
	/** 返回提示文字表示保存被拒、界面保持打开；其余情况由这里收起 */
	save: (value: string, leaving?: boolean) => Promise<string | undefined>;
	generate: (input: string, signal: AbortSignal, onText: (text: string) => void) => Promise<void>;
	remove: () => void;
	reattach?: () => void;
	/** 生成期间原文变化或笔记关闭时由宿主调用；返回是否真的停止了一次生成 */
	interrupt?: () => boolean;
}

export type AnnotationAnchor = HTMLElement | { contextElement: HTMLElement; getBoundingClientRect(): DOMRect };

export type OverlayState =
	| { mode: 'card'; anchor: HTMLElement; record: Annotation }
	| { mode: 'edit'; session: EditSession }
	| { mode: 'confirm'; anchor: AnnotationAnchor; record: Annotation; confirm(): void; cancel(): void };

/** 鼠标停在图标上多久后出卡片 */
const hoverDelayMs = 150;

export const annotationKindLabel = (kind: AnnotationKind) => tr(kind === 'comment' ? 'annotation-comment' : 'annotation-remark');

/** 带文案键的失败按当前语言显示，其余沿用现有的错误说明。 */
export function annotationErrorText(cause: unknown): string {
	return cause instanceof AnnotationFailure ? tr(cause.key) : errorText(cause);
}

interface OverlayProps {
	state: OverlayState;
	collisionArea?: PopupCollisionArea;
	peers: (record: Annotation) => Promise<AnnotationPeer[]>;
	openPeer: (record: Annotation) => void;
	onEdit: (record: Annotation, anchor: HTMLElement) => void;
	onClose: (reason: string) => void;
	isTriggerHovered?: (anchor: HTMLElement) => boolean;
}

function CardOverlay({ anchor, record, collisionArea, peers, openPeer, onEdit, onClose, isTriggerHovered }: Omit<OverlayProps, 'state'> & { anchor: HTMLElement; record: Annotation }) {
	const [items, setItems] = useState<AnnotationPeer[]>([]);
	const lost = Boolean(record.lost);
	const lostHint = tr('annotation-original-lost');
	useEffect(() => {
		let alive = true;
		// 只列出能在所属笔记中定位的批注；失联的批注本身不参与跨笔记显示。
		if (!lost) void peers(record).then(found => { if (alive) setItems(found); });
		return () => { alive = false; };
	}, [record, lost, peers]);
	// 弹层容器可能稍后才就绪，随卡片表面实际挂载和卸载绑定监听。
	const bindCard = useCallback((panel: HTMLDivElement | null) => {
		if (!panel) return;
		const stopSizing = fitPopupToAvailableSpace(panel);
		const stopHover = watchHoverLeave(anchor, panel, () => onClose('hover'), {
			triggerHovered: isTriggerHovered?.(anchor),
		});
		return () => { stopHover(); stopSizing?.(); };
	}, [anchor, onClose, isTriggerHovered]);
	const kindLabel = annotationKindLabel(record.kind);
	return <Popover open anchor={anchor} side="bottom" align="start" sideOffset={4} collisionPadding={6} collisionArea={collisionArea}
		initialFocus={false} finalFocus={false} onOpenChange={(open, detail) => { if (!open) onClose(detail.reason); }}
		ref={bindCard} onAnchorHidden={() => onClose('hover')} className="scribe-annotation-card" role="group" aria-label={tr('annotation-card')}>
		<AnnotationCard body={record.body} time={annotationTime(record.createdAt)} kind={record.kind} kindLabel={kindLabel}
			{...(lost && { quote: { label: tr('annotation-original'), text: record.original }, lostHint })}
			{...(!lost && { peers: { title: tr('annotation-peers', { count: items.length }),
				items: items.map((peer): AnnotationPeerItem => ({ id: peer.record.id, note: peer.note, body: peer.record.body,
					time: annotationTime(peer.record.createdAt), onOpen: () => openPeer(peer.record) })) } })}
			onClick={() => onEdit(record, anchor)} />
	</Popover>;
}

function EditOverlay({ session, collisionArea, onClose }: { session: EditSession; collisionArea?: PopupCollisionArea; onClose: (reason: string) => void }) {
	const [value, setValue] = useState(session.value);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ text: string; tone?: 'error' | 'warning' } | undefined>(
		session.record?.lost ? { text: tr('annotation-original-lost'), tone: 'warning' } : undefined);
	const active = useRef<AbortController | null>(null);
	const previousBody = useRef(session.record?.body ?? '');
	const mounted = useRef(true);
	const kind = session.kind;
	useEffect(() => {
		mounted.current = true;
		session.interrupt = () => {
			if (!active.current) return false;
			active.current.abort();
			return true;
		};
		return () => { mounted.current = false; session.interrupt = undefined; active.current?.abort(); };
	}, [session]);

	function updateDraft(text: string) {
		session.value = text;
		setValue(text);
	}

	async function generate() {
		if (active.current || !value.trim()) return;
		const controller = new AbortController();
		active.current = controller;
		// 第一个正文片段到达前，切换笔记仍保存原批注；输入框保留指令供重试。
		const draft = value;
		session.value = previousBody.current;
		setBusy(true);
		setStatus({ text: tr('generating') });
		try {
			await session.generate(draft, controller.signal, text => {
				if (!mounted.current || controller.signal.aborted || !text.trim()) return;
				previousBody.current = text;
				updateDraft(text);
			});
			if (mounted.current) setStatus(undefined);
		} catch (cause) {
			if (mounted.current) setStatus(controller.signal.aborted ? { text: tr('stopped') }
				: { text: tr('annotation-generation-failed', { reason: annotationErrorText(cause) }), tone: 'error' });
		} finally {
			if (mounted.current) setBusy(false);
			active.current = null;
		}
	}
	return <AnnotationComposer anchor={session.anchor} aria-label={tr(kind === 'comment' ? 'annotation-comment-editor' : 'annotation-remark-editor')}
		placeholder={tr(kind === 'comment' ? 'annotation-write-comment' : 'annotation-write-remark')}
		aiLabel={tr(kind === 'comment' ? 'annotation-generate-comment' : 'annotation-generate-remark')}
		deleteLabel={session.record ? tr(kind === 'comment' ? 'annotation-delete-comment' : 'annotation-delete-remark') : undefined}
		reattachLabel={session.record?.lost && session.reattach ? tr('annotation-choose-again') : undefined}
		value={value} busy={busy} status={status} collisionArea={collisionArea}
		onChange={updateDraft}
		onGenerate={() => void generate()} onStop={() => active.current?.abort()}
		onDelete={() => { session.remove(); onClose('button'); }} onReattach={() => { session.reattach?.(); onClose('button'); }}
		onDismiss={reason => { void session.save(session.value).then(problem => {
			if (problem && mounted.current) setStatus({ text: problem, tone: 'error' });
			else onClose(reason);
		}); }} />;
}

function ConfirmOverlay({ anchor, record, confirm, cancel, collisionArea }: { anchor: AnnotationAnchor; record: Annotation; confirm: () => void; cancel: () => void; collisionArea?: PopupCollisionArea }) {
	return <Popover open anchor={anchor} side="bottom" align="start" sideOffset={6} collisionPadding={6} collisionArea={collisionArea}
		initialFocus={false} finalFocus={false} onOpenChange={cancel} className="scribe-annotation-confirm" role="group" aria-label={tr('annotation-confirm-title')}>
		<span>{tr('annotation-confirm-new-original', { kind: annotationKindLabel(record.kind) })}</span>
		<Button size="sm" variant="ghost" onClick={cancel}>{tr('cancel')}</Button>
		<Button size="sm" variant="primary" onClick={confirm}>{tr('annotation-confirm')}</Button>
	</Popover>;
}

export function AnnotationOverlays({ state, collisionArea, peers, openPeer, onEdit, onClose, isTriggerHovered }: OverlayProps) {
	if (state.mode === 'card') return <CardOverlay {...state} collisionArea={collisionArea} peers={peers} openPeer={openPeer} onEdit={onEdit} onClose={onClose} isTriggerHovered={isTriggerHovered} />;
	if (state.mode === 'edit') return <EditOverlay key={state.session.record?.id ?? 'new'} session={state.session} collisionArea={collisionArea} onClose={onClose} />;
	return <ConfirmOverlay {...state} collisionArea={collisionArea} />;
}

/** 每个编辑器或阅读视图一份：承载悬浮卡片、悬浮输入框和确认条，并处理悬停延迟。 */
export class AnnotationOverlayHost {
	private state: OverlayState | null = null;
	private root: ReturnType<typeof createHostContentRoot> | undefined;
	private host: HTMLElement | undefined;
	private timer: number | undefined;
	private hovered: HTMLElement | undefined;
	private peers: (record: Annotation) => Promise<AnnotationPeer[]>;
	private openPeer: (record: Annotation) => void;

	constructor(private readonly options: { root: HTMLElement; collisionArea?: PopupCollisionArea; edit: (record: Annotation, anchor: HTMLElement) => void;
		focus: () => void; onDismiss?: () => void }, hooks: { peers: (record: Annotation) => Promise<AnnotationPeer[]>; openPeer: (record: Annotation) => void }) {
		this.peers = hooks.peers;
		this.openPeer = hooks.openPeer;
	}

	get current() { return this.state; }

	private readonly handleClose = (reason: string) => this.close(reason);
	private readonly checkTriggerHovered = (anchor: HTMLElement) => this.hovered === anchor;

	private clearHoverTimer() {
		if (this.timer !== undefined) this.options.root.ownerDocument.defaultView?.clearTimeout(this.timer);
		this.timer = undefined;
	}

	hover(icon: HTMLElement, record: Annotation) {
		this.unhover();
		const win = this.options.root.ownerDocument.defaultView;
		if (!win) return;
		this.hovered = icon;
		// 计时器挂在元素所在的窗口上，独立窗口关闭时一并清掉。
		this.timer = win.setTimeout(() => {
			this.timer = undefined;
			if (this.hovered === icon && icon.isConnected && !this.state) this.show({ mode: 'card', anchor: icon, record });
		}, hoverDelayMs);
	}

	/** 指针离开图标；卡片已经出现时由卡片一侧判断是否真的离开。 */
	unhover() {
		this.clearHoverTimer();
		this.hovered = undefined;
	}

	show(state: OverlayState) {
		this.clearHoverTimer();
		const wasEdit = this.state?.mode === 'edit';
		// 悬停打开卡片时保留 hovered 记录，直到卡片挂载完成或指针真的离开图标，避免独立窗口中 :hover 滞后导致卡片闪退。
		if (state.mode !== 'card' || this.hovered !== state.anchor) this.hovered = undefined;
		this.state = state;
		if (wasEdit && state.mode !== 'edit') this.options.onDismiss?.();
		this.render();
	}

	/** 撤下当前界面，不触发收起后的回调（重新选择原文时切换确认条用）。 */
	clear() {
		if (!this.state) return;
		this.hovered = undefined;
		this.state = null;
		this.options.onDismiss?.();
		this.render();
	}

	close(reason = 'button') {
		if (!this.state) return;
		this.hovered = undefined;
		this.state = null;
		this.options.onDismiss?.();
		this.render();
		// 点击外部收起时焦点留在用户点到的位置；切换或关闭笔记时不再抢焦点。
		if (reason !== 'outside-press' && reason !== 'leave' && reason !== 'hover') this.options.focus();
	}

	closeIfRemoved(records: readonly Annotation[]) {
		const state = this.state;
		const record = state?.mode === 'edit' ? state.session.record : state?.record;
		if (!record || records.includes(record)) return;
		// A delete inside the editor can close normally and restore its focus before this runs.
		queueMicrotask(() => { if (this.state === state) this.close('leave'); });
	}

	/** 生成期间原文变化或笔记关闭：停止生成，返回是否真的停止了一次生成。 */
	stopGeneration(): boolean {
		const session = this.state?.mode === 'edit' ? this.state.session : undefined;
		return session?.interrupt?.() ?? false;
	}

	private render() {
		if (this.state) {
			if (!this.root) {
				this.host = this.options.root.createDiv({ cls: 'scribe-annotation-layer' });
				this.options.root.append(this.host);
				this.root = createHostContentRoot(this.host, { root: this.host });
			}
			this.root.render(<AnnotationOverlays state={this.state} collisionArea={this.options.collisionArea} peers={this.peers}
				openPeer={this.openPeer} onEdit={this.options.edit} onClose={this.handleClose} isTriggerHovered={this.checkTriggerHovered} />);
		} else this.root?.render(null);
	}

	destroy() {
		this.unhover();
		this.state = null;
		this.options.onDismiss?.();
		this.root?.unmount();
		this.host?.remove();
		this.root = this.host = undefined;
	}
}
