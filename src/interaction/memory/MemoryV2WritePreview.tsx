import { useMemo, useState, type ReactNode } from 'react';
import { Modal } from 'obsidian';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { DialogActions, DialogBody, DialogLayout } from '../../ui/DialogLayout';
import { createModalContentRoot } from '../../ui/host/createModalContentRoot';
import { tr } from '../locales/translate';
import type { MemoryV2WritePreview, MemoryV2WriteResult } from '../../orchestration/memoryV2/toolTypes';
import type ScribeAiPlugin from '../../main';

export interface MemoryV2WritePreviewActions {
	confirm(): Promise<MemoryV2WriteResult>;
	cancel(): Promise<MemoryV2WriteResult>;
}

const actionLabels: Record<MemoryV2WritePreview['action'], string> = {
	remember: '记住', correct: '更正', supersede: '取代', disable: '停用', forget: '忘记', undo: '撤销',
};

function scopeText(preview: MemoryV2WritePreview): string {
	if (preview.scopeDescription) return preview.scopeDescription;
	switch (preview.scope) {
		case 'personal': return '本库全部工作区共享';
		case 'workspace': return '仅当前工作区';
		case 'conversation': return '仅本对话';
		default: return '未指定范围';
	}
}

export function MemoryV2WritePreviewContent({ preview, actions, onClose }: {
	preview: MemoryV2WritePreview; actions: MemoryV2WritePreviewActions; onClose?: () => void;
}): ReactNode {
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<MemoryV2WriteResult | null>(null);
	const [error, setError] = useState('');
	const needsShared = preview.scope === 'personal';
	const needsPin = preview.pin;
	const [acceptedShared, setAcceptedShared] = useState(!needsShared);
	const [acceptedPin, setAcceptedPin] = useState(!needsPin);
	const statusText = useMemo(() => {
		if (!result) return '';
		if (result.status === 'applied') return '已保存并生效';
		if (result.status === 'cancelled') return '已取消，未保存';
		if (result.status === 'conflict') return '目标版本已变化，未保存';
		if (result.status === 'stale') return '待办已失效，未保存';
		if (result.status === 'denied' || result.status === 'unavailable') return '当前不可用，未保存';
		return '未保存';
	}, [result]);
	const canConfirm = !busy && result?.status !== 'applied' && acceptedShared && acceptedPin;
	async function run(kind: 'confirm' | 'cancel') {
		if (busy) return;
		setBusy(true);
		setError('');
		try {
			const next = kind === 'confirm' ? await actions.confirm() : await actions.cancel();
			setResult(next);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : '操作失败');
		} finally {
			setBusy(false);
		}
	}
	return <DialogLayout className="scribe-ui scribe-memory-v2-preview">
		<DialogBody>
			<p className="scribe-source-help">此预览尚未保存；只有确认成功后才写入长期记忆。</p>
			<p><strong>{actionLabels[preview.action]}</strong>{preview.scope ? ` · ${preview.scope}` : ''}</p>
			{preview.text && <p className="scribe-memory-text">{preview.text}</p>}
			<p className="scribe-source-help">可见范围：{scopeText(preview)}</p>
			{preview.estimatedTokens !== undefined && <p className="scribe-source-help">
				预计占用：{preview.estimatedTokens} Token（估算）
				{preview.pin && preview.residentBudgetTokens !== undefined
					? `；常驻预算 ${preview.residentBudgetTokens} Token，当前已用约 ${preview.residentUsedTokens ?? 0} Token`
					: ''}
			</p>}
			{preview.wouldExceedBudget && <p className="scribe-source-help" role="alert">
				超出当前常驻预算：确认后可能无法自动装入常驻块，仍可按需召回或调整预算后重试。
			</p>}
			<p className="scribe-source-help">用户原话：{preview.quote}</p>
			{preview.targetId && <p className="scribe-source-help">目标：{preview.targetId} · 版本 {preview.expectedVersion ?? '?'}</p>}
			{needsShared && <label className="scribe-memory-consent">
				<Checkbox checked={acceptedShared} onChange={event => setAcceptedShared(event.currentTarget.checked)} />
				我明确选择共享到本库全部工作区
			</label>}
			{needsPin && <label className="scribe-memory-consent">
				<Checkbox checked={acceptedPin} onChange={event => setAcceptedPin(event.currentTarget.checked)} />
				我明确选择设为常驻
			</label>}
			{result && <p role="status">{statusText}</p>}
			{error && <p role="alert">{error}</p>}
		</DialogBody>
		<DialogActions>
			<Button disabled={busy} onClick={() => { void run('cancel').then(() => onClose?.()); }}>{tr('cancel')}</Button>
			<Button variant="primary" disabled={!canConfirm} onClick={() => { void run('confirm'); }}>
				{result?.status === 'applied' ? '已保存' : '确认保存'}
			</Button>
		</DialogActions>
	</DialogLayout>;
}

export function openMemoryV2WritePreview(plugin: ScribeAiPlugin, preview: MemoryV2WritePreview, actions: MemoryV2WritePreviewActions) {
	const modal = new Modal(plugin.app).setTitle('确认长期记忆写入');
	modal.modalEl.addClass('scribe-memory-v2-preview-modal');
	const root = createModalContentRoot(modal, plugin.app.keymap);
	let settled = false;
	const wrapped: MemoryV2WritePreviewActions = {
		confirm: async () => { const result = await actions.confirm(); settled = true; return result; },
		cancel: async () => { const result = await actions.cancel(); settled = true; return result; },
	};
	modal.onOpen = () => root.render(<MemoryV2WritePreviewContent preview={preview} actions={wrapped} onClose={() => modal.close()} />);
	// 关闭弹窗等同取消待办：不留下可在后台继续确认的预览。
	modal.onClose = () => {
		if (!settled) { settled = true; void actions.cancel().catch(() => undefined); }
		root.unmount();
	};
	modal.open();
	return modal;
}

export type { MemoryV2WritePreview };
