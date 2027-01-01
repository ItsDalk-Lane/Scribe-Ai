import type { Message, TaskRequest } from '../../types';
import { approvedPlanContent } from '../../interaction/chatPlan';
import { redact } from '../semantic/sources';
import { memoryTokens } from './textTokens';

export type UserInstructionSource = Pick<TaskRequest, 'instruction'>
	& Partial<Pick<TaskRequest, 'approvedPlanTaskId' | 'imageLinkEnd'>>;

export function taskRequestUserText(request: UserInstructionSource): string {
	try {
		return approvedPlanContent(request as TaskRequest)?.instruction ?? request.instruction;
	} catch {
		return request.instruction;
	}
}

/** 单条用户消息中真正由用户输入的部分；批准计划/引用资料不算用户原话。 */
export function userMessageText(message: Pick<Message, 'content' | 'taskPrompt'>): string {
	const prompt = message.taskPrompt;
	if (!prompt) return message.content;
	const limit = prompt.approvedPlan ? prompt.approvedPlan[0] : prompt.instruction;
	return message.content.slice(0, Math.max(0, limit));
}

const metaTerms = new Set([
	'记住', '记下', '记牢', '记忆', '记录', '偏好', '项目', '决定', '规则', '操作', '条目', '设置',
	'刚才', '上一条', '这条', '那条', '该条', '这次', '本次', '临时', '暂时', '统一', '使用', '默认',
	'一直', '总是', '每次', '以后', '今后', '我的', '你的', '内容', '保存', '移除', '删除', '停用',
	'禁用', '撤销', '撤回', '更正', '纠正', '取代', '更新', '记录一下', '请', '帮我', '可以', '需要',
]);

function normalized(text: string): string {
	return text.normalize('NFKC').trim().toLocaleLowerCase();
}

export function meaningfulTokens(text: string): Set<string> {
	const tokens = new Set<string>();
	const source = redact(text);
	for (const token of memoryTokens(source)) {
		const value = normalized(token);
		if (!value || metaTerms.has(value) || value.length < 2 && /^[a-z0-9]+$/u.test(value)) continue;
		if (metaTerms.has(value)) continue;
		tokens.add(value);
	}
	return tokens;
}

/** 只保留未被成对引号包住的用户指令，翻译/引用里的“记住/删除”不能成为操作依据。 */
export function unquotedInstruction(text: string): string {
	return text
		.replace(/```[\s\S]*?```/gu, ' ')
		.replace(/`[^`\n]*`/gu, ' ')
		.replace(/“[^”]*”/gu, ' ')
		.replace(/‘[^’]*’/gu, ' ')
		.replace(/「[^」]*」/gu, ' ')
		.replace(/『[^』]*』/gu, ' ')
		.replace(/"[^"\n]*"/gu, ' ')
		.replace(/(?<!\w)'[^'\n]*'(?!\w)/gu, ' ');
}

const negatedMemoryVerb = /(?:不要|别|不用|无需|不必|禁止|不得|不能|不可以|请勿|切勿|别再)\s*(?:再)?\s*(?:请|麻烦)?\s*(?:你)?\s*(?:帮我|帮忙|替我|给我)?\s*(?:再)?(?:记住|记下|记牢|记一下|保存.{0,8}?记忆|记录.{0,8}?(?:偏好|决定|规则)|更正|纠正|停用|禁用|忘记|忘掉|删除|移除|清除|撤销|撤回|取代|更新记忆|修改记忆|改记忆)|(?:do not|don't|never|no need to|without)\s+(?:remember|memorize|save|keep in mind|forget|delete|remove|disable|correct|update|undo|revert)\b[^.!?。！？\n]*/iu;

function doubleNegative(raw: string): boolean {
	return /(?:不要|别|切勿|不能|不可以|请勿)\s*(?:再)?(?:忘记|忘了|遗忘)|\b(?:do not|don't|never)\s+forget\b/iu.test(unquotedInstruction(raw));
}

/** 去掉引号与否定指令后的动作判定文本；双重否定“不要忘记”转为“记住”。 */
export function memoryDirectiveText(raw: string): string {
	let text = unquotedInstruction(raw);
	// “刚才记住的/上次保存的”指代旧记忆而不是新的写入指令。
	text = text.replace(/(?:刚才|上次|之前|上一条|刚才那条)(?:的)?(?:记住|记下|记录|保存|添加)(?:的)?/gu, ' ');
	text = text.replace(/(?:不要|别|切勿|不能|不可以|请勿)\s*(?:再)?(?:忘记|忘了|遗忘)/gu, ' 记住 ');
	text = text.replace(/\b(?:do not|don't|never)\s+forget\b/giu, ' remember ');
	text = text.replace(new RegExp(negatedMemoryVerb.source, 'giu'), ' ');
	return text;
}

/** 用户明确否定记住/保存等指令；双重否定不算否定。 */
export function isNegativeMemoryDirective(raw: string): boolean {
	if (doubleNegative(raw)) return false;
	return negatedMemoryVerb.test(unquotedInstruction(raw));
}

/** 后续插话取消此前的记忆请求。 */
export function isMemoryCancellationInstruction(raw: string): boolean {
	if (isNegativeMemoryDirective(raw)) return true;
	const text = unquotedInstruction(raw);
	return /(?:取消|停止|撤销|撤回|不要再|别再)\s*(?:记住|记下|记录|保存|记忆|这项决定|这个决定|这项偏好|这个偏好)|(?:忘记|忘掉)(?:刚才|这项|这个|前面的)?(?:的)?(?:决定|偏好|记忆)|\b(?:cancel|stop|undo|withdraw)\b.{0,16}\b(?:remember|memory|memories|saving)\b/iu.test(text);
}

/** 纯翻译/复述/引用请求，其中的引号内容不能作为用户自己的记忆要求。 */
export function isQuotedRequest(text: string): boolean {
	const unquoted = unquotedInstruction(text).trim();
	if (!unquoted) return false;
	if (/(?:记住|记下|记牢|保存|偏好|决定|规则|记忆|更正|纠正|停用|禁用|忘记|删除|移除|撤销|撤回)/u.test(unquoted)) return false;
	return /翻译|解释|说明|朗读|引用|复述|改写|校对|\b(?:translate|quote|repeat|paraphrase|explain)\b/iu.test(unquoted);
}

const templatePatterns: RegExp[] = [
	/(?:记住|记下|记牢|记一下|记忆|记录|保存|忘记|忘掉|删除|移除|停用|禁用|关闭|取消|撤销|撤回|更正|纠正|更新|修改|取代|替换|添加)/gu,
	/(?:项目决定|项目|偏好|决定|规则|规范|设定|设置|操作|条目|内容|约定|要求|策略|流程|方案|主题|经验)/gu,
	/(?:以后|今后|从现在(?:起|开始)|从今天起|一直|始终|永远|默认|长期|永久|每次|总是|这次|本次|临时|暂时|统一|一律|都要使用|都要用|都要|都用|先用|使用|采用|改用|改成|改为|换成|替换为|回答|保持)/gu,
	/(?:我的|你的|我们|我|请|麻烦|帮我|帮忙|替我|给我|你)/gu,
	/(?:尽量|能够|可以|需要|应该)/gu,
	/(?:的是|是|的|了|把|将)/gu,
];

/** 去掉记忆模板词但保留空白与标点，用于按完整词/版本号/小数核对关键值。 */
function templateText(text: string): string {
	let value = normalized(redact(text));
	for (const pattern of templatePatterns) value = value.replace(pattern, ' ');
	return value;
}

/** 去掉记忆模板词和标点后的内容骨架，用于核对是否引入新值/相反语义/附加内容。 */
function contentSkeleton(text: string): string {
	return templateText(text).replace(/[\s\p{P}\p{S}]+/gu, '');
}

const negatorPattern = /不|没|未|无|非|别|勿|\b(?:not|no|never|without)\b|n't/giu;

function hasNegator(text: string): boolean {
	negatorPattern.lastIndex = 0;
	return negatorPattern.test(text);
}

function stripNegators(text: string): string {
	return text.replace(negatorPattern, '');
}

function charCounts(text: string): Map<string, number> {
	const map = new Map<string, number>();
	for (const character of text) map.set(character, (map.get(character) ?? 0) + 1);
	return map;
}

/** 提取完整拉丁词与数字值，保留版本号、小数、千分位与常见单位，避免 npm 命中 pnpm、2 命中 12。 */
function valueTokens(text: string): string[] {
	let value = normalized(redact(text));
	value = value.replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, '');
	value = value.replace(/(\d(?:\.\d+)*)\s+(?=(?:%|(?:[kmgtp]i?b|b|bytes?|ms|s|sec(?:ond)?s?|min(?:ute)?s?|m|h|hours?|hz|px|em|rem)\b))/gu, '$1');
	return [...value.matchAll(/\d+(?:\.\d+)*(?:[a-z%]+)?|[a-z][a-z0-9._-]*/gu)].map(match => match[0]);
}

function tokenCounts(tokens: readonly string[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1);
	return map;
}

export type ContentAnchorStatus = 'ok' | 'pending' | 'reject';

/**
 * 核对候选字段是否由真实指令原意支撑：
 * - 规范化骨架直接出现在指令中且未丢失否定 -> ok；
 * - 含新值、相反语义或额外字符 -> reject；
 * - 仅字段排列/虚词差异导致无法直接匹配 -> pending（转待确认）。
 */
export function anchorFieldStatus(field: string, instruction: string, options: { allowEmptyAsTemplate?: boolean } = {}): ContentAnchorStatus {
	const skeleton = contentSkeleton(field);
	const source = contentSkeleton(memoryDirectiveText(instruction));
	if (!skeleton) {
		if (options.allowEmptyAsTemplate) return 'ok';
		return source ? 'pending' : 'reject';
	}
	if (!source) return 'reject';
	// 先按未压缩空白/标点的完整词与数字核对；npm 不能命中 pnpm，2 不能命中 12，1.2 不能命中 1.2.3。
	const rawField = templateText(field);
	const rawSource = templateText(memoryDirectiveText(instruction));
	const sourceValues = tokenCounts(valueTokens(rawSource));
	for (const [token, count] of tokenCounts(valueTokens(rawField))) {
		if ((sourceValues.get(token) ?? 0) < count) return 'reject';
	}
	if (source.includes(skeleton)) {
		if (!hasNegator(skeleton)) {
			let index = source.indexOf(skeleton);
			while (index >= 0) {
				const before = source.slice(Math.max(0, index - 4), index);
				if (/(?:不要|不用|不必|不能|不会|不再|没有|没|未|无|非|别|勿|不|not|no|never|n't)$/iu.test(before)) return 'reject';
				index = source.indexOf(skeleton, index + 1);
			}
		}
		return 'ok';
	}
	if (hasNegator(skeleton) && !source.includes(skeleton)) return 'reject';
	// 指令含否定而候选删除了否定（如“不备份”→“备份”），必须拒绝。
	if (hasNegator(source) && !hasNegator(skeleton) && stripNegators(source).includes(skeleton)) return 'reject';
	// 出现指令中没有的字符，直接拒绝。
	const needed = charCounts(skeleton);
	const available = charCounts(source);
	for (const [character, count] of needed) if ((available.get(character) ?? 0) < count) return 'reject';
	// 所有字符都有但顺序/虚词不同：低把握转待确认。
	return 'pending';
}
