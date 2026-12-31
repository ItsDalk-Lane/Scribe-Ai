import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Select, SelectOption } from '../../ui/Select';
import { selectUiText } from '../uiLanguage';
import { ConfirmAction, SettingRow } from './SettingsControls';
import {
	actualRoute, assertRoute, modelKey, modelList, names, permission, publicRoute, replaceModel, resetAuxiliary,
	routeFor, selectedModel, SettingsError, ui, type Model, type Purpose, type SettingsPanel,
} from './SettingsData';
import { displayLimits, noQuota } from './SettingsLimits';
import { priceText } from './SettingsUsage';

export function permitted(panel: SettingsPanel, purpose: Purpose) {
	const lib = panel.view.library;
	switch (purpose) {
		case 'deep': return lib.deepEnabled && lib.deepAuthorized;
		case 'extract': case 'consolidate': return !!actualRoute(panel,purpose);
	}
}

function material(purpose: Purpose) {
	switch (purpose) {
		case 'extract': case 'consolidate': return '';
		case 'deep': return ui(
			'The current question and authorized evidence selected for deep recall. Source excerpts require separate consent.',
			'向深度模型发送当前问题和筛选出的获准证据，用于深度回忆。来源原文须另行授权。',
			'向深度模型傳送目前問題和篩選出的獲准證據，用於深度回憶。來源原文須另行授權。');
	}
}

export function unavailableReason(panel: SettingsPanel, purpose: Purpose) {
	const group = purpose === 'deep' ? 'deep' : 'background';
	if (!panel.view.library.masterEnabled) return ui('Memory is off.', '记忆已关闭。', '記憶已關閉。');
	if (!selectedModel(panel.plugin, purpose)) return ui('No model selected. There is no fallback model.', '尚未选择模型，不会回退到其他模型。', '尚未選擇模型，不會改用其他模型。');
	if (!publicRoute(actualRoute(panel, purpose))) return ui(
		'Confirm the model and connection in model settings. The destination cannot be verified.',
		'接收方无法核对，请在模型设置中检查模型及连接。', '接收方無法核對，請在模型設定中檢查模型及連線。');
	if (panel.plugin.deep?.paused) return ui('Paused. Resume to allow calls.', '已暂停，恢复后才允许调用。', '已暫停，恢復後才允許呼叫。');
	if (group==='deep' && noQuota(panel.plugin, group)) return ui('A saved call limit is zero.', '已保存的次数限额为零。', '已儲存的次數限制為零。');
	if (!permitted(panel, purpose)) return ui('Requires separate consent.', '需要单独授权。', '需要單獨授權。');
	return undefined;
}

// 只取消当前管理上下文可见的待办。其他接收方、其他用途及本地索引不受单项撤销影响。
export async function cancelVisible(panel: SettingsPanel, purpose?: Purpose) {
	if (purpose === 'deep') return;
	for (const job of await panel.service.backgroundListJobs(panel.context)) {
		if (job.kind === 'index' || !['queued', 'running', 'waiting-model'].includes(job.status)) continue;
		const extraction = job.kind === 'extract' || job.kind === 'reconcile';
		if (!purpose || (purpose === 'extract') === extraction) await panel.service.backgroundCancel(job.id, panel.context);
	}
}

function displayModel(panel: SettingsPanel, choice: Model) {
	const provider = panel.host?.services.settings.communication.providerNames?.[choice.providerId] ?? choice.providerId;
	return provider + ' · ' + choice.model;
}

function RecipientPicker({ panel, purpose, saved, choices, onChange, value }: {
	panel: SettingsPanel; purpose: Purpose; saved: Model | null; choices: Model[]; onChange: (key: string) => void; value: string;
}) {
	const { host, apply, busy, canSaveOptions, plugin } = panel;
	const selected = choices.find(item => modelKey(item) === value) ?? null;
	const proposed = routeFor(host, selected);
	const target = publicRoute(proposed);
	const edited = value !== modelKey(saved);
	const clearing = value === 'none';
	const title = selectUiText(names[purpose]);
	const unavailable = saved && !choices.some(item => modelKey(item) === modelKey(saved));
	const noSelection = ui('No model', '不使用模型', '不使用模型');
	const change = () => apply(async ({ library, options }) => {
		const confirm = () => { if (!clearing) assertRoute(proposed, routeFor(host, selected)); };
		await library(permission(purpose, false), confirm);
		await cancelVisible(panel, purpose);
		await options(replaceModel(plugin, purpose, selected), confirm);
		return ui('Selection saved. Permission is off.', '模型选择已保存，当前未授权。', '模型選擇已儲存，目前未授權。');
	});
	return <>
		<SettingRow title={ui('Model', '模型', '模型')} note={!choices.length &&
			ui('Enable a text model in model settings first.', '请先在模型设置中启用文本模型。', '請先在模型設定中啟用文字模型。')}>
			<Select value={value} aria-label={title + ' · ' + ui('Model', '模型', '模型')} disabled={!canSaveOptions || busy}
				onValueChange={key => { if (key !== null) onChange(key); }}>
				<SelectOption value="none">{noSelection}</SelectOption>
				{unavailable && saved && <SelectOption value={modelKey(saved)} disabled>{displayModel(panel, saved) + ui(' (unavailable)', '（不可用）', '（無法使用）')}</SelectOption>}
				{choices.map(choice => <SelectOption key={modelKey(choice)} value={modelKey(choice)}>{displayModel(panel, choice)}</SelectOption>)}
			</Select>
		</SettingRow>
		{edited && <div className="smv2-proposal">
			<p>{ui('Proposed destination', '待保存的接收方', '待儲存的接收方')} · {clearing ? noSelection : target ?? ui('Cannot verify', '无法核对', '無法核對')}</p>
			{selected && <p>{priceText(panel, selected)}</p>}
			<div className="smv2-actions">
				<ConfirmAction label={ui('Save selection', '保存选择', '儲存選擇')} disabled={busy || !canSaveOptions || (!clearing && !target)}
					question={title + ' · ' + (target ?? noSelection) + ' · ' + ui(
						'Revoke prior access for this purpose and stop pending work? A new model needs new consent.',
						'撤回该用途原授权，停止待处理任务？更换后需重新授权。', '撤回該用途原授權，停止待處理工作？更換後需重新授權。')}
					onAccept={change} />
				<Button disabled={busy} onClick={() => onChange(modelKey(saved))}>{ui('Discard', '放弃修改', '捨棄變更')}</Button>
			</div>
		</div>}
	</>;
}

export function Recipient({ panel, purpose }: { panel: SettingsPanel; purpose: Purpose }) {
	const { view, plugin, locked, busy, canSaveOptions, apply } = panel;
	const lib = view.library;
	const title = selectUiText(names[purpose]);
	const saved = selectedModel(plugin, purpose);
	const [draft, setDraft] = useState(modelKey(saved));
	const changed = modelKey(saved) !== draft;
	const choices = modelList(panel.host);
	const route = actualRoute(panel, purpose);
	const destination = publicRoute(route);
	const granted = permitted(panel, purpose);
	const auxiliary = (purpose === 'deep' && plugin.deep?.originalTextAuthorized) ||
		(purpose === 'consolidate' && plugin.background?.skillsEnabled);
	const canRevoke = auxiliary || lib.deepAuthorized || lib.deepEnabled;
	const limits = displayLimits(plugin, 'deep');
	const cost = priceText(panel, saved);
	const reason = unavailableReason(panel, purpose);
	const allow = () => apply(async ({ library }) => {
		const confirm = () => assertRoute(route, actualRoute(panel, purpose));
		await library(permission(purpose, true), confirm);
		try { confirm(); } catch {
			await library(permission(purpose, false));
			throw new SettingsError('route');
		}
	});
	const revoke = () => apply(async ({ library, options }) => {
		await library(permission(purpose, false));
		await cancelVisible(panel, purpose);
		if (auxiliary && canSaveOptions) await options(resetAuxiliary(plugin, purpose));
	});
	return <article className="smv2-recipient">
		<div className="smv2-heading">
			<strong>{title}</strong>
			<span className="smv2-state" data-active={granted && !reason}>
				{granted ? ui('Authorized', '已授权', '已授權') : ui('Not authorized', '未授权', '未授權')}
			</span>
		</div>
		<p>{material(purpose)}</p>
		{!locked && <RecipientPicker panel={panel} purpose={purpose} saved={saved} choices={choices} value={draft} onChange={setDraft} />}
		<div className="smv2-destination">
			<strong>{ui('Current destination', '当前接收方', '目前接收方')}</strong>
			<span>{destination ?? (saved ? displayModel(panel, saved) + ui(' · unverified', ' · 无法核对', ' · 無法核對') : '—')}</span>
			<span>{limits}</span>
			<span>{cost}</span>
		</div>
		{reason && <p role="note">{reason}</p>}
		{!granted && auxiliary && <p>{ui('Clear the remaining permission before reauthorizing.', '请先撤回残留许可，再重新授权。', '請先撤回殘留許可，再重新授權。')}</p>}
		{!locked && <div className="smv2-actions">
			{!granted && <ConfirmAction primary label={ui('Authorize & enable', '授权并启用', '授權並啟用')}
				disabled={!canSaveOptions || busy || changed || !lib.masterEnabled || !destination || Boolean(auxiliary) ||
					Boolean(plugin.deep?.paused) || noQuota(plugin,'deep')}
				question={[title, material(purpose), destination, limits, cost, ui(
					'Allow this destination for eligible tasks across this vault? Network requests may incur charges.',
					'允许本库符合条件的任务使用此接收方？网络请求可能产生费用。', '允許本庫符合條件的任務使用此接收方？網路請求可能產生費用。',
				)].join(' · ')} onAccept={allow} />}
			{canRevoke && <ConfirmAction danger label={ui('Revoke', '撤回授权', '撤回授權')} disabled={busy}
				question={title + ' · ' + ui('Disable this purpose and invalidate previous access? Already sent content cannot be recalled.',
					'关闭该用途并使旧授权失效？已发送的内容无法收回。', '關閉該用途並使舊授權失效？已傳送的內容無法收回。')} onAccept={revoke} />}
		</div>}
	</article>;
}

export function OrganizerPicker({panel}:{panel:SettingsPanel}) {
	const {plugin,host,apply,busy,canSaveOptions}=panel;
	const choices=modelList(host);
	const selected=plugin.background?.model ?? null;
	const title=ui('Memory organization model','记忆整理模型','記憶整理模型');
	return <SettingRow title={title} note={selected && !actualRoute(panel,'consolidate') &&
		ui('Model or connection unavailable','模型或连接不可用','模型或連線無法使用')}>
		<Select aria-label={title} disabled={busy || !canSaveOptions} value={modelKey(selected)} onValueChange={key=>{
			if(key===null) return;
			const model=choices.find(choice=>modelKey(choice)===key) ?? null;
			apply(async ({options})=>options(replaceModel(plugin,'consolidate',model)));
		}}>
			<SelectOption value="none">{ui('No model','未选择模型','未選擇模型')}</SelectOption>
			{selected && !choices.some(item=>modelKey(item)===modelKey(selected)) &&
				<SelectOption value={modelKey(selected)} disabled>{displayModel(panel,selected)}</SelectOption>}
			{choices.map(choice=><SelectOption key={modelKey(choice)} value={modelKey(choice)}>{displayModel(panel,choice)}</SelectOption>)}
		</Select>
	</SettingRow>;
}
