import type { WikiOutput } from './backgroundContract';
import type { WikiLink } from './wikiGraph';
import type { MemoryV2Record } from './types';
import { canTransferText } from './materialPolicy';

export const wikiStrategies = ['general','rule','architecture','decision','debug','progress','document'] as const;
export type WikiStrategy = typeof wikiStrategies[number];
export const layoutVersion='layout-4';
// 仅使编写要求改变的用途重新核验任务，其他用途的在途编写和分包恢复继续有效。
export const writingVersionFor=(purpose:string|undefined)=>purpose==='architecture'?'writing-4':'writing-3';
export const writingGuides:Record<WikiStrategy,string>={
	general:'结论、条件、当前状态、依据、事件与缺口。无依据时留空，不能猜测。',
	rule:'对象、触发条件、强度、动作、例外、最近确认。外发例外不能覆盖内部通则，局部偏好不升级。',
	architecture:'定义、别名依据、职责、边界及有方向的依赖。共现或同名不足以认定依赖。没有职责或依赖依据时，这些项留空。仍将其他可核实事实按原句写入摘要，保留条件和状态。',
	decision:'候选、已选方案、决策日、所据理由、替代与生效条件。未决定的日期不能列为已定，未给理由则留空。',
	debug:'环境、症状、尝试、失败条件、结果与复验。执行过、仅异环境成功或未复验均不代表已解决。',
	progress:'里程碑、预计与实际日期、确认变化、未决事项。截止日已过不代表已经完成。',
	document:'逐份保留定位、版本、条款与限定语。行号相同不能合并资料，摘要不能当作逐字引文。',
};

// 状态取自完整事实，否定、候选和范围限定先于肯定规则。
export function factState(text:string) {
	if(/未(?:能|经|作出|曾|有|做)?(?:决定|批准|确认|完成|复验|解决|通过|验证|敲定)|尚无|并未|没有决定|未定|待定|待确认|待复验|待批准|未知|不确定|未决|undecided|not (?:yet |been )?(?:decided|verified|complete)/iu.test(text)) return '未决';
	if(/提案|建议|候选|备选|考虑|拟|或许|可能|propos/iu.test(text)) return '备选方案';
	if(/预计|计划于|预期|预定|expected/iu.test(text)) return '预计';
	if(/[？?]|是否|除非|如果|假设|不代表|不能推断|不适用|尚待|否决|不再|曾经|此前|没|未|并非|取消/u.test(text)) return;
	if(/已决定|决定采用|决定选用|决定试行|已选定|最终确定/u.test(text)) return '决定';
	if(/复验通过|复验成功|已复验且已解决/u.test(text)) return '复验通过';
	if(/已完成|已交付|实际.+完成|进行中/u.test(text)) return '进展';
	if(/偏好|喜欢|默认/u.test(text)) return '偏好';
	if(/不得|必须|仅限|禁止/u.test(text)) return '约束';
	if(/步骤|方法|先.+再/u.test(text)) return '方法';
	if(/依赖|负责/u.test(text)) return '关系';
	if(/目标是|目标为/u.test(text)) return '目标';
	return;
}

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
export function heading(text:string, strategy:WikiStrategy):string {
	const state=factState(text);
	if(state==='未决'||state==='预计'||state==='备选方案') return state;
	switch(strategy) {
		case 'rule': return /除外|例外|除非|except/iu.test(text)?'例外':'规则';
		case 'architecture': return /依赖|边界|限制|depend/iu.test(text)?'依赖与边界':/负责|职责|responsible/iu.test(text)?'职责':'定义';
		case 'decision': return /备选|建议|提案|拟|未批准|propos/iu.test(text)?'备选方案':/理由|因为|原因|reason/iu.test(text)?'理由':state==='决定'?'决定':'核心结论';
		case 'debug': return /环境|版本|version/iu.test(text)?'环境':/复验|结果|成功|失败|result/iu.test(text)?'结果与复验':/尝试|重试|retry/iu.test(text)?'尝试':'症状';
		case 'progress': return state==='进展'?'进展':'核心结论';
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
