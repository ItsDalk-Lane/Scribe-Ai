import { normalizeRecipientBinding } from '../../orchestration/memoryV2/grants';
import { ConfirmAction, Section, SettingRow, SettingSwitch } from './SettingsControls';
import {
	actualRoute, assertRoute, modelKey, publicRoute, routeFor, selectedModel, ui, type Purpose, type SettingsPanel,
} from './SettingsData';
import { Limits, type Group } from './SettingsLimits';
import { Recipient, unavailableReason } from './SettingsRecipients';

function Pause({ panel, group }: { panel: SettingsPanel; group: Group }) {
	const { plugin, busy, locked, canSaveOptions, apply } = panel;
	const background = group === 'background';
	const paused = Boolean(plugin[group]?.paused);
	const title = background ? ui('Background queue', '后台队列', '背景佇列') : ui('Deep recall requests', '深度回忆请求', '深度回憶請求');
	const save = () => apply(async ({ options }) => {
		// 宿主完成持久化后通知队列暂停或恢复，避免提前恢复尚未保存的任务。
		if (background) await options({ ...plugin, background: { extractModel: null, consolidateModel: null, ...plugin.background, paused: !paused } });
		else await options({ ...plugin, deep: { model: null, ...plugin.deep, paused: !paused } });
	});
	return <SettingRow title={title} note={background
		? ui('Pausing keeps permissions, interrupts current background work and also delays local index maintenance.',
			'暂停保留授权，会中断正在进行的后台任务，也会延后本地索引维护。',
			'暫停保留授權，會中斷進行中的背景工作，也會延後本機索引維護。')
		: ui('Pausing blocks new calls. Revoke access to cancel running deep recall tasks.',
			'暂停阻止后续调用。若需取消运行中的深度任务，请撤回授权。',
			'暫停會阻擋後續呼叫。若要取消執行中的深度工作，請撤回授權。')}>
		{paused && <strong className="smv2-state">{ui('Paused', '已暂停', '已暫停')}</strong>}
		{!locked && <ConfirmAction label={paused ? ui('Resume', '恢复', '恢復') : ui('Pause', '暂停', '暫停')}
			question={title + ' · ' + (paused ? ui(
				'Resume permitted work within the saved limits? Authorized requests may incur charges.',
				'在授权和限额内恢复执行？已授权请求可能产生费用。', '在授權和限制內恢復執行？已授權請求可能產生費用。',
			) : ui('Pause now? Already sent content cannot be recalled.', '立即暂停？已发出的内容无法收回。', '立即暫停？已傳送的內容無法收回。'))}
			disabled={busy || !canSaveOptions} onAccept={save} />}
	</SettingRow>;
}

type ConsentKind = 'chat' | 'deep' | 'skills';

function chatRecipient(panel: SettingsPanel) {
	if (panel.context.recipient) return normalizeRecipientBinding(panel.context.recipient);
	return routeFor(panel.host, panel.host?.services.settings ?? null);
}

function Consent({ panel, kind }: { panel: SettingsPanel; kind: ConsentKind }) {
	const { busy, locked, plugin, apply, canSaveOptions, view } = panel;
	const active = Boolean(kind === 'chat' ? plugin.originalTextAuthorized : kind === 'deep'
		? plugin.deep?.originalTextAuthorized : plugin.background?.skillsEnabled);
	const purpose = kind === 'skills' ? 'consolidate' : 'deep';
	const route = () => kind === 'chat' ? chatRecipient(panel) : actualRoute(panel, purpose);
	const expected = route();
	const target = publicRoute(expected);
	const title = kind === 'chat' ? ui('Source excerpts for the chat model', '向主对话模型发送来源原文', '向主對話模型傳送來源原文')
		: kind === 'deep' ? ui('Source excerpts for deep recall', '向深度模型转交原文', '向深度模型轉交原文')
			: ui('Skill suggestions', '技能建议', '技能建議');
	const explanation = kind === 'chat' ? ui(
		'Vault-wide permission for verified excerpts, subject to each task’s actual chat recipient and source permissions. Local viewing is independent. Current or default model shown.',
		'允许本库在任务接收方和来源许可均有效时向主对话模型发送已核验摘录。本地查看无需此授权。下方为当前或默认模型，每项任务以实际接收方为准。',
		'允許本庫在工作接收方和來源許可均有效時向主對話模型傳送已核驗摘錄。本機檢視無需此授權。下方為目前或預設模型，每項工作以實際接收方為準。',
	) : kind === 'deep' ? ui(
		'Only verified, permitted excerpts can be forwarded to this deep model. To stop billable calls too, revoke the deep recall model permission separately.',
		'只向该深度模型转交已核验且获准的摘录。撤回原文许可后仍可能产生模型费用。如需停止调用，请另行撤回深度回忆模型授权。',
		'僅向該深度模型轉交已核驗且獲准的摘錄。撤回原文許可後仍可能產生模型費用。若要停止呼叫，請另行撤回深度回憶模型授權。',
	) : ui(
		'Allow the consolidation model to propose reusable skills from independent evidence. Each proposal requires manual review before use.',
		'允许整理模型根据独立实证提出技能建议。须经人工审核才会生效。',
		'允許整理模型根據獨立實證提出技能建議。須經人工審核才會生效。',
	);
	const reason = kind === 'chat' ? (!view.library.masterEnabled ? ui('Memory is off.', '长期记忆已关闭。', '長期記憶已關閉。')
		: !target ? ui('No verifiable chat destination.', '无法核对主模型接收方。', '無法核對主模型接收方。') : undefined)
		: unavailableReason(panel, purpose);
	const save = () => apply(async ({ options }) => {
		const confirm = () => { if (!active) assertRoute(expected, route()); };
		if (kind === 'chat') await options({ ...plugin, originalTextAuthorized: !active }, confirm);
		else if (kind === 'deep') await options({ ...plugin, deep: { model: null, ...plugin.deep, originalTextAuthorized: !active } }, confirm);
		else await options({ ...plugin, background: { extractModel: null, consolidateModel: null, ...plugin.background, skillsEnabled: !active } }, confirm);
	});
	return <SettingRow title={title} note={<>
		{explanation}
		{target && <span className="smv2-route">{target}</span>}
		{reason && <span className="smv2-route">{reason}</span>}
	</>}>
		<span className="smv2-state" data-active={active && !reason}>{active ? ui('Authorized', '已授权', '已授權') : ui('Off', '已关闭', '已關閉')}</span>
		{!locked && <ConfirmAction danger={active} label={active ? ui('Revoke', '撤回', '撤回') : ui('Authorize', '授权', '授權')}
			disabled={busy || !canSaveOptions || (!active && (Boolean(reason) || !target))}
			question={[title, explanation, target, active ? ui('Revoke permission? Prior sends cannot be recalled.',
				'确认撤回？此前发送的内容无法收回。', '確認撤回？先前傳送的內容無法收回。')
				: ui('Allow this use? Requests may incur charges.', '确认允许？模型请求可能产生费用。', '確認允許？模型請求可能產生費用。')].filter(Boolean).join(' · ')}
			onAccept={save} />}
	</SettingRow>;
}

function ParallelRecall({ panel }: { panel: SettingsPanel }) {
	const { view, plugin, busy, apply, canSaveOptions } = panel;
	const reason = !view.effective.recallEnabled ? ui(
		'Automatic recall is off here. Use a synchronous reply or cancel the request.',
		'此处已关闭自动召回。请改为等待当次回执，或取消请求。', '此處已關閉自動召回。請改為等候當次回覆，或取消請求。',
	) : unavailableReason(panel, 'deep');
	const enabled = Boolean(plugin.deep?.parallel);
	return <SettingSwitch title={ui('Parallel deep recall', '并行深度回忆', '並行深度回憶')}
		note={reason ?? ui('Results may join an existing later request in this task within the recall budget. No new chat request is created just for delivery.',
			'结果可在本任务后续已有请求中按动态预算加入，不会为投递单独新建对话请求。',
			'結果可在本工作後續已有請求中依動態預算加入，不會為投遞單獨新增對話請求。')}
		checked={enabled} disabled={busy || !canSaveOptions || (!enabled && Boolean(reason))}
		onChange={parallel => apply(async ({ options }) => { await options({ ...plugin, deep: { model: null, ...plugin.deep, parallel } }); })} />;
}

export function ModelSections({ panel }: { panel: SettingsPanel }) {
	const { plugin } = panel;
	const row = (purpose: Purpose) => <Recipient key={purpose + modelKey(selectedModel(plugin, purpose))} purpose={purpose} panel={panel} />;
	const paused = ui('Paused', '已暂停', '已暫停');
	return <>
		<Section title={ui('Chat model & sources', '主对话与来源', '主對話與來源')}>
			<Consent kind="chat" panel={panel} />
		</Section>
		<Section title={ui('Background learning', '后台学习', '背景學習')}
			summary={plugin.background?.paused ? paused : ui('Extraction · consolidation', '提取 · 整理', '擷取 · 整理')}>
			<Pause group="background" panel={panel} />
			{row('extract')}
			{row('consolidate')}
			<Consent kind="skills" panel={panel} />
			<Limits group="background" panel={panel} />
		</Section>
		<Section title={ui('Deep recall', '深度回忆', '深度回憶')}
			summary={plugin.deep?.paused ? paused : plugin.deep?.model?.model ?? ui('No model', '未选择模型', '未選擇模型')}>
			<Pause group="deep" panel={panel} />
			{row('deep')}
			<Consent kind="deep" panel={panel} />
			<ParallelRecall panel={panel} />
			<Limits group="deep" panel={panel} />
		</Section>
	</>;
}
