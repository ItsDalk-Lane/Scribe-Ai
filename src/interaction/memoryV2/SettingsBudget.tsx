import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Select, SelectOption } from '../../ui/Select';
import { ConfirmAction, IntegerInput, Section, SettingSwitch, integer } from './SettingsControls';
import { ui, type SettingsPanel } from './SettingsData';

const lines={min:5,max:Number.MAX_SAFE_INTEGER},bytes={min:384,max:Number.MAX_SAFE_INTEGER};
function BudgetForm({ panel, workspaceKey }: { panel: SettingsPanel; workspaceKey?: string }) {
	const { view, service, context, busy, locked, apply } = panel;
	const saved = workspaceKey ? view.effective : view.library;
	const [resident, setResident] = useState(saved.residentEnabled);
	const [recall, setRecall] = useState(saved.recallEnabled);
	const [first,setFirst]=useState(String(saved.residentLines));
	const [second,setSecond]=useState(String(saved.residentBytes));
	const residentLines=integer(first,lines),residentBytes=integer(second,bytes);
	const valid=!!residentLines && !!residentBytes;
	const patch={...(resident!==saved.residentEnabled?{residentEnabled:resident}:{}),...(recall!==saved.recallEnabled?{recallEnabled:recall}:{})};
	const edited=Object.keys(patch).length>0||residentLines!==saved.residentLines||residentBytes!==saved.residentBytes;
	const disabled = locked || busy;
	const hasOverrides = Object.keys(view.overrides).length > 0;
	const scope = (key: 'residentEnabled'|'recallEnabled') => !workspaceKey ? '' : view.overrides[key] === undefined
		? ui(' · inherited', ' · 继承', ' · 繼承') : ui(' · local', ' · 覆盖', ' · 覆寫');
	return <>
		<SettingSwitch title={ui('Personal rules and topic directory','个人铁律与主题目录','個人鐵律與主題目錄') + scope('residentEnabled')}
			note={ui('Read whole lines at the start of each task.', '开场按顺序读取完整行。', '開場依序讀取完整行。')}
			checked={resident} disabled={disabled} onChange={setResident} />
		<SettingSwitch title={ui('Automatic recall', '快速自动召回', '快速自動召回') + scope('recallEnabled')}
			note={ui('Disabling automatic recall leaves explicit queries available.', '关闭自动召回不影响主动查询。', '關閉自動召回不影響主動查詢。')}
			checked={recall} disabled={disabled} onChange={setRecall} />
		{!workspaceKey && <><div className="smv2-grid">
			<IntegerInput label={ui('Opening lines','常驻行数上限','常駐行數上限')} raw={first} onEdit={setFirst} range={lines} disabled={disabled}/>
			<IntegerInput label={ui('Opening bytes','常驻字节上限','常駐位元組上限')} unit="UTF-8 B" raw={second} onEdit={setSecond} range={bytes} disabled={disabled}/>
		</div><small>{ui('Reading stops at either limit. Storage is unlimited.','先达到任一上限就停止读取，存储量不限。','先達到任一上限就停止讀取，儲存量不限。')}</small></>}
		{!locked && <div className="smv2-actions">
			<Button variant="primary" disabled={busy || !valid || !edited} onClick={() => apply(async action => {
				if (workspaceKey) await service.updateWorkspaceSettings(context, workspaceKey, patch);
				else await action.library({...patch,residentLines,residentBytes});
			})}>{workspaceKey ? ui('Save for this workspace', '仅保存到本工作区', '僅儲存至本工作區') : ui('Save vault defaults', '保存全库默认值', '儲存全庫預設值')}</Button>
			{(!valid || edited) && <Button disabled={busy} onClick={() => {
				setResident(saved.residentEnabled);
				setRecall(saved.recallEnabled);
				setFirst(String(saved.residentLines));
				setSecond(String(saved.residentBytes));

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
	const [scope, setScope] = useState('vault');
	const key = scope === 'workspace' ? workspace : undefined;
	const current = key ? view.effective : view.library;
	const title = ui('Memory budgets', '记忆加载预算', '記憶載入預算');
	return <Section title={title} expanded summary={current.residentLines + ui(' lines · ',' 行 · ',' 行 · ') + current.residentBytes + ' B'}>
		{workspace ? <div className="smv2-scope">
			<Select aria-label={ui('Budget scope', '预算作用范围', '預算適用範圍')} value={scope} disabled={panel.busy}
				onValueChange={next => { if (next === 'vault' || next === 'workspace') setScope(next); }}>
				<SelectOption value="vault">{ui('Vault defaults', '全库默认值', '全庫預設值')}</SelectOption>
				<SelectOption value="workspace">{ui('This workspace', '仅此工作区', '僅此工作區')}</SelectOption>
			</Select>
			<small>{key ? ui('Only edited values override the defaults.', '只覆盖已修改的值。', '僅覆寫已修改的值。')
				: ui('Applies to chats and workspaces without overrides.', '用于普通对话和未覆盖这些值的工作区。', '用於一般對話和未覆寫這些值的工作區。')}</small>
		</div> : <p>{ui('Chats use the vault defaults.', '普通对话使用全库默认值。', '一般對話使用全庫預設值。')}</p>}
		<BudgetForm key={JSON.stringify([key, current.residentEnabled, current.recallEnabled, current.residentLines,current.residentBytes, key && view.overrides])}
			panel={panel} workspaceKey={key} />
	</Section>;
}
