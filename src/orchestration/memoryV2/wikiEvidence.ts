import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { BackgroundCard, WikiClaim, WikiOutput } from './backgroundContract';
import { canTransferText } from './materialPolicy';

export const wikiRule = 'evidence-1';
const normalize = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim();
const clause = (s:string) => normalize(s).replace(/[。；，,;\s]/gu,'').replace(/(?:不适用这项要求|没有此规则)$/u,'无此规则');
const sensitive = /必须|不得|禁止|仅|只|无|否|需|免|不|除|未|先|后|再|应|可|已经|已|拟|尚|预计|至多|至少|因此|因为|导致|周[一二三四五六日]|[零一二三四五六七八九十百千万\d]|[+\-%％]|(?:must|no|not|only|except|before|after|may|will|never|because)\b/iu;
export const exactText = (item: BackgroundCard) => item.when.trim() ? item.when + '｜' + item.text : item.text;

// 硬约束无法证明时只展示基础条目。程序取回条件及原句，禁止从句中截取片段作结论。
export function support(claim: WikiClaim, cards: BackgroundCard[]) {
	const sources = cards.filter(c => claim.ids.includes(c.id));
	if (!sources.length || sources.length !== claim.ids.length || !canTransferText(claim.text)) return 'reject';
	if (sources.every(c => normalize(claim.text) === normalize(c.text) || normalize(claim.text) === normalize(exactText(c)))) return 'exact';
	// 分句严格保序、保主体，包含限定词时只允许逐句连接或已经界定的等义表达。仍须独立复核。
	if (sources.length>1 && sources.every(c=>!c.when) &&
		claim.ids.map(id=>clause(sources.find(c=>c.id===id)!.text)).join('')===clause(claim.text)) return 'review';
	if (sensitive.test(claim.text) || sources.some(c => c.when || sensitive.test(c.text))) return 'reject';
	const source = sources.map(c=>normalize(c.text)).join('');
	// 不允许凭空增加人物、动作或对象。词序关系仍需另一次模型判断。
	if (Array.from(normalize(claim.text)).some(ch=>/[\p{L}\p{N}]/u.test(ch) && !source.includes(ch))) return 'reject';
	return 'review';
}

// 只有中性、无前提的问题可以成为新的待办。丢弃模型夹带的未经核实的结论。
export function neutralGap(input: string) {
	const text = input.trim();
	const match = /^(?:[^\s，。！？,!?]{0,16})?(原因|日期|地点|负责人|金额|时间|时刻|条件|例外|证据|依据|进展|顺序|关系)(?:是否(?:已|已经)?(?:明确|确认|确定|核实)|是什么|待确认|待核实)?[？?]?$/u.exec(text);
	if (!match) return undefined;
	return /^(?:发送|交付|验收|生效)?(?:原因|日期|地点|负责人|金额|时间|时刻|条件|例外|证据|依据|进展|顺序|关系)是否已经确认？$/u.test(text)
		? text : match[1] + '是否已经确认？';
}

export function verifiedExcerpt(claim:WikiClaim, response: WikiOutput, items:BackgroundCard[]) {
	return !response.topics?.length && response.gaps.length===0 && response.links.length===0 && response.timeline.length===0
		&& response.summary.length===claim.ids.length
		&& claim.ids.every(id=>response.summary.some(c=>c.ids.length===1 && c.ids[0]===id && items.some(i=>i.id===id && i.text===c.text)));
}

// 分包之后再比较完整集合，冲突双方只能作为原始材料，不作为确定结论。
export function checkConflicts(db:Db, page: WikiOutput, cards: BackgroundCard[]) {
	const ids=new Set(cards.map(c=>c.id));
	const blocked = new Set<string>();
	for(const edge of db.prepare("SELECT from_id,to_id FROM relations WHERE kind='conflict'").all()) {
		if(ids.has(String(edge.from_id)) && ids.has(String(edge.to_id))) {
			blocked.add(String(edge.from_id)); blocked.add(String(edge.to_id));
		}
	}
	const directions=new Map<string,Map<boolean,string[]>>();
	for (const c of cards) {
		const opposite=/(?:不得|禁止|不能|不应|不可|无需|不允许|未完成|不要|不使用|不采用|不列)/u.test(c.text);
		const key=c.when+'|'+c.text.replace(/不得|禁止|不能|不应|不可|无需|不允许|不要|必须|需要|允许|应当|不(?=使用|采用|列)|未(?=完成)|已(?=完成)|[，。\s]/gu,'');
		const match=directions.get(key)??new Map<boolean,string[]>();
		match.set(opposite,[...(match.get(opposite)??[]),c.id]);
		directions.set(key,match);
		if(match.size>1) for(const group of match.values()) for(const id of group) blocked.add(id);
	}
	// 末包出现新的例外时，不能把前包的通则单独当成无条件结论。
	const exceptions=cards.filter(c=>/除非|例外|除外|不适用|except\b/iu.test(c.text));
	if(exceptions.some(c=>!page.summary.some(s=>s.ids.includes(c.id)))) {
		for(const c of cards) if(/必须|统一|一律|默认|所有|均应|always|must\b/iu.test(c.text)) blocked.add(c.id);
	}
	if (!blocked.size) return;
	const safe=(c:WikiClaim)=>!c.ids.some(id=>blocked.has(id));
	page.summary=page.summary.filter(safe);
	page.timeline=page.timeline.filter(safe);
	page.gaps=[...new Set([...page.gaps,'条件是否已经确认？'])];
}

export function checkedPage(page: WikiOutput, items: BackgroundCard[], approved: WikiClaim[] = []): WikiOutput {
	const check = <T extends WikiClaim>(entry: T): T[] => {
		const state = support(entry, items);
		if (state === 'review' && approved.some(c => c.text === entry.text && c.ids.join() === entry.ids.join())) return [entry];
		if (state !== 'exact') return [];
		return entry.ids.flatMap(id => {
			const card = items.find(i => i.id === id)!;
			const text = exactText(card);
			return Array.from(text).length <= 180 ? [{ ...entry, ids: [id], text }] : [];
		});
	};
	return {
		summary: page.summary.flatMap(check), timeline: page.timeline.flatMap(check),
		topics:page.topics, links: page.links, gaps: [...new Set(page.gaps.flatMap(g => neutralGap(g) ?? []))],
	};
}
