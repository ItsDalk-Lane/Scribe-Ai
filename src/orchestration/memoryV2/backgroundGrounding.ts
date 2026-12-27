import type { BackgroundCandidate, BackgroundCard, BackgroundEvidence, DreamProposal } from './backgroundContract';
import { assertions, compact, nonAffirmative } from './backgroundStatements';
import { canonical, receiptBasis } from './backgroundReceiptProof';
import { feedbackMeaning } from './feedbackMeaning';
import { preferenceShapeOf, scopedFeedback } from './habits';
export { invocationOf, receiptProof } from './backgroundReceiptProof';

const persistent = /(?:很好|很棒|对了|没错|非常好|做得对|容易抓重点|更清楚|更容易|便于|方便|这样更|应该改为|我是|我的(?:母语|工作语言|职业)是|永远|以后|今后|往后|从现在起|一律|默认|长期|每次|始终|一直|通常|平时|习惯|偏好|喜欢|固定|约定|决定|规则|规范|改为|改用|更正|纠正|每[天周月季年])/u;
const temporary = /(?:(?:^|[\s。，、：,;；:或在自到至从仅为供按限于])(?:今|明)[天晚早日]|本[次周月轮期版回届]|[这那此](?:一|两|几)?(?:次|份|版|回|个(?!项目)|轮|篇|周|期|张|封|场|天)|临时|暂时|仅供(?![\p{L}\d]{0,12}(?:团队|项目|专案)使用)|限于本|只在本|就这|先试)/u;
const uncertain = /[?？]|(?:是否|能否|要不要|合不合适|不确定|假[如设]|比如说|打个比方|试想|或许|也许|不妨|有没有可能|请问|怎么样|如何看)/u;
const attributed = /(?:原文|示例|转[述发]|摘[引录]|引文|引用|来信|节选|范例|[他她]说|[^\s，。！？]{1,10}(?:称|提到|写道|说过|说[：:]|让我|要求我|给我的要求|的意见是|的要求是))/u;
const transform = /(?:翻[译成为]|译[成为]|转写|改写|润色|解释|转述|复述|概括|分析这[句段]|写.{0,4}回复)/u;

// “给初学者解释概念时”中的动词属于适用场景。仅在完整原话可分为场景、做法和本人肯定时放行。
// 指令、指代外部材料、转述、动作里的变换请求和截取的引文仍须拦截。
function describesActivity(text:string,c:BackgroundCandidate) {
	if(c.kind!=='belief' || c.summary!==text || c.quote!==text) return false;
	const shape=c.preference && preferenceShapeOf(text,c.preference);
	// 项目要求不能标为个人偏好，仅可用逐字核对的项目条件定位场景，仍由原范围保存。
	const scoped=!c.preference && scopedFeedback(c.when) && text.startsWith(c.when);
	if(!scoped && (!shape || shape.start!==0)) return false;
	const from=shape ? shape.from : c.when.length;
	const opening=text.slice(0,from).replace(/[，,\s]+$/u,'');
	const rest=text.slice(from);
	return transform.test(opening) && !transform.test(rest) && /^[\p{L}\p{N}]+时$/u.test(opening)
		&& !/(?:请|帮我|麻烦|给我|我要|要求|你|这|那|以下|如下|下列|上文|原话|他人|别人|同事|说的|例句|转述|复述)/u.test(opening)
		&& /^[，,\s]*[\p{L}\p{N}][\p{L}\p{N}、，, ]*[，,]我(?:个人)?(?:很|非常|更|比较)?(?:喜欢|偏好)[。！.!]?$/u.test(rest);
}

/** 绑定完整话语。截取引号内的一句，或把引号本身一起引用，都不能改变表达者。 */
export function attributedQuote(text:string, quote:string, candidate?:BackgroundCandidate):boolean {
	if (!quote || !text.includes(quote)) return false;
	const start = text.indexOf(quote);
	const before = text.slice(0,start);
	// 后置说明也能界定整段话的归属。引文可能包含后置说明本身，不能只读取截取位置之前的字符。
	const tail = text.slice(start).normalize('NFKC').replace(/\s/gu,'');
	if (/(?:这|那|上述|以上|前文|前面|刚才|上面|上一?句|前一?句|我说的|我写的|刚说的).{0,14}(?:是|为|来自|转述|引用|当作|作为).{0,14}(?:.{1,10}(?:说的|所言|提出的|的要求|的原话)|原话|原文|例句|例子|示例|样例|范例|举例|假设|虚构|转述|引文|摘录|别人的话|他人的话|他人|别人|同事|客户|对方|他[的说]|她[的说])|(?:这|那|前文|以上|上述|上一?句|刚才).{0,10}(?:并非|不是|不代表|不算).{0,8}(?:我|本人|事实|真实)|(?:只是|仅是|仅为|仅作)(?:一?个)?(?:例句|示例|例子|假设|举例)|(?:说错|写错|收回前言|撤回上句)/u.test(tail)) return true;
	const statement = text.slice(Math.max(before.lastIndexOf('\n'),before.lastIndexOf('。'))+1,start+quote.length);
	if (/^\s*(?:>|```)/mu.test(statement) || /[“‘「『《"']/u.test(statement)) return true;
	// 整句在说明“先讲定义，再给示例”时，示例是动作对象。引用标题、附言或截取的半句仍走常规归属检查。
	const feedback = text===quote && /示例|解释技术/u.test(quote) && feedbackMeaning(quote);
	const statementText = feedback ? quote.replace(/示例/gu,'例子').replace(/解释技术/gu,'讲解技术') : quote;
	if (attributed.test(before + statementText)) return true;
	if (transform.test(feedback ? statementText : text)
		&& !(text===quote && candidate && describesActivity(text,candidate))) return true;
	// 不接受把任意材料标题、发言人和冒号后的正文当作本人的要求。
	const header = before.match(/([^。！？\n：:]+)[:：]\s*[^。！？\n]*$/u)?.[1];
	return Boolean(header && !/^(?:请)?(?:我(?:的)?|记住|记下|要求|偏好|规则|决定|以后|今后)/u.test(header.trim()));
}

export function quotedFact(summary: string, quote:string):boolean {
	const claim = compact(summary).replace(/^用户(?:报告|自述|表示|称)(?:自己)?/u,'');
	const original = compact(quote);
	if (!claim || !original) return false;
	if (original.includes(claim)) return true;
	// “用户报告已完成…”允许省略自述的时间状语，但完成与未完成的方向不能改变。
	if (!/^用户(?:报告|自述|表示|称)/u.test(summary) || /未|不|没有|计划|将要/u.test(original)) return false;
	return original.includes(claim.replace(/^已(?=完成|结束|提交|确认)/u,''));
}

type UserProof = 'direct'|'review'|'discard'|'unsupported';

/** 只接受能从完整语句正向还原的事实。未表达持续性的普通指示最多进入人工核验。 */
export function userProof(c: BackgroundCandidate, source: string): UserProof {
	const i = source.indexOf(c.quote);
	if (i < 0 || !c.quote || attributedQuote(source,c.quote,c) || uncertain.test(source)) return 'discard';
	const left = source.slice(0,i).split(/[。；;！!\n]/u).at(-1) ?? '';
	const right = /[。；;！!\n]$/u.test(c.quote) ? '' : source.slice(i+c.quote.length).split(/[。；;！!\n]/u)[0] ?? '';
	const context = left+c.quote+right;
	const quote = compact(c.quote);
	const lead = source.slice(0,i).trimEnd().replace(/[。；;！!\n]+$/u,'').split(/[。；;！!\n]/u).at(-1) ?? '';
	if (c.kind==='belief' && (temporary.test(context) || (temporary.test(lead) && /如下|要求|仅限|格式|此例|示范|范本|约束/u.test(lead)))) return 'discard';
	if (c.kind==='belief') {
		if (!quotedFact(c.summary,c.quote)) return 'unsupported';
		// 删除常规引导语后，主体断言和它所在分句的限定都须保留。截取后半句不能省掉时间或否定。
		const statement = compact(context).replace(/^(?:请|请你|记住|记下|以后|今后|从现在起|我希望|我的偏好是|规则是)+/u,'');
		const content = compact(c.summary+c.when);
		const prefix = compact(left).replace(/^(?:请|记住|记下|以后|今后|从现在起|我希望|我的偏好是|规则是)+/u,'');
		if (prefix && !content.includes(prefix)) return 'discard';
		if (!content.includes(statement)) return 'review';
		// 同时陈述一般规则与特定情形下的例外，也明确给出了可复用的适用范围。
		const scopedRule = context.trim().startsWith(c.subject) && /(?:先.+再|应当|必须|不得|一律)/u.test(context)
			&& /[。；;，,].{1,22}(?:版[本]?|情形|情况|场景|条件下|时)(?:不|只|仅|应|需|须|可)/u.test(context);
		if (!scopedRule && !(c.preference && /\bI (?:prefer|like|love)\b/iu.test(c.quote)) && !persistent.test(context) && !persistent.test(source.slice(0,i).split('\n').at(-1) ?? '')) return 'review';
	}
	if (c.result && !quote.includes(compact(c.result))) return 'discard';
	if (c.limit && !quote.includes(compact(c.limit))) return 'discard';
	if (!c.subject || !quote.includes(compact(c.subject))) return 'review';
	if (!c.topic || !(quote.includes(compact(c.topic)) || (c.kind==='event' && compact(c.topic).endsWith('完成')
		&& quote.includes('完成') && quote.includes(compact(c.topic).slice(0,-2))))) return 'review';
	if (c.when && !quote.includes(compact(c.when))) return 'review';
	return 'direct';
}

// 模型有时把原文“某操作前…”标成更窄的分类名。只使用原句中明确给出的时间条件，
// 不从模型补写的分类名推断规模、项目或操作对象。
export function sourceCondition(c: BackgroundCandidate): string {
	if (c.kind!=='belief' || !c.when || compact(c.quote).includes(compact(c.when))) return c.when;
	const temporal = c.summary.match(/^([^，,。；;：:\s]{2,16})(前|后|时)/u);
	if (temporal && c.quote.includes(temporal[0]) && c.when.endsWith(temporal[1]!) && c.when.length <= temporal[1]!.length + 2) return temporal[0];
	return c.when;
}

function patternClaim(text:string):string {
	return canonical(text).replace(/^(?:(?:两|二|2|多)次(?:任务)?|各次|均|都|在|确认了|要求)+/u,'');
}

function supportsPattern(text:string, source:string):boolean {
	const claim = patternClaim(text), original = canonical(source);
	if (!claim) return false;
	// 含有某段文字的标题、举例或条件不能证明这条规律。先比对完整断言，复合顺序另作核对。
	if (assertions(source).some(part => canonical(part) === claim
		|| (!nonAffirmative(part) && canonical(part).replace(/^(?:以后|今后|已经|已)/u, '') === claim))) return true;
	// “确认了某类材料的顺序”只概括共同结构，不能据此推断某个具体排序。
	if (claim.endsWith('顺序')) {
		const subject = claim.slice(0,-2);
		return subject.length>=2 && original.includes(subject) && /先.+再|只列|仅列|排序|顺序|排在/u.test(original);
	}
	// 按顺序核对概括的多个动作，缺项只能概括同一来源中实际观察到的缺漏。
	const actions = claim.split(/后|然后|再/u);
	if (actions.length < 2) return false;
	let offset = 0;
	for (const item of actions) {
		const action = item.replace(/了/gu,'').replace(/都在|均在/gu,'前');
		const missing = action.endsWith('缺项') && /缺页|缺项|漏项/u.test(original);
		const token = missing ? action.slice(0,-2) : action;
		const index = original.indexOf(token,offset);
		if (token.length<2 || index<0) return false;
		offset = index + token.length;
	}
	return true;
}

/** 卡片编号、引用和数量校验后，还要让每个独立任务分别支撑结论；不把两次无关的成功拼成新经验。 */
export function groundedProposal(proposal:DreamProposal, cards:BackgroundCard[], evidence:BackgroundEvidence[],
	independence:ReadonlyMap<string,string>, invocations:ReadonlyMap<string,string>):boolean {
	if (!['method','pattern','skill','pin'].includes(proposal.type)) return true;
	const needsReceipt = proposal.type === 'method' || proposal.type === 'skill';
	const proven = new Set<string>();
	for (const card of cards.filter(item=>proposal.ids.includes(item.id))) {
		const refs = evidence.filter(e=>card.refs.includes(e.id) && proposal.refs.includes(e.id));
		if (!refs.length || (needsReceipt && !proposal.when.trim()) || canonical(card.when)!==canonical(proposal.when)) return false;
		let supported = false;
		for (const ref of refs) {
			const key = independence.get(ref.id);
			if (!key) continue;
			if (ref.kind==='verified') {
				const invocation = invocations.get(ref.id);
				if (!invocation) continue;
				const proof = receiptBasis(invocation, ref.text);
				if (proposal.when && !proof.condition(proposal.when)) continue;
				if (!proof.action(card.text)) continue;
				// 规律只取已观察到的分句，方法和技能还须由实际执行的动作支撑。
				if (!proof.action(proposal.text, needsReceipt)
					&& (needsReceipt || !supportsPattern(proposal.text, proof.observations.join('。')))) continue;
			} else {
				if (needsReceipt || ref.kind!=='user' || attributedQuote(ref.text,ref.text)) continue;
				if (!supportsPattern(proposal.text,card.text) || !supportsPattern(proposal.text,ref.text)) continue;
				if (proposal.when && !canonical(ref.text).includes(canonical(proposal.when))) continue;
			}
			proven.add(key);
			supported = true;
		}
		if (!supported) return false;
	}
	return proven.size>=2;
}
