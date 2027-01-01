import { tr } from '../locales/translate';
import { ButtonComponent, Component, htmlToMarkdown, MarkdownRenderer, Modal, Notice, setTooltip } from 'obsidian';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type ScribeAiPlugin from '../../main';
import { maskMarkdownLiterals } from '../../orchestration/markdownLiterals';
import { streamQuickAction, type QuickReceiver } from '../../orchestration/quickAction';
import type { AnnotationKind } from '../../orchestration/annotations/model';
import type { QuickAction } from '../../orchestration/settings/quickActions';
import { Button } from '../../ui/Button';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { deferChatMediaEmbeds } from '../chatMedia';
import { errorText } from '../skills/dialog';
import { quickModelLabel } from './actionEditor';

interface ResultTarget {
	literal?: boolean;
	text: string;
	verify: () => Promise<boolean>;
	expandSelection?: (text: string, signal: AbortSignal) => Promise<string>;
	write: (text: string, mode: 'replace' | 'append') => Promise<boolean>;
	/** 把结果的可见文字保存为选区的评论或备注；返回 false 表示被拒绝，弹窗不关闭 */
	saveAs?: (kind: AnnotationKind, text: string) => Promise<boolean>;
}

// Keep ordinary Markdown, including fenced examples, while deferring external and vault embeds.
function resultMarkdown(markdown: string): string {
	const deferred = deferChatMediaEmbeds(markdown);
	const literal = maskMarkdownLiterals(deferred);
	let output = deferred;
	const embeds = Array.from(literal.matchAll(/!(?=\[\[?)/gu), match => match.index);
	for (const index of embeds.reverse()) output = output.slice(0, index) + output.slice(index + 1);
	return output;
}

function QuickResult({ plugin, action, target, receiver, close }: {
	plugin: ScribeAiPlugin; action: QuickAction; target: ResultTarget; receiver: QuickReceiver; close: () => void;
}) {
	const [attempt, setAttempt] = useState(0);
	const [running, setRunning] = useState(true);
	const [status, setStatus] = useState('');
	const [value, setValue] = useState('');
	const [editable, setEditable] = useState(false);
	const [hasDraft, setHasDraft] = useState(false);
	const [writing, setWriting] = useState(false);
	const active = useRef<AbortController>(null);
	const output = useRef<HTMLDivElement>(null);
	const draft = useRef('');
	const writingNow = useRef(false);
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		active.current = controller;
		let latest = '';
		setStatus(tr('generating'));
		void streamQuickAction({
			action, receiver, selection: target.text, settings: plugin.services.settings, models: plugin.services.communication.models,
			signal: controller.signal, verifySelection: target.verify, expandSelection: target.expandSelection, onText: text => {
				if (controller.signal.aborted) return;
				latest = text;
				setValue(text);
			},
		}).then(text => { latest = text; return ''; }, cause => errorText(cause)).then(status => {
			if (controller.signal.aborted) return;
			setValue(latest);
			setStatus(status);
			setRunning(false);
			active.current = null;
		});
		return () => controller.abort();
	}, [action, attempt, plugin, receiver, target]);

	useLayoutEffect(() => {
		const element = output.current;
		if (!element) return;
		if (running) {
			element.setText(value);
			return;
		}
		draft.current = value;
		element.empty();
		setHasDraft(Boolean(value.trim()));
		if (target.literal) {
			element.setText(value);
			setEditable(true);
			return;
		}
		let alive = true;
		const owner = new Component();
		owner.load();
		const rendered = element.createDiv();
		rendered.remove();
		void MarkdownRenderer.render(plugin.app, resultMarkdown(value), rendered, '', owner).then(() => {
			if (!alive) return;
			element.replaceChildren(...Array.from(rendered.childNodes));
			setEditable(true);
		}, () => {
			if (!alive) return;
			element.setText(value);
			setEditable(true);
		});
		return () => { alive = false; owner.unload(); };
	}, [plugin, running, value, target.literal]);

	function stop() {
		active.current?.abort();
		active.current = null;
		setRunning(false);
		setStatus(tr('stopped'));
	}
	function regenerate() {
		setValue('');
		setEditable(false);
		setHasDraft(false);
		setRunning(true);
		setAttempt(previous => previous + 1);
	}
	function edited() {
		if (!output.current || running || !editable) return;
		draft.current = target.literal ? output.current.innerText : htmlToMarkdown(output.current);
		setHasDraft(Boolean(draft.current.trim()));
	}
	async function copy() {
		try {
			const clipboard = output.current?.ownerDocument.defaultView?.navigator.clipboard;
			if (!clipboard) throw new Error(tr('clipboard-unavailable'));
			await clipboard.writeText(draft.current);
			if (mounted.current) setStatus(tr('copied'));
		} catch (cause) { if (mounted.current) setStatus(errorText(cause)); }
	}
	async function write(mode: 'replace' | 'append') {
		if (writingNow.current || !draft.current.trim()) return;
		writingNow.current = true;
		setWriting(true);
		try {
			if (!await target.write(draft.current, mode)) {
				if (mounted.current) setStatus(tr('the-original-selection-changed-or-the-note-closed-you'));
				return;
			}
			if (mounted.current) close();
		} catch (cause) { if (mounted.current) setStatus(errorText(cause)); }
		finally {
			writingNow.current = false;
			if (mounted.current) setWriting(false);
		}
	}
	/** 把当前结果的可见文字保存为选区的评论或备注。 */
	async function saveAs(kind: AnnotationKind) {
		if (writingNow.current || !draft.current.trim()) return;
		writingNow.current = true;
		setWriting(true);
		try {
			// 以渲染后的可见文字为准，编辑到一半的内容也在里面。
			const saved = await target.saveAs?.(kind, (output.current?.innerText ?? draft.current).replace(/\s+$/gu, ''));
			if (saved && mounted.current) close();
		} finally {
			writingNow.current = false;
			if (mounted.current) setWriting(false);
		}
	}
	return <>
		<div className={target.literal ? "scribe-quick-draft" : "scribe-quick-draft markdown-rendered"} data-literal={target.literal || undefined} data-streaming={running || undefined} ref={output}
			contentEditable={editable && !running && !writing} suppressContentEditableWarning role="textbox" aria-multiline="true"
			aria-readonly={!editable || running || writing} aria-label={tr('generated-result')}
			onInput={edited} onClick={event => {
				if (event.target instanceof event.currentTarget.ownerDocument.defaultView!.Element
					&& event.target.closest('a, input')) { event.preventDefault(); event.stopPropagation(); }
			}} onPaste={event => {
				event.preventDefault();
				const element = event.currentTarget;
				const text = event.clipboardData.getData('text/plain');
				const selection = element.ownerDocument.getSelection();
				if (!text || !selection?.rangeCount) return;
				const range = selection.getRangeAt(0);
				if (!element.contains(range.commonAncestorContainer)) return;
				const doc = element.ownerDocument;
				const fragment = new doc.defaultView!.DocumentFragment();
				const staging = element.createDiv();
				staging.remove();
				const lines = text.split(/\r?\n/u);
				lines.forEach((line, index) => {
					if (index) staging.createEl('br');
					staging.append(line);
				});
				fragment.append(...Array.from(staging.childNodes));
				const end = fragment.lastChild!;
				range.deleteContents();
				range.insertNode(fragment);
				range.setStartAfter(end);
				range.collapse(true);
				selection.removeAllRanges();
				selection.addRange(range);
				edited();
			}} />
		{status && <div className="scribe-quick-result-status" role="status">{status}</div>}
		<div className="scribe-quick-result-actions">
			{running ? <Button onClick={stop}>{tr('stop')}</Button>
				: <Button onClick={regenerate} disabled={writing}>{tr('regenerate')}</Button>}
			<div className="scribe-quick-result-apply">
				{target.saveAs && (['comment', 'remark'] as const).map(kind => <Button key={kind} variant="ghost" data-annotation={kind}
					disabled={!hasDraft || !editable || writing} onClick={() => void saveAs(kind)}>
					{tr(kind === 'comment' ? 'save-as-comment' : 'save-as-remark')}
				</Button>)}
				<Button variant="ghost" disabled={!hasDraft || !editable || writing} onClick={() => void copy()}>{tr('copy')}</Button>
				<Button disabled={!hasDraft || !editable || writing} onClick={() => void write('append')}>{tr('append')}</Button>
				<Button variant="primary" disabled={!hasDraft || !editable || writing} onClick={() => void write('replace')}>{tr('replace')}</Button>
			</div>
		</div>
	</>;
}

export function openQuickResult(plugin: ScribeAiPlugin, action: QuickAction, target: ResultTarget, receiver: QuickReceiver, onClose: () => void): Modal | undefined {
	const modal = new Modal(plugin.app);
	modal.shouldRestoreSelection = false;
	modal.modalEl.addClass('scribe-quick-result');
	const root = createModalContentRoot(modal, plugin.app.keymap);
	const close = () => modal.close();
	modal.onOpen = () => {
		modal.titleEl.empty();
		const title = modal.titleEl.createSpan({ cls: 'scribe-quick-result-title', text: action.name });
		const label = quickModelLabel(plugin, receiver.choice);
		const model = modal.titleEl.createSpan({ cls: 'scribe-quick-result-model', text: label });
		setTooltip(title, action.name);
		setTooltip(model, label);
		const closeLabel = tr('close-result');
		const button = new ButtonComponent(modal.titleEl).setIcon('x').setClass('scribe-quick-close').setTooltip(closeLabel).onClick(close);
		button.buttonEl.setAttribute('aria-label', closeLabel);
		root.render(<QuickResult plugin={plugin} action={action} target={target} receiver={receiver} close={close} />);
	};
	modal.onClose = () => {
		root.unmount();
		onClose();
	};
	try { modal.open(); }
	catch (cause) {
		root.unmount();
		onClose();
		new Notice(errorText(cause));
		return undefined;
	}
	return modal;
}
