import type { App } from 'obsidian';
import { sensitiveFilePath } from '../filePrivacy';
import { confirmAction } from './ConfirmModal';
import { tr } from './locales/translate';

/** 只在用户主动发起一次模型操作时询问，取消、关闭或中止都不视作同意。 */
export async function confirmEditorSend(app: App, path: string, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	if (!sensitiveFilePath(path)) return;
	const agreed = await new Promise<boolean>(resolve => {
		const close = confirmAction(app, {
			title: tr('editor-sensitive-title'), message: tr('editor-sensitive-warning', { path }),
			confirmText: tr('editor-sensitive-confirm'), cancelText: tr('cancel'),
			onConfirm: () => resolve(true),
			onClose: () => { signal?.removeEventListener('abort', close); resolve(false); },
		});
		signal?.addEventListener('abort', close, { once: true });
	});
	signal?.throwIfAborted();
	if (!agreed) throw new Error(tr('cancelled'));
}
