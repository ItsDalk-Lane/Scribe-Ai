import { getLanguage, Modal } from 'obsidian';
import type { App } from 'obsidian';
import { useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { IconButton as SharedIconButton } from '../../ui/IconButton';
import { Select, SelectOption } from '../../ui/Select';
import type { SelectOptionProps, SelectProps } from '../../ui/Select';
import { Textarea } from '../../ui/Textarea';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { useOverlayHost } from '../../ui/host/PortalProvider';

export const tr = (zh: string, en: string): string => getLanguage().toLowerCase().startsWith('zh') ? zh : en;
export const errorText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

export function IconButton({ name, label, disabled, onClick }: {
	name: string; label: string; disabled?: boolean; onClick: () => void;
}) {
	return <SharedIconButton icon={name} variant="ghost" className="scribe-ui-icon-button-compact"
		title={label} aria-label={label} disabled={disabled} onClick={onClick} />;
}

export function openSkillDialog(app: App, title: string, render: (done: (result?: boolean) => void, signal: AbortSignal) => ReactNode, signal?: AbortSignal, modalClass?: string): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const modal = new Modal(app);
		modal.titleEl.setText(title);
		modal.modalEl.addClass('scribe-skill-modal');
		if (modalClass) modal.modalEl.addClass(modalClass);
		const root = createModalContentRoot(modal, app.keymap);
		const controller = new AbortController();
		let confirmed = false;
		const finish = modal.close.bind(modal);
		const close = () => finish();
		modal.close = () => {
			if (!modal.contentEl.querySelector('[data-skill-saving="true"]')) finish();
		};
		const done = (result = false) => { confirmed = result; close(); };
		modal.onOpen = () => root.render(render(done, controller.signal));
		modal.onClose = () => {
			controller.abort();
			signal?.removeEventListener('abort', close);
			// 父设置页也可能正在卸载，下一次微任务再清理弹窗的 React 根。
			queueMicrotask(() => root.unmount());
			resolve(confirmed);
		};
		signal?.addEventListener('abort', close, { once: true });
		modal.open();
	});
}

export function confirmSkill(app: App, title: string, content: ReactNode, label: string, signal?: AbortSignal): Promise<boolean> {
	return openSkillDialog(app, title, (done) => <DialogLayout className="scribe-skill-confirm">
		<DialogBody className="scribe-skill-dialog-body">{content}</DialogBody>
		<DialogActions>
			<Button onClick={() => done()}>{tr('取消', 'Cancel')}</Button>
			<Button variant="primary" onClick={() => done(true)}>{label}</Button>
		</DialogActions>
	</DialogLayout>, signal);
}

export function SaveReview({ initialContent, sharedDirectories, children, label, commit, done, signal, disabled }: {
	initialContent?: string; sharedDirectories?: readonly string[]; children?: ReactNode; label: string; disabled?: boolean;
	commit: (content: string, target?: string) => Promise<void>; done: (result?: boolean) => void; signal: AbortSignal;
}) {
	const [content, setContent] = useState(initialContent ?? '');
	const [target, setTarget] = useState('');
	const targetId = useId();
	const targetLabelId = targetId + '-label';
	const currentVault = tr('当前库', 'Current vault');
	const destinations = ['', ...(sharedDirectories ?? [])];
	const destination = useRef<HTMLDivElement>(null);
	const modalContent = useOverlayHost()?.root;
	const modalShell = destinations.length > 1 ? modalContent?.closest<HTMLElement>('.scribe-skill-modal') : undefined;
	const collisionArea = useMemo(() => modalShell ? { root: modalShell, horizontalOnly: true } : undefined, [modalShell]);
	const selectedIndex = destinations.indexOf(target);
	const openingMouseY = useRef<number | undefined>(undefined);
	const clearOpeningPress = () => { openingMouseY.current = undefined; };
	const menuContentInset = 5;
	const menuRowHeight = 24;
	const menuInlineOffset = -12;
	const overlap: Exclude<SelectProps['sideOffset'], number | undefined> = ({ side, anchor, positioner }) => {
		if (side !== 'bottom' || !modalContent || !modalShell || !destination.current || selectedIndex < 0) return 0;
		// The shared menu can overlay the trigger only if all its 24px rows fit without wrapping or scrolling.
		const rise = menuContentInset + menuRowHeight * selectedIndex;
		const trigger = destination.current.getBoundingClientRect();
		const content = modalContent.getBoundingClientRect();
		const shell = modalShell.getBoundingClientRect();
		const top = trigger.top - rise;
		const left = trigger.left + menuInlineOffset;
		const fits = positioner.height === 2 * menuContentInset + menuRowHeight * destinations.length
			&& top >= content.top && top + positioner.height <= content.bottom && trigger.bottom <= content.bottom
			&& left >= shell.left && left + positioner.width <= shell.right;
		return fits ? -anchor.height - rise : 0;
	};
	const openingPress: Pick<SelectOptionProps, 'onPointerDown' | 'onMouseUp'> | undefined = modalShell ? {
		onPointerDown: clearOpeningPress,
		onMouseUp(event) {
			// Opening under the pointer must not select a row unless the pointer actually drags.
			if (openingMouseY.current !== undefined && Math.abs(event.clientY - openingMouseY.current) < 8) event.preventBaseUIHandler();
			clearOpeningPress();
		},
	} : undefined;
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);
	const pending = useRef(false);
	async function save() {
		if (pending.current || signal.aborted) return;
		pending.current = true;
		setBusy(true);
		setError('');
		try {
			await commit(content, target || undefined);
			if (!signal.aborted) done(true);
		} catch (cause) { if (!signal.aborted) setError(errorText(cause)); }
		finally { pending.current = false; if (!signal.aborted) setBusy(false); }
	}
	return <DialogLayout className="scribe-skill-review" data-skill-saving={busy || undefined}>
		<DialogBody className="scribe-skill-dialog-body">
			{children}
			{initialContent !== undefined && <div className="scribe-skill-draft">
				<div className="scribe-skill-draft-name">SKILL.md</div>
				<Textarea className="scribe-skill-draft-editor" aria-label={tr('完整技能草稿', 'Complete skill draft')}
					spellCheck={false} value={content} disabled={busy} onChange={(event) => setContent(event.currentTarget.value)} />
			</div>}
			{destinations.length > 1 && <div className="scribe-skill-field">
				<label id={targetLabelId} htmlFor={targetId}>{tr('保存位置', 'Save in')}</label>
				<div className="scribe-skill-review-destination" ref={destination}>
					<div aria-hidden="true" className="scribe-skill-review-destination-width">
						{destinations.map((path) => <span key={path}>{path || currentVault}</span>)}
					</div>
					<Select id={targetId} aria-labelledby={targetLabelId} disabled={busy} value={target}
						popupClassName="scribe-skill-review-destination-popup" collisionArea={collisionArea}
						sideOffset={modalShell ? overlap : undefined}
						alignOffset={modalShell ? (data) => overlap(data) ? menuInlineOffset : 0 : undefined}
						onPointerDownCapture={modalShell ? (event) => {
							openingMouseY.current = event.pointerType === 'mouse' && event.button === 0 && event.currentTarget.getAttribute('aria-expanded') === 'false'
								? event.clientY : undefined;
						} : undefined}
						onPointerUp={modalShell ? clearOpeningPress : undefined} onPointerCancel={modalShell ? clearOpeningPress : undefined}
						onKeyDown={modalShell ? clearOpeningPress : undefined}
						onValueChange={(next, change) => {
							if (pending.current || signal.aborted || next === null || (next && !sharedDirectories?.includes(next))) {
								change.cancel();
								return;
							}
							setTarget(next);
						}}>
						{destinations.map((path) => <SelectOption key={path} value={path} leadingIndicator {...openingPress}>{path || currentVault}</SelectOption>)}
					</Select>
				</div>
			</div>}
			{error && <p role="alert" className="scribe-skill-error">{error}</p>}
		</DialogBody>
		<DialogActions className="scribe-skill-review-actions">
			<Button disabled={busy} onClick={() => done()}>{tr('取消', 'Cancel')}</Button>
			<Button variant="primary" disabled={busy || (disabled && !target) || (initialContent !== undefined && !content.trim())} onClick={() => void save()}>
				{busy ? tr('正在保存…', 'Saving…') : label}
			</Button>
		</DialogActions>
	</DialogLayout>;
}
