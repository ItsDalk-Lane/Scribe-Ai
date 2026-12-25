import type { UsageRecord } from '../../orchestration/storage/usageLedger';
import type { UsageFilter } from '../../orchestration/usageStats';
import { localizeUi } from '../uiLanguage';
import { exactNumber } from './usageFormat';
import { useUsageLocale } from './usageLocale';

type MemoryKind = Extract<UsageRecord['kind'],'memory-retro'|'memory-extract'|'memory-reconcile'|'memory-consolidate'|'memory-wiki'|'memory-deep'|'cache-warming'>;
interface Row {
	kind: MemoryKind;
	providerId: string;
	model: string;
	requests: number;
	tokens: number;
	unknown: number;
	cost: number;
	priced: number;
}

function memoryKind(kind: UsageRecord['kind']): kind is MemoryKind {
	return kind === 'memory-retro' || kind === 'memory-extract' || kind === 'memory-reconcile'
		|| kind === 'memory-consolidate' || kind === 'memory-wiki' || kind === 'memory-deep' || kind === 'cache-warming';
}

/** 使用界面当前筛选范围内的实际账本行。独立调用分组，正常聊天携带的两个块不另记一次。 */
export function memoryUsageRows(records: readonly UsageRecord[], filter: UsageFilter) {
	const groups = new Map<string,Row>();
	for (const r of records) {
		if (!memoryKind(r.kind) || r.at < filter.start || r.at > filter.end) continue;
		if ((filter.providerId && r.providerId !== filter.providerId) || (filter.model && r.model !== filter.model)) continue;
		const key = JSON.stringify([r.kind,r.providerId,r.model]);
		const row = groups.get(key) ?? {
			kind:r.kind,providerId:r.providerId,model:r.model,requests:0,tokens:0,unknown:0,cost:0,priced:0,
		};
		row.requests++;
		if (r.total === undefined) row.unknown++;
		else row.tokens += r.total;
		if (r.cost !== undefined && Number.isFinite(r.cost)) { row.cost += r.cost;row.priced++; }
		groups.set(key,row);
	}
	return Array.from(groups.values()).sort((a,b)=>b.requests-a.requests || b.tokens-a.tokens);
}

const ui = localizeUi;
export function MemoryUsage({ records,filter }: {records: readonly UsageRecord[]; filter:UsageFilter}) {
	const rows = memoryUsageRows(records,filter);
	if (!rows.length) return null;
	return <>
		<style>{usageStyles}</style>
		<UsageGroup rows={rows.filter(r=>r.kind !== 'cache-warming')} warming={false}/>
		<UsageGroup rows={rows.filter(r=>r.kind === 'cache-warming')} warming/>
	</>;
}

function UsageGroup({ rows,warming }: { rows:Row[]; warming:boolean }) {
	const {text}=useUsageLocale();
	if (!rows.length) return null;
	const labels: Record<MemoryKind,string> = {
		'memory-retro':text.sourceMemoryRetro,'memory-deep':text.sourceMemoryDeep,
		'memory-extract':text.sourceMemoryExtract,'memory-reconcile':text.sourceMemoryReconcile,
		'memory-consolidate':text.sourceMemoryConsolidate,'memory-wiki':text.sourceMemoryWiki,'cache-warming':text.sourceCacheWarming,
	};
	const gap = (n:number) => n ? ' · '+exactNumber(n)+' '+ui('unreported','次未报告','次未回報') : '';
	return <details className="scribe-usage-card scribe-memory-usage">
		<summary>{warming ? text.sourceCacheWarming : ui('Memory requests','记忆请求明细','記憶請求明細')} · {exactNumber(rows.reduce((sum,r)=>sum+r.requests,0))}</summary>
		<p className="scribe-source-help">{warming ? ui('Warming requests are included in the total. They do not count as new memory deliveries.',
			'保温请求已计入总数，不增加业务记忆发送次数。','保溫請求已計入總數，不增加記憶傳送次數。') : ui('Included in the total above. Pinned and recalled text counts toward the chat request. Costs only include reported amounts.',
			'这些独立请求已计入上方总数。常驻和自动召回的文本计入聊天请求。费用仅汇总已有报告的部分。',
			'這些獨立請求已計入上方總數。常駐與自動召回的文字計入聊天請求。費用僅彙總已回報的部分。')}</p>
		<div className="scribe-memory-usage-scroll" tabIndex={0} role="region"
			aria-label={ui('Usage by model','按模型查看用量','依模型檢視用量')}>
			<table>
				<thead><tr><th scope="col">{ui('Purpose','用途','用途')}</th><th scope="col">{ui('Provider / model','服务商和模型','服務商與模型')}</th>
					<th scope="col">{ui('Calls','请求数','請求數')}</th><th scope="col">Token</th><th scope="col">{ui('Reported cost (USD)','已报告费用（美元）','已回報費用（美元）')}</th></tr></thead>
				<tbody>{rows.map(row=><tr key={JSON.stringify([row.kind,row.providerId,row.model])}>
					<th scope="row">{labels[row.kind]}</th><td>{row.providerId} / {row.model}</td><td>{exactNumber(row.requests)}</td>
					<td>{row.unknown===row.requests?'—':exactNumber(row.tokens)}{gap(row.unknown)}</td>
					<td>{row.priced ? row.cost.toLocaleString(undefined,{maximumSignificantDigits:8}) : '—'}{gap(row.requests-row.priced)}</td>
				</tr>)}</tbody>
			</table>
		</div>
	</details>;
}

const usageStyles = `
.scribe-memory-usage { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.scribe-memory-usage summary { cursor: pointer; font-weight: var(--font-semibold); }
.scribe-memory-usage-scroll { overflow-x: auto; }
.scribe-memory-usage :focus-visible { outline: 2px solid var(--interactive-accent); outline-offset: 2px; }
.scribe-memory-usage table {
	width: 100%;
	font-size: var(--font-ui-small);
	border-collapse: collapse;
	font-variant-numeric: tabular-nums;
}
.scribe-memory-usage th, .scribe-memory-usage td {
	padding: var(--size-4-2, 8px);
	vertical-align: top;
	border-bottom: 1px solid var(--background-modifier-border);
	text-align: start;
}
.scribe-memory-usage tr > :nth-child(n+3) { text-align: end; white-space: nowrap; }
.scribe-memory-usage tr > :nth-child(-n+2) { min-width: 7em; }
.scribe-memory-usage th { color: var(--text-muted); font-weight: var(--font-medium); }
.scribe-memory-usage small { display: block; color: var(--text-muted); }
`;
