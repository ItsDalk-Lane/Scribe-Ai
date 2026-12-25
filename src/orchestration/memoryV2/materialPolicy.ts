import { redact } from '../semantic/sources';
import { MemoryV2Error, type MemoryV2Record } from './types';

// 校验完整原文，不把脱敏后的副本写成规则，也不把匹配值带入错误信息。
function normalized(text: string): string {
	return text.normalize('NFKC').replace(/[\u200B-\u200F\u2060\uFEFF]/gu, '');
}

const credentialValue = /(?:密码|口令|密钥|私钥|凭据|凭证|令牌|授权码|验证码|访问码|api[\s_-]*key|(?:(?:access|auth|refresh|session|id)[\s_-]*)?token\b|password|passwd|secret|authorization)["']?\s*(?:(?:[:=]|是(?!否)|为|如下|\bis\b)\s*["']?\s*[^\s，。；,;]|[\t ]+[\w+./=-]{4,})/iu;
// “审批失败后不能保存草稿”说明业务条件。它并未要求拒绝存储用户当前提供的资料。
const noRetention = /(?:禁止|不允许|不可|不应|不要|请勿|切勿|严禁|无需|别|(?<!(?:撤回|撤销|过期|失效|失败|取消|释放)后)(?:不能|不得))(?:再|被|[将把][^，。；\n]{1,48}|在本地|长期|永久|进行|对此|对其|作)?(?:留存|保留|保存|存储|记录|记下|记住|持久化|存入记忆|写入(?:长期)?记忆)|(?:do not|don't|never)\s+(?:store|save|retain|remember|record)\b/iu;
const temporary = /一次性(?:指令|要求|请求|任务)|(?:仅|只)(?:限于?|用于?|供|适用(?:于)?|在|对)?(?:本轮|这一?轮|这一次|这次|本次|当前(?:任务|回答|回复))(?!对话|会话|聊天)|(?:本轮|本次|这次|这一次)(?:任务|回答|回复)?(?:限定|有效|临时使用)|\b(?:this (?:turn|reply|task) only|only (?:for |in )?this (?:turn|reply|task)|just this once)\b/iu;
const transferAction = /(禁止|不得|不允许|不可|不能|不要|请勿|切勿|严禁|别)(再|向外|[将把][^，。；\n]{1,48}?|向[^，。；\n]{1,24}?)?(外发|转发|转交|外传|上传|发送|发给|共享给|传给|传出)/u;
const localOnly = /(?:仅|只)(?:供|限于?|在|允许在)?本地|(?:do not|don't|never)\s+(?:send|forward|share|upload|transmit)\b|\blocal only\b/iu;
const privatePath = /(?:\/(?:Users|home|private\/var|Volumes)\/[^/\s]+\/|[A-Z]:[\\/]Users[\\/][^\\/\s]+[\\/])/iu;

// 材料准入与后文否决必须共享留存语义。凭据等敏感材料属于独立的内容过滤，不能仅因后文含凭据而抹去无关要求。
export function retentionDenied(raw:string,taskState=false):boolean {
	const text=normalized(raw);
	return noRetention.test(text) || (!taskState && temporary.test(text));
}

function restricted(text: string, taskState: boolean): boolean {
	return redact(text) !== text || credentialValue.test(text) || retentionDenied(text,taskState);
}

export function restrictedMemoryText(raw: string, taskState = false): boolean {
	return restricted(normalized(raw), taskState);
}

const clauseBoundary = /[，,。；;！？!?\n]/u;
const permission = /(?<!不)(?:可以|允许|准许|可供|可)(?:对外)?(?:发布|公开|流转|发送|转发|外发|转交|上传|共享)/u;
const condition = /(?:未经|未获|未完成|未通过|未得到|没有|若|如非|除非|在未)|(?:前|时|情况下|情况下均|条件下|批准后|许可后)$/u;
const exception = /^(?:例外(?:情况)?是|但(?:是)?|其中|唯独|除外的是)/u;
const currentMaterial = /(?:这|此|上述|下述|以下|以上|当前|所附|随附|前述|后附|[本该](?:次|条|段|文|份|消息|附件|材料|记录|规则|页)|记忆|原文|消息|资料|材料|内容|本身|保密|机密|隐私|模型)/u;

// 限制须能绑定到独立的业务对象。只有条件、接收方、指向当前材料或同时含其他禁令时均不放行。
function separateRuleObject(clause: string, match: RegExpExecArray, priorPermission: boolean): boolean {
	const [, verb = '', modifier = '', action = ''] = match;
	const before = clause.slice(0, match.index).trim();
	const after = clause.slice(match.index + match[0].length).trim();
	if (currentMaterial.test(clause) || transferAction.test(after) || /^(?:请勿|不要|切勿|别)$/u.test(verb)) return false;
	const subject = before.replace(exception, '').trim();
	const conditional = condition.test(subject);
	if (!conditional && !exception.test(before) && !priorPermission) return false;
	let object: string;
	if (/^[将把]/u.test(modifier)) {
		object = modifier.slice(1).trim();
	} else if (after) {
		if (/^(?:发给|传给|共享给)$/u.test(action) || /^(?:给|到|至|向|出去|他人|任何人|第三方|外部)/u.test(after)) return false;
		object = after;
	} else {
		if (conditional) return false;
		object = subject;
	}
	return /^[\p{L}\p{N}]{2,40}$/u.test(object) && !/^(?:本|该|任何|全部|所有|一切|原件|全文|文件|文本|记录|规则|信息|其他人)/u.test(object);
}

function transferAllowed(raw: string, kind: 'material' | 'record'): boolean {
	const text = normalized(raw);
	if (restricted(text, false) || privatePath.test(text) || localOnly.test(text)) return false;
	if (!transferAction.test(text)) return true;
	// 原始指令、问题、插话、来源和未核验输出不使用已存规则的语境。
	if (kind !== 'record') return false;
	for (const match of text.matchAll(new RegExp(transferAction, 'gu'))) {
		if (clauseBoundary.test(match[0])) return false;
	}
	// 逐句核对。后文的许可不能回溯，否定句内的“允许”也不提供业务语境。
	let priorPermission = false;
	for (const clause of text.split(clauseBoundary)) {
		const match = transferAction.exec(clause);
		if (match) {
			if (!separateRuleObject(clause, match, priorPermission)) return false;
		} else {
			priorPermission = permission.test(clause);
		}
	}
	return true;
}

export function canTransferText(raw: string): boolean {
	return transferAllowed(raw, 'material');
}

type RecordText = Partial<Pick<MemoryV2Record, 'title' | 'summary' | 'body' | 'conditions' | 'subject' | 'topic'>>;

function material(record: RecordText): string[] {
	return [record.title, record.summary, record.body, record.conditions, record.subject, record.topic].filter((text): text is string => Boolean(text));
}

export function assertStorable(record: RecordText, taskState = false): void {
	if (material(record).some(text => restrictedMemoryText(text, taskState))) {
		throw new MemoryV2Error('invalid', '内容含受限资料或仅适用于本轮，请核对后再保存。', { reason: 'restricted-content' });
	}
}

export function canTransferRecord(record: RecordText): boolean {
	return material(record).every(text => transferAllowed(text, 'record'));
}
