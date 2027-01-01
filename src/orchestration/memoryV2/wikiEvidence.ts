import type { SqliteDatabase as Db } from '../knowledge/sqlite';
import type { BackgroundCard, WikiClaim, WikiOutput } from './backgroundContract';
import { canTransferText } from './materialPolicy';

export const wikiRule = 'evidence-3';
const normalize = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim();
const clause=(s:string)=>normalize(s).replace(/[。；，,;]$/u,'').replace(/(?:不适用这项要求|没有此规则)$/u,'无此规则');
const parts=(s:string)=>s.split(/[，；。;,]/u).map(clause).filter(Boolean);
const exception=/(?:除非|例外|除外|不适用|没有此规则|except\b)/iu;
export const exactText = (item: BackgroundCard) => item.when.trim() ? item.when + '｜' + item.text : item.text;

// 硬约束无法证明时只展示基础条目。程序取回条件及原句，禁止从句中截取片段作结论。
export function support(claim: WikiClaim, cards: BackgroundCard[]) {
	const sources = cards.filter(c => claim.ids.includes(c.id));
	if (!sources.length || sources.length !== claim.ids.length || !canTransferText(claim.text)) return 'reject';
	const time=/^.{0,60}?(?:日期|时间|截止日)(?:已确认为|定于|确定为|定在|确认在|为|是|[:：])(.{1,40})$/u.exec(claim.text.trim().replace(/[。！.]$/u,''));
	if(time&&!validTimeValue(time[1]!.trim())) return 'reject';
	if (sources.every(c => normalize(claim.text) === normalize(c.text) || normalize(claim.text) === normalize(exactText(c)))) return 'exact';
	// 分句严格保序、保主体，包含限定词时只允许逐句连接或已经界定的等义表达。仍须独立复核。
	const segments=parts(claim.text);
	// 每个分句独立对齐，禁止跨标点移动主语、条件和例外。
	if (segments.length===claim.ids.length && sources.every(c=>!c.when) &&
		claim.ids.every((id,index)=>clause(sources.find(c=>c.id===id)!.text)===segments[index])) return 'review';
	return 'reject';
}

// 只有中性、无前提的问题可以成为新的待办。丢弃模型夹带的未经核实的结论。
export function neutralGap(input: string) {
	const text = input.trim();
	const match = /^(?:发送|延期|交付|验收|生效|执行|提交|周报)?(原因|日期|地点|负责人|金额|时间|时刻|条件|例外|证据|依据|进展|顺序|关系)(?:是否(?:已|已经)?(?:明确|确认|确定|核实)|是什么|待确认|待核实)?[？?]?$/u.exec(text);
	if (!match) return undefined;
	return /^(?:发送|交付|验收|生效)?(?:原因|日期|地点|负责人|金额|时间|时刻|条件|例外|证据|依据|进展|顺序|关系)是否已经确认？$/u.test(text)
		? text : match[1] + '是否已经确认？';
}

export function verifiedExcerpt(claim:WikiClaim, raw:string, items:BackgroundCard[]) {
	if(support(claim,items)!=='review') return false;
	try {
		const value:unknown=JSON.parse(raw);
		if(!value||typeof value!=='object'||Object.keys(value).sort().join()!=='evidence,verdict') return false;
		const {verdict,evidence}=value as {verdict:string;evidence:unknown[]};
		const segments=parts(claim.text);
		return verdict==='supported'&&Array.isArray(evidence)&&evidence.length===claim.ids.length&&evidence.every((row,i)=>{
			if(!row||typeof row!=='object'||Object.keys(row).sort().join()!=='id,offset,part,role,text,when') return false;
			const e=row as Record<string,unknown>,card=items.find(c=>c.id===claim.ids[i]);
			return !!card&&e.id===card.id&&e.text===card.text&&e.when===card.when&&e.offset===0&&e.part===i
				&&e.role===(exception.test(card.text)?'exception':'statement')&&segments[i]===clause(card.text);
		});
	} catch {return false;}
}

export function validTimeValue(value:string) {
	if(/^\d{4}-/u.test(value)&&(!Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value)) return false;
	const date=/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日$/u.exec(value);
	if(date) {
		const year=Number(date[1]??2000),month=Number(date[2]),day=Number(date[3]);
		const parsed=new Date(Date.UTC(year,month-1,day));
		if(parsed.getUTCMonth()+1!==month||parsed.getUTCDate()!==day||parsed.getUTCFullYear()!==year) return false;
	}
	const time=/^(\d{1,2})(?:[:](\d{2})|[点时](?:(\d{1,2})分?)?)$/u.exec(value);
	if(/^\d{1,2}[:点时]\d{0,2}分?$/u.test(value)&&(!time||Number(time[1])>23||Number(time[2]??time[3]??0)>59)) return false;
	return true;
}

// 仅比较同条件、同字段、当前有效的肯定值。无法证明某个旧值已被替代时保留冲突。
export function fieldValue(text:string,when:string) {
	const match=/^(.{0,60}?(?:额度|预算|金额|单价|价格|日期|时间|负责人|地点|数量|限额|上限|下限|截止日))(?:已确定为|确定为|定在|确认在|为|是|[:：])(.{1,40})$/u
		.exec(text.normalize('NFKC').replace(/\s+/gu,'').replace(/[。.！]$/u,''));
	if(!match||/暂|未|不详|待定|待确|可能|预计|[?？]/u.test(match[2]!)) return;
	if(/日期|时间|截止日/u.test(match[1]!)&&!validTimeValue(match[2]!)) return;
	return {key:JSON.stringify([normalize(when),match[1]]),value:match[2]!};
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
	const values=new Map<string,Map<string,string[]>>();
	const directions=new Map<string,Map<boolean,string[]>>();
	for (const c of cards) {
		const field=fieldValue(c.text,c.when);
		if(field) {
			const group=values.get(field.key)??new Map<string,string[]>();
			group.set(field.value,[...(group.get(field.value)??[]),c.id]);
			values.set(field.key,group);
			if(group.size>1) for(const list of group.values()) for(const id of list) blocked.add(id);
		}
		const opposite=/(?:不得|禁止|不能|不应|不可|无需|不允许|未完成|不要|不使用|不采用|不列)/u.test(c.text);
		const key=c.when+'|'+c.text.replace(/不得|禁止|不能|不应|不可|无需|不允许|不要|必须|需要|允许|应当|不(?=使用|采用|列)|未(?=完成)|已(?=完成)|[，。\s]/gu,'');
		const match=directions.get(key)??new Map<boolean,string[]>();
		match.set(opposite,[...(match.get(opposite)??[]),c.id]);
		directions.set(key,match);
		if(match.size>1) for(const group of match.values()) for(const id of group) blocked.add(id);
	}
	// 末包出现新的例外时，不能把前包的通则单独当成无条件结论。
	const exceptions=cards.filter(c=>exception.test(c.text));
	if(exceptions.some(c=>!page.summary.some(s=>s.ids.includes(c.id)&&!s.ids.some(id=>blocked.has(id))))) {
		for(const c of cards) if(/必须|统一|一律|默认|所有|均应|always|must\b/iu.test(c.text)) blocked.add(c.id);
	}
	if (![...page.summary,...page.timeline].some(c=>c.ids.some(id=>blocked.has(id)))) return new Set<string>();
	const safe=(c:WikiClaim)=>!c.ids.some(id=>blocked.has(id));
	page.summary=page.summary.filter(safe);
	page.timeline=page.timeline.filter(safe);
	page.links=page.links.filter(id=>!blocked.has(id));
	page.gaps=[...new Set([...page.gaps,'条件是否已经确认？'])];
	return blocked;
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

// 同一范围内的其他主题只参与反证，不为新断言提供正向支持。
export function counterKeys(text:string,when:string) {
	const value=fieldValue(text,when);
	const keys=value?[value.key]:[];
	const subject=/^(.{1,30}?)(?:一律|默认|必须|统一|均应|例外|除外|不适用)/u.exec(text)?.[1];
	if(subject) keys.push('rule:'+subject.replace(/^(?:对外|外发|内部)/u,''));
	return keys;
}
