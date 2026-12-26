// 只比较能从完整用户原句还原的含义。未知的修饰词、额外动作、否定、数量和例外
// 均会使整句解析失败，调用方仍按原文判断。归组结果不能用作展示正文。
export interface FeedbackMeaning {
	scene: string;
	action: string;
	subject: string;
}

const scenes = [
	['周报', /^(?:每周(?:的)?(?:工作)?(?:报告|汇报)|(?:工作)?周报)/u],
	['月报', /^(?:每月(?:的)?(?:工作)?(?:报告|汇报)|(?:工作)?月报)/u],
	['日报', /^(?:每日(?:的)?(?:工作)?(?:报告|汇报)|(?:工作)?日报)/u],
	['进展说明', /^(?:进展|进度)(?:说明|汇报|报告|更新|通报)/u],
	['验收报告', /^验收(?:报告|汇报)/u],
	['会议纪要', /^会议纪要/u],
	['邮件', /^(?:电子邮件|邮件)/u],
	['方案比较', /^(?:(?:比较|对比)(?:不同|各个|各)?(?:方案|选项)|(?:方案|选项)(?:比较|对比))/u],
	['概念解释', /^(?:解释|讲解|介绍|说明)技术(?:概念|术语)/u],
	['原理解释', /^(?:解释|讲解|介绍|说明)技术原理/u],
] as const;

const concepts = [
	['结论', /^(?:结论|最终结论|结果|最终结果)$/u],
	['过程', /^(?:过程|经过|具体过程|事情的经过|工作过程)$/u],
	['进展', /^(?:进展|进度|工作进展|工作进度)$/u],
	['风险', /^(?:风险|风险点|潜在风险)$/u],
	['原因', /^(?:原因|理由|缘由)$/u],
	['背景', /^(?:背景|背景信息)$/u],
	['建议', /^(?:建议|建议事项)$/u],
	['示例', /^(?:例子|示例|实例|举例|例)$/u],
	['定义', /^(?:定义|概念定义)$/u],
	['行动项', /^(?:行动项|待办|待办事项)$/u],
	['差异', /^(?:区别|差异|不同点|差别)$/u],
	['优缺点', /^(?:优缺点|优劣|利弊)$/u],
] as const;

function concept(value: string) {
	return concepts.find(([,pattern])=>pattern.test(value))?.[0];
}

const verb = /^(?:列出|给出|写出|说明|介绍|交代|呈现|阐述|展示|指出|讲述|写|列|讲|说|谈|提|报|给|举)/u;
function opening(part: string) {
	const positioned = part.match(/^(?:把|将)?(.+?)(?:放在|放到|写在|置于)(?:最前面|最前|开头|首位|第一位)$/u)
		?? part.match(/^(.+?)(?:先行|前置|放最前)$/u);
	if (positioned) return concept(positioned[1]!);
	const prefix = part.match(/^(?:开头先|开头就|开头|一开始就|首先|优先|先|开篇先|开篇)(.+)$/u);
	return prefix && concept(prefix[1]!.replace(verb,''));
}

function formatAction(text: string) {
	const byFormat = text.match(/^(?:用|以|采用)(?:一张)?(表格|表|列表|清单)(?:的形式|形式)?(?:列出|列明|展示|呈现|说明|整理|写出|罗列|列)(.+)$/u);
	const byContent = text.match(/^(?:把|将)?(.+?)(?:整理成|做成|列成|制成|写成|放进|放在)(?:一张)?(表格|表|列表|清单)(?:里|中)?$/u);
	const item = concept(byFormat?.[2] ?? byContent?.[1] ?? '');
	const format = byFormat?.[1] ?? byContent?.[2];
	if (format && item) return [format==='表'?'表格':format,item];
	return undefined;
}

const approval = /^(?:我(?:个人)?(?:很|非常|更|比较)?(?:喜欢|偏好|偏爱)|我觉得|我认为)/u;
const ending = /,(?:我(?:很|非常|更)?喜欢|很好|很棒|非常好|(?:这样|读起来|看起来)(?:更清楚|更清晰|更直观|更容易理解|容易理解|很棒|很好|更好|容易抓重点))$/u;

export function feedbackMeaning(quote: string): FeedbackMeaning | undefined {
	if (quote.length>160 || /[\r\n]/u.test(quote)) return;
	let text = quote.normalize('NFKC').replace(/\s/gu,'').replace(/[。!.]$/u,'')
		.replace(/^(?:以后|今后|从现在起|默认),?/u,'');
	while (ending.test(text)) text = text.replace(ending,'');
	text = text.replace(approval,'').replace(/^在/u,'');
	const audience = text.match(/^(?:给|为|向|发给|面向|写给)(客户|读者|同事|领导)(?:的)?/u);
	const task = text.slice(audience?.[0].length ?? 0).replace(/^(?:撰写|编写|写|做|制作|整理)/u,'');
	for (const [scene,pattern] of scenes) {
		const subject = task.match(pattern)?.[0];
		if (!subject) continue;
		const content = task.slice(subject.length).replace(/^(?:的时候|时候|时|中|里|的)?[,]?/u,'')
			.replace(approval,'').replace(/^默认/u,'');
		const format = formatAction(content);
		const domain = [audience?.[1] ?? '',scene];
		if (format) return {subject,scene:JSON.stringify([...domain,'展示',format[1]]),action:format[0]!};
		const parts = content.split(/,?(?:然后再|随后再|接着再|再去|再|然后|随后|接着|之后)/u);
		const first = opening(parts[0]!);
		if (!first || parts.length>2) return;
		const second = parts.length===2 ? concept(parts[1]!.replace(verb,'')) : '';
		if (second===undefined || first===second) return;
		return {subject,scene:JSON.stringify([...domain,'顺序']),action:JSON.stringify([first,second])};
	}
	return undefined;
}
