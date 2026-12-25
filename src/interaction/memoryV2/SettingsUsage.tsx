import { useEffect, useState } from 'react';
import type { UsageRecord } from '../../orchestration/storage/usageLedger';
import { Select, SelectOption } from '../../ui/Select';
import { Button } from '../../ui/Button';
import { Section } from './SettingsControls';
import { modelKey, ui, type Model, type SettingsPanel } from './SettingsData';

const kinds = ['memory-extract', 'memory-reconcile', 'memory-consolidate', 'memory-wiki', 'memory-deep'] as const;
const tracked = new Set<string>(kinds);

function money(value: number) {
	return value.toLocaleString(undefined, { maximumFractionDigits: 10, style: 'currency', currency: 'USD', currencyDisplay: 'code' });
}

export function priceText({ host }: SettingsPanel, model: Model | null) {
	if (model) {
		try {
			const price = host?.services.communication.models.modelPrice?.(model);
			if (price && Number.isFinite(price.input) && Number.isFinite(price.output) && price.input >= 0 && price.output >= 0) {
				return ui('Per million tokens · input ', '每百万 Token · 输入 ', '每百萬 Token · 輸入 ') +
					money(price.input) + ui(' / output ', ' / 输出 ', ' / 輸出 ') + money(price.output);
			}
		} catch { /* 没有公开报价时保留未知。 */ }
	}
	return ui('Rate unknown', '费率未知', '費率未知');
}

function aggregate(rows: UsageRecord[], key: 'total' | 'cost') {
	if (!rows.length) return '—';
	let sum = 0;
	for (const row of rows) {
		const n = row[key];
		if (n === undefined || !Number.isFinite(n) || n < 0) return ui('Unknown', '未知', '未知');
		sum += n;
	}
	return key === 'cost' ? money(sum) : sum.toLocaleString();
}

function UsageTable({ records, sinceToday }: { records: UsageRecord[]; sinceToday: number }) {
	const [filter, setFilter] = useState('all');
	const choices = new Map(records.map(row => [modelKey(row), row.providerId + ' · ' + row.model]));
	const selected = choices.has(filter) ? filter : 'all';
	const rows = selected === 'all' ? records : records.filter(row => modelKey(row) === selected);
	const labels = {
		'memory-extract': ui('Automatic extraction', '自动提取', '自動擷取'),
		'memory-reconcile': ui('Update decisions', '更新裁决', '更新裁決'),
		'memory-consolidate': ui('Consolidation', '后台整理', '背景整理'),
		'memory-wiki': ui('Topic rebuilding', '主题重建', '主題重建'),
		'memory-deep': ui('Deep recall', '深度回忆', '深度回憶'),
	};
	const line = (title: string, group: UsageRecord[]) => <tr key={title}>
		<th scope="row">{title}</th>
		<td>{group.filter(item => item.at >= sinceToday).length}</td>
		<td>{group.length}</td>
		<td>{aggregate(group, 'total')}</td>
		<td>{aggregate(group, 'cost')}</td>
	</tr>;
	return <>
		<div className="smv2-scope">
			<Select aria-label={ui('Billable model', '计费用途所用模型', '計費用途所用模型')} value={selected} onValueChange={next => setFilter(next ?? 'all')}>
				<SelectOption value="all">{ui('All recorded models', '所有已记账模型', '所有已記帳模型')}</SelectOption>
				{[...choices].map(([id, name]) => <SelectOption key={id} value={id}>{name}</SelectOption>)}
			</Select>
		</div>
		<div className="smv2-scroll" tabIndex={0} role="region" aria-label={ui('Monthly usage', '本月用量', '本月用量')}>
			<table>
				<thead><tr>
					<th scope="col">{ui('Purpose', '用途', '用途')}</th>
					<th scope="col">{ui('Today', '今日次数', '今日次數')}</th>
					<th scope="col">{ui('Month', '本月次数', '本月次數')}</th>
					<th scope="col">{ui('Month · Tokens', '本月 Token', '本月 Token')}</th>
					<th scope="col">{ui('Month · Cost', '本月费用', '本月費用')}</th>
				</tr></thead>
				<tbody>{kinds.map(kind => line(labels[kind], rows.filter(row => row.kind === kind)))}</tbody>
				<tfoot>{line(ui('Total', '合计', '合計'), rows)}</tfoot>
			</table>
		</div>
	</>;
}

function CurrentQuotas({panel,reload}: {panel: SettingsPanel; reload: number}) {
	const {service,context} = panel;
	const [snapshot,setSnapshot] = useState<Awaited<ReturnType<typeof service.memoryQuotas>>>();
	useEffect(()=>{
		let serial = 0;
		setSnapshot(undefined);
		const read=()=>{
			const current = ++serial;
			void service.memoryQuotas(context).then(result=>{
				if (current===serial) setSnapshot(result);
			},()=>{ if (current===serial) setSnapshot(undefined); });
		};
		read();
		const unsubscribe = service.subscribe(read);
		return ()=>{ serial++;unsubscribe(); };
	},[service,context,reload]);
	if (!snapshot) return <small>{ui('Quota status unavailable','暂时无法读取额度','暫時無法讀取額度')}</small>;
	const line = (label:string, item:typeof snapshot.deep) => <p>{label} · {ui('Today','今日','今日')} {item.day}/{item.dayLimit}
		{' · '}{ui('This month','本月','本月')} {item.month}/{item.monthLimit}</p>;
	return <div className="smv2-job">
		<strong>{ui('Quota used / limit, including reservations','已占用次数 / 上限，含在途预留','已占用次數 / 上限，含進行中預留')}</strong>
		{line(ui('Background tasks','后台任务','背景工作'),snapshot.background)}
		{line(ui('Deep recall','深度回忆','深度回憶'),snapshot.deep)}
	</div>;
}

interface Summary { records: UsageRecord[]; sinceToday: number; at: number }

export function UsageSection({ panel }: { panel: SettingsPanel }) {
	const ledger = panel.locked ? undefined : panel.host?.services.usageLedger;
	const [summary, setSummary] = useState<Summary>();
	const [unavailable, setUnavailable] = useState(false);
	const [reload, setReload] = useState(0);
	useEffect(() => {
		setSummary(undefined);
		setUnavailable(false);
		if (!ledger) return undefined;
		let serial = 0;
		const read = () => {
			const sequence = ++serial;
			void ledger.load().then(entries => {
				if (sequence !== serial) return;
				const now = new Date();
				const month = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
				const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
				const records = entries.filter(row => tracked.has(row.kind) && row.at >= month && row.at <= now.getTime());
				setSummary({ records, sinceToday: today, at: now.getTime() });
				setUnavailable(false);
			}, () => {
				if (sequence !== serial) return;
				setUnavailable(true);
				setSummary(undefined);
			});
		};
		read();
		const unsubscribe = ledger.subscribe(read);
		return () => { serial++; unsubscribe(); };
	}, [ledger, reload]);
	return <Section title={ui('Usage & cost', '用量与费用', '用量與費用')}
		summary={ledger && summary ? new Date(summary.at).toLocaleDateString() : undefined}>
		{!panel.locked && <CurrentQuotas panel={panel} reload={reload}/>}
		{panel.locked ? <p>{ui('Vault usage is hidden in a read-only view.', '只读视图不展示全库用量。', '唯讀檢視不顯示全庫用量。')}</p>
			: !ledger || unavailable ? <p>{ui('Usage ledger unavailable. Amounts are unknown.', '用量账本不可用，次数和费用未知。', '用量帳本無法使用，次數和費用未知。')}</p>
				: !summary ? <p>{ui('Reading local usage…', '正在读取本地账本…', '正在讀取本機帳本…')}</p>
					: !summary.records.length ? <p>{ui('No recorded V2 requests this month.', '本月暂无 V2 记忆请求账目。', '本月尚無 V2 記憶請求帳目。')}</p>
						: <UsageTable records={summary.records} sinceToday={summary.sinceToday} />}
		{ledger && <>
			<p>{ui(
				'Local calendar, settled V2 requests only. Token totals may include estimates. Any missing amount makes the corresponding total unknown. Calls in progress and quota reservations may differ. Main chat and legacy reviews are billed separately.',
				'按本地日历统计已记账的 V2 请求。Token 合计可能含估算，任一金额缺失则对应费用合计未知。未结算和预留额度可能导致次数差异。主对话及旧复盘另计。',
				'依本機日曆統計已記帳的 V2 請求。Token 合計可能含估算，任一金額缺失則對應費用合計未知。未結算和預留額度可能導致次數差異。主對話與舊回顧另計。',
			)}</p>
			<Button onClick={() => setReload(value => value + 1)}>{ui('Refresh usage', '刷新用量', '重新整理用量')}</Button>
		</>}
	</Section>;
}
