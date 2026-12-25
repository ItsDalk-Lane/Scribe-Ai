import { useState } from 'react';
import { Button } from '../../ui/Button';
import { normalizeMemoryV2Settings, type MemoryV2PluginSettings } from '../../orchestration/memoryV2/settings';
import { IntegerInput, integer, Section } from './SettingsControls';
import { ui, type SettingsPanel } from './SettingsData';

export type Group = 'background' | 'deep';
const defaults = normalizeMemoryV2Settings({ runtime: 'v2', background: {}, deep: {} });

function fields(group: Group) {
	const common = [
		{ key: 'dailyLimit', min: 0, max: 1_000, label: ui('Calls per day', '每日次数', '每日次數') },
		{ key: 'monthlyLimit', min: 0, max: 100_000, label: ui('Calls per month', '每月次数', '每月次數') },
		{ key: 'maxInputBytes', min: 64, max: 500_000, label: ui('Input per call', '每次输入上限', '每次輸入上限'), unit: 'B' },
		{ key: 'maxOutputTokens', min: 64, max: 100_000, label: ui('Output per call', '每次输出上限', '每次輸出上限'), unit: 'Token' },
		{ key: 'timeoutMs', min: 1_000, max: 600_000, label: ui('Timeout', '超时', '逾時'), unit: 'ms' },
	] as const;
	return group === 'background' ? common : [
		{ key: 'taskLimit', min: 0, max: 1_000, label: ui('Calls per task', '每项任务次数', '每項任務次數') },
		...common,
		{ key: 'resultBudgetTokens', min: 200, max: 8_000, label: ui('Result budget', '结果预算', '結果預算'), unit: 'Token' },
	] as const;
}

function currentLimits(plugin: MemoryV2PluginSettings, group: Group) {
	const saved = { ...defaults[group], ...plugin[group] };
	return Object.fromEntries(fields(group).map(({ key }) => [key, String(saved[key as keyof typeof saved])]));
}

export function noQuota(plugin: MemoryV2PluginSettings, group: Group) {
	const limits = currentLimits(plugin, group);
	return limits.dailyLimit === '0' || limits.monthlyLimit === '0' || limits.taskLimit === '0';
}

export function displayLimits(plugin: MemoryV2PluginSettings, group: Group) {
	const limits = currentLimits(plugin, group);
	return [
		...(group === 'deep' ? [limits.taskLimit + ui(' / task', ' 次/任务', ' 次/任務')] : []),
		limits.dailyLimit + ui(' / day', ' 次/日', ' 次/日'),
		limits.monthlyLimit + ui(' / month', ' 次/月', ' 次/月'),
		ui('In', '输入', '輸入') + ' ≤ ' + limits.maxInputBytes + ' B',
		ui('Out', '输出', '輸出') + ' ≤ ' + limits.maxOutputTokens + ' Token',
		limits.timeoutMs + ' ms',
	].join(' · ');
}

function LimitForm({ panel, group, saved }: { panel: SettingsPanel; group: Group; saved: Record<string, string> }) {
	const { plugin, canSaveOptions, busy, locked, apply } = panel;
	const [draft, setDraft] = useState(saved);
	const inputs = fields(group);
	const invalid = inputs.some(field => integer(draft[field.key] ?? '', field) === undefined);
	const edited = inputs.some(field => draft[field.key] !== saved[field.key]);
	const disabled = busy || !canSaveOptions;
	function save() {
		if (invalid || !edited || disabled) return;
		const values = Object.fromEntries(inputs.map(field => [field.key, integer(draft[field.key] ?? '', field)]));
		apply(async ({ options }) => {
			if (group === 'deep') {
				await options({ ...plugin, deep: { model: null, ...plugin.deep, ...values } });
				return ui('Deep recall limits saved.', '深度回忆限额已保存。', '深度回憶限制已儲存。');
			}
			await options({ ...plugin, background: { extractModel: null, consolidateModel: null, ...plugin.background, ...values } });
			return undefined;
		});
	}
	return <>
		<div className="smv2-grid">
			{inputs.map(field => <IntegerInput key={field.key} label={field.label} range={field}
				unit={'unit' in field ? field.unit : undefined} disabled={disabled} raw={draft[field.key] ?? ''}
				onEdit={raw => setDraft(current => ({ ...current, [field.key]: raw }))} />)}
		</div>
		<p>{ui('A call limit of zero blocks calls. Invalid edits never replace the saved limits.',
			'任一次数上限为零会阻止调用。无效输入不会替换已保存的值。', '任一次數上限為零會阻止呼叫。無效輸入不會取代已儲存的值。')}</p>
		{!locked && <div className="smv2-actions">
			<Button variant="primary" disabled={disabled || invalid || !edited} onClick={save}>{ui('Save limits', '保存限额', '儲存限制')}</Button>
			<Button disabled={!edited || busy} onClick={() => setDraft(saved)}>{ui('Discard edits', '放弃修改', '捨棄變更')}</Button>
		</div>}
	</>;
}

export function Limits({ panel, group }: { panel: SettingsPanel; group: Group }) {
	const saved = currentLimits(panel.plugin, group);
	const deep = group === 'deep';
	return <Section title={deep ? ui('Deep recall limits', '深度回忆限额', '深度回憶限制') : ui('Shared background limits', '后台共享限额', '背景共用限制')}
		summary={saved.dailyLimit + ui(' calls/day', ' 次/日', ' 次/日') + ' · ' + saved.monthlyLimit + ui(' calls/month', ' 次/月', ' 次/月')}>
		<p>{deep ? ui(
			'New requests use the saved limits. Tool replies and asynchronous results also respect their respective remaining budgets.',
			'新请求按已保存的限额执行。工具回执还受工具剩余空间限制，异步结果还受动态块剩余空间限制。',
			'新請求依已儲存的限制執行。工具回覆也受工具剩餘空間限制，非同步結果也受動態區塊剩餘空間限制。',
		) : ui(
			'Extraction, update decisions, consolidation and topic rebuilding share both limits. Each model request counts separately.',
			'自动提取、更新裁决、后台整理和主题重建共用日、月限额。每个模型请求单独计次。',
			'自動擷取、更新裁決、背景整理和主題重建共用日、月限制。每個模型請求單獨計次。',
		)}</p>
		<LimitForm key={JSON.stringify(saved)} panel={panel} group={group} saved={saved} />
	</Section>;
}
