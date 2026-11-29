import { getLanguage, Modal } from 'obsidian';
import type { App } from 'obsidian';
import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../../ui/Button';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { IconButton as SharedIconButton } from '../../ui/IconButton';
import { Select, SelectOption } from '../../ui/Select';
import { Textarea } from '../../ui/Textarea';
import { PortalProvider } from '../../ui/host/PortalProvider';

export const tr = (zh: string, en: string): string => getLanguage().toLowerCase().startsWith('zh') ? zh : en;
export const errorText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

export function IconButton({ name, label, disabled, onClick }: {
	name: string; label: string; disabled?: boolean; onClick: () => void;
}) {
	return <SharedIconButton icon={name} variant="ghost" title={label} aria-label={label} disabled={disabled} onClick={onClick} />;
}

export function openSkillDialog(app: App, title: string, render: (done: (result?: boolean) => void, signal: AbortSignal) => ReactNode, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const modal = new Modal(app);
		modal.titleEl.setText(title);
		modal.modalEl.addClass('scribe-skill-modal');
		const root = createRoot(modal.contentEl);
		const controller = new AbortController();
		let confirmed = false;
		const finish = modal.close.bind(modal);
		const close = () => finish();
		modal.close = () => {
			if (!modal.contentEl.querySelector('[data-skill-saving="true"]')) finish();
		};
		const done = (result = false) => { confirmed = result; close(); };
		modal.onOpen = () => root.render(<PortalProvider root={modal.contentEl} keyboard={{ keymap: app.keymap, parentScope: modal.scope }}
			children={render(done, controller.signal)} />);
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
	return openSkillDialog(app, title, (done) => <DialogLayout>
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
	return <DialogLayout data-skill-saving={busy || undefined}>
		<DialogBody className="scribe-skill-dialog-body">
			{children}
			{initialContent !== undefined && <div className="scribe-skill-draft">
				<div className="scribe-skill-draft-name">SKILL.md</div>
				<Textarea className="scribe-skill-draft-editor" aria-label={tr('完整技能草稿', 'Complete skill draft')}
					spellCheck={false} value={content} disabled={busy} onChange={(event) => setContent(event.currentTarget.value)} />
			</div>}
			{Boolean(sharedDirectories?.length) && <div className="scribe-skill-field">
				<label id={targetLabelId} htmlFor={targetId}>{tr('保存位置', 'Save in')}</label>
				<Select id={targetId} aria-labelledby={targetLabelId} disabled={busy} value={target} onValueChange={(next, change) => {
					if (pending.current || signal.aborted || next === null || (next && !sharedDirectories?.includes(next))) {
						change.cancel();
						return;
					}
					setTarget(next);
				}}>
					<SelectOption value="">{tr('当前库', 'Current vault')}</SelectOption>
					{sharedDirectories?.map((path) => <SelectOption key={path} value={path}>{path}</SelectOption>)}
				</Select>
			</div>}
			{error && <p role="alert" className="scribe-skill-error">{error}</p>}
		</DialogBody>
		<DialogActions>
			<Button disabled={busy} onClick={() => done()}>{tr('取消', 'Cancel')}</Button>
			<Button variant="primary" disabled={busy || (disabled && !target) || (initialContent !== undefined && !content.trim())} onClick={() => void save()}>
				{busy ? tr('正在保存…', 'Saving…') : label}
			</Button>
		</DialogActions>
	</DialogLayout>;
}
