import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Checkbox } from '../../ui/Checkbox';
import { localizeUi, uiLanguage } from '../uiLanguage';
import { tr } from '../locales/translate';
import type { MemoryHost } from '../memory/memoryCommon';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2DerivedItem, type MemoryV2Relation, type MemoryV2Record, type MemoryV2ManagementView,
	type MemoryV2BudgetPreview, type MemoryV2SettingsView, type MemoryV2ScopeType, type MemoryV2Kind } from '../../orchestration/memoryV2/types';
import type { MemoryV2Service } from '../../orchestration/memoryV2/service';

export type CenterTab = 'list'|'sent'|'history'|'settings';
export interface CenterOptions {
	tab?: CenterTab;
	recordId?: string;
	requestId?: string;
	taskId?: string;
}

export interface EditorTarget {
	record?: MemoryV2Record;
	pin?: boolean;
	review?: boolean;
	seed?: {summary: string; scopeType: 'personal'|'workspace'; conditions?:string; origin?:MemoryV2DerivedItem};
}

export type CenterOperation = Awaited<ReturnType<MemoryV2Service['listUndoableOperations']>>[number];
export type WorkspaceRow = MemoryV2ManagementView['workspaces'][number];
export interface CenterData {
	service: MemoryV2Service;
	host?: MemoryHost;
	context: MemoryV2Context;
	readOnly: boolean;
	busy: boolean;
	enabled: boolean;
	workspace?: WorkspaceRow;
	settings: MemoryV2SettingsView;
	records: MemoryV2Record[];
	operations: CenterOperation[];
	links: MemoryV2Relation[];
	addLink: (link:MemoryV2Relation)=>void;
	revision: number;
	run: (action: () => Promise<void>) => Promise<void>;
	refresh: () => void;
	message: (text: string) => void;
	showRecord: (id: string) => void;
	showSent: (recordId: string, requestId?: string, taskId?: string) => void;
	edit: (target: EditorTarget) => void;
	saved: (id: string, operationId?: string) => void;
	undo: (operationId: string) => void;
}

export const t = localizeUi;

export function dateText(at: number | undefined): string {
	if (at == null || !Number.isFinite(at)) return '—';
	return new Date(at).toLocaleString(uiLanguage(), { dateStyle:'medium', timeStyle:'short' });
}

export function workspaceLabel(workspace?: WorkspaceRow): string {
	if (!workspace) return tr('memory-v2-scope-conversation');
	return workspace.root ? tr('memory-v2-workspace-root') : workspace.canonicalPath.split(/[\\/]/u).filter(Boolean).at(-1) || workspace.key;
}

export function scopeLabel(type: MemoryV2ScopeType) {
	switch (type) {
		case 'workspace': return tr('memory-v2-scope-workspace');
		case 'personal': return tr('memory-v2-scope-personal');
		case 'conversation': return tr('memory-v2-scope-conversation');
		case 'task': return tr('memory-v2-visibility-task');
	}
}

export function kindLabel(kind: MemoryV2Kind) {
	switch (kind) {
		case 'cognition': return tr('memory-v2-kind-cognition');
		case 'episode': return tr('memory-v2-kind-episode');
		case 'experience': return tr('memory-v2-kind-experience');
		case 'task': return t('Task state','任务状态','任務狀態');
		case 'topic': return t('Topic','主题知识','主題知識');
	}
}

export function statusLabel(status: MemoryV2Record['status']) {
	switch (status) {
		case 'active': return t('Active','有效','有效');
		case 'disabled': return t('Disabled','已停用','已停用');
		case 'pending': return t('Needs review','待确认','待確認');
		case 'conflict': return t('Conflict','有冲突','有衝突');
		case 'invalid': return t('Invalidated','已失效','已失效');
		case 'superseded': return t('Replaced','已取代','已取代');
		case 'forgotten': return t('Forgotten','已忘记','已忘記');
		case 'purged': return t('Purged','已清除','已清除');
	}
}

export function verification(record: MemoryV2Record) {
	if (record.verification === 'invalid') return t('Source unavailable','来源失效','來源失效');
	if (record.verification === 'pending') return t('Pending verification','待核验','待驗證');
	if (record.evidenceKind === 'manual') return t('Entered manually','手工录入','手動輸入');
	if (record.evidenceKind === 'verified') return t('Verified','已核验','已驗證');
	if (record.evidenceKind === 'derived') return t('Derived view','派生视图','衍生檢視');
	return t('Unverified','未经核验','未經驗證');
}

export function recordTitle(r: MemoryV2Record) {
	if (r.status === 'forgotten' || r.status === 'purged') return statusLabel(r.status) + ' · ' + r.id.slice(-8);
	return r.title || r.summary;
}

export function loadingMode(r: MemoryV2Record) {
	if (r.status !== 'active') return statusLabel(r.status);
	if (r.verification !== 'ok') return verification(r);
	const now = Date.now();
	if (r.validity.from != null && r.validity.from > now) return t('Not yet active','尚未生效','尚未生效');
	if (r.validity.until != null && r.validity.until <= now) return t('Expired','已过期','已過期');
	return r.pinned ? t('Resident','常驻','常駐') : t('On demand','按需','按需');
}

export function reasonText(reason?: string) {
	switch (reason) {
		case 'sqlite-unavailable': return t('SQLite is unavailable on this device.','当前设备无法使用 SQLite。','目前裝置無法使用 SQLite。');
		case 'rebind-required': return t('This library needs to be rebound to this device.','需重新核对笔记库和设备绑定。','需重新核對筆記庫與裝置綁定。');
		case 'too-new': return t('The database needs a newer version of the plugin.','数据库版本较新，请升级插件。','資料庫版本較新，請升級外掛。');
		case 'migration-failed': case 'corrupt': return t('The database cannot be opened safely. The original is preserved.','数据库无法安全打开，原库已保留。','資料庫無法安全開啟，原庫已保留。');
		case 'workspace-unavailable': case 'workspace-mismatch': case 'workspace-unverified': case 'workspace-changed':
			return t('The workspace is unavailable or no longer matches.','工作区无法核验或已变更。','工作區無法驗證或已變更。');
		case 'unverified-experience-pin': return tr('memory-v2-error-unverified-experience');
		case 'manual-experience-requires-receipt': return tr('memory-v2-error-manual-experience');
		case 'conflict': case 'undo-invalid': case 'version-changed': case 'stale-target':
			return t('The version has changed. Review the new version first.','版本已变化，请先核对新版本。','版本已變更，請先核對新版本。');
		case 'denied': case 'source-excluded': case 'source-blocked': case 'blocked': case 'explicitly-denied': case 'excluded': case 'legacy-excluded':
			return t('Access is denied or the source is excluded.','未获授权或来源已被排除。','未獲授權或來源已被排除。');
		case 'source-unreadable': case 'unreadable': case 'conversation-unavailable':
			return t('Cannot read the source right now.','暂时无法读取来源。','暫時無法讀取來源。');
		case 'source-invalid': case 'changed': case 'source-changed': case 'unlocatable': case 'missing-source': case 'deleted': case 'source-deleted': case 'not-found':
			return t('The original is missing or has changed.','原始内容已不存在或已变更。','原始內容已不存在或已變更。');
		case 'read-only-view':return tr('memory-v2-readonly-hint');
		case 'inputs-invalid': case 'record-forgotten': case 'record-disabled': case 'record-changed': case 'record-updated':
			return t('A required memory is no longer current.','所依赖的记忆已失效或变更。','所依賴的記憶已失效或變更。');
		case 'history-token':return t('This preview expired or was used. Preview again.','预览已过期或已使用，请重新预览。','預覽已過期或已使用，請重新預覽。');
		case 'no-available-sources':return t('No eligible sources','没有可用的来源','沒有可用的來源');
		case 'cancelled':return t('The job was cancelled.','任务已取消。','任務已取消。');
		case 'paused':return t('The queue is paused.','队列已暂停。','佇列已暫停。');
		case 'timeout':return t('The request timed out.','请求超时。','請求逾時。');
		case 'authorization-revoked':case 'auth-revoked':case 'revoked':case 'grant-revoked':
			return t('Authorization was revoked.','授权已撤回。','授權已撤回。');
		case 'workspace-mapping-changed':return t('The destination changed. Preview the mapping again.','目标工作区已变化，请重新预览映射。','目標工作區已變更，請重新預覽對應。');
		case 'recipient-missing': case 'receiver-unavailable': case 'receiver-changed': case 'recipient-changed':
			return t('Check the model and recipient again.','请重新核对模型和接收方。','請重新核對模型與接收方。');
		case 'input-budget': return t('The input exceeds the budget.','输入超出预算。','輸入超出預算。');
		case 'daily-limit': case 'monthly-limit': return t('Call limit reached.','已达到调用限额。','已達呼叫限額。');
		case 'unknown-dispatch': return t('Delivery is uncertain. Automatic retries are blocked.','派发结果不明，已阻止自动重发。','傳送結果不明，已阻止自動重送。');
		case 'candidate-unrecoverable': return t('Some conclusions could not be recovered from the source.','部分结论无法根据原文还原。','部分結論無法根據原文還原。');
		case 'unavailable': return t('Service unavailable','服务不可用','服務無法使用');
		case 'confirmation-required': return t('Preview and confirm first.','请先预览并确认。','請先預覽並確認。');
		case 'workspace-unmapped': return t('Map the original workspace first.','需先映射旧工作区。','需先對應舊工作區。');
		case 'legacy-pending-transaction': return t('Unfinished legacy transaction','旧库有未完成的变更','舊庫有未完成的變更');
		case 'dependency-invalidated': return t('A required memory is inactive or expired. It cannot be used for this change.','依赖前提当前未生效或已过期，无法应用这项更改。','依賴的前提尚未生效或已過期，無法套用這項變更。');
		case 'verification-invalid': case 'verification-pending': return t('Source verification failed or is still pending.','来源核验失败或尚未完成。','來源驗證失敗或尚未完成。');
		case 'source-unverified': case 'experience-unverified': return t('Review the original evidence first.','需先核对原始依据。','需先核對原始依據。');
		case 'preference-needs-shared-confirm': return t('Sharing needs confirmation.','共享需确认。','分享需確認。');
		case 'not-selected': return t('Outside the selection','不在选择范围内','不在選取範圍內');
		case 'master-off': case 'feature-disabled': return t('This feature is off.','该功能已关闭。','該功能已關閉。');
		case 'invalid': return t('Check the content, scope and dates.','请核对内容、范围和日期。','請核對內容、範圍與日期。');
		case '常驻已关闭': return t('Resident block off','常驻已关闭','常駐已關閉');
		case '快速召回已关闭': return t('Recall off','快速召回已关闭','快速召回已關閉');
		case '上下文容量不足':return t('Request budget exceeded','请求容量不足','請求容量不足');
		case '召回已满': return t('Recall item limit','召回已满','召回已滿');
		case '常驻超额': return t('Resident budget exceeded','常驻超额','常駐超額');
		case '召回超额': return t('Recall budget exceeded','召回超额','召回超額');
		default: return t('Not available. Review the source and permissions.','当前不可用，请核对来源与权限。','目前無法使用，請核對來源與權限。')
			+ (reason && /^[a-z][a-z0-9-]{1,54}$/u.test(reason) ? ' (' + reason + ')' : '');
	}
}

export function centerError(error: unknown) {
	if (error instanceof MemoryV2Error) {
		const reason = error.details?.reason;
		return reasonText(typeof reason === 'string' ? reason : error.code);
	}
	return t('Could not complete the operation. Refresh and try again.','操作未完成，请刷新后重试。','操作未完成，請重新整理後再試。');
}

// 重新切换目标时，旧异步结果既不展示也不能用作新目标的写入依据。
export function useRead<T>(load: (() => Promise<T>) | undefined, delay = 0) {
	const [snapshot,setSnapshot] = useState<{ load: typeof load; value?: T; error?: string }>();
	useEffect(() => {
		if (!load) return;
		let active = true;
		const timer = window.setTimeout(() => {
			void load().then(value => { if (active) setSnapshot({ load, value }); },
				error => { if (active) setSnapshot({ load, error:centerError(error) }); });
		},delay);
		return () => { active = false; window.clearTimeout(timer); };
	},[load,delay]);
	return snapshot?.load === load ? snapshot : undefined;
}

export function Action({icon,children,onClick,disabled=false,danger=false}: {
	icon?: string; children: ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean;
}) {
	return <Button variant={danger ? 'danger' : 'ghost'} size="sm" disabled={disabled} onClick={onClick}>
		{icon && <Icon name={icon} />}{children}
	</Button>;
}

export function Check({label,checked,onChange,disabled}: {
	label:string; checked:boolean; onChange:(next:boolean)=>void; disabled?:boolean;
}) {
	return <label className="mvc-check"><Checkbox aria-label={label} checked={checked} disabled={disabled}
		onChange={e=>onChange(e.currentTarget.checked)}/>{label}</label>;
}

export function Budget({block, data}: {block:'resident'|'recall'; data:MemoryV2BudgetPreview}) {
	const label = block === 'resident' ? tr('memory-v2-preview-budget',{used:data.usedTokens,cap:data.capTokens})
		: tr('memory-v2-preview-recall-budget',{used:data.usedTokens,cap:data.capTokens});
	return <div className="mvc-budget">
		<span>{label}</span>
		<meter aria-label={label} min={0} max={data.capTokens} value={data.usedTokens}/>
		<small>{!data.blockEnabled ? t('Off','已关闭','已關閉') :
			t('Remaining','余量','剩餘') + ' ' + Math.max(data.capTokens-data.usedTokens,0)}
			{' · '}{t('Omitted','未装入','未載入')} {data.overflow.length}</small>
	</div>;
}
