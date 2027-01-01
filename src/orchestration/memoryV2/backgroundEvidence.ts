import type { ConversationSnapshot, Message } from '../../types';
import type { BackgroundCandidate, BackgroundEvidence } from './backgroundContract';
import { candidateSupported, renderBackgroundUserMessage, serializeBackgroundPayload, backgroundSystemPrompt } from './backgroundContract';
import { attributedQuote, invocationOf, quotedFact, receiptProof, userProof } from './backgroundGrounding';
import { personalChannel, preferenceShapeOf } from './habits';
import { feedbackMeaning } from './feedbackMeaning';
import { reportedEvent, assertions, laterInvalidates, distinctTarget } from './backgroundStatements';
import { canTransferText, restrictedMemoryText, retentionDenied } from './materialPolicy';
import type { MemoryV2SourceQuery } from './types';

/** 第五阶段后台短证据投影与候选准入：只发送可核验、可定位、未截断且获准外发的材料。
 *  与《记忆系统提示词设计与实现规范》1.3、1.5、3.1 及正式契约 supported 语义一致。 */

export interface EvidenceEntry {
	evidence: BackgroundEvidence;
	query: MemoryV2SourceQuery;
	verification?: 'verified' | 'failed';
	/** 仅当前任务核对方法依据，不进发送体、持久进度或日志。 */
	invocation?: string;
	/** 只用获准的后文否决结论，不把后文变成支持材料或外发字段。 */
	ordinal?: number;
	following?: () => readonly BackgroundEvidence[];
}

export interface EvidenceProjection {
	evidence: BackgroundEvidence[];
	map: Map<string, EvidenceEntry>;
	/** 因超长、未知日期、受限或预算不足而未覆盖的材料数量；只记数量，不复制正文。 */
	uncovered: number;
	/** 其中因输入预算或条数上限放不下的材料数量。 */
	budgetUncovered: number;
	/** 是否存在可核验的真实用户原话（即使因超长/预算未发送）；转发-only 任务为假。 */
	usableUserPresent: boolean;
}


function dateOf(ms: number | undefined): string | undefined {
	if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined;
	const date = new Date(ms);
	const pad = (value: number) => (value < 10 ? '0' + value : String(value));
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}


/** 单条消息级明确拒绝学习：只识别直接要求不记住本段内容，不误伤含否定条件的业务规则。 */
export function messageDeniesLearning(text: string): boolean {
	return /(?:不要|别|请勿|不用|不必|别想)(?:再)?(?:记住|记下|记入|存入记忆|写入记忆|留作记忆)/u.test(text);
}

function isMemoryTool(name: string | undefined): boolean {
	return Boolean(name && (name === 'SearchMemory' || name === 'WriteMemory' || name.startsWith('Memory')));
}

/** 可核验用户原话：排除发送层参考块、转发、子代理、本地生成、进度、不完整与明确拒绝学习的消息。 */
function originalUserMessage(message: Message): boolean {
	if (message.role !== 'user' || !message.content.trim()) return false;
	if (message.conversationSource || message.subagentActivity || message.local || message.progressUpdate || message.incomplete) return false;
	if (message.promptSections?.length || message.taskPrompt?.notice || message.taskPrompt?.assignment) return false;
	if (message.memoryV2Receipt) return false;
	return true;
}

function usableUserMessage(message: Message): boolean {
	if (!originalUserMessage(message) || message.memoryGrant?.allowed === false || message.memoryV2Disabled) return false;
	if (messageDeniesLearning(message.content)) return false;
	if (/^(?:你好|您好|早上好|晚上好|谢谢(?:你)?|多谢|辛苦了|hello|hi|thank you|thanks)[\s!！。,.，～~]*$/iu.test(message.content.trim())) return false;
	const text = message.content.trim();
	if (restrictedMemoryText(text) || !canTransferText(text)) return false;
	return true;
}

function normalized(text: string): string {
	return text.normalize('NFKC').replace(/[\s，,。；;：:！？!?、（）()"“”'‘’.]/gu, '');
}

/** 结论与原话的否定方向冲突时拒绝：原话肯定的对象不得在结论中被否定。 */
export function contradictsQuote(summary: string, quote: string): boolean {
	const target = normalized(summary);
	const source = normalized(quote);
	if (!target || !source) return false;
	for (const match of target.matchAll(/(?:不|别|禁止|不得|不要|无需|勿|没有)([一-龥]{1,6})/gu)) {
		const object = match[1]!;
		if (object.length < 2) continue;
		if (source.includes(object) && !new RegExp(`(?:不|别|禁止|不得|不要|无需|勿|没有)${object}`, 'u').test(source)) return true;
	}
	return false;
}

export const quotedContext = attributedQuote;

/** 顺序矛盾：原话与结论都给出“先…再…”步骤但先后对象被颠倒时拒绝。 */
export function orderContradicts(summary: string, quote: string): boolean {
	const target = normalized(summary);
	const source = normalized(quote);
	const pattern = /先(.{1,12}?)再(.{1,12})/u;
	const s = target.match(pattern);
	const q = source.match(pattern);
	if (!s || !q || distinctTarget(target,source)) return false;
	return s[1] === q[2] && s[2] === q[1] && s[1] !== s[2];
}

/** 完整条件：原话含例外/限定分句而结论与条件未覆盖时，不得直接生效。 */
export function incompleteConditions(summary: string, when: string, quote: string): boolean {
	const target = normalized(summary + when);
	const marker = /外发|例外|但是?|除非|只|仅|不|排除|别|禁止|除外|前提|如果|否则|除了|须经|必须|未经|除.*以外/u;
	for (const clause of quote.split(/[，,。；;！？!?\n]/u)) {
		const trimmed = clause.trim();
		if (!trimmed || !marker.test(trimmed)) continue;
		const nc = normalized(trimmed.replace(/^(?:以后|从现在起|例外(?:情况)?是|但是?|此外|其中|请|今后)/u, ''));
		if (!nc || target.includes(nc)) continue;
		// 完整保留限制谓语和它的操作对象，不能只因共享几个字就判为同一条件。
		const restriction = nc.match(/(?:不得|禁止|不要|只能|只|仅|必须|除非|不含|除外|须经).+$/u)?.[0];
		if (restriction && !target.includes(restriction)) return true;
		if (!restriction || /外发|内部|例外|条件|如果|除非/u.test(trimmed)) return true;
	}
	return false;
}

/** 硬事实核对：结论引入原文未提及的星期、频率、数量或部门时拒绝。 */
export function fabricatedHardFacts(summary: string, citedTexts: readonly string[]): boolean {
	const source = normalized(citedTexts.join('\n'));
	const patterns = [/每[天日周月年]/gu, /周[一二三四五六日末]/gu, /\d+\s*[次个项条天月年周]/gu, /[一-龥]{1,4}(?:部门|部|组|团队)/gu];
	for (const pattern of patterns) {
		for (const match of summary.matchAll(pattern)) {
			const token = normalized(match[0]);
			if (token.length >= 2 && !source.includes(token)) return true;
		}
	}
	return false;
}

export function evidenceOverturned(summary:string, subsequent: readonly BackgroundEvidence[], quote=''):boolean {
	const parts = [summary, ...subsequent.flatMap(e=>assertions(e.text))];
	if (laterInvalidates(parts,0)) return true;
	// 本地否决和外发分开。独立的新材料（“这条不要记住：……”）不会撤回早先的要求。
	for (const {kind,text} of subsequent) {
		if (kind!=='user') continue;
		for (const clause of text.split(/[。\n；;！？!?]/u)) {
			if (distinctTarget(summary,clause)) continue;
			const backward = /(?:上|前)(?:一|几)?(?:条|句|段|面)|以上|上述|之前|刚才|前文|这些|(?:this|that|previous|prior|above|last)\s+(?:instruction|requirement|request|rule|statement)/iu;
			const introducesOther = /[:：]\s*\S/u.test(clause) && !backward.test(clause)
				&& !/(?:这|那)(?:项|个|条|段|句)(?:要求|话|规则|偏好|指示|安排|约定)/u.test(clause);
			if (introducesOther) continue;
			if (retentionDenied(clause) || messageDeniesLearning(clause)
				|| /临时(?:安排|要求|规则|指令)|忘掉|忘记|不要记|别记|不用记/u.test(clause)) return true;
		}
	}
	if (!quote) return false;
	const userTail = subsequent.filter(e=>e.kind==='user').map(e=>e.text).join('\n');
	return Boolean(userTail && (attributedQuote(quote+'。'+userTail,quote)
		|| userTail.split(/[。；;！!\n]/u).some(item=>orderContradicts(summary,item))));
}

function following(item:BackgroundEvidence, evidence:readonly BackgroundEvidence[], map?: ReadonlyMap<string,EvidenceEntry>) {
	return map?.get(item.id)?.following?.() ?? evidence.slice(evidence.indexOf(item)+1).filter(other=>other.kind===item.kind);
}

// 每条验证依据分别核实，禁止把模型提供的结果与无关调用拼接成成功经历。
function provenByReceipt(candidate: BackgroundCandidate, evidence: readonly BackgroundEvidence[], map?: ReadonlyMap<string, EvidenceEntry>): boolean {
	return evidence.some(item => item.kind === 'verified' && candidate.refs.includes(item.id)
		&& !evidenceOverturned(candidate.summary+candidate.result,following(item,evidence,map))
		&& receiptProof(candidate,map?.get(item.id)?.invocation ?? '',item.text));
}

export const eventProvenByReceipt = provenByReceipt;
export const methodProvenByReceipt = provenByReceipt;
export const supportedByQuote = quotedFact;

/** 字段级准入先于任何落库或实际派发，包含引文、步骤、方法结果、原因和主题页字段。 */
export function transferableBatch(value: unknown): boolean {
	if (typeof value === 'string') return canTransferText(value);
	if (!value || typeof value !== 'object') return true;
	return Object.values(value).every(transferableBatch);
}

export interface CandidateAdmission {
	eventDate?: string;
	ok: boolean;
	review?: boolean;
	conflictOnly?: boolean;
	reason: string;
}

/** 只允许改述肯定语。场景和做法必须按原顺序逐字覆盖评价前的整句。 */
function describedPreference(c: BackgroundCandidate, statement: string): boolean {
	if (!c.preference) return false;
	const { context, action } = c.preference;
	if (c.when !== context || statement !== context+action) return false;
	const subject = context.replace(/时$/u,'');
	const summary = c.summary.replace(/。$/u,'');
	const reported = /^用户(?:很|非常|更|比较)?(?:喜欢|偏好)(.+)$/u.exec(summary)?.[1];
	if (c.subject === subject && c.topic === action) {
		// 评价可以在场景前，也可以在场景与做法之间。去掉评价后不得多出或缺少任何限定。
		if (reported === statement) return true;
		if (!summary.startsWith(context) || !summary.endsWith(action)) return false;
		return /^[，,](?:用户)?(?:很|非常|更|比较)?(?:喜欢|偏好)$/u.test(summary.slice(context.length,-action.length));
	}
	if (c.subject !== '用户' || (c.topic !== context && c.topic !== subject)) return false;
	if (!reported?.startsWith(action)) return false;
	const suffix = reported.slice(action.length);
	if (!suffix) return true;
	const activity = /^的([\p{L}]+)方式$/u.exec(suffix)?.[1];
	return Boolean(activity && context.includes(activity));
}

/**
 * 短小的个人声明只有一个完全可定位的用户原句时，丢弃模型补出的用途、标签和日期。
 * 无引文、跨包引用、多句、相反方向、缩短例外都不能走这条路径。返回值仍需通过完整上下文准入。
 */
export function originalStatement(c: BackgroundCandidate, packet: readonly BackgroundEvidence[]): BackgroundCandidate {
	if(c.kind!=='belief' || c.refs.length!==1 || !candidateSupported(c,packet)) return c;
	const item=packet.find(e=>e.id===c.refs[0] && e.kind==='user');
	const text=item?.text.trim();
	if(!text || (c.when && !text.includes(c.when) && c.when!==item?.at)) return c;
	if(!/^[^。！!?？；;\n]{4,80}[。！!]?$/u.test(text)
		|| text.replace(/[。！!]$/u,'')!==c.quote.replace(/[。！!]$/u,'')
		|| fabricatedHardFacts([c.subject,c.topic,c.summary].join('。'),[text]) || contradictsQuote(c.summary,text) || orderContradicts(c.summary,text)
		|| incompleteConditions(c.summary,c.when,text)) return c;
	// 模型可能把句末的本人肯定改作第三人称，或只在摘要里省去该评价。
	// 完整引文、条件和做法必须逐字一致。只从来源恢复评价，不能据此补写偏好标记。
	// 个人偏好仍须由模型明确标注，且能用完整原话独立通过范围与本人陈述检查。
	const approval=/([，,])我((?:个人)?(?:很|非常|更|比较)?(?:喜欢|偏好))[。！!]?$/u.exec(text);
	const reported=approval && text.slice(0,approval.index)+approval[1]+'用户'+approval[2];
	const sameFeedback=c.quote===text && reported && c.summary.startsWith(reported)
		&& /^(?:这(?:个|种)?(?:方式|做法))?[。！!]?$/.test(c.summary.slice(reported.length));
	const omittedApproval=c.quote===text && approval && c.summary.replace(/[。！!]$/u,'')===text.slice(0,approval.index)
		&& personalChannel(text,text)==='observed';
	const described=c.quote===text && approval && describedPreference(c,text.slice(0,approval.index));
	if((sameFeedback || omittedApproval || described) && c.preference && preferenceShapeOf(text,c.preference)) {
		// 还原本人肯定时，模型也可能另拟主题。仅以逐字核实且与条件一致的场景替换检索标签。
		const topic=!text.includes(c.topic) && c.when===c.preference.context ? c.when : c.topic;
		const original={...c,summary:text,topic,subject:described ? c.preference.context : c.subject};
		if(userProof(original,text)==='direct') return original;
	}
	// 只从原句开头取完整项目场景，不拼接模型字段或从后文借用限定。
	if(c.preference===null && c.quote===text && (c.summary===text || sameFeedback) && c.when.length>1) {
		const [scene,project,activity]=text.match(/^([\p{L}\d]{1,12}?(?:项目|团队|专案))([\p{L}\d]{1,60}?时)/u) ?? [];
		// 条件可能只写受众。主题须逐字覆盖项目名与本人肯定之间的全部原文，且活动结束位置唯一。
		const fullActivity=project && activity && approval && c.summary===text && c.subject===project
			&& activity.startsWith(c.when) && c.topic===text.slice(project.length,approval.index)
			&& !c.topic.slice(activity.length).includes('时');
		if(scene && project && c.subject.startsWith(project) && scene.endsWith(c.subject.slice(project.length)+'时')
			&& (activity===c.when || (activity===c.topic+'时' && c.topic.startsWith(c.when)) || fullActivity)) {
			// 对象标签可能省略了受众。只使用原文里从项目名到活动末尾的连续片段。
			const subject=scene.slice(0,-1);
			const scoped={...c,summary:text,subject,topic:c.topic===c.subject?subject:c.topic,when:scene};
			if(userProof(scoped,text)==='direct') return scoped;
		}
	}
	// 主题只是检索标签。用户明确给出的规则在全文、对象和条件均可核验时直接采用原对象。
	if(c.summary===text && c.subject && text.startsWith(c.subject) && (c.subject.endsWith('规则') || c.subject.includes('项目')) && !text.includes(c.topic)) {
		const grounded={...c,topic:c.subject};
		if(userProof(grounded,text)==='direct') return grounded;
	}
	const channel=personalChannel(text,text);
	// 模型有时会把主题名改写成非原文。只有整句已逐字核实且对象可定位时才重建标签。
	if(c.summary===text && c.quote===text && userProof(c,text)==='review') {
		const scoped=text.match(/^(仅供[\p{L}\d]{0,12}(?:团队|项目|专案)使用|[\p{L}\d]{1,12}(?:团队|项目|专案))的/u)?.[1];
		const profile=c.preference && preferenceShapeOf(text,c.preference) ? c.preference.context : undefined;
		const label=scoped ?? profile ?? (channel==='observed' ? feedbackMeaning(text)?.subject : undefined);
		if(label && text.includes(label)) {
			const grounded={...c,subject:label,topic:label};
			if(userProof(grounded,text)==='direct') return grounded;
		}
	}
	if(!channel || (!quotedFact(c.summary,text) && c.when!==item?.at)) return c;
	const statement=text.replace(/^(?:以后|今后|从现在起|默认|请)+[，,]?/u,'');
	const scene=statement.match(/^([^，,。]{2,30}?)时[，,]?(?=先|再|默认|必须|应|请|要|优先|不要|一律|用|把)/u);
	// 同一句场景在两次请求中可能得到不同标签。只用原文中完整的场景归组。
	if(!scene && (c.when!==item?.at || userProof(c,text)==='direct')) return c;
	const subject=scene?.[1] ?? (channel==='identity'
		? statement.match(/^我是(?:一名|个|一位)?([^，,。]{2,20})/u)?.[1]
		: statement.match(/^([^，,。]{2,24}?)(?:先|默认|优先|一律|必须|应当|用)/u)?.[1]);
	if(!subject) return c;
	const object=subject.replace(/^(?:给|为)客户(?:撰写|写)/u,'');
	if(!c.summary.includes(subject) && (object.length<2 || !c.summary.includes(object))) return c;
	if(channel!=='identity' && !quotedFact(c.summary,text)) {
		const action=statement.slice(subject.length).replace(/^时?[，,]?(默认)?/u,'').split(/[，,]?(?:这样|因为|便于|方便|我很喜欢)/u)[0]!;
		if(normalized(action).length<3 || !normalized(c.summary).includes(normalized(action))) return c;
	}
	const grounded={...c,subject,topic:subject,when:scene?.[1]??'',summary:text,quote:text,limit:'',result:''};
	return userProof(grounded,text)==='direct'?grounded:c;
}

/** 候选准入：受限材料、临时要求、伪造引文、相反判断、无关实证与缺证据项一律拒绝或降级待核。 */
export function admitCandidate(candidate: BackgroundCandidate, evidence: readonly BackgroundEvidence[], map?: ReadonlyMap<string, EvidenceEntry>): CandidateAdmission {
	if (restrictedMemoryText(candidate.summary) || restrictedMemoryText(candidate.when) || restrictedMemoryText(candidate.limit)) {
		return { ok: false, reason: 'restricted' };
	}
	if (!canTransferText(candidate.summary) || !canTransferText(candidate.when)) return { ok: false, reason: 'restricted' };
	if (!candidateSupported(candidate, evidence)) return { ok: false, reason: 'unsupported-refs' };
	const cited = evidence.filter(item => candidate.refs.includes(item.id));
	const citedTexts = cited.map(item => item.text);
	if (fabricatedHardFacts(candidate.summary, citedTexts)) return { ok: false, reason: 'fabricated-facts' };
	if (candidate.kind === 'method' || !candidate.quote) {
		if (!provenByReceipt(candidate,evidence,map)) return { ok:false, reason:'receipt-not-proven' };
	} else {
		const originals = cited.filter(item => item.kind === 'user' && item.text.includes(candidate.quote));
		if (!originals.length) return { ok: false, reason: 'invalid-quote' };
		if (originals.some(item=>{
			const tail=item.text.slice(item.text.indexOf(candidate.quote)+candidate.quote.length);
			const rest=following(item,evidence,map).filter(other=>other.kind==='user');
			return evidenceOverturned(candidate.quote,[{...item,text:tail},...rest],candidate.quote);
		})) return {ok:false,reason:'source-overturned'};
		if (contradictsQuote(candidate.summary, candidate.quote)) return { ok: false, reason: 'contradicts-quote' };
		if (orderContradicts(candidate.summary, candidate.quote)) return { ok: false, reason: 'order-contradicts' };
		if (candidate.kind === 'belief' && originals.some(item => incompleteConditions(candidate.summary, candidate.when, item.text))) {
			return { ok:false, reason:'incomplete-conditions' };
		}
		// 引文用于定位。完整自述的发生状态与时间必须独立成立，不能从任务成功或同包回执补齐。
		const reports = candidate.kind === 'event' ? originals.map(item => reportedEvent(candidate, item)) : [];
		if (reports.some(report => !report) || new Set(reports.map(report => report?.eventDate)).size > 1) {
			return { ok: false, reason: 'unconfirmed-event' };
		}
		const proofs = originals.map(item => userProof(candidate,item.text));
		if (proofs.includes('discard')) return { ok:false, reason:'indirect-or-temporary' };
		if (proofs.includes('unsupported')) {
			// 只允许对已有人工规则展示待审冲突，绝不生成可用知识或交由模型裁决。
			return { ok:candidate.kind === 'belief' && Boolean(candidate.subject) && candidate.quote.includes(candidate.subject)
				&& candidate.summary.includes(candidate.subject), conflictOnly:true, reason:'unsupported-summary' };
		}
		if (proofs.includes('review')) return { ok:true, review:true, reason:'unconfirmed' };
		if (reports[0]?.eventDate) return { ok: true, reason: '', eventDate: reports[0].eventDate };
	}
	return { ok: true, reason: '' };
}

/** 从已提交任务构造受限短证据包：不硬截断、不伪造日期、引用映射只覆盖实际发送项。
 *  authorize 逐条核验消息/回执来源（屏蔽、排除与材料限制），未获准的材料不进入请求。 */
export async function projectEvidence(
	snapshot: ConversationSnapshot, taskId: string, options: { maxInputBytes: number; systemBytes: number; authorize?: (query: MemoryV2SourceQuery) => Promise<boolean> },
): Promise<EvidenceProjection> {
	const run = snapshot.runs.find(item => item.state.taskId === taskId);
	const map = new Map<string, EvidenceEntry>();
	const evidence: BackgroundEvidence[] = [];
	let uncovered = 0;
	let budgetUncovered = 0;
	let usableUserPresent = false;
	if (!run) return { evidence, map, uncovered, budgetUncovered, usableUserPresent };
	const state = run.state as { createdAt?: number; finishedAt?: number; status?: string; messages?: Message[] };
	const messages = state.messages ?? [];
	const userAt = dateOf(state.finishedAt) ?? dateOf(state.createdAt);
	const receiptAt = dateOf(state.finishedAt) ?? dateOf(state.createdAt);
	const completed = state.status === 'done' || state.status === 'file-changes-done';
	const candidates: { entry: EvidenceEntry; priority: number }[] = [];
	// 仅保存在本轮函数的局部作用域。没有证据编号，不能被候选引用，也不参与外发、日志或检查点。
	const local = new Map<number,BackgroundEvidence>();
	const rememberLocal = (ordinal:number,kind:BackgroundEvidence['kind'],text:string)=>{
		local.set(ordinal,{id:'',kind,text,at:''});
	};
	let userIndex = 0;
	let verifiedIndex = 0;
	let failedIndex = 0;
	const allowed = async (query: MemoryV2SourceQuery): Promise<boolean> => {
		if (!options.authorize) return true;
		try { return await options.authorize(query); } catch { return false; }
	};
	for (let ordinal = 0; ordinal < messages.length; ordinal++) {
		const message = messages[ordinal]!;
		if (!originalUserMessage(message)) continue;
		const query: MemoryV2SourceQuery = { kind: 'message', conversationId: snapshot.id, taskId, ordinal };
		if (!(await allowed(query))) { uncovered++; continue; }
		rememberLocal(ordinal,'user',message.content);
		if (!usableUserMessage(message)) continue;
		// 真实用户原话存在（即使随后因超长/预算未发送）；被屏蔽的来源不计为可用。
		usableUserPresent = true;
		const text = message.content.trim();
		if (!userAt) { uncovered++; continue; }
		const id = 'U' + (++userIndex);
		candidates.push({
			priority: 1,
			entry: { ordinal, evidence: { id, kind: 'user', at: userAt, text }, query },
		});
	}
	const calls = new Map<string,number>();
	const receipts = new Map<string,number>();
	for (const [index,message] of messages.entries()) {
		for (const call of message.toolCalls ?? []) calls.set(call.id,calls.has(call.id) ? -1 : index);
		if (message.role === 'tool' && message.toolCallId) receipts.set(message.toolCallId,receipts.has(message.toolCallId) ? -1 : index);
	}
	for (const [index,message] of messages.entries()) {
		if (message.role !== 'assistant') continue;
		for (const call of message.toolCalls ?? []) {
			if (isMemoryTool(call.name)) continue;
			const at = receipts.get(call.id);
			if (calls.get(call.id)!==index || at===undefined || at<=index) { uncovered++; continue; }
			const result = messages[at];
			if (!result || (result.toolName && result.toolName !== call.name) || !result.content.trim()) continue;
			const query: MemoryV2SourceQuery = { kind: 'receipt', conversationId: snapshot.id, taskId, callId: call.id };
			if (!(await allowed(query))) { uncovered++; continue; }
			rememberLocal(at, 'failed',result.content);
			if (result.skipped || result.truncated || result.incomplete || result.execution?.truncated) { uncovered++; continue; }
			const text = result.content.trim();
			if (!receiptAt) { uncovered++; continue; }
			// 受限或禁止外发的回执不得作为已验证证据发送。
			if (restrictedMemoryText(text) || !canTransferText(text)) { uncovered++; continue; }
			const exit = result.execution?.exitCode;
			const shellLike = call.name === 'Bash' || call.name === 'PowerShell' || result.shellStatus !== undefined || result.execution !== undefined;
			const failed = result.isError === true || (result.shellStatus && result.shellStatus !== 'success') || (typeof exit === 'number' && exit !== 0);
			const success = result.shellStatus === 'success' || exit === 0 || (result.isError === false && !shellLike);
			if (failed) {
				const id = 'F' + (++failedIndex);
				candidates.push({ priority: 2, entry: { ordinal: at, evidence: { id, kind: 'failed', at: receiptAt, text }, query, verification: 'failed' } });
			} else if (success && completed) {
				const id = 'V' + (++verifiedIndex);
				candidates.push({ priority: 0, entry: { ordinal: at, evidence: { id, kind: 'verified', at: receiptAt, text }, query, verification: 'verified', invocation: invocationOf(call) } });
			} else {
				uncovered++;
			}
		}
	}
	// 优先保留直接验证、真实更正与稳定要求。只有手动历史批次带有用户确认的范围上限。
	const chronological = [...local].sort(([a],[b])=>a-b);
	for (const {entry} of candidates) entry.following=()=>chronological.filter(([ordinal])=>ordinal>entry.ordinal!).map(([,value])=>value);
	let used = options.systemBytes;
	candidates.sort((a, b) => a.priority - b.priority || a.entry.ordinal! - b.entry.ordinal!);
	for (const item of candidates) {
		const bytes = Buffer.byteLength(JSON.stringify(item.entry.evidence), 'utf8') + 2;
		if (used + bytes > options.maxInputBytes) { uncovered++; budgetUncovered++; continue; }
		used += bytes;
		evidence.push(item.entry.evidence);
		map.set(item.entry.evidence.id, item.entry);
	}
	// 重新编号以保持 U/V/F 连续，并同步引用映射。
	const renumbered: BackgroundEvidence[] = [];
	const renamed = new Map<string, EvidenceEntry>();
	let u = 0; let v = 0; let f = 0;
	for (const item of evidence) {
		const prefix = item.kind === 'user' ? 'U' : item.kind === 'verified' ? 'V' : 'F';
		const index = prefix === 'U' ? ++u : prefix === 'V' ? ++v : ++f;
		const id = prefix + index;
		const next = { ...item, id };
		renumbered.push(next);
		const original = map.get(item.id)!;
		renamed.set(id, { ...original, evidence: next });
	}
	return { evidence: renumbered, map: renamed, uncovered, budgetUncovered, usableUserPresent };
}

/** 同一来源分段时保留原编号，分别派发。本地写入判断仍核对完整来源和后文。 */
export function extractionPackets(evidence: BackgroundEvidence[], windowSize?: number): BackgroundEvidence[][] {
	if (!windowSize || !Number.isFinite(windowSize)) return [evidence];
	// 沿用上下文每词元约两字节的估算，先扣除系统消息和传输包装。
	const room = windowSize * 2 - Buffer.byteLength(backgroundSystemPrompt('extract')) - 64;
	const size = (items: BackgroundEvidence[]) => Buffer.byteLength(renderBackgroundUserMessage({evidence: items}));
	if (size(evidence) <= room) return [evidence];
	const packets: BackgroundEvidence[][] = [];
	let current: BackgroundEvidence[] = [];
	for (const source of evidence) {
		if (current.length && size([...current,source]) > room) {
			packets.push(current);
			current = [];
		}
		if (size([source]) <= room) {
			current.push(source);
			continue;
		}
		const capacity = room - size([{...source,text:''}]);
		if (capacity < 6) return [];
		let start = 0, end = 0, boundary = 0, used = 0, carry = 0;
		for (const char of source.text) {
			const bytes = Buffer.byteLength(serializeBackgroundPayload(char)) - 2;
			if (used + bytes > capacity) {
				// 优先在句末换包。没有句界时保留整个 Unicode 码点。
				const cut = boundary > start && carry + bytes <= capacity ? boundary : end;
				const text = source.text.slice(start,cut);
				if (text.trim()) packets.push([{...source,text}]);
				used = cut === end ? 0 : carry;
				start = cut;
				boundary = start;
			}
			end += char.length;
			used += bytes;
			carry += bytes;
			if (/[。！？!?\n]/u.test(char)) {
				boundary = end;
				carry = 0;
			}
		}
		const text = source.text.slice(start);
		if (text.trim()) current.push({...source,text});
	}
	if (current.length) packets.push(current);
	return packets;
}
