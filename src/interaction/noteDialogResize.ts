import { Notice, type Modal } from 'obsidian';
import type { NoteDialogSize } from '../orchestration/storage/localState';
import type { ScribeServices } from '../types';
import { createHostButton } from '../ui/host/nativeControls';
import { tr } from './locales/translate';
import { uiText } from './uiText';

export function installNoteDialogResize(modal: Modal, state: ScribeServices['localState']) {
	const el = modal.modalEl;
	const handle = createHostButton(el, 'scribe-note-resize', 'ghost', 'sm');
	handle.setAttribute('aria-label', tr('resize-note-chat'));
	const composer = () => el.querySelector<HTMLElement>('.scribe-task-input:not([hidden])');
	function apply(size: NoteDialogSize) {
		el.style.width = size.width + 'px';
		el.style.setProperty('--scribe-note-composer-height', size.composerHeight + 'px');
	}
	const saved = state.noteDialogSize();
	if (saved) apply(saved);
	const measure = (): NoteDialogSize => ({ width: el.offsetWidth, composerHeight: composer()?.offsetHeight ?? 0 });
	const save = () => {
		const size = measure();
		if (size.composerHeight) void state.saveNoteDialogSize(size).catch(() => new Notice(uiText().saveFailed));
	};
	function resize(from: NoteDialogSize, dx: number, dy: number) {
		const viewport = el.ownerDocument.documentElement;
		apply({
			width: Math.min(Math.max(280, from.width + dx), viewport.clientWidth),
			composerHeight: Math.min(Math.max(80, from.composerHeight + dy), viewport.clientHeight),
		});
	}
	let drag: { id: number; x: number; y: number; from: NoteDialogSize; moved: boolean } | undefined;
	handle.onpointerdown = (event) => {
		if (event.button !== 0 || !composer() || drag) return;
		event.preventDefault();
		handle.setPointerCapture(event.pointerId);
		drag = { id: event.pointerId, x: event.clientX, y: event.clientY, from: measure(), moved: false };
	};
	handle.onpointermove = (event) => {
		if (!drag || event.pointerId !== drag.id) return;
		// The modal stays centred as both edges move.
		const dx = Math.round(2 * (event.clientX - drag.x));
		const dy = Math.round(2 * (event.clientY - drag.y));
		if (!dx && !dy && !drag.moved) return;
		drag.moved = true;
		resize(drag.from, dx, dy);
	};
	handle.onpointerup = (event) => {
		if (!drag || event.pointerId !== drag.id) return;
		if (drag.moved) save();
		drag = undefined;
	};
	handle.onlostpointercapture = () => {
		if (drag?.moved) apply(drag.from);
		drag = undefined;
	};
	handle.onkeydown = (event) => {
		if (!composer() || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
		event.preventDefault();
		event.stopPropagation();
		const step = event.shiftKey ? 32 : 8;
		resize(measure(), event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0,
			event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0);
		save();
	};
	return () => handle.remove();
}
