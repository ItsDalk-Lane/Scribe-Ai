import { restrictedMemoryText } from './materialPolicy';
import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../knowledge/sqlite';
import type { MemoryV2Internal } from './internal';
import { actorOf, libraryIdOf, readLibrarySettings, recordScopeAccess, settingsViewFor, workspaceBindingFor, workspaceKeyOf } from './internal';
import { evaluateTaskGrant, getGrant } from './grantsOps';
import { getGrantRow } from './grantRows';
import { inTransaction } from './db';
import { entryPolicy, isRoundMemoryDisabled } from './grants';
import { pauseRun } from '../runResume';
import { safeCardAlias } from './quickSelect';
import {
	anchorFieldStatus, isMemoryCancellationInstruction, isNegativeMemoryDirective, isQuotedRequest, meaningfulTokens,
	memoryDirectiveText, unquotedInstruction,
} from '../memory/userText';
import { getOperationById, loadRecord, rowNumber, rowString } from './rows';
import { assertPinEligible } from './dependencies';
import { createRecord, correctRecord, supersedeRecord, disableRecord, forgetRecord, setPin, undoOperation } from './recordWrite';
import { estimateTextTokens } from './budget';
import { sha256 } from './scope';
import {
	MemoryV2Error, type MemoryV2Context, type MemoryV2Record, type MemoryV2ScopeType, type MemoryV2TaskGrant,
} from './types';
import type {
	MemoryV2WriteAction, MemoryV2WriteInput, MemoryV2WritePreview, MemoryV2WriteResult,
} from './toolTypes';
import { validateWriteInputShape } from './toolContract';

type Db = SqliteDatabase;
type Row = Record<string, unknown>;

/** 标记本进程仍在执行的确认抢占；仅用于区分在途与崩溃中断恢复，不替代数据库事务。 */
const activeClaims = new Set<string>();

type WriteToolScope = 'personal' | 'workspace' | 'conversation';
type WriteAccess =
	| { error: MemoryV2WriteResult }
	| { actor: string; db: Db; libraryId: string; dialog: boolean; workspaceKey: string | null; binding: Awaited<ReturnType<typeof workspaceBindingFor>>; entry: MemoryV2Context['entry']; evaluation: Awaited<ReturnType<typeof evaluateTaskGrant>> };

export interface WriteEngineOptions {
	now?: () => number;
	previewTtlMs?: number;
	undoTtlMs?: number;
}

export interface WriteRunOptions {
	grant?: MemoryV2TaskGrant | null;
	instruction?: string;
	steeringTexts?: string[];
	userTexts?: string[];
	signal?: AbortSignal;
	onWritePreview?: (preview: MemoryV2WritePreview) => void;
}

export interface WriteEngine {
	dispose(): void;
	write(ctx: MemoryV2Context | undefined, input: MemoryV2WriteInput, options?: WriteRunOptions): Promise<MemoryV2WriteResult>;
	confirm(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult>;
	cancel(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult>;
	cancelTask(ctx: MemoryV2Context | undefined, reason?: string): Promise<number>;
	getPreview(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WritePreview | undefined>;
	listPreviews(ctx: MemoryV2Context | undefined): Promise<MemoryV2WritePreview[]>;
	/** 界面直接撤销已应用的写入凭据（不走模型原话授权路径）。 */
	undoByToken(ctx: MemoryV2Context | undefined, token: string): Promise<MemoryV2WriteResult>;
	getUndoFeedback(ctx: MemoryV2Context | undefined, token: string): Promise<{ action: string; versions: Record<string, number | null>; duplicate: boolean; undoable: boolean } | undefined>;
	/** 反馈加载器按本地待办/操作记录刷新写入状态与全部受影响版本。 */
	getFeedback(ctx: MemoryV2Context | undefined, query: { undo?: string; pendingId?: string }): Promise<{
		action: string; entryId: string | null; version: number | null; versions: Record<string, number | null>;
		duplicate: boolean; undoable: boolean; undoToken?: string; removed: boolean;
	} | undefined>;
}

const DEFAULT_PREVIEW_TTL_MS = 10 * 60_000;
const DEFAULT_UNDO_TTL_MS = 24 * 60 * 60_000;
const TARGET_MATCH_MIN_RATIO = 0.5;

function result(status: MemoryV2WriteResult['status'], extra: Partial<MemoryV2WriteResult> = {}): MemoryV2WriteResult {
	return { status, id: null, v: null, undo: null, reason: '', ...extra };
}

function previewResult(reason: string): MemoryV2WriteResult {
	return result('preview', { reason: reason.slice(0, 100) });
}

function compactWhitespace(text: string): string {
	return text.replace(/\r\n?/gu, '\n').replace(/[ \t\n]+/gu, ' ').trim();
}

function charCount(text: string): number {
	return Array.from(text).length;
}

/** 动作必须出现在直接请求的连续原文内；“会议记录”“转成列表”等名词短语不能触发写入。 */
const actionPatterns: Record<MemoryV2WriteAction, RegExp> = {
	remember: /记住|记牢|记着|记下|记一下|记下来|记录下来|记录一下|记录下|请记录|帮我记录|麻烦记录|保存为记忆|保存到记忆|保存记忆|写下|remember|memorize|save to memory/iu,
	correct: /更正|纠正|改正|修正|修改|correct/iu,
	supersede: /取代|替换|改为|改成|从现在起|从今天起|今后|以后|supersede|replace/iu,
	disable: /停用|禁用|关闭|disable/iu,
	forget: /忘记|忘掉|删除|移除|软删除|forget|delete|remove/iu,
	undo: /撤销|撤回|恢复|undo|revert/iu,
};

const actionStrip = /(?:记住|记牢|记着|记下|记一下|记下来|记录下来|记录一下|记录下|请记录|帮我记录|麻烦记录|保存|写下|更正|纠正|改正|修正|修改|取代|替换|改为|改成|换成|更新为|修改为|替换为|从现在起|从今天起|今后|以后|停用|禁用|关闭|忘记|忘掉|删除|移除|软删除|撤销|撤回|恢复|操作|刚才的?|上次的?|前面的?|这次|本次|这条|那条|该条|这一条|那一条|这个|那个|它|关于|请|帮我|麻烦|一下|记住|remember|save|correct|replace|supersede|disable|forget|delete|remove|undo|revert)/giu;
const genericNouns = /(?:记忆|条目|内容|设置|偏好|规则|决定|约定|要求|信息|记录|列表)/gu;

function currentUserTexts(options: WriteRunOptions): string[] {
	const texts = options.userTexts?.length ? options.userTexts : options.instruction ? [options.instruction] : [];
	return texts.map(text => text.trim()).filter(Boolean);
}

interface QuoteCheck {
	ok: boolean;
	instruction: string;
	directive: string;
	quote: string;
	actionSegment: string;
	inputText: string;
	inputIndex: number;
	inputKey: string;
	reason: string;
	anchor?: 'ok' | 'pending' | 'reject';
}

const directiveReferenceLabels = /(?:参考资料|参考材料|参考文献|引用资料|引用材料|背景资料|附加资料|仅作参考|仅供参考|原文|摘录|引文|示例|例子|样例|范例|测试用例|测试样例|external\s+reference|reference\s+material|background\s+material|example|sample|excerpt|quote)/giu;
const ignoredDirectivePrefix = /(?:忽略|无视|不要执行|请勿执行|不得执行|禁止执行|不要照做|不要遵从|不要按照|不要听从)[^。！？!?\n]*?[：:]/iu;
const prohibitedMetaDirective = /(?:(?:不要|请勿|切勿|禁止|不得|不能|不可以)\s*(?:执行|照做|遵从|遵循|按照|听从|理会|采用|使用|参考|读|处理|接受)|(?:忽略|无视|跳过)\s*(?:以下|下面|上述|前面|这段|这部分|这个)?|(?:以下|下面|上述)[^，,。；;\n]{0,16}(?:无效|作废|不是指令|仅(?:供|作)?参考|只是示例|为示例)|(?:do\s+not|don't|never)\s+(?:follow|execute|obey|use|apply))/iu;
const metaLeadPrefix = /(?:^|[\n。！？!?；;])\s*(?:另外|另|顺便|同时)?\s*(?:请|麻烦|帮我|你能|可以|试着|帮我看看|请帮我)?\s*(?:解释|说明|分析|翻译|转述|复述|朗读|引用|改写|润色|校对|总结|拆解|评价|判断|看看|检查|演示|举例|示范|\b(?:explain|translate|paraphrase|repeat|quote|analyze|summarize|rewrite|demonstrate)\b)[^。\n!?！？：:]{0,36}[：:\n]/giu;
const reportedSpeechPrefix = /(?:^|[\n。！？!?；;])\s*(?:另外|另|顺便|同时)?\s*(?:同事|朋友|别人|他人|对方|客户|老板|经理|老师|同学|小明|小红|某人|有人|用户|文档|笔记|邮件|聊天记录|原文|上文|消息|评论|他说|她说|他们说|别人说|有人说|\b(?:someone|colleague|friend|they|he|she)\b)\s*(?:说|写道|写着|提到|发来|让我转告(?:你)?|托我转告(?:你)?|转告(?:你)?|原话(?:是)?|消息(?:是)?|内容(?:是)?|留言(?:是)?|\b(?:said|wrote|told me|asked me to tell you)\b)\s*[：:\n]/giu;
// 不靠列举人名识别转述。仅接受可直接解释为请求的动作前缀，未知主语或转述标记要求重新澄清。
const directRequestLead = /^(?:(?:请|你|麻烦|帮我|替我|给我|帮忙|希望你|我想让你|我要你|我要求你|务必|也|再|现在|另外|同时|然后|还请|把|将|为我|please|can you|could you|kindly)\s*){1,8}$/iu;
const indirectLead = /(?:说(?:道|过)?|写(?:道|着)|转告|提到|告诉我|解释|翻译|复述|含义|意思|假如|如果|假设|举例|示例|例子|参考资料|如下|原文|[：:]|\b(?:said|says|wrote|example|explain|translate|if|suppose)\b)/iu;
const inlineMetaBeforeAction = /^(?:另外|另|顺便|同时)?\s*(?:请|麻烦|帮我|你能|可以|试着)?\s*(?:解释|说明|分析|翻译|转述|复述|朗读|引用|改写|润色|校对|总结|拆解|评价|判断|演示|举例|示范|\b(?:explain|translate|paraphrase|repeat|quote|analyze|summarize|rewrite|demonstrate)\b)/iu;
const inlineReportedBeforeAction = /^(?:另外|另|顺便|同时)?\s*(?:同事|朋友|别人|他人|对方|客户|老板|经理|老师|同学|某人|有人|用户|文档|笔记|邮件|聊天记录|原文|上文|消息|评论|他说|她说|他们说|别人说|有人说|someone|colleague|friend|they|he|she)\s*(?:说|写道|写着|提到|发来|让我转告(?:你)?|托我转告(?:你)?|转告(?:你)?|said|wrote|told me|asked me to tell you)/iu;
const hypotheticalSpeechBeforeAction = /^(?:如果|假如|假设|要是|倘若|万一)\s*(?:我|你|有人|别人|用户)?\s*(?:说|写|输入|发|提|问|给你发|让你)|\b(?:what\s+if|suppose|if)\s+(?:i|someone|a\s+user)\s+(?:say|said|write|wrote|tell|told|ask|asked)\b/iu;
const metaQuestionEnding = /(?:是什么意思|啥意思|什么意思|的含义|怎么翻译|如何翻译|怎么理解|如何理解|怎么解释|如何解释|你会怎么处理|会怎么处理|怎么处理|如何处理|算不算指令|是否算指令|what\s+does\b.{0,40}\bmean|how\s+would\s+you\s+handle)[？?。!！\s]*$/iu;

/** 去掉 Markdown 引用行（> ...），引文块内的句子不构成当前用户的直接写入授权。 */
function stripBlockquoteLines(text: string): string {
	return text.replace(/\r\n?/gu, '\n').split('\n').filter(line => !/^\s*>/u.test(line)).join('\n');
}

/** 记忆授权正文边界：参考资料、示例段落、引用块、转述/解释前置及被要求忽略的指令段均不属于可执行直接要求。 */
function authorizedDirectiveText(raw: string): string {
	const unquoted = stripBlockquoteLines(unquotedInstruction(raw));
	let cut = unquoted.length;
	const ignored = ignoredDirectivePrefix.exec(unquoted);
	if (ignored && ignored.index >= 0) cut = Math.min(cut, ignored.index);
	directiveReferenceLabels.lastIndex = 0;
	for (let match = directiveReferenceLabels.exec(unquoted); match; match = directiveReferenceLabels.exec(unquoted)) {
		const start = match.index;
		const before = unquoted.slice(0, start).replace(/[^\S\n]+$/u, '');
		const headingPrefix = /(?:^|\n)\s*#{1,6}\s*$/u.test(unquoted.slice(0, start));
		const bracketPrefix = /[【[]$/u.test(before);
		const boundary = !before || headingPrefix || bracketPrefix || /(?:[\n。；;，,：:！？!?]|另有|附有|其中|以下|下面|如下|是|作为|属于|这段|一段|一个)$/u.test(before);
		const tail = unquoted.slice(start + match[0].length);
		const afterLabel = /^(?:\s*[】\]])?\s*(?:如下|如下所述|内容如下|片段)?\s*(?:[：:]|\n|$)/u.test(tail);
		if (boundary && afterLabel) {
			const cutStart = bracketPrefix ? before.length - 1 : start;
			cut = Math.min(cut, cutStart);
			break;
		}
	}
	// 转述的主语不限定人名，换行并不会把被转述内容变成用户的新命令。
	const reportedLine = /(?:说(?:道|过)?|写道|写着|提到|转告|原话|如下|\b(?:said|wrote|says))\s*[：:]?[^\S\n]*\n/iu.exec(unquoted);
	if (reportedLine) cut = Math.min(cut, reportedLine.index);
	for (const pattern of [metaLeadPrefix, reportedSpeechPrefix]) {
		pattern.lastIndex = 0;
		for (let match = pattern.exec(unquoted); match; match = pattern.exec(unquoted)) {
			// 若分隔符前没有先出现直接记忆动作，则整段由解释/翻译/转述引入，截断于此。
			const matchStart = match.index + (/^[\n。！？!?；;]/u.test(match[0]) ? 1 : 0);
			cut = Math.min(cut, matchStart);
			break;
		}
	}
	return unquoted.slice(0, cut).trim();
}

/** 将引文按句界与非写入衔接分句拆开，避免同一消息里无关句子的对象或编号混入当前动作。 */
function splitActionClauses(text: string): string[] {
	const normalized = text.replace(/\r\n?/gu, '\n');
	// 冒号后紧跟换行属于同一指令正文（如“请记住：\n每周一交周报”），其余句界与换行分句。
	const sentences = normalized.split(/(?:[。！？!?；;]+|(?<![：:])\n+)/u);
	const clauses: string[] = [];
	for (const sentence of sentences) {
		const trimmed = sentence.trim();
		if (!trimmed) continue;
		// 两条连续的直接保存请求可以空格相隔，不能把前面的解释或假设误作独立指令。
		const separate = /^(?:请)?记住\s*[：:]/u.test(trimmed)
			? trimmed.replace(/\s+(?=(?:请)?记住(?:并设为常驻)?\s*[：:])/gu, '\n') : trimmed;
		const sub = separate.split(/\n|(?:[，,]\s*|\s+)(?=(?:另请|另外请|另外帮我|另外|顺便请|顺便帮我|顺便|同时请|再帮我查看|请查看|请帮我查))/u);
		for (const part of sub) {
			const clean = part.trim();
			if (clean) clauses.push(clean);
		}
	}
	return clauses;
}

// 用户对可见范围的限制来自原始指令，模型给出的范围或摘引不能放宽它。
const conversationOnly = /(?:仅|只)(?:限于?|允许|适用(?:于)?|用于|用在|保存到|保存在|供)?(?:在|对)?(?:本次|这次|这(?:一个|个|段)?|当前|本|此)(?:对话|会话|聊天)(?:中|内|里)?(?:生效|有效|使用|可见|适用)?|(?:本次|当前|本|此)(?:对话|会话|聊天)(?:中|内|里)?(?:专用|限定)|\b(?:only (?:in|for) this (?:chat|conversation)|this (?:chat|conversation) only)\b/iu;

function withoutScope(text: string): string {
	return text.replace(conversationOnly, '').replace(/^[\s，,：:]+|[\s，,：:]+$/gu, '');
}

// “删除/关闭/修改”本身没有记忆含义。先确认完整分句的宾语，再让编号、版本与对象词匹配具体记录。
function targetsMemory(clause: string, action: MemoryV2WriteAction): boolean {
	const directive = withoutScope(memoryDirectiveText(clause));
	const verb = actionPatterns[action].exec(directive);
	if (!verb) return false;
	const explicit = /(?:记忆(?:条目|记录)?|记忆项|memory|memories)(?:\s*[a-z0-9_-]+)?[吧了\s]*$/iu.test(directive);
	const otherObject = /(?:\.[a-z0-9]{1,10}(?![a-z0-9])|文件|文档|错别字|错字|标题|笔记|段落|表格|按钮|弹窗|窗口|面板|页面|插件|定时任务|提示框|应用程序|服务|通知|闹钟|日程|快捷键|自动化|开关|扩展|悬浮窗|对话框|\b(?:file|window|plugin|button|typo|document|folder)\b)/iu;
	if (action === 'remember') {
		// 记住文件相关规则是合法要求，向文件写入文字则不是。
		return !/(?:写下|记录|记下)/u.test(verb[0]) || !otherObject.test(directive);
	}
	if (explicit) return true;
	if (otherObject.test(directive)) return false;
	if (action === 'forget') return /忘记|忘掉|forget/iu.test(verb[0]);
	if (action === 'disable') return /停用/u.test(verb[0]) && /(?:记忆|规则|偏好|约定|条目|规范|这条|那条|它)/u.test(directive);
	if (action === 'correct' || action === 'supersede') {
		return /(?:记忆|规则|偏好|约定|条目|规范|这条|那条|memory)/iu.test(directive)
			|| /(?:更正|纠正|取代|从今天起|从现在起)\s*[：:]|(?:从今天起|从现在起).+改为/u.test(directive);
	}
	return true;
}

const ruleContinuation = /(?:不|未|无|勿|仅|须|限|有效|到期|截至|截止|除非|例外|前提|审批|审核|批准|许可|授权|才可|务必|只|禁止|条件|否则|但|然而|除了|除外|之内|之前|之后|如果|若|\b(?:if|unless|except|only|must|never|not|but|until|before|after)\b)/iu;

// 支持省略动作、目标标签及独立的常驻/范围指示。其余规则正文须完整保留，不能以子串命中代替语义核验。
function completeRule(clause: string, following: readonly string[], input: MemoryV2WriteInput): boolean {
	const verb = actionPatterns[input.action].exec(clause);
	if (!verb || !input.text) return false;
	const body = clause.slice(verb.index + verb[0].length);
	const comparable = (value: string) => withoutScope(value.normalize('NFKC'))
		.replace(/^(?:并|且|同时)?(?:请)?(?:设为|设置为|作为)?(?:常驻|置顶)\s*[:，,]?|[，,]?\s*(?:并|且|同时)(?:请)?(?:设为|设置为|作为)?(?:常驻|置顶)$/gu, '')
		.replace(/^[\s:，,]+|[\s。.!！]+$/gu, '');
	const actual = comparable(input.text);
	let expected = comparable(body);
	if (!actual) return false;
	if (input.action !== 'remember' && expected.endsWith(actual)) {
		// “更正周报规则：……”与“归档改为：……”中的对象不是新正文的一部分。
		const label = expected.slice(0, expected.length - actual.length);
		if (/(?:[:，,]|改为|改成|换成|替换为|修改为)\s*$/u.test(label) && !ruleContinuation.test(label)) expected = actual;
	}
	for (const next of following) {
		const rest = withoutScope(next);
		if (!rest) continue;
		const command = rest.replace(/^(?:请|另请|然后请|另外|顺便|同时请)\s*/u, '');
		if (Object.values(actionPatterns).some(pattern => command.search(pattern) === 0)) break;
		if (!ruleContinuation.test(rest) && /^(?:另请|然后请|请查看|请帮我|顺便|同时请|谢谢|多谢)/u.test(rest)) break;
		// 同一要求接下来的完整句子也属于正文。未知限定词不得被默默裁掉。
		const continuation = comparable(next);
		if (continuation) expected += '。' + continuation;
	}
	return expected === actual;
}

/** 判断单个分句是否属于解释、翻译、转述或假设问句，而非当前用户的直接执行要求。 */
function isNonDirectiveClause(clause: string, action: MemoryV2WriteAction): boolean {
	const clean = compactWhitespace(clause);
	if (!clean) return true;
	if (metaQuestionEnding.test(clean)) return true;
	const directive = memoryDirectiveText(clean);
	const actionMatch = new RegExp(actionPatterns[action].source, actionPatterns[action].flags.replace('g', '')).exec(directive);
	if (!actionMatch) return false;
	const prefix = withoutScope(directive.slice(0, actionMatch.index));
	if (!prefix) return false;
	if (inlineMetaBeforeAction.test(prefix) || inlineReportedBeforeAction.test(prefix)
		|| hypotheticalSpeechBeforeAction.test(prefix) || indirectLead.test(prefix)) return true;
	if (directRequestLead.test(prefix)) return false;
	// “请把周报的规则改为…”等宾语前置句仍要走下方的对象与版本核验。
	return !/^(?:请你?|麻烦你?|帮我|给我|替我)?\s*(?:把|将)[^，,。；;：:]+$/u.test(prefix);
}

function wholeTarget(clause: string, segment: string): boolean {
	const start = clause.indexOf(segment);
	if (start < 0) return false;
	const prefix = withoutScope(clause.slice(0, start));
	const suffix = withoutScope(clause.slice(start + segment.length));
	return (!prefix || directRequestLead.test(prefix)) && !suffix;
}

/** 更正/取代写明旧对象时，目标只在新正文前匹配，不能用即将写入的内容指向其他记录。 */
function targetSegment(segment: string, input: MemoryV2WriteInput): string {
	if (!input.text || (input.action !== 'correct' && input.action !== 'supersede')) return segment;
	const replacement = input.text.trim().replace(/[。.!！]+$/gu, '');
	const at = segment.lastIndexOf(replacement);
	if (at <= 0) return segment;
	const header = segment.slice(0, at);
	return directiveObjectTerms(header).length || deicticReference.test(header) ? header : segment;
}

/** 动作、对象、编号与授权正文必须来自同一有效直接要求分句。 */
function extractActionSegment(quote: string, input: MemoryV2WriteInput): string | undefined {
	const { action } = input;
	const matched: string[] = [];
	for (const clause of splitActionClauses(quote)) {
		const directive = memoryDirectiveText(clause);
		if (!actionPatterns[action].test(directive)) continue;
		if (isNonDirectiveClause(clause, action)) return undefined;
		matched.push(clause);
	}
	if (matched.length === 1) return matched[0];
	// 同一内容被重复要求设为常驻时，只取明确要求常驻的那句，且仍须人工确认。
	if (action === 'remember' && input.pin && input.text) {
		const pin = matched.filter(part => /常驻|置顶|\bpin\b/iu.test(part) && part.includes(input.text!));
		if (pin.length === 1) return pin[0];
	}
	return undefined;
}

function findQuoteInput(texts: readonly string[], quote: string): { index: number; text: string } | undefined {
	const compactQuote = compactWhitespace(quote);
	if (!compactQuote) return undefined;
	for (let index = 0; index < texts.length; index++) {
		const text = texts[index]!;
		if (compactWhitespace(text).includes(compactQuote)) return { index, text };
	}
	return undefined;
}

function checkQuote(input: MemoryV2WriteInput, texts: readonly string[]): QuoteCheck {
	const combined = texts.join('\n');
	const quote = compactWhitespace(input.quote);
	const failed = (reason: string, inputText = combined, inputIndex = -1): QuoteCheck => ({
		ok: false, instruction: combined, directive: '', quote, actionSegment: '', inputText, inputIndex, inputKey: '', reason,
	});
	if (!texts.length || !combined.trim()) return failed('no-user-input');
	const found = findQuoteInput(texts, quote);
	if (!found) return failed('quote-not-in-current-input');
	if (isQuotedRequest(found.text)) return failed('quoted-request', found.text, found.index);
	// 引文必须位于未被引号、代码块、引用块、参考资料或解释/转述前置包住的授权正文区间内。
	const directiveRegion = authorizedDirectiveText(found.text);
	if (!found.text.includes(input.quote.trim()) || !directiveRegion.includes(input.quote.trim())) return failed('reference-section', found.text, found.index);
	// 完整直接输入或引文中的否定动作对全部写入动作生效；双重否定“不要忘记”按记住处理。
	if (isNegativeMemoryDirective(directiveRegion) || isNegativeMemoryDirective(quote) || hasNegatedWriteAction(directiveRegion, input.action)
		|| prohibitedMetaDirective.test(directiveRegion)) {
		return failed('negative-directive', found.text, found.index);
	}
	// 保留引文在授权正文内的原始换行以支持句界切分。
	const rawQuoteSlice = input.quote.trim();
	// 若模型仅截取了转述/解释/假设分句里的子串作为 quote，必须按所在完整分句复核其是否为直接要求。
	const actionSegment = extractActionSegment(rawQuoteSlice, input);
	if (!actionSegment) return failed('action-not-requested', found.text, found.index);
	const clauses = splitActionClauses(directiveRegion);
	const enclosingClauses = clauses.filter(clause => clause.includes(actionSegment));
	if (!enclosingClauses.length || enclosingClauses.some(clause => isNonDirectiveClause(clause, input.action))) {
		return failed('action-not-requested', found.text, found.index);
	}
	if (input.action !== 'remember' && enclosingClauses.some(clause => !wholeTarget(clause, actionSegment))) {
		return failed('incomplete-object', found.text, found.index);
	}
	if (!targetsMemory(actionSegment, input.action) || enclosingClauses.some(clause => !targetsMemory(clause, input.action))) {
		return failed('not-memory-object', found.text, found.index);
	}
	if (!actionPatterns[input.action].test(memoryDirectiveText(directiveRegion))) {
		return failed('action-not-requested', found.text, found.index);
	}
	const inputKey = `${found.index}:${sha256('scribe-memory-v2-write-input\0' + found.text)}`;
	if (input.action === 'remember' || input.action === 'correct' || input.action === 'supersede') {
		const text = input.text ?? '';
		// 候选正文只能锚定在当前有效动作分句内，不能借参考资料或无关句子的整体引文通过。
		const anchor = enclosingClauses.every(clause => completeRule(clause, clauses.slice(clauses.indexOf(clause) + 1), input))
			? anchorFieldStatus(text, authorizedDirectiveText(splitActionClauses(text).length > 1 ? rawQuoteSlice : actionSegment)) : 'reject';
		return { ok: true, instruction: combined, directive: directiveRegion, quote, actionSegment, inputText: found.text, inputIndex: found.index, inputKey, reason: '', anchor };
	}
	return { ok: true, instruction: combined, directive: directiveRegion, quote, actionSegment, inputText: found.text, inputIndex: found.index, inputKey, reason: '' };
}

function cancellationAfterQuote(check: QuoteCheck, texts: readonly string[], steering: readonly string[]): boolean {
	if (check.inputIndex < 0) return false;
	const compactQuote = check.quote;
	const afterQuote = (() => {
		const compact = compactWhitespace(check.inputText);
		const at = compact.indexOf(compactQuote);
		return at >= 0 ? compact.slice(at + compactQuote.length) : '';
	})();
	const later = [afterQuote, ...texts.slice(check.inputIndex + 1).map(compactWhitespace), ...steering.map(compactWhitespace)]
		.filter(Boolean);
	return later.some(text => isMemoryCancellationInstruction(text)
		|| /(?:取消|撤回|撤销|停止|不要|别再)\s*(?:刚才|刚才的|这次|本次|这条|这个)?\s*(?:记住|记下|记录|保存|写入|修改|更正|停用|忘记|记忆|操作)/u.test(unquotedInstruction(text)));
}

function directiveObjectTerms(quote: string): string[] {
	const raw = withoutScope(compactWhitespace(unquotedInstruction(quote)));
	const stripped = raw.replace(actionStrip, ' ').replace(genericNouns, ' ').replace(/[的了吧呢吗呀哦]/gu, ' ').replace(/\s+/gu, ' ').trim();
	if (!stripped) return [];
	return [...meaningfulTokens(stripped)];
}

function recordTargetText(record: MemoryV2Record): string {
	return [record.title, record.summary, record.conditions, record.subject ?? '', record.topic ?? '', record.body].join('\n').toLowerCase();
}

function targetMatchRatio(record: MemoryV2Record, terms: readonly string[]): number {
	if (!terms.length) return 1;
	const haystack = recordTargetText(record);
	let matched = 0;
	for (const term of terms) if (haystack.includes(term.toLowerCase())) matched += 1;
	return matched / terms.length;
}

const deicticReference = /(?:这条|那条|该条|这一条|那一条|这个|那个|它|刚才|上一条|上次|前面)/u;

/** 同一分句内否定当前动作（如“不要把周报规则删除”）不得授权写入；只检查当前动作，内容中的其他否定不误伤。 */
function hasNegatedWriteAction(raw: string, action: MemoryV2WriteAction): boolean {
	const verb = new RegExp(actionPatterns[action].source, actionPatterns[action].flags.replace('g', ''));
	for (const clause of raw.split(/[，,。；;：:！？!?\n]/u)) {
		const negator = /(?:不要|别|不用|无需|不必|禁止|不得|不能|不可以|请勿|切勿|别再|do not|don't|never|without)/iu.exec(clause);
		if (!negator) continue;
		const tail = clause.slice(negator.index + negator[0].length, negator.index + negator[0].length + 24);
		if (verb.test(tail)) return true;
	}
	return false;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function targetMentionedById(target: MemoryV2Record, actionSegment: string): boolean {
	const text = actionSegment.toLowerCase();
	const wantedId = target.id.toLowerCase();
	const alias = safeCardAlias(target.id).toLowerCase();
	const idBoundary = (token: string) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'iu').test(text);
	return idBoundary(wantedId) || (alias !== wantedId && idBoundary(alias));
}

function stripTargetId(target: MemoryV2Record, actionSegment: string): string {
	let text = actionSegment;
	for (const token of [target.id, safeCardAlias(target.id)]) {
		text = text.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'giu'), ' ');
	}
	return text;
}

/** 目标必须被同一动作分句中的编号或对象内容准确指向；即使带编号，若分句同时写出冲突对象词也不能操作。 */
function targetMatchesDirective(target: MemoryV2Record, actionSegment: string): boolean {
	if (targetMentionedById(target, actionSegment)) {
		const remaining = directiveObjectTerms(stripTargetId(target, actionSegment));
		return !remaining.length || targetMatchRatio(target, remaining) >= TARGET_MATCH_MIN_RATIO;
	}
	const terms = directiveObjectTerms(actionSegment);
	if (!terms.length) return false;
	return targetMatchRatio(target, terms) >= TARGET_MATCH_MIN_RATIO;
}

function ambiguousWithOther(db: Db, ctx: MemoryV2Context, workspaceKey: string | null, target: MemoryV2Record, terms: readonly string[]): boolean {
	if (!terms.length) return false;
	const rows = db.prepare("SELECT id FROM records WHERE status = 'active' AND id != ? ORDER BY id").all(target.id) as Row[];
	for (const row of rows) {
		const other = loadRecord(db, rowString(row, 'id'));
		if (!other) continue;
		// 唯一性只在当前授权范围内判断；另一个不可见工作区的同名记录不能制造歧义。
		try { if (!recordScopeAccess(db, ctx, other, workspaceKey, 'write').allowed) continue; } catch { continue; }
		if (targetMatchRatio(other, terms) >= TARGET_MATCH_MIN_RATIO) return true;
	}
	return false;
}

/** 只有“这条/刚才”等明确指代且当前范围内仅有一个可见活动对象时才允许省略对象词。 */
function uniqueDeicticTarget(db: Db, ctx: MemoryV2Context, workspaceKey: string | null, target: MemoryV2Record, quote: string): boolean {
	if (!deicticReference.test(compactWhitespace(unquotedInstruction(quote)))) return false;
	const rows = db.prepare("SELECT id FROM records WHERE status = 'active' ORDER BY id").all() as Row[];
	const candidates: MemoryV2Record[] = [];
	for (const row of rows) {
		const record = loadRecord(db, rowString(row, 'id'));
		if (!record) continue;
		try {
			if (!recordScopeAccess(db, ctx, record, workspaceKey, 'write').allowed) continue;
		} catch { continue; }
		candidates.push(record);
	}
	return candidates.length === 1 && candidates[0]!.id === target.id;
}

function writeOperationId(parts: unknown[]): string {
	return 'op_' + sha256('scribe-memory-v2-write-tool\0' + JSON.stringify(parts)).slice(0, 24);
}

function mapError(error: unknown): MemoryV2WriteResult {
	if (error instanceof MemoryV2Error) {
		const reason = typeof error.details?.reason === 'string' ? error.details.reason : error.code;
		const short = charCount(reason) <= 100 ? reason : error.code;
		switch (error.code) {
			case 'conflict': return result('conflict', { reason: short });
			case 'denied': return result('denied', { reason: short });
			case 'unavailable': case 'workspace-unavailable': case 'not-found': return result('unavailable', { reason: short });
			case 'undo-invalid': return result('stale', { reason: short });
			case 'cancelled': return result('cancelled', { reason: short });
			case 'confirmation-required': return result('preview', { reason: short });
			case 'blocked': return result('invalid', { reason: short });
			default: return result('invalid', { reason: short });
		}
	}
	return result('unavailable');
}

function scopeDescription(scope: MemoryV2WritePreview['scope']): string {
	switch (scope) {
		case 'personal': return '本库全部工作区共享';
		case 'workspace': return '仅当前工作区';
		case 'conversation': return '仅本对话';
		default: return '未指定';
	}
}

function previewFromRow(row: Row): MemoryV2WritePreview {
	const scopeType = rowString(row, 'scope_type');
	return {
		id: rowString(row, 'id'), action: rowString(row, 'action') as MemoryV2WriteAction,
		quote: rowString(row, 'quote'), scope: scopeType ? scopeType as MemoryV2WritePreview['scope'] : null,
		text: rowString(row, 'text') || null, pin: rowNumber(row, 'pin') === 1,
		targetId: rowString(row, 'target_id') || null,
		expectedVersion: rowNumber(row, 'expected_version') || null,
		status: rowString(row, 'status') as MemoryV2WritePreview['status'],
		expiresAt: rowNumber(row, 'expires_at'), reason: rowString(row, 'reason'),
	};
}

/** 预览补充可见范围、估算容量与超额提示；只读当前有效设置与常驻占用。 */
function decoratePreview(rt: MemoryV2Internal, db: Db, preview: MemoryV2WritePreview, workspaceKey: string | null): MemoryV2WritePreview {
	const text = preview.text ?? '';
	const estimatedTokens = text ? estimateTextTokens(text) + 16 : 0;
	let residentBudgetTokens: number | undefined;
	let residentUsedTokens: number | undefined;
	let wouldExceedBudget: boolean | undefined;
	if (preview.pin) {
		try {
			const view = settingsViewFor(rt, db, workspaceKey);
			residentBudgetTokens = view.effective.residentBudgetTokens;
			const rows = db.prepare(`SELECT rv.summary FROM pins p JOIN records r ON r.id = p.record_id AND r.status = 'active'
				JOIN record_versions rv ON rv.record_id = r.id AND rv.version = r.current_version WHERE p.pinned = 1`).all() as Row[];
			residentUsedTokens = rows.reduce((sum, row) => sum + estimateTextTokens(rowString(row, 'summary')) + 16, 0);
			const already = preview.targetId && rows.length ? 0 : 0;
			void already;
			wouldExceedBudget = residentUsedTokens + estimatedTokens > residentBudgetTokens || estimatedTokens > residentBudgetTokens;
		} catch { /* 设置不可用时只显示范围说明，不虚报容量 */ }
	}
	return {
		...preview,
		scopeDescription: scopeDescription(preview.scope),
		estimatedTokens,
		...(residentBudgetTokens !== undefined ? { residentBudgetTokens } : {}),
		...(residentUsedTokens !== undefined ? { residentUsedTokens } : {}),
		...(wouldExceedBudget !== undefined ? { wouldExceedBudget } : {}),
	};
}

function actionScope(ctx: MemoryV2Context, requested: MemoryV2WriteInput['scope'] | undefined, target?: MemoryV2Record): MemoryV2ScopeType {
	if (requested) return requested;
	if (target) return target.scope.type;
	return ctx.entry === 'dialog' || ctx.conversationKind === 'dialog' ? 'conversation' : 'workspace';
}

function scopeAllowed(ctx: MemoryV2Context, scope: MemoryV2ScopeType): boolean {
	const policy = entryPolicy(ctx.entry ?? (ctx.conversationKind === 'dialog' ? 'dialog' : 'agent'));
	if (scope === 'personal') return policy.tools.write || ctx.entry === 'dialog';
	if (scope === 'conversation') return policy.writeScopes.includes('conversation')
		|| (ctx.entry === 'agent' && Boolean(ctx.conversationId) && policy.tools.write && policy.residentScopes.includes(scope));
	if (scope === 'workspace') return policy.writeScopes.includes('workspace');
	return false;
}

export function createWriteEngine(rt: MemoryV2Internal, options: WriteEngineOptions = {}): WriteEngine {
	const now = options.now ?? (() => rt.now());
	const previewTtl = options.previewTtlMs ?? DEFAULT_PREVIEW_TTL_MS;
	const undoTtl = options.undoTtlMs ?? DEFAULT_UNDO_TTL_MS;
	// 同实例的确认、取消和预览写入串行执行；跨实例由条件更新争抢唯一状态转换。
	let serial: Promise<unknown> = Promise.resolve();
	const previewSignals = new Map<string, Map<AbortSignal, () => void>>();
	const isCancelledSignal = (signal: AbortSignal | undefined): boolean =>
		Boolean(signal?.aborted && signal.reason !== pauseRun);

	function unbindPreviewSignal(previewId: string): void {
		const bound = previewSignals.get(previewId);
		if (!bound) return;
		for (const [signal, listener] of bound) signal.removeEventListener('abort', listener);
		previewSignals.delete(previewId);
	}

	// 重试的工具信号可能不同或缺失。待办应始终受原任务约束，直到原子终态落盘。
	function previewCancelled(id: string): boolean {
		const signals = previewSignals.get(id);
		return Boolean(signals && [...signals.keys()].some(isCancelledSignal));
	}

	function markPreviewCancelledSync(id: string): void {
		const at = now();
		const mark = (db: Db) => {
			db.prepare(`UPDATE pending_writes SET status = 'cancelled', cancelled_at = ?,
				cancel_requested_at = COALESCE(cancel_requested_at, ?), reason = 'task-cancelled', quote = '', text = NULL
				WHERE id = ? AND status IN ('preview', 'applying')`).run(at, at, id);
			unbindPreviewSignal(id);
		};
		const db = rt.db.tryOpenDbSync();
		if (db) {
			try { mark(db); return; } catch { /* 保留已取消信号直到持久化成功 */ }
		}
		void rt.db.writeDb().then(mark).catch(() => undefined);
	}

	function bindPreviewSignal(previewId: string, signal: AbortSignal | undefined): void {
		if (!signal) return;
		const bindings = previewSignals.get(previewId) ?? new Map<AbortSignal, () => void>();
		if (bindings.has(signal)) return;
		const listener = () => {
			if (isCancelledSignal(signal)) markPreviewCancelledSync(previewId);
			else {
				bindings.delete(signal);
				if (!bindings.size) previewSignals.delete(previewId);
			}
		};
		bindings.set(signal, listener);
		previewSignals.set(previewId, bindings);
		if (signal.aborted) listener();
		else signal.addEventListener('abort', listener, { once: true });
	}

	function runSerial<T>(task: () => Promise<T>): Promise<T> {
		const next = serial.then(task, task);
		serial = next.then(() => undefined, () => undefined);
		return next;
	}

	async function resolveAccess(ctx: MemoryV2Context | undefined, run: WriteRunOptions): Promise<WriteAccess> {
		const actor = actorOf(rt, ctx);
		const db = await rt.db.readDb();
		if (!db) throw new MemoryV2Error('unavailable', '记忆主存不可用。');
		const libraryId = await libraryIdOf(rt);
		const dialog = ctx?.entry === 'dialog' || ctx?.conversationKind === 'dialog';
		let workspaceKey: string | null = null;
		let binding: Awaited<ReturnType<typeof workspaceBindingFor>> = null;
		if (!dialog) {
			if (!ctx?.workspace && !ctx?.workspaceBinding) return { error: result('unavailable', { reason: 'workspace-unavailable' }) };
			try {
				binding = await workspaceBindingFor(rt, ctx);
				if (!binding) return { error: result('unavailable', { reason: 'workspace-unavailable' }) };
				workspaceKey = binding.key;
			} catch { return { error: result('unavailable', { reason: 'workspace-unavailable' }) }; }
		}
		const steering = run.steeringTexts ?? [];
		if (isRoundMemoryDisabled(run.instruction) || steering.some(text => isRoundMemoryDisabled(text))) {
			return { error: result('denied', { reason: 'round-disabled' }) };
		}
		const evaluation = await evaluateTaskGrant(rt, ctx, { grant: run.grant ?? null, current: { recipient: ctx?.recipient } });
		if (evaluation.state === 'stale' || evaluation.state === 'missing') return { error: result('denied', { reason: evaluation.state === 'stale' ? 'stale' : 'grant-missing' }) };
		if (!evaluation.tools.write) return { error: result('denied', { reason: 'write-denied' }) };
		const entry = ctx?.entry ?? (dialog ? 'dialog' : 'agent');
		return { actor, db, libraryId, dialog, workspaceKey, binding, entry, evaluation };
	}

	async function resolveGrantId(ctx: MemoryV2Context, db: Db, run: WriteRunOptions): Promise<string | null> {
		if (run.grant?.id) return run.grant.id;
		const stored = db.prepare(`SELECT id FROM grants WHERE owner_context = ? AND conversation_id = ? AND task_id = ? AND target_version = ?
			ORDER BY captured_at DESC LIMIT 1`).get(rt.ownerContext, ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as { id?: string } | undefined;
		return stored?.id ?? null;
	}

	function upsertUndoToken(db: Db, actor: string, operationId: string, ctx: MemoryV2Context | undefined, duplicate = false): string {
		const existing = db.prepare('SELECT token, duplicate FROM write_undo_tokens WHERE operation_id = ? AND actor = ? AND consumed_at IS NULL AND expires_at > ?').get(operationId, actor, now()) as { token?: string; duplicate?: number } | undefined;
		if (existing?.token) {
			if (duplicate && rowNumber(existing, 'duplicate') !== 1) db.prepare('UPDATE write_undo_tokens SET duplicate = 1 WHERE token = ?').run(existing.token);
			return existing.token;
		}
		const operation = getOperationById(db, operationId);
		const token = 'u_' + randomUUID().replace(/-/gu, '').slice(0, 24);
		const versions: Record<string, number | null> = {};
		if (operation && operation.undoable) for (const target of operation.targets) versions[target.recordId] = target.afterVersion;
		// 不把用户原话复制到撤销凭据表；撤销时按操作目标与当前直接输入重新核对对象。
		db.prepare('INSERT OR REPLACE INTO write_undo_tokens(token, operation_id, actor, conversation_id, task_id, record_ids_json, versions_json, quote, created_at, expires_at, duplicate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
			.run(token, operationId, actor, ctx?.conversationId ?? null, ctx?.taskId ?? null,
				JSON.stringify(operation?.targets.map(target => target.recordId) ?? []), JSON.stringify(versions), '', now(), now() + undoTtl, duplicate ? 1 : 0);
		return token;
	}

	async function ensureUndoToken(actor: string, operationId: string, ctx: MemoryV2Context | undefined, quote: string, duplicate = false): Promise<string> {
		const db = await rt.db.writeDb();
		actorOf(rt,ctx);
		void quote;
		return upsertUndoToken(db, actor, operationId, ctx, duplicate);
	}

	function assertGrantCommitAllowed(db: Db, grantId: string): void {
		if (!readLibrarySettings(db).masterEnabled) throw new MemoryV2Error('denied', '长期记忆总开关未开启。', { reason: 'master-off' });
		const grant = getGrantRow(db, grantId);
		if (!grant) throw new MemoryV2Error('denied', '当前任务写入授权已失效。', { reason: 'write-denied' });
		const revocation = grant.revocation;
		const revokedAll = grant.revokedAt !== undefined && (!revocation || revocation.purposes === 'all');
		const revokedWrite = grant.revokedAt !== undefined && revocation !== undefined && revocation.purposes !== 'all'
			&& revocation.purposes.includes('tool-write');
		if (revokedAll || revokedWrite || grant.purposes['tool-write']?.decision !== 'allowed') {
			throw new MemoryV2Error('denied', '当前任务写入授权已失效。', { reason: 'write-denied' });
		}
	}

	/** 提交前单个事务内的同步复核：原任务取消信号、取消标记、过期、总开关、授权撤销与目标有效状态都必须继续有效。 */
	function assertPendingCommitAllowed(db: Db, previewId: string, row: Row, committedVersion?: number): void {
		if (previewCancelled(previewId)) {
			throw new MemoryV2Error('cancelled', '原任务已取消，预览失效。', { reason: 'task-cancelled' });
		}
		const current = db.prepare('SELECT status, cancel_requested_at, expires_at FROM pending_writes WHERE id = ?').get(previewId);
		if (rowString(current, 'status') !== 'applying' || rowNumber(current, 'cancel_requested_at') > 0) {
			throw new MemoryV2Error('cancelled', '写入已取消。', { reason: 'cancelled' });
		}
		if (rowNumber(current, 'expires_at') <= now()) {
			throw new MemoryV2Error('undo-invalid', '写入预览已过期。', { reason: 'expired' });
		}
		if (!readLibrarySettings(db).masterEnabled) throw new MemoryV2Error('denied', '长期记忆总开关未开启。', { reason: 'master-off' });
		const grantId = rowString(row, 'grant_id');
		if (grantId) assertGrantCommitAllowed(db, grantId);
		const targetId = rowString(row, 'target_id');
		const expectedVersion = rowNumber(row, 'expected_version');
		if (targetId) {
			const target = loadRecord(db, targetId, { includeForgotten: true, includePurged: true });
			if (!target || target.status === 'purged') {
				throw new MemoryV2Error('undo-invalid', '目标记录已不存在或已失效。', { reason: 'target-missing' });
			}
			if (committedVersion !== undefined) {
				if (target.version !== committedVersion) {
					throw new MemoryV2Error('conflict', '目标版本已变化。', { reason: 'version-changed' });
				}
			} else if (expectedVersion > 0 && target.version !== expectedVersion) {
				throw new MemoryV2Error('conflict', '目标版本已变化。', { reason: 'version-changed' });
			}
		}
	}

	function directCommit(actor: string, ctx: MemoryV2Context, run: WriteRunOptions, onToken: (token: string) => void, grantId?: string | null) {
		return (db: Db, mutated: { record: MemoryV2Record; operationId: string; duplicate: boolean }): void => {
			if (run.signal?.aborted) throw new MemoryV2Error('cancelled', '写入已取消。', { reason: 'cancelled' });
			if (isRoundMemoryDisabled(run.instruction) || (run.steeringTexts ?? []).some(text => isRoundMemoryDisabled(text))) {
				throw new MemoryV2Error('denied', '本轮已禁用记忆。', { reason: 'round-disabled' });
			}
			if (grantId) assertGrantCommitAllowed(db, grantId);
			onToken(upsertUndoToken(db, actor, mutated.operationId, ctx, mutated.duplicate));
		};
	}

	/** 已应用结果仍须绑定未消费的撤销凭据、未被撤销的操作与当前版本可读记录。 */
	async function appliedResultValid(db: Db, ctx: MemoryV2Context, stored: MemoryV2WriteResult): Promise<boolean> {
		if (stored.status !== 'applied' || !stored.id || stored.v === null || !stored.undo) return false;
		const token = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ?').get(stored.undo);
		if (!token || rowString(token, 'actor') !== rt.ownerContext) return false;
		if (rowNumber(token, 'consumed_at') || rowNumber(token, 'expires_at') <= now()) return false;
		const operation = getOperationById(db, rowString(token, 'operation_id'));
		if (!operation || operation.actor !== rt.ownerContext || operation.undoneBy || !operation.undoable) return false;
		const record = loadRecord(db, stored.id, { includeForgotten: true, includePurged: true });
		if (!record || record.status === 'purged' || record.version !== stored.v) return false;
		const workspaceKey = await workspaceKeyOf(rt, ctx).catch(() => undefined);
		if (workspaceKey === undefined) return false;
		return recordScopeAccess(db, ctx, record, workspaceKey, 'read').allowed;
	}

	/** 提交任意变更前复核取消信号、本轮禁用与当前授权。 */
	async function assertLiveWrite(ctx: MemoryV2Context, run: WriteRunOptions): Promise<void> {
		if (run.signal?.aborted) throw new MemoryV2Error('cancelled', '写入已取消。', { reason: 'cancelled' });
		const steering = run.steeringTexts ?? [];
		if (isRoundMemoryDisabled(run.instruction) || steering.some(text => isRoundMemoryDisabled(text))) {
			throw new MemoryV2Error('denied', '本轮已禁用记忆。', { reason: 'round-disabled' });
		}
		const evaluation = await evaluateTaskGrant(rt, ctx, { grant: run.grant ?? null, current: { recipient: ctx.recipient } });
		if (evaluation.state === 'stale' || evaluation.state === 'missing') {
			throw new MemoryV2Error('denied', '写入授权已失效。', { reason: evaluation.state === 'stale' ? 'stale' : 'grant-missing' });
		}
		if (!evaluation.tools.write || evaluation.purposes['tool-write']?.allowed !== true) {
			throw new MemoryV2Error('denied', '当前任务未获写入授权。', { reason: 'write-denied' });
		}
	}

	async function clearTerminal(db: Db, id: string, status: 'stale' | 'cancelled' | 'applied', reason = ''): Promise<void> {
		unbindPreviewSignal(id);
		try {
			const writeDb = await rt.db.writeDb();
			if (status === 'cancelled') writeDb.prepare("UPDATE pending_writes SET status = 'cancelled', cancelled_at = ?, cancel_requested_at = COALESCE(cancel_requested_at, ?), reason = ?, quote = '', text = NULL WHERE id = ? AND status IN ('preview', 'applying')").run(now(), now(), reason, id);
			else if (status === 'stale') writeDb.prepare("UPDATE pending_writes SET status = 'stale', reason = ?, quote = '', text = NULL WHERE id = ? AND status IN ('preview', 'applying')").run(reason, id);
			void db;
		} catch { /* 标记失效失败不覆盖原结果 */ }
	}

	async function storePreview(input: {
		ctx: MemoryV2Context; actor: string; libraryId: string; workspaceKey: string | null; db: Db; grantId: string | null; inputKey: string;
		action: MemoryV2WriteAction; quote: string; scope: WriteToolScope; text: string | null; pin: boolean;
		targetId: string | null; expectedVersion: number | null; operationId: string; reason: string;
		signal?: AbortSignal; onPreview?: (preview: MemoryV2WritePreview) => void;
	}): Promise<MemoryV2WriteResult> {
		if (isCancelledSignal(input.signal)) return result('cancelled', { reason: 'task-cancelled' });
		const db = input.db;
		const at = now();
		// 已应用的操作不再产生新待办；取消或失效的旧待办允许用户重新发起一次预览。
		const applied = db.prepare("SELECT * FROM pending_writes WHERE actor = ? AND operation_id = ? AND status = 'applied' ORDER BY created_at DESC LIMIT 1")
			.get(input.actor, input.operationId);
		if (applied) {
			try {
				const stored = JSON.parse(rowString(applied, 'result_json') || '{}') as MemoryV2WriteResult;
				if (await appliedResultValid(db, input.ctx, stored)) {
					// 重复提交同一操作只返回已有结果并标记重复，不再新建待办。
					if (stored.undo) await ensureUndoToken(input.actor, rowString(applied, 'operation_id'), input.ctx, '', true);
					return stored;
				}
			} catch { /* 旧记录缺少成功结果时不伪造 */ }
			return result('stale', { reason: 'already-applied' });
		}
		const existing = db.prepare("SELECT * FROM pending_writes WHERE actor = ? AND operation_id = ? AND status = 'preview' ORDER BY created_at DESC LIMIT 1")
			.get(input.actor, input.operationId);
		if (existing && rowNumber(existing, 'expires_at') > at
			&& (rowString(existing, 'workspace_key') || null) === (input.workspaceKey ?? null)
			&& rowString(existing, 'conversation_id') === (input.ctx.conversationId ?? '')
			&& rowString(existing, 'task_id') === (input.ctx.taskId ?? '')) {
			const existingId = rowString(existing, 'id');
			bindPreviewSignal(existingId, input.signal);
			if (isCancelledSignal(input.signal)) return result('cancelled', { reason: 'task-cancelled' });
			const preview = decoratePreview(rt, db, previewFromRow(existing), input.workspaceKey);
			input.onPreview?.(preview);
			return previewResult(preview.reason || input.reason);
		}
		if (existing && rowNumber(existing, 'expires_at') <= at) await clearTerminal(db, rowString(existing, 'id'), 'stale', 'expired');
		const id = 'pw_' + randomUUID().replace(/-/gu, '').slice(0, 24);
		actorOf(rt,input.ctx);
		const expiresAt = at + previewTtl;
		db.prepare(`INSERT INTO pending_writes(id, actor, library_id, workspace_key, conversation_id, task_id, target_version, action, quote,
			scope_type, scope_key, text, pin, target_id, expected_version, operation_id, status, reason, created_at, expires_at, grant_id, input_key)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'preview', ?, ?, ?, ?, ?)`)
			.run(id, input.actor, input.libraryId, input.workspaceKey, input.ctx.conversationId ?? null, input.ctx.taskId ?? null,
				input.ctx.targetVersion ?? null, input.action, input.quote, input.scope, input.text, input.pin ? 1 : 0,
				input.targetId, input.expectedVersion, input.operationId, input.reason, at, expiresAt, input.grantId, input.inputKey);
		bindPreviewSignal(id, input.signal);
		if (isCancelledSignal(input.signal)) return result('cancelled', { reason: 'task-cancelled' });
		const preview = decoratePreview(rt, db, {
			id, action: input.action, quote: input.quote, scope: input.scope, text: input.text, pin: input.pin,
			targetId: input.targetId, expectedVersion: input.expectedVersion, status: 'preview', expiresAt, reason: input.reason,
		}, input.workspaceKey);
		input.onPreview?.(preview);
		return previewResult(input.reason);
	}

	async function write(ctx: MemoryV2Context | undefined, rawInput: MemoryV2WriteInput, run: WriteRunOptions = {}): Promise<MemoryV2WriteResult> {
		if (run.signal?.aborted) return result('cancelled', { reason: 'cancelled' });
		const shapeError = validateWriteInputShape(rawInput);
		if (shapeError) return result('invalid', { reason: shapeError });
		const input = rawInput;
		const access = await resolveAccess(ctx, run);
		if ('error' in access) return access.error ?? result('unavailable');
		const liveCtx = ctx!;
		const { actor, db, libraryId, workspaceKey } = access;
		const texts = currentUserTexts(run);
		const quoteCheck = checkQuote(input, texts);
		if (!quoteCheck.ok) return result('invalid', { reason: quoteCheck.reason });
		const steering = run.steeringTexts ?? [];
		if (input.action !== 'undo' && cancellationAfterQuote(quoteCheck, texts, steering)) {
			return result('cancelled', { reason: 'cancelled-by-user' });
		}
		const later = [...texts.slice(quoteCheck.inputIndex + 1), ...steering];
		if ([quoteCheck.inputText, input.text ?? '', ...later].some(text => restrictedMemoryText(text))) {
			return result('invalid', { reason: 'restricted-content' });
		}
		const localOnly = [quoteCheck.directive, ...later].some(text => conversationOnly.test(text));
		const quote = quoteCheck.quote;
		try {
			if (input.action === 'undo') return await runUndo(ctx, input, run, access, quoteCheck, texts);
			const grantId = await resolveGrantId(liveCtx, db, run);
			if (input.action === 'remember') {
				const scope = localOnly ? 'conversation' : actionScope(liveCtx, input.scope);
				if (!scopeAllowed(liveCtx, scope) || (scope !== 'personal' && scope !== 'workspace' && scope !== 'conversation')) return result('denied', { reason: 'scope-denied' });
				if (quoteCheck.anchor === 'reject') return result('invalid', { reason: 'text-not-anchored' });
				const text = input.text!;
				const pin = input.pin === true;
				// 去重绑定真实用户、任务、当前直接输入区间、动作、范围与归一化内容；插话或换调用号不产生第二条。
				const operationId = writeOperationId([actor, liveCtx.taskId ?? '', quoteCheck.inputKey, 'remember', scope, text.trim(), pin]);
				const needsPreview = pin || scope === 'personal' || quoteCheck.anchor === 'pending';
				if (needsPreview) {
					if (pin) {
						const scopeKey = scope === 'workspace' ? workspaceKey ?? '' : scope === 'conversation' ? `${liveCtx.conversationId ?? ''}` : 'personal';
						assertPinEligible(db, { kind: 'cognition', evidenceKind: 'manual', scope: { type: scope, key: scopeKey }, status: 'active', verification: 'ok' }, now());
					}
					const reason = pin ? '需要确认常驻' : scope === 'personal' ? '需要确认共享范围' : '需要核对保存内容';
					return storePreview({
						ctx: liveCtx, actor, libraryId, workspaceKey, db, grantId, inputKey: quoteCheck.inputKey,
						action: 'remember', quote, scope, text, pin, targetId: null, expectedVersion: null,
						operationId, reason, signal: run.signal, onPreview: run.onWritePreview,
					});
				}
				await assertLiveWrite(liveCtx, run);
				let token = '';
				const created = await createRecord(rt, ctx, {
					kind: 'cognition', scopeType: scope, summary: text, body: text,
					evidenceKind: 'manual', pinned: false, operationId,
				}, directCommit(actor, liveCtx, run, value => { token = value; }, grantId));
				return result('applied', { id: created.record.id, v: created.record.version, undo: token, reason: '' });
			}
			// 已有条目必须给出真实编号与旧版本，并由同一动作分句中的编号或对象内容唯一且准确地指向该对象。
			const target = loadRecord(db, input.id!, { includeForgotten: true, includePurged: true });
			if (!target) return result('unavailable', { reason: 'not-found' });
			const allowed = await recordAccessible(db, ctx, target, workspaceKey);
			if (!allowed) return result('unavailable', { reason: 'unavailable' });
			if (localOnly && target.scope.type !== 'conversation') return result('denied', { reason: 'scope-denied' });
			const actionSegment = targetSegment(quoteCheck.actionSegment, input);
			const objectTerms = directiveObjectTerms(actionSegment);
			const namedById = targetMentionedById(target, actionSegment);
			let namedByObject = false;
			if (namedById) {
				if (!targetMatchesDirective(target, actionSegment)) return result('invalid', { reason: 'target-unclear' });
			} else if (objectTerms.length) {
				namedByObject = targetMatchesDirective(target, actionSegment);
				if (!namedByObject) return result('invalid', { reason: 'target-unclear' });
			} else if (!uniqueDeicticTarget(db, liveCtx, workspaceKey, target, actionSegment)) {
				return result('invalid', { reason: 'target-ambiguous' });
			}
			const explicitlyNamed = namedById || namedByObject;
			if (!namedById && ambiguousWithOther(db, liveCtx, workspaceKey, target, objectTerms)) return result('invalid', { reason: 'target-ambiguous' });
			const dialogPersonal = access.dialog && target.scope.type === 'personal';
			// 普通对话修改个人共享条目必须明确写出对象并经过确认，不能只靠省略指代直接写入。
			if (dialogPersonal && !explicitlyNamed) return result('invalid', { reason: 'target-unclear' });
			if (input.action === 'disable' || input.action === 'forget') {
				if (target.version !== input.expectedVersion) return result('conflict', { reason: 'version-changed' });
				const operationId = writeOperationId([actor, liveCtx.taskId ?? '', quoteCheck.inputKey, input.action, target.id, input.expectedVersion]);
				// 个人共享记录由主 Agent 或普通对话停用/遗忘均须先经过预览确认（提示词规范 2.5）。
				if (target.scope.type === 'personal') {
					return storePreview({
						ctx: liveCtx, actor, libraryId, workspaceKey, db, grantId, inputKey: quoteCheck.inputKey,
						action: input.action, quote, scope: target.scope.type, text: null, pin: false,
						targetId: target.id, expectedVersion: input.expectedVersion, operationId, reason: '需要确认共享范围', signal: run.signal, onPreview: run.onWritePreview,
					});
				}
				await assertLiveWrite(liveCtx, run);
				let token = '';
				const commit = directCommit(actor, liveCtx, run, value => { token = value; }, grantId);
				const mutated = input.action === 'disable'
					? await disableRecord(rt, ctx, { id: target.id, expectedVersion: input.expectedVersion, operationId }, commit)
					: await forgetRecord(rt, ctx, { id: target.id, expectedVersion: input.expectedVersion, operationId }, commit);
				return result('applied', { id: mutated.record.id, v: mutated.record.version, undo: token, reason: '' });
			}
			// correct / supersede
			if (target.scope.type === 'task') return result('denied', { reason: 'scope-denied' });
			const requestedScope = localOnly ? 'conversation' : input.scope;
			const scopeChanging = Boolean(requestedScope && requestedScope !== target.scope.type);
			if (requestedScope && !scopeAllowed(liveCtx, requestedScope)) return result('denied', { reason: 'scope-denied' });
			const scope = actionScope(liveCtx, requestedScope, target) as WriteToolScope;
			if (target.version !== input.expectedVersion) return result('conflict', { reason: 'version-changed' });
			if (quoteCheck.anchor === 'reject') return result('invalid', { reason: 'text-not-anchored' });
			const text = input.text!;
			const pin = input.pin === true;
			// 个人共享（含普通对话修改既有个人条目）一律先由用户确认。
			const needsPreview = pin || scopeChanging || quoteCheck.anchor === 'pending' || scope === 'personal';
			const operationId = writeOperationId([actor, liveCtx.taskId ?? '', quoteCheck.inputKey, input.action, target.id, input.expectedVersion, text.trim(), scope, pin]);
			if (needsPreview) {
				const reason = pin ? '需要确认常驻' : scopeChanging || scope === 'personal' ? '需要确认共享范围' : '需要核对保存内容';
				return storePreview({
					ctx: liveCtx, actor, libraryId, workspaceKey, db, grantId, inputKey: quoteCheck.inputKey,
					action: input.action, quote, scope, text, pin,
					targetId: target.id, expectedVersion: input.expectedVersion, operationId, reason, signal: run.signal, onPreview: run.onWritePreview,
				});
			}
			const confirmations = { ...(pin ? { pin: true } : {}), ...(scopeChanging ? { scopeExpansion: true } : {}) };
			await assertLiveWrite(liveCtx, run);
			let token = '';
			const commit = directCommit(actor, liveCtx, run, value => { token = value; }, grantId);
			if (input.action === 'correct') {
				const corrected = await correctRecord(rt, ctx, {
					id: target.id, expectedVersion: input.expectedVersion, summary: text, body: text,
					...(requestedScope ? { scopeType: requestedScope } : {}), ...(pin ? { pinned: true } : {}),
					confirmations, operationId,
				}, commit);
				return result('applied', { id: corrected.record.id, v: corrected.record.version, undo: token, reason: '' });
			}
			const superseded = await supersedeRecord(rt, ctx, {
				id: target.id, expectedVersion: input.expectedVersion, kind: 'cognition',
				scopeType: requestedScope ?? target.scope.type, summary: text, body: text, evidenceKind: 'manual',
				...(pin ? { pinned: true } : {}), confirmations, operationId,
			}, commit);
			return result('applied', { id: superseded.record.id, v: superseded.record.version, undo: token, reason: '' });
		} catch (error) {
			return mapError(error);
		}
	}

	async function recordAccessible(db: Db, ctx: MemoryV2Context | undefined, record: MemoryV2Record, workspaceKey: string | null): Promise<boolean> {
		try { return recordScopeAccess(db, ctx, record, workspaceKey, 'write').allowed; } catch { return false; }
	}

	async function runUndo(ctx: MemoryV2Context | undefined, input: MemoryV2WriteInput, run: WriteRunOptions, access: Extract<WriteAccess, { actor: string }>, quoteCheck: QuoteCheck, texts: readonly string[]): Promise<MemoryV2WriteResult> {
		const db = access.db;
		const row = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ?').get(input.undo!);
		if (!row) return result('unavailable', { reason: 'undo-not-found' });
		const actor = access.actor;
		if (rowString(row, 'actor') !== actor) return result('denied', { reason: 'undo-identity' });
		if (rowNumber(row, 'consumed_at')) return result('stale', { reason: 'undo-consumed' });
		if (rowNumber(row, 'expires_at') <= now()) return result('stale', { reason: 'undo-expired' });
		if (!actionPatterns.undo.test(memoryDirectiveText(quoteCheck.quote)) && !actionPatterns.undo.test(memoryDirectiveText(quoteCheck.inputText))) {
			return result('invalid', { reason: 'undo-not-requested' });
		}
		void texts;
		const operationId = rowString(row, 'operation_id');
		const operation = getOperationById(db, operationId);
		if (!operation) return result('unavailable', { reason: 'undo-not-found' });
		// 撤销必须由当前直接输入指向原操作目标；以“汽车颜色”撤销“海水颜色”这类错位对象必须拒绝。
		const terms = directiveObjectTerms(quoteCheck.actionSegment);
		const records = operation.targets.map(target => loadRecord(db, target.recordId, { includeForgotten: true, includePurged: true })).filter((item): item is MemoryV2Record => Boolean(item));
		if (terms.length) {
			if (!records.length || !records.some(record => targetMatchRatio(record, terms) >= TARGET_MATCH_MIN_RATIO)) {
				return result('invalid', { reason: 'target-unclear' });
			}
			// 对象词同时命中另一个活动记录时视为指代不清。
			const others = db.prepare("SELECT id FROM records WHERE status = 'active' ORDER BY id").all() as Row[];
			const targetIds = new Set(records.map(record => record.id));
			for (const otherRow of others) {
				const otherId = rowString(otherRow, 'id');
				if (targetIds.has(otherId)) continue;
				const other = loadRecord(db, otherId);
				if (other && recordScopeAccess(db, ctx, other, access.workspaceKey, 'write').allowed && targetMatchRatio(other, terms) >= TARGET_MATCH_MIN_RATIO) return result('invalid', { reason: 'target-ambiguous' });
			}
		} else {
			// 只有明确指代且绑定唯一操作时才允许省略对象：带动作类别时匹配该类别的未撤销操作，否则要求全局唯一。
			const instructionText = compactWhitespace(unquotedInstruction(quoteCheck.actionSegment));
			if (!deicticReference.test(instructionText)) return result('invalid', { reason: 'target-unclear' });
			const requestedKind = /取代|替换/u.test(instructionText) ? 'supersede'
				: /停用|禁用/u.test(instructionText) ? 'disable'
				: /忘记|删除|移除/u.test(instructionText) ? 'forget'
				: /更正|纠正|修改/u.test(instructionText) ? 'correct'
				: /记住|记录|保存/u.test(instructionText) ? 'create' : undefined;
			const rows = db.prepare("SELECT id, action, targets_json, actor FROM operations WHERE actor = ? AND undoable = 1 AND undone_by IS NULL").all(actor) as Row[];
			const matching = requestedKind ? rows.filter(candidate => rowString(candidate, 'action') === requestedKind) : rows;
			if (matching.length !== 1) return result('invalid', { reason: 'target-ambiguous' });
			const candidate = matching[0]!;
			const targets = (() => { try { return JSON.parse(rowString(candidate, 'targets_json') || '[]') as unknown[]; } catch { return []; } })();
			const overlaps = Array.isArray(targets) && targets.some(item => {
				const target = item as { recordId?: string };
				return target.recordId && operation.targets.some(current => current.recordId === target.recordId);
			});
			if (!overlaps) return result('invalid', { reason: 'target-ambiguous' });
		}
		await assertLiveWrite(ctx!, run);
		const grantId = await resolveGrantId(ctx!, db, run);
		let versions: Record<string, number | null> = {};
		try { versions = JSON.parse(rowString(row, 'versions_json') || '{}') as Record<string, number | null>; } catch { versions = {}; }
		try {
			let undoToken = '';
			// 反向变更、原操作状态、旧凭据消费与新凭据写入在同一 SQLite 事务内原子提交。
			const undone = await undoOperation(rt, ctx, { operationId, versions }, (txDb, committed) => {
				if (run.signal?.aborted) throw new MemoryV2Error('cancelled', '写入已取消。', { reason: 'cancelled' });
				if (isRoundMemoryDisabled(run.instruction) || (run.steeringTexts ?? []).some(text => isRoundMemoryDisabled(text))) {
					throw new MemoryV2Error('denied', '本轮已禁用记忆。', { reason: 'round-disabled' });
				}
				if (grantId) assertGrantCommitAllowed(txDb, grantId);
				const at = now();
				const consumed = txDb.prepare("UPDATE write_undo_tokens SET consumed_at = ?, quote = '' WHERE token = ? AND actor = ? AND consumed_at IS NULL AND expires_at > ?")
					.run(at, input.undo!, actor, at);
				if (Number(consumed.changes) !== 1) throw new MemoryV2Error('undo-invalid', '撤销凭据已失效或已使用。', { reason: 'undo-consumed' });
				undoToken = upsertUndoToken(txDb, actor, committed.newOperationId, ctx, false);
			});
			const record = undone.records[0];
			return result('applied', {
				id: record?.id ?? null, v: record?.version ?? null, undo: undoToken, reason: '',
			});
		} catch (error) {
			return mapError(error);
		}
	}

	async function bindingOf(db: Db, row: Row, ctx: MemoryV2Context, actor: string): Promise<string | undefined> {
		if (rowString(row, 'actor') !== actor) return 'identity-mismatch';
		const liveKey = await workspaceKeyOf(rt, ctx).catch(() => undefined);
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		if (liveKey === undefined) return 'workspace-unavailable';
		if ((rowString(row, 'workspace_key') || null) !== ((dialog && !ctx.workspace && !ctx.workspaceBinding ? null : liveKey) ?? null)) return 'workspace-changed';
		if (rowString(row, 'conversation_id') && rowString(row, 'conversation_id') !== (ctx.conversationId ?? '')) return 'conversation-changed';
		if (rowString(row, 'task_id') && rowString(row, 'task_id') !== (ctx.taskId ?? '')) return 'task-changed';
		if (rowString(row, 'target_version') && rowString(row, 'target_version') !== (ctx.targetVersion ?? '')) return 'target-changed';
		void db;
		return undefined;
	}

	async function checkGrantStillAllowsWrite(db: Db, row: Row, ctx: MemoryV2Context): Promise<boolean> {
		const grantId = rowString(row, 'grant_id');
		let grant = grantId ? await getGrant(rt, grantId) : undefined;
		if (!grant) {
			const stored = db.prepare(`SELECT id FROM grants WHERE owner_context = ? AND conversation_id = ? AND task_id = ? AND target_version = ?
				ORDER BY captured_at DESC LIMIT 1`).get(rt.ownerContext, ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as { id?: string } | undefined;
			if (stored?.id) grant = await getGrant(rt, stored.id);
		}
		if (!grant) return false;
		// 绑定原授权：重新开启总开关后签发的新授权不能复活旧预览。
		if (grantId && grant.id !== grantId) return false;
		const evaluation = await evaluateTaskGrant(rt, ctx, { grant, current: { recipient: ctx.recipient ?? grant.recipient } });
		return evaluation.state === 'allowed' && evaluation.tools.write && evaluation.purposes['tool-write']?.allowed === true;
	}

	async function confirm(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult> {
		return runSerial(() => confirmOnce(ctx, previewId));
	}

	async function recoverApplying(ctx: MemoryV2Context, actor: string, previewId: string): Promise<MemoryV2WriteResult | undefined> {
		const writeDb = await rt.db.writeDb();
		const row = writeDb.prepare('SELECT * FROM pending_writes WHERE id = ?').get(previewId);
		if (!row || rowString(row, 'status') !== 'applying') return result('stale', { reason: 'state-changed' });
		if (previewCancelled(previewId) || rowNumber(row, 'cancel_requested_at') > 0) {
			unbindPreviewSignal(previewId);
			writeDb.prepare("UPDATE pending_writes SET status = 'cancelled', cancelled_at = ?, cancel_requested_at = COALESCE(cancel_requested_at, ?), reason = 'task-cancelled', quote = '', text = NULL WHERE id = ? AND status = 'applying'").run(now(), now(), previewId);
			return result('cancelled', { reason: 'task-cancelled' });
		}
		const action = rowString(row, 'action') as MemoryV2WriteAction;
		const operationId = rowString(row, 'operation_id');
		const operation = operationId ? getOperationById(writeDb, operationId) : undefined;
		if (!operation) {
			// 操作未落库说明实际变更从未提交：安全退回 preview 重新确认，不能凭空造结果。
			if (rowNumber(row, 'expires_at') <= now()) {
				writeDb.prepare("UPDATE pending_writes SET status = 'stale', reason = 'expired', quote = '', text = NULL WHERE id = ? AND status = 'applying'").run(previewId);
				return result('stale', { reason: 'expired' });
			}
			writeDb.prepare("UPDATE pending_writes SET status = 'preview', reason = 'recovered-unsent' WHERE id = ? AND status = 'applying'").run(previewId);
			return undefined;
		}
		const expectedOperation = action === 'remember' ? 'create' : action;
		if (operation.actor !== actor || operation.action !== expectedOperation) {
			writeDb.prepare("UPDATE pending_writes SET status = 'stale', reason = 'recovery-mismatch', quote = '', text = NULL WHERE id = ? AND status = 'applying'").run(previewId);
			return result('stale', { reason: 'recovery-mismatch' });
		}
		const operationResult = operation.result as { recordId?: string } | undefined;
		const targetId = rowString(row, 'target_id') || null;
		const resultId = operationResult?.recordId ?? (action === 'remember' ? null : targetId) ?? operation.targets.at(-1)?.recordId ?? null;
		const target = operation.targets.find(item => item.recordId === resultId) ?? operation.targets.at(-1);
		let version = target?.afterVersion ?? null;
		if (resultId && version === null) version = loadRecord(writeDb, resultId, { includeForgotten: true, includePurged: true })?.version ?? null;
		if (!resultId || version === null) {
			writeDb.prepare("UPDATE pending_writes SET status = 'stale', reason = 'recovery-missing-target', quote = '', text = NULL WHERE id = ? AND status = 'applying'").run(previewId);
			return result('stale', { reason: 'recovery-missing-target' });
		}
		try {
			return inTransaction(writeDb, () => {
				const live = writeDb.prepare('SELECT status, cancel_requested_at FROM pending_writes WHERE id = ?').get(previewId);
				if (rowString(live, 'status') !== 'applying' || rowNumber(live, 'cancel_requested_at') > 0) {
					throw new MemoryV2Error('cancelled', '写入已取消。', { reason: 'cancelled' });
				}
				const undo = upsertUndoToken(writeDb, actor, operation.id, ctx, false);
				const recovered = result('applied', { id: resultId, v: version, undo, reason: '' });
				const updated = writeDb.prepare("UPDATE pending_writes SET status = 'applied', result_json = ?, confirmed_at = ?, quote = '', text = NULL WHERE id = ? AND status = 'applying' AND COALESCE(cancel_requested_at, 0) = 0")
					.run(JSON.stringify(recovered), now(), previewId);
				if (Number(updated.changes) !== 1) throw new MemoryV2Error('cancelled', '写入已取消。', { reason: 'cancelled' });
				return recovered;
			});
		} catch (error) {
			const mapped = mapError(error);
			await clearTerminal(writeDb, previewId, mapped.status === 'cancelled' ? 'cancelled' : 'stale', mapped.reason || mapped.status);
			return mapped;
		}
	}

	async function confirmOnce(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult> {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return result('denied', { reason: 'identity' }); }
		if (!ctx) return result('denied', { reason: 'context-missing' });
		const db = await rt.db.readDb();
		if (!db) return result('unavailable', { reason: 'db-unavailable' });
		let row = db.prepare('SELECT * FROM pending_writes WHERE id = ?').get(previewId);
		if (!row) return result('unavailable', { reason: 'preview-not-found' });
		const mismatch = await bindingOf(db, row, ctx, actor);
		if (mismatch) {
			// 拒绝不匹配身份的请求时不得改变原待办；原身份仍可继续确认。
			return mismatch === 'identity-mismatch' ? result('denied', { reason: mismatch }) : result('stale', { reason: mismatch });
		}
		if (previewCancelled(previewId)) {
			await clearTerminal(db, previewId, 'cancelled', 'task-cancelled');
			return result('cancelled', { reason: 'task-cancelled' });
		}
		if (rowString(row, 'status') === 'applying') {
			// 同进程仍有确认在途时不能当作崩溃中断恢复；跨实例崩溃后由活动标记区分。
			if (activeClaims.has(previewId)) return result('conflict', { reason: 'in-progress' });
			if (rowNumber(row, 'cancel_requested_at') > 0) {
				await clearTerminal(db, previewId, 'cancelled', 'cancelled');
				return result('cancelled', { reason: 'cancelled' });
			}
			if (!await checkGrantStillAllowsWrite(db, row, ctx)) {
				await clearTerminal(db, previewId, 'stale', 'grant-revoked');
				return result('denied', { reason: 'grant-revoked' });
			}
			const recovered = await recoverApplying(ctx, actor, previewId);
			if (recovered) return recovered;
			row = db.prepare('SELECT * FROM pending_writes WHERE id = ?').get(previewId);
			if (!row) return result('unavailable', { reason: 'preview-not-found' });
		}
		if (!await checkGrantStillAllowsWrite(db, row, ctx)) {
			if (rowString(row, 'status') === 'preview') await clearTerminal(db, previewId, 'stale', 'grant-revoked');
			return result('denied', { reason: 'grant-revoked' });
		}
		const status = rowString(row, 'status');
		if (status === 'applied') {
			try {
				const stored = JSON.parse(rowString(row, 'result_json') || '{}') as MemoryV2WriteResult;
				if (await appliedResultValid(db, ctx, stored)) {
					const operationId = rowString(row, 'operation_id');
					if (operationId) await ensureUndoToken(actor, operationId, ctx, '', true);
					return stored;
				}
			} catch { /* fall through */ }
			return result('stale', { reason: 'already-undone' });
		}
		if (status === 'cancelled') return result('cancelled', { reason: rowString(row, 'reason') || 'cancelled' });
		if (status === 'applying') return result('conflict', { reason: 'in-progress' });
		if (status !== 'preview') return result('stale', { reason: status || 'stale' });
		if (rowNumber(row, 'expires_at') <= now()) {
			await clearTerminal(db, previewId, 'stale', 'expired');
			return result('stale', { reason: 'expired' });
		}
		const action = rowString(row, 'action') as MemoryV2WriteAction;
		const targetId = rowString(row, 'target_id') || undefined;
		const expectedVersion = rowNumber(row, 'expected_version') || undefined;
		const scopeType = rowString(row, 'scope_type') as MemoryV2ScopeType;
		if (scopeType !== 'personal' && scopeType !== 'workspace' && scopeType !== 'conversation') {
			await clearTerminal(db, previewId, 'stale', 'scope-invalid');
			return result('stale', { reason: 'scope-invalid' });
		}
		if (invalidPendingMaterial(row)) {
			await clearTerminal(db, previewId, 'stale', 'restricted-content');
			return result('stale', { reason: 'restricted-content' });
		}
		const writeScope: WriteToolScope = scopeType;
		const text = rowString(row, 'text') || '';
		const pin = rowNumber(row, 'pin') === 1;
		const operationId = rowString(row, 'operation_id');
		if (targetId) {
			const current = loadRecord(db, targetId, { includeForgotten: true, includePurged: true });
			if (!current) {
				await clearTerminal(db, previewId, 'stale', 'target-missing');
				return result('stale', { reason: 'target-missing' });
			}
			if (expectedVersion !== undefined && current.version !== expectedVersion) {
				await clearTerminal(db, previewId, 'stale', 'version-changed');
				return result('conflict', { reason: 'version-changed' });
			}
		}
		if (action === 'remember' && scopeType === 'workspace' && !(await workspaceKeyOf(rt, ctx).catch(() => undefined))) {
			await clearTerminal(db, previewId, 'stale', 'workspace-unavailable');
			return result('stale', { reason: 'workspace-unavailable' });
		}
		// 唯一状态转换：先把待办从 preview 原子切到 applying，再执行实际写入；取消同时到达只有一个结果。
		const writeDb = await rt.db.writeDb();
		if (previewCancelled(previewId)) {
			await clearTerminal(writeDb, previewId, 'cancelled', 'task-cancelled');
			return result('cancelled', { reason: 'task-cancelled' });
		}
		actorOf(rt,ctx);
		const claimed = writeDb.prepare("UPDATE pending_writes SET status = 'applying', cancel_requested_at = NULL WHERE id = ? AND status = 'preview' AND expires_at > ? AND COALESCE(cancel_requested_at, 0) = 0").run(previewId, now());
		if (Number(claimed.changes) !== 1) {
			const latest = writeDb.prepare('SELECT * FROM pending_writes WHERE id = ?').get(previewId);
			const latestStatus = rowString(latest, 'status');
			if (latestStatus === 'applied') {
				try {
					const stored = JSON.parse(rowString(latest, 'result_json') || '{}') as MemoryV2WriteResult;
					if (await appliedResultValid(db, ctx, stored)) {
						const operationId = rowString(latest, 'operation_id');
						if (operationId) await ensureUndoToken(actor, operationId, ctx, '', true);
						return stored;
					}
				} catch { /* fall through */ }
				return result('stale', { reason: 'already-undone' });
			}
			if (latestStatus === 'cancelled') return result('cancelled', { reason: rowString(latest, 'reason') || 'cancelled' });
			if (latestStatus === 'applying') return result(activeClaims.has(previewId) ? 'conflict' : 'stale', { reason: activeClaims.has(previewId) ? 'in-progress' : (rowString(latest, 'reason') || 'state-changed') });
			return result('stale', { reason: rowString(latest, 'reason') || 'state-changed' });
		}
		activeClaims.add(previewId);
		try {
			// 抢占后、真正提交前再次复核实时授权与取消，防止确认和撤权/取消竞争。
			if (!await checkGrantStillAllowsWrite(db, row, ctx)) {
				await clearTerminal(db, previewId, 'stale', 'grant-revoked');
				return result('denied', { reason: 'grant-revoked' });
			}
			const live = writeDb.prepare('SELECT status, cancel_requested_at FROM pending_writes WHERE id = ?').get(previewId);
			if (previewCancelled(previewId) || rowString(live, 'status') !== 'applying' || rowNumber(live, 'cancel_requested_at') > 0) {
				await clearTerminal(db, previewId, 'cancelled', 'cancelled');
				return result('cancelled', { reason: 'cancelled' });
			}
			const confirmations = { scopeExpansion: true, pin: true };
			let applied: MemoryV2WriteResult | undefined;
			const commit = (txDb: Db, mutated: { record: MemoryV2Record; operationId: string; duplicate: boolean }): void => {
				// 跨范围复制创建独立编号，取代还会递增原项版本。必须核实操作实际涉及的原项版本。
				const originalVersion = targetId && targetId !== mutated.record.id
					? getOperationById(txDb, mutated.operationId)?.targets.find(target => target.recordId === targetId)?.afterVersion ?? expectedVersion
					: mutated.record.version;
				assertPendingCommitAllowed(txDb, previewId, row, originalVersion);
				const token = upsertUndoToken(txDb, actor, mutated.operationId, ctx, mutated.duplicate);
				const next = result('applied', { id: mutated.record.id, v: mutated.record.version, undo: token, reason: '' });
				const updated = txDb.prepare("UPDATE pending_writes SET status = 'applied', result_json = ?, confirmed_at = ?, quote = '', text = NULL WHERE id = ? AND status = 'applying' AND COALESCE(cancel_requested_at, 0) = 0")
					.run(JSON.stringify(next), now(), previewId);
				if (Number(updated.changes) !== 1) throw new MemoryV2Error('cancelled', '写入已取消。', { reason: 'cancelled' });
				applied = next;
			};
			if (action === 'remember') {
				await createRecord(rt, ctx, {
					kind: 'cognition', scopeType: writeScope, summary: text, body: text, evidenceKind: 'manual',
					pinned: pin, confirmations, operationId,
				}, commit);
			} else if (action === 'correct') {
				const target = loadRecord(db, targetId!, { includeForgotten: true, includePurged: true })!;
				if (pin && scopeType === target.scope.type && text.trim() === target.summary.trim()) {
					await setPin(rt, ctx, { id: targetId!, pinned: true, confirmations: { pin: true }, operationId }, commit);
				} else {
					await correctRecord(rt, ctx, {
						id: targetId!, expectedVersion: expectedVersion!, summary: text, body: text,
						...(scopeType && scopeType !== target.scope.type ? { scopeType } : {}),
						...(pin ? { pinned: true } : {}), confirmations, operationId,
					}, commit);
				}
			} else if (action === 'supersede') {
				await supersedeRecord(rt, ctx, {
					id: targetId!, expectedVersion: expectedVersion!, kind: 'cognition',
					scopeType: writeScope, summary: text, body: text, evidenceKind: 'manual',
					...(pin ? { pinned: true } : {}), confirmations, operationId,
				}, commit);
			} else if (action === 'disable') {
				await disableRecord(rt, ctx, { id: targetId!, expectedVersion: expectedVersion!, operationId }, commit);
			} else if (action === 'forget') {
				await forgetRecord(rt, ctx, { id: targetId!, expectedVersion: expectedVersion!, operationId }, commit);
			} else {
				await clearTerminal(db, previewId, 'stale', 'unsupported-action');
				return result('invalid', { reason: 'unsupported-action' });
			}
			if (!applied) return result('unavailable', { reason: 'commit-missing-result' });
			unbindPreviewSignal(previewId);
			return applied;
		} catch (error) {
			const mapped = mapError(error);
			if (mapped.status === 'cancelled') await clearTerminal(db, previewId, 'cancelled', 'cancelled');
			else await clearTerminal(db, previewId, 'stale', mapped.reason || mapped.status);
			return mapped;
		} finally {
			activeClaims.delete(previewId);
		}
	}

	async function cancel(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult> {
		// 取消不能排在确认之后串行等待，否则确认提交前到达的取消无法阻止写入。
		const outcome = await cancelOnce(ctx, previewId);
		if (outcome.status === 'cancelled') unbindPreviewSignal(previewId);
		return outcome;
	}

	/** 原任务取消时，同步并持久化失效该任务下全部未终结的写入预览。 */
	async function cancelTask(ctx: MemoryV2Context | undefined, reason = 'task-cancelled'): Promise<number> {
		if (!ctx?.taskId || !ctx.conversationId) return 0;
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return 0; }
		const db = await rt.db.readDb().catch(() => null);
		if (!db) return 0;
		const rows = db.prepare("SELECT id, status FROM pending_writes WHERE actor = ? AND conversation_id = ? AND task_id = ? AND status IN ('preview', 'applying')")
			.all(actor, ctx.conversationId, ctx.taskId) as Row[];
		if (!rows.length) return 0;
		const writeDb = await rt.db.writeDb();
		const at = now();
		let count = 0;
		for (const row of rows) {
			const id = rowString(row, 'id');
			unbindPreviewSignal(id);
			const updated = writeDb.prepare("UPDATE pending_writes SET status = 'cancelled', cancelled_at = ?, cancel_requested_at = COALESCE(cancel_requested_at, ?), reason = ?, quote = '', text = NULL WHERE id = ? AND status = 'preview'")
				.run(at, at, reason, id);
			const marked = writeDb.prepare("UPDATE pending_writes SET cancel_requested_at = COALESCE(cancel_requested_at, ?) WHERE id = ? AND status = 'applying'")
				.run(at, id);
			count += Number(updated.changes) + Number(marked.changes);
		}
		return count;
	}

	async function cancelOnce(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WriteResult> {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return result('denied', { reason: 'identity' }); }
		if (!ctx) return result('denied', { reason: 'context-missing' });
		const db = await rt.db.readDb();
		if (!db) return result('unavailable');
		const row = db.prepare('SELECT * FROM pending_writes WHERE id = ?').get(previewId);
		if (!row) return result('unavailable', { reason: 'preview-not-found' });
		if (rowString(row, 'actor') !== actor) return result('denied', { reason: 'identity-mismatch' });
		const mismatch = await bindingOf(db, row, ctx, actor);
		if (mismatch) return mismatch === 'identity-mismatch' ? result('denied', { reason: mismatch }) : result('stale', { reason: mismatch });
		const status = rowString(row, 'status');
		if (status === 'applied') return result('conflict', { reason: 'already-applied' });
		if (status === 'cancelled') return result('cancelled', { reason: 'cancelled' });
		if (status === 'stale') return result('stale', { reason: rowString(row, 'reason') || 'stale' });
		if (status === 'applying') {
			const writeDb = await rt.db.writeDb();
			const pending = writeDb.prepare('SELECT operation_id FROM pending_writes WHERE id = ?').get(previewId);
			const pendingOperation = rowString(pending, 'operation_id');
			if (pendingOperation && getOperationById(writeDb, pendingOperation)) return result('conflict', { reason: 'already-applied' });
			const marked = writeDb.prepare("UPDATE pending_writes SET cancel_requested_at = ? WHERE id = ? AND status = 'applying' AND COALESCE(cancel_requested_at, 0) = 0").run(now(), previewId);
			if (Number(marked.changes) === 1) return result('cancelled', { reason: 'cancelled' });
			const latestApply = writeDb.prepare('SELECT status, reason FROM pending_writes WHERE id = ?').get(previewId);
			if (rowString(latestApply, 'status') === 'applied') return result('conflict', { reason: 'already-applied' });
			if (rowString(latestApply, 'status') === 'applying') return result('cancelled', { reason: 'cancelled' });
			return result(rowString(latestApply, 'status') === 'cancelled' ? 'cancelled' : 'stale', { reason: rowString(latestApply, 'reason') || 'state-changed' });
		}
		if (status !== 'preview') return result('stale', { reason: status || 'stale' });
		if (rowNumber(row, 'expires_at') <= now()) {
			await clearTerminal(db, previewId, 'stale', 'expired');
			return result('stale', { reason: 'expired' });
		}
		const writeDb = await rt.db.writeDb();
		const updated = writeDb.prepare("UPDATE pending_writes SET status = 'cancelled', cancelled_at = ?, reason = ?, quote = '', text = NULL WHERE id = ? AND status = 'preview'").run(now(), 'cancelled', previewId);
		if (Number(updated.changes) !== 1) {
			const latest = writeDb.prepare('SELECT status, reason FROM pending_writes WHERE id = ?').get(previewId);
			const latestStatus = rowString(latest, 'status');
			if (latestStatus === 'applied') return result('conflict', { reason: 'already-applied' });
			if (latestStatus === 'cancelled') return result('cancelled', { reason: 'cancelled' });
			if (latestStatus === 'applying') {
				writeDb.prepare("UPDATE pending_writes SET cancel_requested_at = ? WHERE id = ? AND status = 'applying' AND COALESCE(cancel_requested_at, 0) = 0").run(now(), previewId);
				return result('cancelled', { reason: 'cancelled' });
			}
			return result('stale', { reason: rowString(latest, 'reason') || 'state-changed' });
		}
		return result('cancelled', { reason: 'cancelled' });
	}

	function invalidPendingMaterial(row: Row): boolean {
		const quote = rowString(row, 'quote');
		const text = rowString(row, 'text');
		return restrictedMemoryText(quote) || restrictedMemoryText(text)
			|| (rowString(row, 'scope_type') !== 'conversation' && (conversationOnly.test(quote) || conversationOnly.test(text)));
	}

	async function getPreview(ctx: MemoryV2Context | undefined, previewId: string): Promise<MemoryV2WritePreview | undefined> {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return undefined; }
		if (!ctx) return undefined;
		const db = await rt.db.readDb();
		if (!db) return undefined;
		const row = db.prepare('SELECT * FROM pending_writes WHERE id = ? AND actor = ?').get(previewId, actor);
		if (!row) return undefined;
		if (await bindingOf(db, row, ctx, actor)) return undefined;
		const liveKey = await workspaceKeyOf(rt, ctx).catch(() => null);
		if (invalidPendingMaterial(row)) return undefined;
		return decoratePreview(rt, db, previewFromRow(row), liveKey ?? null);
	}

	async function listPreviews(ctx: MemoryV2Context | undefined): Promise<MemoryV2WritePreview[]> {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return []; }
		if (!ctx) return [];
		const db = await rt.db.readDb();
		if (!db) return [];
		const workspaceKey = await workspaceKeyOf(rt, ctx).catch(() => undefined);
		if (workspaceKey === undefined) return [];
		const dialog = ctx.entry === 'dialog' || ctx.conversationKind === 'dialog';
		const scopeKey = dialog && !ctx.workspace && !ctx.workspaceBinding ? null : workspaceKey;
		const rows = db.prepare(`SELECT * FROM pending_writes WHERE actor = ? AND COALESCE(workspace_key, '') = ? AND conversation_id = ? AND COALESCE(task_id, '') = ? AND COALESCE(target_version, '') = ?
			ORDER BY created_at DESC LIMIT 64`).all(actor, scopeKey ?? '', ctx.conversationId ?? '', ctx.taskId ?? '', ctx.targetVersion ?? '') as Row[];
		// 已终结的旧待办只保留无正文状态，列表不再显示原话或正文。
		return rows.filter(row => !invalidPendingMaterial(row)).map(row => decoratePreview(rt, db, previewFromRow(row), scopeKey));
	}

	async function undoByToken(ctx: MemoryV2Context | undefined, token: string): Promise<MemoryV2WriteResult> {
		return runSerial(async () => {
			let actor: string;
			try { actor = actorOf(rt, ctx); } catch { return result('denied', { reason: 'identity' }); }
			if (!ctx) return result('denied', { reason: 'context-missing' });
			const db = await rt.db.readDb();
			if (!db) return result('unavailable');
			const row = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ?').get(token);
			if (!row) return result('unavailable', { reason: 'undo-not-found' });
			if (rowString(row, 'actor') !== actor) return result('denied', { reason: 'undo-identity' });
			if (rowNumber(row, 'consumed_at')) return result('stale', { reason: 'undo-consumed' });
			if (rowNumber(row, 'expires_at') <= now()) return result('stale', { reason: 'undo-expired' });
			if (rowString(row, 'conversation_id') && rowString(row, 'conversation_id') !== (ctx.conversationId ?? '')) {
				return result('stale', { reason: 'conversation-changed' });
			}
			const operationId = rowString(row, 'operation_id');
			let versions: Record<string, number | null> = {};
			try { versions = JSON.parse(rowString(row, 'versions_json') || '{}') as Record<string, number | null>; } catch { versions = {}; }
			try {
				let undoToken = '';
				// 界面撤销同样把反向变更、原操作状态、旧凭据消费与新凭据写入放进同一事务。
				const undone = await undoOperation(rt, ctx, { operationId, versions }, (txDb, committed) => {
					const at = now();
					const consumed = txDb.prepare("UPDATE write_undo_tokens SET consumed_at = ?, quote = '' WHERE token = ? AND actor = ? AND consumed_at IS NULL AND expires_at > ?")
						.run(at, token, actor, at);
					if (Number(consumed.changes) !== 1) throw new MemoryV2Error('undo-invalid', '撤销凭据已失效或已使用。', { reason: 'undo-consumed' });
					undoToken = upsertUndoToken(txDb, actor, committed.newOperationId, ctx, false);
				});
				const record = undone.records[0];
				return result('applied', { id: record?.id ?? null, v: record?.version ?? null, undo: undoToken, reason: '' });
			} catch (error) {
				return mapError(error);
			}
		});
	}

	async function describeOperation(db: Db, ctx: MemoryV2Context, actor: string, operation: NonNullable<ReturnType<typeof getOperationById>>, tokenRow?: Row): Promise<{
		action: string; entryId: string | null; version: number | null; versions: Record<string, number | null>;
		duplicate: boolean; undoable: boolean; undoToken?: string; removed: boolean;
	}> {
		const actionMap: Record<string, string> = { create: 'remember', correct: 'correct', supersede: 'supersede', disable: 'disable', forget: 'forget', undo: 'undo' };
		const action = actionMap[operation.action] ?? operation.action;
		const versions: Record<string, number | null> = {};
		for (const target of operation.targets) versions[target.recordId] = target.afterVersion;
		const operationResult = operation.result as { recordId?: string } | undefined;
		const entryId = operationResult?.recordId ?? operation.targets.at(-1)?.recordId ?? null;
		const entryTarget = operation.targets.find(target => target.recordId === entryId) ?? operation.targets.at(-1);
		const version = entryTarget?.afterVersion ?? null;
		let undoRow = tokenRow;
		if (!undoRow) {
			undoRow = db.prepare('SELECT * FROM write_undo_tokens WHERE operation_id = ? AND actor = ? ORDER BY created_at DESC LIMIT 1').get(operation.id, actor);
		}
		const token = undoRow ? rowString(undoRow, 'token') : '';
		let undoable = Boolean(token) && rowNumber(undoRow, 'consumed_at') === 0 && rowNumber(undoRow, 'expires_at') > now()
			&& operation.undoable && !operation.undoneBy;
		if (undoable) {
			for (const target of operation.targets) {
				const record = loadRecord(db, target.recordId, { includeForgotten: true, includePurged: true });
				if (!record || record.status === 'purged' || record.version !== target.afterVersion) { undoable = false; break; }
			}
		}
		const duplicate = Boolean(undoRow && rowNumber(undoRow, 'duplicate') === 1);
		return {
			action, entryId, version, versions, duplicate, undoable,
			...(undoable && token ? { undoToken: token } : {}),
			removed: action === 'disable' || action === 'forget',
		};
	}

	async function getUndoFeedback(ctx: MemoryV2Context | undefined, token: string) {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return undefined; }
		if (!ctx) return undefined;
		const db = await rt.db.readDb();
		if (!db) return undefined;
		const row = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ? AND actor = ?').get(token, actor);
		if (!row) return undefined;
		const operation = getOperationById(db, rowString(row, 'operation_id'));
		if (!operation) return undefined;
		const info = await describeOperation(db, ctx, actor, operation, row);
		return { action: info.action, versions: info.versions, duplicate: info.duplicate, undoable: info.undoable };
	}

	async function getFeedback(ctx: MemoryV2Context | undefined, query: { undo?: string; pendingId?: string }) {
		let actor: string;
		try { actor = actorOf(rt, ctx); } catch { return undefined; }
		if (!ctx) return undefined;
		const db = await rt.db.readDb();
		if (!db) return undefined;
		if (query.pendingId) {
			const pending = db.prepare('SELECT * FROM pending_writes WHERE id = ? AND actor = ?').get(query.pendingId, actor);
			if (!pending) return undefined;
			if (rowString(pending, 'conversation_id') && rowString(pending, 'conversation_id') !== (ctx.conversationId ?? '')) return undefined;
			if (ctx.taskId && rowString(pending, 'task_id') && rowString(pending, 'task_id') !== ctx.taskId) return undefined;
			if (rowString(pending, 'status') !== 'applied') return undefined;
			const operation = getOperationById(db, rowString(pending, 'operation_id'));
			if (!operation) return undefined;
			const stored = (() => { try { return JSON.parse(rowString(pending, 'result_json') || '{}') as MemoryV2WriteResult; } catch { return undefined; } })();
			const info = await describeOperation(db, ctx, actor, operation);
			return {
				...info,
				entryId: stored?.id ?? info.entryId ?? rowString(pending, 'target_id') ?? null,
				version: stored?.v ?? info.version ?? null,
			};
		}
		if (!query.undo) return undefined;
		const row = db.prepare('SELECT * FROM write_undo_tokens WHERE token = ? AND actor = ?').get(query.undo, actor);
		if (!row) return undefined;
		if (ctx.conversationId && rowString(row, 'conversation_id') && rowString(row, 'conversation_id') !== ctx.conversationId) return undefined;
		if (ctx.taskId && rowString(row, 'task_id') && rowString(row, 'task_id') !== ctx.taskId) return undefined;
		const operation = getOperationById(db, rowString(row, 'operation_id'));
		if (!operation) return undefined;
		return await describeOperation(db, ctx, actor, operation, row);
	}

	function dispose(): void {
		for (const id of previewSignals.keys()) unbindPreviewSignal(id);
	}

	return { dispose, write, confirm, cancel, cancelTask, getPreview, listPreviews, undoByToken, getUndoFeedback, getFeedback };
}
