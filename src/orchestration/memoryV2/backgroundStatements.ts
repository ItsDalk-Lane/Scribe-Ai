import type { BackgroundCandidate, BackgroundEvidence } from './backgroundContract';
import { validCalendarDate } from './toolContract';

// 这些比较只在本机使用。保留否定、数字和词序，空白和句读不能变成额外证据。
export function compact(text: string): string {
	return text.normalize('NFKC').toLowerCase().replace(/[\s，,。；;：:！？!?、（）()"“”'‘’「」]/gu, '').replace(/\.$/u, '');
}

/** 在原句上判断状态，再做文本归一化。逗号分隔的两个受事可能有完全不同的进度。 */
export function assertions(text: string): string[] {
	return text.normalize('NFKC').split(/[，,。；;！!\n]|\.(?=\s|$)/u)
		.map(part => part.trim()).filter(Boolean);
}

export function nonAffirmative(part: string): boolean {
	// 拒绝把修饰语、条件、通知或计划去掉后剩下的动作视为已发生。
	const negative = /未|没|不|无(?:法|须|需)|否认|并非|禁止|勿|失败|取消|跳过|中止|撤销|(?:^|[:：= ])(?:否|false|no|0)$/iu;
	const prospective = /待(?:办|定|处理|执行|确认|完成|审核|提交|进行)|需(?!求)|(?<![已经])将|会在|明[天早晚]|下(?:一|个)?[周月季年]|后天|计划|预计|拟于|打算|准备|希望|目标/u;
	const indirect = /[?？“‘「『]|建议|要求|务必|应当|必须|(?<!申|邀)请|可能|才能|如果|假[如设]|后(?:再|才|须|方|可|应)|方可/u;
	return negative.test(part) || prospective.test(part) || indirect.test(part)
		|| /\b(?:not|never|no|failed|pending|planned|skipped|incomplete|denied|cancelled|canceled|todo|false)\b/iu.test(part);
}

// 只接受明示的日历日期或相对于来源日有唯一含义的日期。不用提取时间补全未给出的年月日。
// 只有谓语前的时间状语确定发生日期。文档名或动作对象里的日期必须留在原始对象中。
const calendar = /^(?:在|于)?(?:(\d{4})(?:年(\d{1,2})月(\d{1,2})[日号]|([-/.])(\d{1,2})\4(\d{1,2}))(?!\d)|今天|今日|昨天|昨日|前天)/u;

function dateIn(text: string, reportedAt: string): string | null | undefined {
	const match = startOfAction(text).match(calendar);
	if (!match) return undefined;
	if (!match[1]) {
		const days = match[0].endsWith('前天') ? 2 : match[0].includes('昨') ? 1 : 0;
		return new Date(Date.parse(reportedAt + 'T00:00:00Z') - days * 86_400_000).toISOString().slice(0, 10);
	}
	const date = [match[1], (match[2] ?? match[5])!.padStart(2, '0'), (match[3] ?? match[6])!.padStart(2, '0')].join('-');
	return validCalendarDate(date) && date <= reportedAt ? date : null;
}

const narration = /^用户(?:报告|自述|表示|称)(?:自己)?[:：]?/u;
const introduction = /^(?:而且|但是|不过|但|另外|此外|随后|之后|并且|并|也|又|接着|然后|实际上|确实|由我|我本人|我|本人|曾经|已经|已于|已在|已|刚刚|刚|正式|终于|成功|亲自|此前|之前|本周|上周|本月|上月|去年|上个月|上星期|上个星期|当时|当天|当日)+/u;
const completed = /已经|已|曾经|刚刚|终于|成功|完毕|了$|(?:完成|提交|收到|交付|启动|确认|结束|通过|失败)了/u;
const framed = /(?:[如假倘]若|如果|假设|条件|只有|请|要求|务必|预计|目标|计划|打算|指示|示例|提示|转告|原话|假如|即使)/u;

function actionText(text: string): string {
	return text.replace(/\s/gu, '').replace(/(完成|提交|交付|确认|启动|结束|通过|收到)了/gu, '$1');
}

function startOfAction(text: string): string {
	return actionText(text).replace(narration, '').replace(introduction, '');
}

function core(text: string): string {
	const body = startOfAction(text);
	return calendar.test(body) ? body.replace(calendar, '').replace(/^(?:上午|下午|晚上|早上|中午|凌晨)/u, '').replace(introduction, '') : body;
}

// 在完整语境中寻找状态变化。省略受事的否定和指代要约束先前断言，明确的其他对象则独立核验。
const reversal = /回退|复原|还原|撤消|撤掉|作罢|退回原|反悔|有误|说错|写错|宣布无效|否认|未能保留|回滚|撤销|撤回|作废|取消|收回|失败|失效|中止|未生效|不属实|不成立|不算数|没做完|并没有$|待(?:确认|核实|复核|验证)|无法(?:确认|核实|验证)|(?:还|尚|并)?(?:未|没(?:有)?|不)(?:能|曾|真正|实际|最终)?(?:完成|成功|执行|通过|提交|交付|生效|做完|发生|实现|归档|结束|落地)|\b(?:rolled\s*back|rollback|reverted|cancelled|canceled|failed|incomplete|unconfirmed|pending|not\s+(?:done|completed?|successful|applied))\b/iu;
// 只认同类型下明确不同的命名对象。状态、修饰语和执行者都不能证明对象变了。
export function distinctTarget(before: string, after: string): boolean {
	// 核对动作已结束与被核对的业务尚未成功可以同时成立。
	if (/(?:检查|查询|核对|查看|检索)(?:状态)?(?:已|已经)?完成/u.test(before)
		&& !/检查|查询|核对|查看|检索/u.test(after) && /(?:日|周|月|季|年)报/u.test(after)) return true;
	const context=(text:string)=>text.match(/外发|内部|对外|对内/u)?.[0];
	if (context(before)&&context(after)&&(context(before)==='外发'||context(before)==='对外')!==(context(after)==='外发'||context(after)==='对外')) return true;
	const classes = [/(?:日|周|月|季|年|半年|双周)报/gu, /(?:上午|下午|晚间)场/gu,
		/(?:订单|项目|任务|文件|批次|工单|版本|记录|编号)[a-z0-9_-]+/giu, /[a-z0-9_-]+\.(?:md|pdf|txt|csv|json)\b/giu];
	for (const group of classes) {
		const first = before.match(group), next = after.match(group);
		if (first && next) return !first.some(name=>next.includes(name));
	}
	return false;
}

export function laterInvalidates(parts: string[], index: number): boolean {
	const original = compact(parts[index] ?? '');
	const later = parts.slice(index+1);
	for (const [n,next] of later.entries()) {
		const clause = next.normalize('NFKC').trim();
		const correction = /更正|纠正|修正|勘误|澄清|说错|写错|收回前言|前言作废/u.test(clause);
		if (!reversal.test(clause) && !correction) continue;
		if (/^\d+\s+(?:tests?|checks?|cases?)\s+(?:failed|pending|cancelled|canceled)$/iu.test(clause) &&
			/\d+(?:tests?|checks?|cases?)passed/iu.test(original)) continue;
		const target = compact(clause+(correction && clause.length<=5 ? later[n+1] ?? '' : ''));
		if (distinctTarget(original,target)) continue;
		return true;
	}
	return false;
}

/** 由宿主核对已发生的自述。引文只定位原文，行为主体、动作、前后状态与日期都从所在分句重新读取。 */
export function reportedEvent(candidate: BackgroundCandidate, source: BackgroundEvidence): { eventDate?: string } | undefined {
	const parts = assertions(source.text);
	const claims = assertions(candidate.summary);
	if (claims.length !== 1 || !validCalendarDate(source.at)) return undefined;
	const claim = claims[0]!;
	const action = core(claim);
	if (action.length < 2 || nonAffirmative(claim) || !assertions(candidate.quote).some(part => actionText(part).includes(action))) return undefined;
	const matches = parts.filter(part => actionText(part).includes(action));
	if (matches.length !== 1) return undefined;
	const part = matches[0]!;
	const index = parts.indexOf(part);
	// 非本人主语或额外限定不允许被短引文删去。对明确保留的自述，只去掉可核对的时间、本人和完成体。
	if (core(part) !== action || nonAffirmative(part)) return undefined;
	// 可以归一化“已”这个完成体，不能擅自增加亲历方式、频率或相对时间。
	const speaker = /^(?:我|本人|已经|已)+/u;
	const asserted = actionText(claim).replace(narration, '').replace(speaker, '').replace(calendar, '').replace(speaker, '');
	if (!actionText(part).includes(asserted)) return undefined;
	const prior = parts[index - 1] ?? '';
	const joined = prior && source.text.normalize('NFKC').replace(/\s/gu, '').includes((prior + ',' + part).replace(/\s/gu, ''));
	if (joined && framed.test(prior)) return undefined;
	if (laterInvalidates(parts, index) || parts.slice(index + 1).some(item => !distinctTarget(compact(part), compact(item)) && nonAffirmative(item) && item.includes(candidate.subject) && item.includes(action.slice(-2)))) return undefined;
	// 逗号前仅有时间状语时属于同一动作。其他动作的时间、上一句话的时间不沿用。
	const date = dateIn(joined && !core(prior) ? prior + part : part, source.at);
	const claimedDate = dateIn(claim, source.at);
	if (date === null || (claimedDate !== undefined && claimedDate !== date)) return undefined;
	// 只出现一个裸动词，无法区别操作指示和已发生的事实。已知过去的时间、完成体或明确同日的自述可以定位。
	if (!completed.test(part) && !date && !/(?:上[周月]|上个[月季]|去年|此前|之前)/u.test(part)) return undefined;
	if (date === source.at && !completed.test(part) && !/我|本人|正式|确实/u.test(part)) return undefined;
	return date ? { eventDate: date } : {};
}
