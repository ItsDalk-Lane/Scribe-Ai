import { Modal, Notice } from 'obsidian';
import type { App } from 'obsidian';
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { nodeRequire } from '../../communication/nodeRequire';
import { EmptyState } from '../../ui/EmptyState';
import { IconButton } from '../../ui/IconButton';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import {
	parseViewHeight,
	readViewTheme,
	sameViewTheme,
	VIEW_PARTITION,
	VIEW_PREFERENCES,
	VIEW_START_HEIGHT,
	type ViewTheme,
} from '../interactiveViewDocument';
import { ViewHostError, type InteractiveViewHost, type PreparedInteractiveView, type ViewHostErrorCode } from '../interactiveViewHost';
import type { InteractiveViewReference } from '../interactiveViewReferences';
import { tr } from '../skills/dialog';

export interface InteractiveViewContextValue {
	host: InteractiveViewHost;
	conversationId: string;
}

export const InteractiveViewContext = createContext<InteractiveViewContextValue | undefined>(undefined);

interface ViewEvent extends Event {
	url?: string;
	message?: unknown;
	errorCode?: number;
	isMainFrame?: boolean;
}

type ViewGuest = Omit<HTMLElement, 'addEventListener'> & {
	executeJavaScript?(code: string): Promise<unknown>;
	capturePage?(): Promise<unknown>;
	addEventListener(type: string, listener: (event: ViewEvent) => void): void;
};

type CardStatus = 'ready' | 'unsupported' | 'failed' | 'crashed' | 'blocked' | ViewHostErrorCode;

const statusText: Record<Exclude<CardStatus, 'ready'>, readonly [string, string]> = {
	unsupported: ['当前环境不支持交互视图。', 'Interactive views are not supported here.'],
	failed: ['无法加载交互视图。', 'The interactive view could not be loaded.'],
	crashed: ['交互视图已崩溃。', 'The interactive view crashed.'],
	blocked: ['页面试图离开沙箱，已停止显示。', 'The page tried to leave its sandbox and was stopped.'],
	missing: ['找不到对应的视图文件。', 'The view file could not be found.'],
	outside: ['视图文件路径超出当前对话允许的范围。', 'The view file path is outside this conversation.'],
	'invalid-fragment': ['视图文件格式无效，仅支持 HTML 片段。', 'Invalid view file format; only HTML fragments are supported.'],
	'too-large': ['视图文件超过 5 MB 上限，未运行。', 'The view file exceeds the 5 MB limit and was not run.'],
	'missing-skill': ['需要安装 visualize 技能才能渲染交互视图。', 'Install the visualize skill to render interactive views.'],
	'skill-assets': ['visualize 技能缺少所需的样式或运行文件。', 'The visualize skill is missing required style or runtime assets.'],
	'server-failed': ['本机交互视图服务暂不可用。', 'The local interactive view server is unavailable.'],
	unreadable: ['无法读取交互视图文件。', 'The interactive view file could not be read.'],
};

async function copyGuestImage(guest: ViewGuest | undefined): Promise<void> {
	if (!guest || typeof guest.capturePage !== 'function') {
		new Notice(tr('当前环境不支持复制页面图像。', 'Copying the view image is not supported here.'));
		return;
	}
	try {
		const image = await guest.capturePage();
		const { clipboard } = nodeRequire('electron') as { clipboard?: { writeImage?(img: unknown): void } };
		if (!clipboard || typeof clipboard.writeImage !== 'function') {
			throw new Error('clipboard unavailable');
		}
		clipboard.writeImage(image);
		new Notice(tr('已复制页面图像', 'Copied view image'));
	} catch {
		new Notice(tr('无法复制页面图像。', 'Could not copy the view image.'));
	}
}

function attachHardenedGuest({
	doc,
	container,
	url,
	initialHeight,
	onHeight,
	onStop,
}: {
	doc: Document;
	container: HTMLElement;
	url: string;
	initialHeight?: number;
	onHeight?: (height: number) => void;
	onStop: (reason: Exclude<CardStatus, 'ready'>) => void;
}): ViewGuest | undefined {
	// webview 是自定义元素，不在 Obsidian 元素助手的标签表里，只能直接用文档创建。
	const guest = doc.createElement('webview') as ViewGuest;
	if (typeof guest.executeJavaScript !== 'function') {
		onStop('unsupported');
		return;
	}
	let navigations = 0;
	const stop = (reason: Exclude<CardStatus, 'ready'>) => {
		guest.remove();
		onStop(reason);
	};
	guest.addEventListener('will-navigate', (event) => event.preventDefault());
	guest.addEventListener('new-window', (event) => event.preventDefault());
	guest.addEventListener('did-navigate', (event) => {
		if (++navigations > 1 || event.url !== url) stop('blocked');
	});
	guest.addEventListener('did-fail-load', (event) => {
		if (event.isMainFrame !== false && event.errorCode && event.errorCode !== -3) stop('failed');
	});
	guest.addEventListener('render-process-gone', () => stop('crashed'));
	if (onHeight) {
		guest.addEventListener('console-message', (event) => {
			const next = parseViewHeight(event.message);
			if (next === undefined) return;
			onHeight(next);
			guest.style.height = `${next}px`;
		});
	}
	guest.setAttribute('partition', VIEW_PARTITION);
	guest.setAttribute('webpreferences', VIEW_PREFERENCES);
	guest.setAttribute('src', url);
	if (initialHeight !== undefined) guest.style.height = `${initialHeight}px`;
	container.appendChild(guest);
	return guest;
}

function ExpandedInteractiveView({
	viewHost,
	conversationId,
	referencePath,
	theme,
	label,
}: {
	viewHost: InteractiveViewHost;
	conversationId: string;
	referencePath: string;
	theme: ViewTheme;
	label: string;
}) {
	const stageRef = useRef<HTMLDivElement>(null);
	const guestRef = useRef<ViewGuest>(undefined);
	const [status, setStatus] = useState<CardStatus>('ready');
	const [copying, setCopying] = useState(false);

	useLayoutEffect(() => {
		const stage = stageRef.current;
		if (!stage) return;
		const doc = stage.ownerDocument;
		let cancelled = false;
		let prepared: PreparedInteractiveView | undefined;
		let guest: ViewGuest | undefined;
		setStatus('ready');

		void viewHost.prepare({ conversationId, referencePath, theme }).then((ready) => {
			if (cancelled) {
				ready.release();
				return;
			}
			prepared = ready;
			guest = attachHardenedGuest({
				doc,
				container: stage,
				url: ready.url,
				onStop: (reason) => {
					guestRef.current = undefined;
					setStatus(reason);
				},
			});
			guestRef.current = guest;
		}, (error: unknown) => {
			if (cancelled) return;
			if (error instanceof ViewHostError) setStatus(error.code);
			else setStatus('failed');
		});

		return () => {
			cancelled = true;
			guestRef.current = undefined;
			guest?.remove();
			prepared?.release();
		};
	}, [viewHost, conversationId, referencePath, theme]);

	const handleCopy = () => {
		if (copying) return;
		setCopying(true);
		void copyGuestImage(guestRef.current).finally(() => setCopying(false));
	};

	return (
		<div className="scribe-view-expand-shell">
			<div className="scribe-view-expand-bar" role="toolbar" aria-label={label}>
				<IconButton icon="copy" size="sm" variant="ghost" disabled={status !== 'ready' || copying}
					aria-label={tr('复制页面图像', 'Copy view image')} title={tr('复制页面图像', 'Copy view image')}
					onClick={handleCopy} />
			</div>
			{status !== 'ready' ? (
				<EmptyState className="scribe-view-status" role="status">{tr(statusText[status][0], statusText[status][1])}</EmptyState>
			) : (
				<div ref={stageRef} className="scribe-view-expand-stage" />
			)}
		</div>
	);
}

/**
 * 独立渲染进程内的交互视图卡片：通过本机回环临时端口加载组装后的文档与技能自带库，
 * 禁止 Node 与预加载桥接，导航由宿主取消，高度按内容自适配，右下角提供复制图像与放大查看。
 * shortcut: 每张视图各占一个渲染进程，对话里视图很多时再按视口懒加载。
 */
export default function InteractiveViewCard({ app, reference }: { app: App; reference: InteractiveViewReference }) {
	const context = useContext(InteractiveViewContext);
	const viewHost = context?.host;
	const conversationId = context?.conversationId;
	const frameRef = useRef<HTMLDivElement>(null);
	const guestRef = useRef<ViewGuest>(undefined);
	const size = useRef(VIEW_START_HEIGHT);
	const [theme, setTheme] = useState<ViewTheme>();
	const [status, setStatus] = useState<CardStatus>('ready');
	const [copying, setCopying] = useState(false);

	useLayoutEffect(() => {
		const element = frameRef.current;
		const doc = element?.ownerDocument;
		if (!element || !doc?.body) return;
		const update = () => {
			const next = readViewTheme(element);
			setTheme((previous) => previous && sameViewTheme(previous, next) ? previous : next);
		};
		update();
		const observer = new doc.defaultView!.MutationObserver(update);
		observer.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
		const ref = app.workspace.on('css-change', update);
		return () => {
			observer.disconnect();
			app.workspace.offref(ref);
		};
	}, [app]);

	useLayoutEffect(() => {
		const element = frameRef.current;
		if (!element || !theme || !viewHost || !conversationId) return;
		const doc = element.ownerDocument;
		let cancelled = false;
		let prepared: PreparedInteractiveView | undefined;
		let guest: ViewGuest | undefined;
		setStatus('ready');

		void viewHost.prepare({
			conversationId,
			referencePath: reference.path,
			theme,
		}).then((ready) => {
			if (cancelled) {
				ready.release();
				return;
			}
			prepared = ready;
			guest = attachHardenedGuest({
				doc,
				container: element,
				url: ready.url,
				initialHeight: size.current,
				onHeight: (next) => { size.current = next; },
				onStop: (reason) => {
					guestRef.current = undefined;
					setStatus(reason);
				},
			});
			guestRef.current = guest;
		}, (error: unknown) => {
			if (cancelled) return;
			if (error instanceof ViewHostError) setStatus(error.code);
			else setStatus('failed');
		});

		return () => {
			cancelled = true;
			guestRef.current = undefined;
			guest?.remove();
			prepared?.release();
		};
	}, [viewHost, conversationId, reference.path, theme]);

	const label = reference.title?.trim() || tr('交互视图', 'Interactive view');

	const handleCopy = useCallback(() => {
		if (copying) return;
		setCopying(true);
		void copyGuestImage(guestRef.current).finally(() => setCopying(false));
	}, [copying]);

	const handleExpand = useCallback(() => {
		if (!viewHost || !conversationId || !theme) return;
		const modal = new Modal(app);
		modal.titleEl.setText(label);
		modal.modalEl.addClass('scribe-view-expand-modal');
		const root = createModalContentRoot(modal, app.keymap);
		modal.onOpen = () => {
			root.render(
				<ExpandedInteractiveView
					viewHost={viewHost}
					conversationId={conversationId}
					referencePath={reference.path}
					theme={theme}
					label={label}
				/>,
			);
		};
		modal.onClose = () => {
			queueMicrotask(() => root.unmount());
		};
		modal.open();
	}, [app, viewHost, conversationId, reference.path, theme, label]);

	if (status !== 'ready') {
		const [zh, en] = statusText[status];
		return (
			<div className="scribe-view scribe-view-error">
				<EmptyState className="scribe-view-status" role="status">{tr(zh, en)}</EmptyState>
			</div>
		);
	}
	return (
		<div className="scribe-view" role="group" aria-label={label}>
			<div ref={frameRef} className="scribe-view-frame" />
			<div className="scribe-view-toolbar" role="toolbar" aria-label={label}>
				<IconButton icon="copy" size="sm" variant="ghost" disabled={copying}
					aria-label={tr('复制页面图像', 'Copy view image')} title={tr('复制页面图像', 'Copy view image')}
					onClick={handleCopy} />
				<IconButton icon="maximize-2" size="sm" variant="ghost"
					aria-label={tr('放大查看', 'Expand view')} title={tr('放大查看', 'Expand view')}
					onClick={handleExpand} />
			</div>
		</div>
	);
}
