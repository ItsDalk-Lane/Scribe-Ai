import type { WikiOutput } from './backgroundContract';
import type { WikiLink } from './wikiGraph';
import type { MemoryV2Record } from './types';
import { canTransferText } from './materialPolicy';

export const wikiStrategies = ['general','rule','architecture','decision','debug','progress','document'] as const;
export type WikiStrategy = typeof wikiStrategies[number];
export const layoutVersion='layout-1';
const profiles = {
	general: ['核心结论','适用条件','依据','时间线','相关主题','待核实'],
	rule: ['适用条件','规则','例外','时间线','依据'],
	architecture: ['定义','职责','依赖与边界','依据'],
	decision: ['决定','时间线','理由','备选方案','适用条件'],
	debug: ['环境','症状','尝试','结果与复验','适用条件'],
	progress: ['进展','时间线','待核实','依据'],
	document: ['资料核对','适用条件','依据','待核实'],
};
const indicators: [WikiStrategy,RegExp][]=[
	['document',/原文|核对资料|条款|逐字|verbatim|document|quote/iu],
	['debug',/排错|复验|重试|故障|错误|超时|调试|debug|error|failure/iu],
	['decision',/决定|决策|理由|备选方案|选型|为何选|decision|rationale/iu],
	['architecture',/架构|术语|定义|职责|依赖|代号|别名|architecture|glossary|dependenc/iu],
	['rule',/写作|偏好|约定|规则|周报|例外|偏爱|preference|rule|style/iu],
	['progress',/进展|交付|交接|进度|里程碑|延期|progress|delivery|milestone/iu],
];
export function strategyFor(text:string, fallback:WikiStrategy='general'):WikiStrategy {
	return indicators.find(([,pattern])=>pattern.test(text))?.[0]??fallback;
}
// 主动指定的用途优先。任务路由只对通过独立收益及成本门槛的类型开放。
const automaticLayouts:ReadonlySet<WikiStrategy>=new Set();
export function assignedStrategy(value:unknown,subject:string) {
	const selected=wikiStrategies.find(v=>v===value);
	if(selected) return selected;
	const detected=strategyFor(subject);
	return automaticLayouts.has(detected)?detected:'general';
}
function heading(text:string, strategy:WikiStrategy):string {
	switch(strategy) {
		case 'rule': return /除外|例外|除非|except/iu.test(text)?'例外':'规则';
		case 'architecture': return /依赖|边界|限制|depend/iu.test(text)?'依赖与边界':/负责|职责|responsible/iu.test(text)?'职责':'定义';
		case 'decision': return /备选|建议|提案|拟|未批准|propos/iu.test(text)?'备选方案':/理由|因为|原因|reason/iu.test(text)?'理由':/决定|已选|decide/iu.test(text)?'决定':'核心结论';
		case 'debug': return /环境|版本|version/iu.test(text)?'环境':/复验|结果|成功|失败|result/iu.test(text)?'结果与复验':/尝试|重试|retry/iu.test(text)?'尝试':'症状';
		case 'progress': return /预计|计划|拟|待确认|expected/iu.test(text)?'待核实':'进展';
		case 'document': return '资料核对';
		default: return '核心结论';
	}
}
type Item = { label:string; text:string; ids:string[] };
/** 只组织已发布的完整断言。模板和阅读顺序不能提升权限、修改正文或制造证据。 */
export function organizePage(page:WikiOutput, members:readonly Pick<MemoryV2Record,'id'|'conditions'>[],
	links:WikiLink[],strategy:WikiStrategy, locations=new Map<string,string>()) {
	const allowed=new Map(members.map(m=>[m.id,m.conditions]));
	const parts:Item[]=[];
	const add=(label:string,text:string,ids:string[])=>{
		if (ids.every(id=>allowed.has(id)) && canTransferText(text)) parts.push({label,text,ids});
	};
	for(const c of page.summary) {
		if (!c.ids.every(id=>allowed.has(id))) continue;
		for(const id of c.ids) {
			const when=allowed.get(id);
			if(when) add('适用条件',when,[id]);
		}
		add(heading(c.text,strategy),c.text,c.ids);
	}
	for(const c of page.timeline) add('时间线',c.at+' '+c.text,c.ids);
	for(const id of page.links) if(allowed.has(id)) add('相关记忆',id,[]);
	for(const [id,location] of locations) add('依据',location+' · 引用前核对原文',[id]);
	for (const link of links) {
		const label=link.kind==='contains'?(link.incoming?'上级主题':'下级主题'):link.kind==='depends'?(link.incoming?'被依赖':'依赖'):'相关主题';
		add(label,link.title+' '+link.id,[]);
	}
	const order=profiles[strategy];
	const priority=(item:Item)=>order.includes(item.label)?order.indexOf(item.label):order.length;
	return parts.sort((a,b)=>priority(a)-priority(b));
}
