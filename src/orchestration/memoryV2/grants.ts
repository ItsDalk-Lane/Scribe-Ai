import { unquotedInstruction } from '../memory/userText';
import type {
	MemoryV2EntryKind, MemoryV2GrantEvaluation, MemoryV2GrantEvaluationInput, MemoryV2Purpose, MemoryV2PurposeEvaluation,
	MemoryV2PurposeGrant, MemoryV2RecipientBinding, MemoryV2RecipientInput, MemoryV2ScopeType, MemoryV2TaskGrant,
} from './types';

export interface EntryPolicy {
	residentScopes: MemoryV2ScopeType[];
	recallScopes: MemoryV2ScopeType[];
	writeScopes: MemoryV2ScopeType[];
	tools: { query: boolean; write: boolean };
	deepAllowed: boolean;
	autoLearnAllowed: boolean;
}

const emptyPolicy = (): EntryPolicy => ({
	residentScopes: [], recallScopes: [], writeScopes: [], tools: { query: false, write: false },
	deepAllowed: false, autoLearnAllowed: false,
});

/** 主文档 2.2 各入口上限；任何更严格的现有入口限制继续生效。 */
export function entryPolicy(entry: MemoryV2EntryKind): EntryPolicy {
	switch (entry) {
		case 'agent':
			return {
				residentScopes: ['personal', 'workspace', 'conversation'],
				recallScopes: ['personal', 'workspace', 'conversation', 'task'],
				writeScopes: ['workspace', 'personal'],
				tools: { query: true, write: true }, deepAllowed: true, autoLearnAllowed: true,
			};
		case 'dialog':
			return {
				residentScopes: ['personal', 'conversation'],
				recallScopes: ['personal', 'conversation'],
				writeScopes: ['conversation'],
				tools: { query: false, write: true }, deepAllowed: false, autoLearnAllowed: false,
			};
		case 'plan':
			return {
				residentScopes: ['personal', 'workspace', 'conversation'],
				recallScopes: ['personal', 'workspace', 'conversation'],
				writeScopes: [], tools: { query: false, write: false }, deepAllowed: false, autoLearnAllowed: false,
			};
		default:
			return emptyPolicy();
	}
}

export function normalizeBaseUrl(raw: string | undefined): string {
	const value = typeof raw === 'string' ? raw.trim() : '';
	if (!value) return '';
	try {
		const url = new URL(value);
		url.protocol = url.protocol.toLowerCase();
		url.hostname = url.hostname.toLowerCase();
		if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) url.port = '';
		url.hash = '';
		url.pathname = url.pathname.replace(/\/+$/u, '') || '/';
		const text = url.toString();
		return text.endsWith('/') ? text.slice(0, -1) : text;
	} catch {
		return value.replace(/\/+$/u, '');
	}
}

export function normalizeRecipientBinding(input: MemoryV2RecipientInput | undefined): MemoryV2RecipientBinding | undefined {
	if (!input) return undefined;
	const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : '';
	const model = typeof input.model === 'string' ? input.model.trim() : '';
	const protocol = String(input.protocol ?? input.api ?? '').trim().toLowerCase();
	const baseUrl = normalizeBaseUrl(input.baseUrl);
	const fingerprint = typeof input.fingerprint === 'string' ? input.fingerprint.trim() : '';
	// 接收方必须包含供应商、模型、协议、规范化服务地址和连接指纹；缺一项都不能作为有效外发绑定。
	if (!providerId || !model || !protocol || !baseUrl || !fingerprint) return undefined;
	return { providerId, model, protocol, baseUrl, fingerprint };
}

export function recipientMatches(a: MemoryV2RecipientBinding | undefined, b: MemoryV2RecipientBinding | undefined): boolean {
	if (!a || !b) return a === b || (!a && !b);
	return a.providerId === b.providerId && a.model === b.model && a.protocol === b.protocol
		&& a.baseUrl === b.baseUrl && a.fingerprint === b.fingerprint;
}

/** 本地识别“本轮不用记忆”等明确要求；引号、代码块和附件文本不能成为禁用指令。 */
export function isRoundMemoryDisabled(raw: string | undefined): boolean {
	if (!raw) return false;
	const text = unquotedInstruction(raw).trim()
		.replaceAll('輪','轮').replaceAll('這','这').replaceAll('別','别').replaceAll('關閉','关闭')
		.replaceAll('長期','长期').replaceAll('記憶','记忆');
	if (!text) return false;
	const subject = /(?:本轮|这次|此次|本次|这一轮)/u;
	const disable = /(?:不用|不要用|别用|不使用|不要使用|关闭|禁用|停用|排除|别使用)/u;
	const memory = /(?:长期)?记忆/u;
	if (subject.test(text) && disable.test(text) && memory.test(text)
		&& /(?:本轮|这次|此次|本次|这一轮)[^。！？\n]{0,16}(?:不用|不要用|别用|不使用|不要使用|关闭|禁用|停用|排除|别使用)[^。！？\n]{0,10}(?:长期)?记忆/u.test(text)) return true;
	if (/\b(?:no|without|disable|skip)\s+(?:long-term\s+)?memory\b[^.!?\n]{0,30}\b(?:this\s+turn|this\s+time|now)\b/iu.test(text)) return true;
	return false;
}

export interface AutoLearnRun {
	state?: { status?: string; taskId?: string; messages?: unknown[] };
	request?: {
		instruction?: string;
		memoryV2Disabled?: true;
		memoryGrant?: { allowed?: boolean };
		memoryV2Grant?: MemoryV2TaskGrant;
		intent?: string;
		conversationKind?: string;
		automation?: unknown;
		goalRound?: unknown;
		approvedPlanTaskId?: string;
		conversationSource?: unknown;
		subagentNotice?: unknown;
		selection?: unknown;
		target?: unknown;
		subagentCallerTaskId?: string;
	};
}

export interface AutoLearnDecision {
	eligible: boolean;
	reason: string;
}

/** 自动学习准入：只接受主 Agent 常规任务；普通对话与计划两种完成态均排除，明确拒绝与缺失分开。 */
export function userTurnDenied(messages:readonly unknown[]|undefined,learning=false):boolean {
	return Boolean(messages?.some(raw=>{
		const m=raw as import('../../types').Message|undefined;
		if (m?.role!=='user'||m.conversationSource||m.local||m.subagentActivity||m.progressUpdate||m.taskPrompt?.notice||m.taskPrompt?.assignment) return false;
		const grant=m.memoryV2Grant;
		return m.memoryV2Disabled||m.memoryGrant?.allowed===false||isRoundMemoryDisabled(m.content)||
			(grant && (grant.revokedAt!==undefined || grant.purposes?.read?.decision!=='allowed' ||
				(learning && grant.purposes?.['auto-extract']?.decision!=='allowed')));
	}));
}

export function autoLearnEligibility(run: AutoLearnRun | undefined, grant: MemoryV2TaskGrant | undefined): AutoLearnDecision {
	if (!run?.state || !run.request) return { eligible: false, reason: 'invalid-run' };
	const request = run.request;
	if (request.intent || request.conversationKind === 'dialog' || request.automation || request.goalRound
		|| request.approvedPlanTaskId || request.conversationSource || request.subagentNotice || request.selection
		|| request.target || request.subagentCallerTaskId) {
		return { eligible: false, reason: 'excluded-entry' };
	}
	if (request.memoryV2Disabled || request.memoryGrant?.allowed === false || userTurnDenied(run.state.messages,true)) return { eligible: false, reason: 'explicitly-denied' };
	if (isRoundMemoryDisabled(request.instruction)) return { eligible: false, reason: 'explicitly-denied' };
	const effectiveGrant = grant ?? request.memoryV2Grant;
	if (effectiveGrant) {
		const decision = effectiveGrant.purposes['auto-extract']?.decision;
		if (decision === 'denied') return { eligible: false, reason: 'explicitly-denied' };
		if (decision !== 'allowed') return { eligible: false, reason: 'grant-missing' };
	} else {
		return { eligible: false, reason: 'grant-missing' };
	}
	if (run.state.status !== 'done' && run.state.status !== 'file-changes-done') return { eligible: false, reason: 'not-completed' };
	if (!run.state.taskId || !request.instruction?.trim()) return { eligible: false, reason: 'missing-identity' };
	return { eligible: true, reason: '' };
}

export function historyRunEligibility(run: AutoLearnRun | undefined): AutoLearnDecision {
	if (!run?.state || !run.request) return { eligible: false, reason: 'invalid-run' };
	const request = run.request;
	if (request.intent || request.conversationKind === 'dialog' || request.automation || request.goalRound
		|| request.approvedPlanTaskId || request.conversationSource || request.subagentNotice || request.selection
		|| request.target || request.subagentCallerTaskId) {
		return { eligible: false, reason: 'excluded-entry' };
	}
	if (request.memoryV2Disabled || request.memoryGrant?.allowed === false || userTurnDenied(run.state.messages,true)) return { eligible: false, reason: 'explicitly-denied' };
	if (isRoundMemoryDisabled(request.instruction)) return { eligible: false, reason: 'explicitly-denied' };
	const v2 = request.memoryV2Grant;
	if (v2 && (v2.revokedAt!==undefined || v2.purposes?.read?.decision !== 'allowed' || v2.purposes?.['auto-extract']?.decision !== 'allowed')) {
		return { eligible: false, reason: 'explicitly-denied' };
	}
	if (run.state.status !== 'done' && run.state.status !== 'file-changes-done') return { eligible: false, reason: 'not-completed' };
	if (!run.state.taskId || !request.instruction?.trim()) return { eligible: false, reason: 'missing-identity' };
	return { eligible: true, reason: '' };
}

export function emptyPurposeGrants(decision: 'denied' | 'missing', reason: string): Record<MemoryV2Purpose, MemoryV2PurposeGrant> {
	const make = (): MemoryV2PurposeGrant => ({ decision, reason });
	return { read: make(), 'tool-write': make(), 'auto-extract': make(), consolidate: make(), deep: make() };
}

export function narrowPurposes(
	parent: Record<MemoryV2Purpose, MemoryV2PurposeGrant>,
	next: Record<MemoryV2Purpose, MemoryV2PurposeGrant>,
): Record<MemoryV2Purpose, MemoryV2PurposeGrant> {
	const result = {} as Record<MemoryV2Purpose, MemoryV2PurposeGrant>;
	for (const purpose of ['read', 'tool-write', 'auto-extract', 'consolidate', 'deep'] as MemoryV2Purpose[]) {
		const p = parent[purpose];
		const n = next[purpose];
		if (p.decision !== 'allowed') {
			result[purpose] = { ...p };
		} else if (n.decision === 'allowed') {
			result[purpose] = { ...n, recipient: n.recipient ? { ...n.recipient } : p.recipient ? { ...p.recipient } : undefined };
		} else {
			result[purpose] = { ...n, decision: 'denied', reason: n.reason ?? 'narrowed' };
		}
	}
	return result;
}

const purposesOrder: readonly MemoryV2Purpose[] = ['read', 'tool-write', 'auto-extract', 'consolidate', 'deep'];

function evaluationOfPurpose(state: MemoryV2PurposeEvaluation['state'], reason: string, allowed = false, recipient?: MemoryV2RecipientBinding): MemoryV2PurposeEvaluation {
	return { allowed, state, reason, ...(recipient ? { recipient } : {}) };
}

export interface MemoryV2FeatureSwitches {
	extractEnabled: boolean;
	extractAuthorized: boolean;
	consolidateEnabled: boolean;
	consolidateAuthorized: boolean;
	deepEnabled: boolean;
	deepAuthorized: boolean;
}

/** 按每个目的分别计算发送条件，绑定身份、库、工作区、会话、任务、目标、来源、接收方与实时开关。 */
export function evaluateGrantPure(
	grant: MemoryV2TaskGrant | null | undefined,
	input: MemoryV2GrantEvaluationInput['current'],
	defaults: {
		ownerContext: string; libraryId: string; entry: MemoryV2EntryKind;
		workspaceKey: string | null; conversationId?: string; taskId?: string; targetVersion?: string;
	},
	masterEnabled: boolean,
	revokedFromDb?: boolean,
	features?: MemoryV2FeatureSwitches,
): MemoryV2GrantEvaluation {
	const entry = input?.entry ?? defaults.entry;
	const policy = entryPolicy(entry);
	const makeEvaluation = (state: MemoryV2GrantEvaluation['state'], purposes: Record<MemoryV2Purpose, MemoryV2PurposeEvaluation>, extra?: {
		scopes?: MemoryV2GrantEvaluation['scopes']; tools?: MemoryV2GrantEvaluation['tools']; deep?: boolean;
		deepOriginal?: boolean; originalText?: boolean; autoLearn?: boolean;
	}): MemoryV2GrantEvaluation => ({
		state,
		purposes,
		scopes: extra?.scopes ?? { resident: [], recall: [], write: [] },
		tools: extra?.tools ?? { query: false, write: false },
		deep: extra?.deep ?? false,
		deepOriginal: extra?.deepOriginal ?? false,
		originalText: extra?.originalText ?? false,
		autoLearn: extra?.autoLearn ?? false,
		entry,
	});
	if (!grant) {
		const missing = {} as Record<MemoryV2Purpose, MemoryV2PurposeEvaluation>;
		for (const purpose of purposesOrder) missing[purpose] = evaluationOfPurpose('missing', 'grant-missing');
		return makeEvaluation('missing', missing);
	}
	const revocation = grant.revocation;
	const revokedAll = revokedFromDb || (grant.revokedAt !== undefined && (!revocation || revocation.purposes === 'all'));
	const revokedPurposes = new Set<MemoryV2Purpose>(
		grant.revokedAt !== undefined && revocation && revocation.purposes !== 'all' ? revocation.purposes : [],
	);
	const owner = input?.ownerContext ?? defaults.ownerContext;
	const library = input?.libraryId ?? defaults.libraryId;
	const workspaceKey = input?.workspaceKey !== undefined ? input.workspaceKey : defaults.workspaceKey;
	const conversationId = input?.conversationId ?? defaults.conversationId;
	const taskId = input?.taskId ?? defaults.taskId;
	const targetVersion = input?.targetVersion ?? defaults.targetVersion ?? grant.targetVersion;
	const sourceVersions = input?.sourceVersions ?? grant.sourceVersions;
	const recipient = normalizeRecipientBinding(input?.recipient);
	const deepRecipient = normalizeRecipientBinding(input?.deepRecipient);
	const extractRecipient = normalizeRecipientBinding(input?.extractRecipient) ?? recipient;
	const consolidateRecipient = normalizeRecipientBinding(input?.consolidateRecipient) ?? recipient;
	const historyBatch = grant.capturedBy === 'history-batch' && grant.entry === 'extract' && Boolean(grant.batch);
	const master = input?.masterEnabled ?? masterEnabled;
	const purposes = {} as Record<MemoryV2Purpose, MemoryV2PurposeEvaluation>;
	let stale = false;
	const bindingMismatch = (purpose: MemoryV2Purpose): string | undefined => {
		if (grant.ownerContext !== owner) return 'identity-changed';
		if (grant.libraryId !== library) return 'library-changed';
		if (!historyBatch && grant.conversationId !== conversationId) return 'conversation-changed';
		if (historyBatch) {
			// 历史批次按确认时的完整“会话+任务”组合核验，禁止拆成独立集合后交叉扩大。
			const items = grant.batch?.items;
			if (!items?.length || items.some(item => !item.conversationId || !item.taskId || !item.versionFingerprint?.trim())) return 'task-changed';
			if (conversationId !== undefined && taskId !== undefined
				&& !items.some(item => item.conversationId === conversationId && item.taskId === taskId)) return 'task-changed';
		}
		if (grant.entry !== entry) return 'entry-changed';
		if ((grant.workspaceKey ?? null) !== (workspaceKey ?? null)) return 'workspace-changed';
		if (!historyBatch && (grant.taskId ?? null) !== (taskId ?? null)) return 'task-changed';
		if (grant.targetVersion !== targetVersion) return 'target-changed';
		if (grant.sourceVersions.length && sourceVersions && JSON.stringify(grant.sourceVersions) !== JSON.stringify(sourceVersions)) return 'source-changed';
		void purpose;
		return undefined;
	};
	let anyAllowed = false;
	for (const purpose of purposesOrder) {
		if (revokedAll || revokedPurposes.has(purpose)) {
			stale = false;
			purposes[purpose] = evaluationOfPurpose('denied', 'revoked');
			continue;
		}
		const raw = grant.purposes[purpose];
		if (!raw) { purposes[purpose] = evaluationOfPurpose('missing', 'grant-missing'); continue; }
		if (raw.decision === 'missing') { purposes[purpose] = evaluationOfPurpose('missing', raw.reason ?? 'grant-missing'); continue; }
		if (raw.decision !== 'allowed') { purposes[purpose] = evaluationOfPurpose('denied', raw.reason ?? 'explicitly-denied'); continue; }
		if (!master) { purposes[purpose] = evaluationOfPurpose('denied', 'master-off'); continue; }
		const allowedByEntry = purpose === 'read' ? policy.residentScopes.length > 0 || policy.recallScopes.length > 0
			: purpose === 'tool-write' ? policy.tools.write
				: purpose === 'auto-extract' ? (policy.autoLearnAllowed || historyBatch)
					: purpose === 'consolidate' ? policy.autoLearnAllowed
						: policy.deepAllowed;
		if (!allowedByEntry) { purposes[purpose] = evaluationOfPurpose('denied', 'entry-denied'); continue; }
		if (features) {
			if (purpose === 'auto-extract' && !historyBatch && !(features.extractEnabled && features.extractAuthorized)) {
				purposes[purpose] = evaluationOfPurpose('denied', 'feature-disabled'); continue;
			}
			if (purpose === 'consolidate' && !(features.consolidateEnabled && features.consolidateAuthorized)) {
				purposes[purpose] = evaluationOfPurpose('denied', 'feature-disabled'); continue;
			}
			if (purpose === 'deep' && !(features.deepEnabled && features.deepAuthorized)) {
				purposes[purpose] = evaluationOfPurpose('denied', 'feature-disabled'); continue;
			}
		}
		const mismatch = bindingMismatch(purpose);
		if (mismatch) { stale = true; purposes[purpose] = evaluationOfPurpose('stale', mismatch); continue; }
		if (purpose === 'read' || purpose === 'tool-write' || purpose === 'auto-extract' || purpose === 'consolidate') {
			const expected = raw.recipient ?? grant.recipient;
			const actual = purpose === 'auto-extract' ? extractRecipient : purpose === 'consolidate' ? consolidateRecipient : recipient;
			if (!actual || !expected) {
				stale = true;
				purposes[purpose] = evaluationOfPurpose('stale', 'recipient-missing');
				continue;
			}
			if (!recipientMatches(expected, actual)) {
				stale = true;
				purposes[purpose] = evaluationOfPurpose('stale', 'recipient-changed');
				continue;
			}
		}
		if (purpose === 'deep') {
			const expectedDeep = raw.recipient ?? grant.recipient;
			if (!deepRecipient || !expectedDeep) {
				stale = true;
				purposes[purpose] = evaluationOfPurpose('stale', 'recipient-missing');
				continue;
			}
			if (!recipientMatches(expectedDeep, deepRecipient)) {
				stale = true;
				purposes[purpose] = evaluationOfPurpose('stale', 'recipient-changed');
				continue;
			}
		}
		anyAllowed = true;
		purposes[purpose] = evaluationOfPurpose('allowed', '', true, raw.recipient ?? grant.recipient);
	}
	const scopes = {
		resident: purposes.read.allowed ? [...policy.residentScopes] : [],
		recall: purposes.read.allowed ? [...policy.recallScopes] : [],
		write: purposes['tool-write'].allowed ? [...policy.writeScopes] : [],
	};
	const tools = { query: policy.tools.query && purposes.read.allowed, write: policy.tools.write && purposes['tool-write'].allowed };
	const deep = policy.deepAllowed && purposes.deep.allowed;
	const deepOriginal = deep && grant.deepOriginal === true;
	const originalText = policy.tools.query && purposes.read.allowed && grant.originalText === true;
	const autoLearn = (policy.autoLearnAllowed || historyBatch) && purposes['auto-extract'].allowed;
	const state: MemoryV2GrantEvaluation['state'] = anyAllowed ? 'allowed' : stale ? 'stale' : (purposes.read.state === 'missing' ? 'missing' : 'denied');
	return makeEvaluation(state, purposes, { scopes, tools, deep, deepOriginal, originalText, autoLearn });
}