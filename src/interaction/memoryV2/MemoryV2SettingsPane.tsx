import { settingsStyles } from './settingsStyles';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { BudgetSection } from './SettingsBudget';
import { ConfirmAction, Section, SettingRow, SettingSwitch } from './SettingsControls';
import {
	applyAction, issueText, loadSettings, resetAuxiliary, SettingsError, ui,
	type SettingsAction, type SettingsPanel, type SettingsProps, type SettingsSnapshot,
} from './SettingsData';
import { IndexSection } from './SettingsIndex';
import { auxiliaryPresent, setMaster } from './SettingsMaster';
import { ModelSections } from './SettingsModels';
import { UsageSection } from './SettingsUsage';

function VaultControl({ panel }: { panel: SettingsPanel }) {
	const { view, locked, busy, apply, canSaveOptions, plugin } = panel;
	const enabled = view.library.masterEnabled;
	const hasAuxiliary = auxiliaryPresent(panel);
	const canEnable = canSaveOptions && plugin.runtime === 'v2' && !hasAuxiliary;
	const turnOff = () => apply(mutation => setMaster(panel, mutation, false));
	const turnOn = () => apply(mutation => setMaster(panel, mutation, true));
	return <div className="smv2-vault">
		<SettingRow title={ui('Long-term memory · entire vault', '长期记忆 · 整个库', '長期記憶 · 整個儲存庫')}
			note={ui('One-turn opt-outs take priority. Disabling memory keeps records and budgets.',
				'本轮临时关闭优先于所有设置。关闭长期记忆会保留记录和预算。', '本輪暫時關閉優先於所有設定。關閉長期記憶會保留記錄和預算。')}>
			<strong className="smv2-state" data-active={enabled}>{enabled ? ui('On', '已开启', '已開啟') : ui('Off', '已关闭', '已關閉')}</strong>
			{!locked && (enabled
				? <ConfirmAction danger label={ui('Disable & revoke', '关闭并撤权', '關閉並撤權')} disabled={busy} onAccept={turnOff}
					question={ui('Stop automatic reads and writes for this vault, cancel pending deliveries and revoke permissions? Already sent content cannot be recalled.',
						'停止本库自动读写，取消待发送内容并撤回授权？已发送的内容无法收回。', '停止本庫自動讀寫，取消待傳送內容並撤回授權？已傳送的內容無法收回。')} />
				: <ConfirmAction primary label={ui('Enable V2', '开启 V2', '開啟 V2')} disabled={busy || !canEnable} onAccept={turnOn}
					question={ui('Allow V2 to read and save memory for this vault? Eligible summaries can be sent to each chat’s active model. Other models and source excerpts require separate consent.',
						'允许 V2 在本库读取和保存记忆？符合条件的短文可发给各次对话实际使用的模型。其他模型和原文摘录须另行授权。',
						'允許 V2 在本庫讀取和儲存記憶？符合條件的短文可傳送給各次對話實際使用的模型。其他模型和原文摘錄須另行授權。')} />)}
		</SettingRow>
		{!enabled && hasAuxiliary && !locked && <SettingRow title={ui('Prior permissions', '残留许可', '殘留許可')}
			note={ui('Clear excerpt and skill permissions before enabling memory.', '开启记忆前须清除残留的原文和技能许可。', '開啟記憶前須清除殘留的原文和技能許可。')}>
			<ConfirmAction label={ui('Clear permissions', '清除许可', '清除許可')} danger disabled={busy || !canSaveOptions}
				question={ui('Remove the remaining permissions? This will keep memory off.', '撤回残留许可并保持记忆关闭？', '撤回殘留許可並保持記憶關閉？')}
				onAccept={() => apply(async ({ options }) => { await options(resetAuxiliary(plugin)); })} />
		</SettingRow>}
		{!enabled && <p>{ui('Automatic loading, learning and deep recall are off. You can still edit the settings.',
			'自动加载、学习和深度回忆已停用。仍可调整配置。', '自動載入、學習和深度回憶已停用。仍可調整設定。')}</p>}
	</div>;
}

function SettingsContent(props: SettingsProps) {
	const { service, host, readOnly } = props;
	const latest = useRef(props);
	latest.current = props;
	const mounted = useRef(false);
	const generation = useRef(0);
	const saving = useRef(false);
	const [snapshot, setSnapshot] = useState<SettingsSnapshot>();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
	const [failure, setFailure] = useState<string>();

	const refresh = useCallback(async () => {
		const sequence = ++generation.current;
		try {
			const next = await loadSettings(latest.current);
			if (mounted.current && generation.current === sequence) {
				setSnapshot(next);
				setFailure(undefined);
			}
		} catch (error) {
			if (mounted.current && generation.current === sequence) {
				setSnapshot(undefined);
				setFailure(issueText(error instanceof SettingsError ? error : new SettingsError('unavailable')));
			}
		}
	}, []);
	useEffect(() => {
		mounted.current = true;
		setSnapshot(undefined);
		void refresh();
		const unsubscribe = service.subscribe(change => {
			if (change.kind === 'settings' && !saving.current) {
				setNotice(undefined);
				void refresh();
			}
		});
		return () => {
			mounted.current = false;
			generation.current++;
			unsubscribe();
		};
	}, [service, host, readOnly, refresh]);

	function apply(action: SettingsAction) {
		if (!snapshot || snapshot.locked || !mounted.current || saving.current) return;
		saving.current = true;
		const sequence = ++generation.current;
		const active = () => mounted.current && sequence === generation.current;
		setBusy(true);
		setNotice(undefined);
		void (async () => {
			try {
				const message = await applyAction(props, snapshot, action, active);
				if (active()) setNotice({ text: message || ui('Settings saved.', '设置已保存。', '設定已儲存。') });
			} catch (error) {
				if (active()) setNotice({ text: issueText(error), error: true });
			} finally {
				const update = active();
				if (update) await refresh();
				saving.current = false;
				if (mounted.current) {
					setBusy(false);
					if (update) latest.current.onChanged?.();
				}
			}
		})();
	}
	const retry = <Button disabled={busy} onClick={() => { setNotice(undefined); void refresh(); }}>{ui('Refresh', '刷新', '重新整理')}</Button>;
	if (!snapshot) return <div className="smv2-settings" role="status">
		<style>{settingsStyles}</style>
		{notice?.error && <p role="alert">{notice.text}</p>}
		{failure ? <>{failure} {retry}</> : ui('Loading settings…', '正在加载设置…', '正在載入設定…')}
	</div>;
	const canSaveOptions = Boolean(!snapshot.locked && host?.saveMemoryV2Options && snapshot.plugin.runtime === 'v2');
	const panel: SettingsPanel = { ...props, ...snapshot, busy, apply, canSaveOptions };
	return <div className="smv2-settings" aria-busy={busy}>
		<style>{settingsStyles}</style>
		<div className="smv2-topline">
			<div role={notice?.error ? 'alert' : 'status'}>{busy ? ui('Saving…', '正在保存…', '正在儲存…') : notice?.text}</div>
			{retry}
		</div>
		{!canSaveOptions && <p role="note">{issueText(new SettingsError(snapshot.locked ? 'readOnly' : 'host'))}</p>}
		<VaultControl panel={panel} />
		<BudgetSection panel={panel} />
		<Section title={ui('Chat originals', '聊天原话', '聊天原文')} summary={ui(
			'On-demand keyword search in other chats in the current workspace. No chat embeddings.',
			'按需检索当前工作区其他会话的关键词，不对聊天原文做向量化。',
			'按需搜尋目前工作區其他對話的關鍵字，不對聊天原文做向量化。')}>
			<SettingSwitch title={ui('Search chat originals', '检索聊天原话', '搜尋聊天原文')}
				note={ui('New agent tasks may look up messages even without a saved memory. The chat model needs excerpt access. Deep recall also needs excerpt access for its own model.',
					'新任务可以查找尚未提炼成记忆的消息。须授权当前聊天模型读取原文摘录，深度回忆还须单独授权其模型读取摘录。',
					'新任務可以查找尚未提煉成記憶的訊息。須授權目前聊天模型讀取原文摘錄，深度回憶還須另行授權其模型讀取摘錄。')}
				checked={snapshot.view.library.historyEnabled} disabled={snapshot.locked || busy || !snapshot.view.library.masterEnabled}
				onChange={historyEnabled => apply(async ({ library }) => { await library({ historyEnabled }); })} />
			{snapshot.view.library.historyEnabled && <SettingSwitch title={ui('Include archived chats', '包含归档会话', '包含已封存對話')}
				checked={snapshot.view.library.historyArchived} disabled={snapshot.locked || busy || !snapshot.view.library.masterEnabled}
				onChange={historyArchived => apply(async ({ library }) => { await library({ historyArchived }); })} />}
		</Section>
		<IndexSection panel={panel} />
		<ModelSections panel={panel} />
		<UsageSection panel={panel} />
	</div>;
}

export function MemoryV2SettingsPane(props: SettingsProps) {
	const { context: c, readOnly } = props;
	// 切换身份或工作区时销毁草稿、待确认动作和订阅，避免把上个视图的选择带入新视图。
	const key = JSON.stringify([c.actor, c.workspace?.mode, c.workspace?.path, c.workspace?.version, c.workspaceBinding?.key,
		c.managementViewWorkspaceKey, c.entry, c.conversationId, c.conversationKind, c.taskId, c.targetVersion, readOnly]);
	return <SettingsContent key={key} {...props} />;
}
