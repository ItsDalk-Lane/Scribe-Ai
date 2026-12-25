import { useEffect, useState } from 'react';
import { Button } from '../../ui/Button';
import { Select, SelectOption } from '../../ui/Select';
import { planRecallBlock, planResidentBlock, type BudgetCard } from '../../orchestration/memoryV2/budget';
import { entryPolicy } from '../../orchestration/memoryV2/grants';
import { canTransferRecord } from '../../orchestration/memoryV2/materialPolicy';
import { isEffectiveRecord } from '../../orchestration/memoryV2/rules';
import { recordBudgetCard, compareResidents } from '../../orchestration/memoryV2/budget';
import { RECALL_BUDGET_RANGE, RECALL_LIMIT_RANGE, RESIDENT_BUDGET_RANGE } from '../../orchestration/memoryV2/settings';
import type { MemoryV2BudgetPreview, MemoryV2WorkspaceOverride } from '../../orchestration/memoryV2/types';
import { ConfirmAction, IntegerInput, Section, SettingSwitch, integer } from './SettingsControls';
import { ui, type SettingsPanel } from './SettingsData';

type Budget = Required<MemoryV2WorkspaceOverride>;
type Slots = { pinned: BudgetCard[]; dynamic: BudgetCard[] };

async function readSlots({ service, context }: Pick<SettingsPanel, 'service' | 'context'>): Promise<Slots> {
	const policy = entryPolicy(context.conversationKind === 'dialog' ? 'dialog' : context.entry ?? 'agent');
	const records = await service.listRecords(context, { status: 'active' });
	const pinned: BudgetCard[] = [], dynamic: BudgetCard[] = [];
	for (const record of records) {
		if (!isEffectiveRecord(record) || !canTransferRecord(record) || !record.sourceIds.length ||
			record.kind === 'topic' || record.evidenceKind === 'derived' ||
			(record.kind === 'experience' && record.evidenceKind !== 'verified')) continue;
		const scopes = record.pinned ? policy.residentScopes : policy.recallScopes;
		if (!scopes.includes(record.scope.type) || (record.pinned && record.kind === 'task')) continue;
		(record.pinned ? pinned : dynamic).push(recordBudgetCard(record));
	}
	pinned.sort(compareResidents);
	return { pinned, dynamic };
}

function skippedReason(reason: string) {
	switch (reason) {
		case '常驻已关闭': return ui('Pinned block off', '常驻已关闭', '常駐已關閉');
		case '快速召回已关闭': return ui('Automatic recall off', '快速召回已关闭', '快速召回已關閉');
		case '召回已满': return ui('Item limit reached', '已达条数上限', '已達筆數上限');
		case '常驻超额':
		case '召回超额': return ui('Whole item exceeds remaining budget', '整条超过剩余预算', '整筆超過剩餘預算');
		default: return ui('Not included', '未装入', '未載入');
	}
}

function Skipped({ preview }: { preview: MemoryV2BudgetPreview }) {
	const [max, setMax] = useState(10);
	if (!preview.overflow.length) return null;
	return <details className="smv2-skipped">
		<summary>{ui('Show reasons', '查看未装入原因', '查看未載入原因')}</summary>
		<ul>{preview.overflow.slice(0, max).map((item, index) =>
			<li key={item.id ?? index}>{item.title || item.id || ui('Untitled', '未命名', '未命名')} · {skippedReason(item.reason)}</li>)}</ul>
		{max < preview.overflow.length && <Button onClick={() => setMax(value => value + 10)}>
			{ui('Show more', '继续查看', '繼續查看')}</Button>}
	</details>;
}

function Meter({ title, preview }: { title: string; preview: MemoryV2BudgetPreview }) {
	const left = preview.capTokens - preview.usedTokens;
	return <div className="smv2-meter">
		<div><strong>{title}</strong><span>{preview.usedTokens} / {preview.capTokens} Token</span></div>
		<progress aria-label={title} max={preview.capTokens} value={preview.usedTokens} />
		<small>{!preview.blockEnabled && ui('Off · ', '已关闭 · ', '已關閉 · ')}
			{ui('Remaining', '剩余', '剩餘')} {left} · {ui('Included', '装入', '載入')} {preview.items.length} · {ui('Skipped', '未装入', '未載入')} {preview.overflow.length}
		</small>
		<Skipped preview={preview} />
	</div>;
}

function BudgetPreview({ panel, values }: { panel: SettingsPanel; values: Budget }) {
	const { service, context, view, locked } = panel;
	const [slots, setSlots] = useState<Slots>();
	const [unavailable, setUnavailable] = useState(false);
	const enabled = view.library.masterEnabled;
	useEffect(() => {
		if (!enabled || locked) { setSlots(undefined); return undefined; }
		let version = 0;
		const load = () => {
			const step = ++version;
			setSlots(undefined);
			setUnavailable(false);
			void readSlots({ service, context }).then(result => {
				if (version === step) setSlots(result);
			}, () => { if (version === step) setUnavailable(true); });
		};
		load();
		const unsubscribe = service.subscribe(event => {
			if (['record', 'source', 'write', 'grant'].includes(event.kind)) load();
		});
		return () => { version++; unsubscribe(); };
	}, [service, context, enabled, locked]);
	if (locked) return null;
	if (!enabled) return <p>{ui(
		'Memory is off. Your saved budgets are kept and no items will be sent.',
		'总开关已关闭。保留已存预算，不会发送记忆。',
		'總開關已關閉。保留已儲存的預算，不會傳送記憶。',
	)}</p>;
	if (!slots) return <p>{unavailable ? ui('Estimates unavailable', '暂时无法估算', '暫時無法估算') : ui('Estimating…', '估算中…', '估算中…')}</p>;
	const resident = planResidentBlock(slots.pinned, values.residentBudgetTokens, values.residentEnabled);
	const added = new Set(resident.items.map(item => item.id));
	const dynamic = values.residentEnabled ? [...slots.pinned.filter(card => !added.has(card.id)), ...slots.dynamic] : slots.dynamic;
	const recalled = planRecallBlock(dynamic, values.recallBudgetTokens, values.recallEnabled, values.recallLimit);
	return <div className="smv2-preview">
		<div className="smv2-grid">
			<Meter title={ui('Pinned · estimate', '常驻估算', '常駐估算')} preview={resident} />
			<Meter title={ui('Recall · estimate', '召回估算', '召回估算')} preview={recalled} />
		</div>
		<p>{ui(
			'Local capacity preview for this view, including message overhead. Recall uses eligible items in list order. Actual requests also depend on relevance, permissions and remaining context.',
			'按当前视图估算容量，已计入消息包装。召回按列表顺序试装，实际发送还取决于相关性、授权和剩余上下文。',
			'依目前檢視估算容量，已計入訊息封裝。召回依清單順序試放，實際傳送還取決於相關性、授權與剩餘上下文。',
		)}</p>
	</div>;
}

function BudgetForm({ panel, workspaceKey }: { panel: SettingsPanel; workspaceKey?: string }) {
	const { view, service, context, busy, locked, apply } = panel;
	const saved: Budget = workspaceKey ? view.effective : view.library;
	const [resident, setResident] = useState(saved.residentEnabled);
	const [recall, setRecall] = useState(saved.recallEnabled);
	const [first, setFirst] = useState(String(saved.residentBudgetTokens));
	const [second, setSecond] = useState(String(saved.recallBudgetTokens));
	const [count, setCount] = useState(String(saved.recallLimit));
	const residentBudgetTokens = integer(first, RESIDENT_BUDGET_RANGE);
	const recallBudgetTokens = integer(second, RECALL_BUDGET_RANGE);
	const recallLimit = integer(count, RECALL_LIMIT_RANGE);
	const valid = residentBudgetTokens !== undefined && recallBudgetTokens !== undefined && recallLimit !== undefined;
	const values: Budget = {
		residentEnabled: resident, recallEnabled: recall,
		residentBudgetTokens: residentBudgetTokens ?? saved.residentBudgetTokens,
		recallBudgetTokens: recallBudgetTokens ?? saved.recallBudgetTokens,
		recallLimit: recallLimit ?? saved.recallLimit,
	};
	// 工作区只覆盖实际编辑的字段，未涉及的容量和开关继续继承库级配置。
	const patch = Object.fromEntries(Object.entries(values).filter(([key, value]) => saved[key as keyof Budget] !== value)) as MemoryV2WorkspaceOverride;
	const edited = Object.keys(patch).length > 0;
	const disabled = locked || busy;
	const hasOverrides = Object.keys(view.overrides).length > 0;
	const scope = (key: keyof Budget) => !workspaceKey ? '' : view.overrides[key] === undefined
		? ui(' · inherited', ' · 继承', ' · 繼承') : ui(' · local', ' · 覆盖', ' · 覆寫');
	return <>
		<SettingSwitch title={ui('Pinned memory', '常驻记忆', '常駐記憶') + scope('residentEnabled')}
			note={ui('Whole items in priority order. Turning this off keeps the pins.', '按优先顺序整条装入。关闭后保留常驻标记。', '依優先順序整筆載入。關閉後保留常駐標記。')}
			checked={resident} disabled={disabled} onChange={setResident} />
		<SettingSwitch title={ui('Automatic recall', '快速自动召回', '快速自動召回') + scope('recallEnabled')}
			note={ui('Disabling automatic recall leaves explicit queries available.', '关闭自动召回不影响主动查询。', '關閉自動召回不影響主動查詢。')}
			checked={recall} disabled={disabled} onChange={setRecall} />
		<div className="smv2-grid">
			<IntegerInput label={ui('Pinned budget', '常驻预算', '常駐預算') + scope('residentBudgetTokens')} unit="Token" raw={first} onEdit={setFirst} range={RESIDENT_BUDGET_RANGE} disabled={disabled} />
			<IntegerInput label={ui('Recall budget', '动态预算', '動態預算') + scope('recallBudgetTokens')} unit="Token" raw={second} onEdit={setSecond} range={RECALL_BUDGET_RANGE} disabled={disabled} />
			<IntegerInput label={ui('Items per task', '每项任务召回上限', '每項任務召回上限') + scope('recallLimit')} raw={count} onEdit={setCount} range={RECALL_LIMIT_RANGE} disabled={disabled} />
		</div>
		{valid ? <BudgetPreview panel={panel} values={values} /> : <p role="alert">{ui(
			'Correct the highlighted values. Your saved budgets are unchanged.', '请更正标出的数字。已保存的预算保持不变。', '請更正標示的數字。已儲存的預算保持不變。',
		)}</p>}
		{!locked && <div className="smv2-actions">
			<Button variant="primary" disabled={busy || !valid || !edited} onClick={() => apply(async action => {
				if (workspaceKey) await service.updateWorkspaceSettings(context, workspaceKey, patch);
				else await action.library(patch);
			})}>{workspaceKey ? ui('Save for this workspace', '仅保存到本工作区', '僅儲存至本工作區') : ui('Save vault defaults', '保存全库默认值', '儲存全庫預設值')}</Button>
			{(!valid || edited) && <Button disabled={busy} onClick={() => {
				setResident(saved.residentEnabled);
				setRecall(saved.recallEnabled);
				setFirst(String(saved.residentBudgetTokens));
				setSecond(String(saved.recallBudgetTokens));
				setCount(String(saved.recallLimit));
			}}>{ui('Discard edits', '放弃修改', '捨棄變更')}</Button>}
			{workspaceKey && hasOverrides && <ConfirmAction label={ui('Restore inheritance', '恢复继承', '恢復繼承')} disabled={busy}
				question={ui('Discard all overrides for this workspace and use the vault defaults?', '清除当前工作区的全部覆盖并改用库级默认值？', '清除目前工作區的全部覆寫並改用儲存庫預設值？')}
				onAccept={() => apply(async () => { await service.clearWorkspaceSettings(context, workspaceKey); })} />}
		</div>}
	</>;
}

export function BudgetSection({ panel }: { panel: SettingsPanel }) {
	const { context, view } = panel;
	const workspace = context.conversationKind === 'dialog' || context.entry === 'dialog' ? undefined : view.workspaceKey;
	const [scope, setScope] = useState(workspace ? 'workspace' : 'vault');
	const key = scope === 'workspace' ? workspace : undefined;
	const current = key ? view.effective : view.library;
	const title = ui('Memory budgets', '记忆加载预算', '記憶載入預算');
	return <Section title={title} expanded summary={current.residentBudgetTokens + ' / ' + current.recallBudgetTokens + ' Token'}>
		{workspace ? <div className="smv2-scope">
			<Select aria-label={ui('Budget scope', '预算作用范围', '預算適用範圍')} value={scope} disabled={panel.busy}
				onValueChange={next => { if (next === 'vault' || next === 'workspace') setScope(next); }}>
				<SelectOption value="vault">{ui('Vault defaults', '全库默认值', '全庫預設值')}</SelectOption>
				<SelectOption value="workspace">{ui('This workspace', '仅此工作区', '僅此工作區')}</SelectOption>
			</Select>
			<small>{key ? ui('Only edited values override the defaults.', '只覆盖已修改的值。', '僅覆寫已修改的值。')
				: ui('Applies to chats and workspaces without overrides.', '用于普通对话和未覆盖这些值的工作区。', '用於一般對話和未覆寫這些值的工作區。')}</small>
		</div> : <p>{ui('Chats use the vault defaults.', '普通对话使用全库默认值。', '一般對話使用全庫預設值。')}</p>}
		<BudgetForm key={JSON.stringify([key, current.residentEnabled, current.recallEnabled, current.residentBudgetTokens, current.recallBudgetTokens, current.recallLimit, key && view.overrides])}
			panel={panel} workspaceKey={key} />
	</Section>;
}
