import type { Keymap, Modal } from 'obsidian';
import { createHostContentRoot } from './createHostContentRoot';

export function createModalContentRoot(modal: Modal, keymap: Keymap, target = modal.contentEl) {
	return createHostContentRoot(target, { root: modal.contentEl, keyboard: { keymap, parentScope: modal.scope } });
}
