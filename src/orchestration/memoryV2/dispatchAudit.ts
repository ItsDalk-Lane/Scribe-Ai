import { createHash } from 'node:crypto';
import type { Message } from '../../types';
import { estimateTokens } from './budget';
import type { MemoryV2QuickSelection } from './quickTypes';
import type { SavedMemoryV2Receipt } from './toolReceipts';

type Omissions = { capacity: number; context: number; limit: number; disabled: number; other: number };

/** 只给实际派发附加计数和既有回执的摘要。省略原因不得保存条目标题、原句、工具参数或输出。 */
export interface DispatchAudit {
	omitted?: { digest: string; code: number }[];
	steers: number;
	resident: Omissions;
	recall: Omissions;
	available: boolean;
	tools: { digest: string; tokens: number; wiki?:{ members:number; gaps:number; links:number; continuation:boolean; claims?:number; states?:number; locations?:number } }[];
	unresolved: number;
	parallel: number[];
}

const reasons = ['常驻超额','召回超额','上下文容量不足','召回已满','常驻已关闭','快速召回已关闭'];

function omissionDigest(selection: MemoryV2QuickSelection,id:string,version:number) {
	return createHash('sha256').update(JSON.stringify(['omission',selection.binding.taskId,selection.queryHash,id,version])).digest('hex');
}

export function omissionReason(selection: MemoryV2QuickSelection, audit: DispatchAudit | undefined, id:string, version:number) {
	if (!audit?.omitted) return undefined;
	const digest = omissionDigest(selection,id,version);
	const item = audit.omitted.find(entry=>entry.digest===digest);
	return item ? reasons[item.code] : undefined;
}

function omitted(block: MemoryV2QuickSelection['resident']): Omissions {
	const counts = { capacity: 0, context: 0, limit: 0, disabled: 0, other: 0 };
	for (const { reason } of block.overflow) {
		if (reason === '上下文容量不足') counts.context++;
		else if (reason === '召回已满') counts.limit++;
		else if (reason === '常驻超额' || reason === '召回超额') counts.capacity++;
		else if (reason === '常驻已关闭' || reason === '快速召回已关闭') counts.disabled++;
		else counts.other++;
	}
	return counts;
}

export function receiptDigest(receipt: SavedMemoryV2Receipt): string {
	const identity = [receipt.token,receipt.tool,receipt.callId,receipt.status,receipt.binding?.taskId,receipt.binding?.targetVersion];
	const facts = receipt.tool === 'SearchMemory'
		? [receipt.mode, receipt.items.map(item => [item.alias,item.recordId,item.version,item.scope,item.sourceFingerprints]), receipt.truncated, receipt.detailTruncated, ...(receipt.wiki?[receipt.wiki.stamp,receipt.wiki.digest,receipt.wiki.next]:[])]
		: [receipt.id,receipt.v,receipt.pendingId];
	return createHash('sha256').update(JSON.stringify([identity,facts])).digest('hex');
}

export function describeDispatch(selection: MemoryV2QuickSelection, available: boolean, steers: number,
	parallel: number[], messages: readonly Message[], receiptFor: (token:string) => SavedMemoryV2Receipt | undefined): DispatchAudit {
	const audit: DispatchAudit = { steers, available, parallel, resident: omitted(selection.resident), recall: omitted(selection.recall), tools: [], unresolved: 0 };
	if (available) {
		const summaries: NonNullable<DispatchAudit['omitted']> = [];
		for (const item of [...selection.resident.overflow,...selection.recall.overflow]) {
			if (summaries.length===64) break;
			const code = reasons.indexOf(item.reason);
			if (code<0 || !item.recordId || !item.version) continue;
			summaries.push({digest:omissionDigest(selection,item.recordId,item.version),code});
		}
		if (summaries.length) audit.omitted = summaries;
	}
	for (const message of messages) {
		if (message.role !== 'tool' || (message.toolName !== 'WriteMemory' && message.toolName !== 'SearchMemory')) continue;
		const key = message.memoryV2Receipt?.token;
		if (!key) continue;
		const receipt = receiptFor(key);
		// 证据缺失和受限截断均不得用其他请求的回执补齐。
		if (!receipt || receipt.token !== key || receipt.tool !== message.toolName || audit.tools.length >= 128) { audit.unresolved++; continue; }
		const item:DispatchAudit['tools'][number]={digest:receiptDigest(receipt),tokens:estimateTokens(message.content)};
		if(receipt.tool==='SearchMemory'&&receipt.wiki) {
			if(receipt.callId!==message.toolCallId || createHash('sha256').update(message.content).digest('hex')!==receipt.wiki.digest) {
				audit.unresolved++;continue;
			}
			const page=JSON.parse(message.content) as {detail:string;items:unknown[];gaps:unknown[]};
			const counts=receipt.wiki.counts;
			item.wiki={members:page.items.length,gaps:page.gaps.length,links:counts?.[0]??(page.detail.match(/^.+ T[a-f0-9]{16}$/gmu)??[]).length,
				...(counts?{claims:counts[1],states:counts[2],locations:counts[3]}:{}),
				continuation:!!(receipt.wiki.l||receipt.wiki.m||receipt.wiki.g)};
		}
		audit.tools.push(item);
	}
	return audit;
}

function fields<K extends string>(value: unknown, keys: K[]): value is Record<K,unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value)
		&& Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value,key)));
}
function count(n: unknown): n is number {
	return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}
function omissions(value: unknown): value is Omissions {
	return fields(value,['capacity','context','limit','disabled','other']) && Object.values(value).every(count);
}
export function isDispatchAudit(value: unknown): value is DispatchAudit {
	return fields(value,['steers','resident','recall','available','tools','unresolved','parallel',
		...(value && typeof value==='object' && Object.prototype.hasOwnProperty.call(value,'omitted') ? ['omitted'] : [])])
		&& (!('omitted' in value) || (Array.isArray(value.omitted) && value.omitted.length<=64 && value.omitted.every((item:unknown)=>
			fields(item,['digest','code']) && typeof item.digest==='string' && /^[a-f0-9]{64}$/u.test(item.digest) && count(item.code) && item.code<reasons.length)))
		&& count(value.steers) && typeof value.available === 'boolean' && count(value.unresolved)
		&& omissions(value.resident) && omissions(value.recall)
		&& Array.isArray(value.parallel) && value.parallel.length <= 10 && value.parallel.every((n:unknown) => count(n) && n < 10)
		&& Array.isArray(value.tools) && value.tools.length <= 128 && value.tools.every((tool:unknown) =>
			(fields(tool,['digest','tokens']) || (fields(tool,['digest','tokens','wiki']) &&
				(fields(tool.wiki,['members','gaps','links','continuation'])||
					(fields(tool.wiki,['members','gaps','links','continuation','claims','states','locations']) &&
					count(tool.wiki.claims)&&count(tool.wiki.states)&&count(tool.wiki.locations)))&&count(tool.wiki.members)&&count(tool.wiki.gaps)
				&&count(tool.wiki.links)&&typeof tool.wiki.continuation==='boolean')) && typeof tool.digest === 'string' && /^[a-f0-9]{64}$/u.test(tool.digest) && count(tool.tokens));
}
