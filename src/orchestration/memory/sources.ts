import { createHash } from 'node:crypto';
import { MissingConversationError } from '../../types';
import { MemoryError, type MemoryEvidence, type MemorySourceKind, type MemorySourceRef } from './types';

const sourceKinds = new Set<MemorySourceKind>(['conversation', 'task', 'message']);

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 只保留允许的来源定位字段，丢弃任何可能夹带的正文。 */
export function sanitizeSourceRef(value: unknown): MemorySourceRef {
	if (!record(value)) throw new MemoryError('invalid', '记忆来源格式无效。');
	const kind = value.kind;
	if (typeof kind !== 'string' || !sourceKinds.has(kind as MemorySourceKind)) throw new MemoryError('invalid', '记忆来源类型无效。');
	const conversationId = typeof value.conversationId === 'string' ? value.conversationId.trim() : '';
	const sourceVersion = typeof value.sourceVersion === 'string' ? value.sourceVersion.trim() : '';
	if (!conversationId || conversationId.length > 512 || !sourceVersion || sourceVersion.length > 512) {
		throw new MemoryError('invalid', '记忆来源缺少会话标识或稳定版本。');
	}
	const taskId = value.taskId === undefined ? undefined : typeof value.taskId === 'string' ? value.taskId.trim() : '';
	const messageId = value.messageId === undefined ? undefined : typeof value.messageId === 'string' ? value.messageId.trim() : '';
	const branch = value.branch === undefined ? undefined : typeof value.branch === 'string' ? value.branch.trim() : '';
	if ((kind === 'task' || kind === 'message') && !taskId) throw new MemoryError('invalid', '任务与消息来源必须包含任务标识。');
	if ((taskId !== undefined && (!taskId || taskId.length > 512))
		|| (messageId !== undefined && (!messageId || messageId.length > 512))
		|| (branch !== undefined && (!branch || branch.length > 512))) {
		throw new MemoryError('invalid', '记忆来源定位字段无效。');
	}
	const ref: MemorySourceRef = { kind: kind as MemorySourceKind, conversationId, sourceVersion };
	if (taskId) ref.taskId = taskId;
	if (messageId) ref.messageId = messageId;
	if (branch) ref.branch = branch;
	return ref;
}

/**
 * 规范化来源身份：优先使用分支/根原始身份，再结合任务与消息定位。
 * 只改 conversationId 不能改变同一分支来源的排除键，避免同根分叉绕过排除。
 */
export function evidenceKey(source: MemorySourceRef): string {
	const valid = sanitizeSourceRef(source);
	// 有分支/根或任务身份时不再让可变的 conversationId 改变排除键。
	const identity = valid.branch
		? ['branch', valid.kind, valid.branch, valid.taskId ?? '', valid.messageId ?? '']
		: valid.taskId
			? ['task', valid.kind, valid.taskId, valid.messageId ?? '']
			: ['conversation', valid.kind, valid.conversationId];
	return sha256('scribe-memory-source\0' + JSON.stringify(identity)).slice(0, 32);
}

/** 独立来源键：同一分支或同一任务下共享语境，分叉/派生引用不重复计为独立证据。 */
export function independentSourceKey(source: MemorySourceRef): string {
	const valid = sanitizeSourceRef(source);
	if (valid.branch) return valid.branch;
	if (valid.taskId) return 'task:' + valid.taskId;
	return valid.conversationId;
}

export function uniqueEvidenceIds(evidence: readonly MemoryEvidence[]): Set<string> {
	return new Set(evidence.filter(item => item.active).map(item => item.id || evidenceKey(item.source)));
}

/** 添加来源：按规范化身份去重，已撤回的来源不会因为再次出现而自动复活。 */
export function mergeEvidence(existing: readonly MemoryEvidence[], sources: readonly MemorySourceRef[], now: number): MemoryEvidence[] {
	const normalized = normalizeEvidence(existing);
	const next = normalized.map(item => ({ ...item, source: { ...item.source } }));
	const seen = new Set(next.map(item => item.id));
	for (const source of sources) {
		const valid = sanitizeSourceRef(source);
		const id = evidenceKey(valid);
		if (seen.has(id)) continue;
		seen.add(id);
		next.push({ id, source: valid, active: true, addedAt: now });
	}
	return next;
}

export function normalizeEvidence(evidence: readonly MemoryEvidence[]): MemoryEvidence[] {
	const seen = new Set<string>();
	const next: MemoryEvidence[] = [];
	for (const item of evidence) {
		const source = sanitizeSourceRef(item.source);
		const id = evidenceKey(source);
		if (seen.has(id)) continue;
		seen.add(id);
		const normalized: MemoryEvidence = {
			id,
			source,
			active: item.active !== false,
			addedAt: Number.isFinite(item.addedAt) ? item.addedAt : 0,
		};
		if (item.withdrawnAt !== undefined) normalized.withdrawnAt = item.withdrawnAt;
		if (item.withdrawnReason) normalized.withdrawnReason = item.withdrawnReason;
		next.push(normalized);
	}
	return next;
}

export function activeEvidence(evidence: readonly MemoryEvidence[]): MemoryEvidence[] {
	return evidence.filter(item => item.active);
}

export function independentSourceCount(evidence: readonly MemoryEvidence[]): number {
	return new Set(activeEvidence(evidence).map(item => independentSourceKey(item.source))).size;
}

export interface ConversationSourceQuery {
	conversationId: string;
	kind?: MemorySourceKind;
	taskId?: string;
	/** 消息有稳定编号时可按编号定位；缺省时按任务首条用户指令定位。 */
	messageId?: string;
	branch?: string;
}

export interface ConversationSourceStore {
	load(id: string): Promise<{
		id: string;
		runs: readonly {
			request?: { instruction?: string };
			state: {
				taskId: string;
				status?: string;
				messages: readonly { id?: string; role?: string; content?: string }[];
			};
		}[];
	}>;
}

function identifier(value: unknown, field: string): string {
	if (typeof value !== 'string' || !value.trim() || value.length > 512) throw new MemoryError('invalid', `会话来源的 ${field} 无效。`);
	return value.trim();
}

function messageDigest(message: { id?: string; role?: string; content?: string }): string {
	return sha256(JSON.stringify([message.id ?? null, message.role ?? null, sha256(message.content ?? '')]));
}

function instructionOf(run: { request?: { instruction?: string } }): string {
	return typeof run.request?.instruction === 'string' ? run.request.instruction : '';
}

/** 未显式指定分支时，用稳定原任务身份（任务编号 + 首条用户指令）建立分支键，不随会话分叉改变。 */
function taskBranchKey(taskId: string, instruction: string): string {
	return 'task-' + sha256('scribe-memory-task-branch\0' + JSON.stringify([taskId, sha256(instruction)])).slice(0, 32);
}

function buildConversationSourceRef(
	snapshot: Awaited<ReturnType<ConversationSourceStore['load']>>,
	query: ConversationSourceQuery,
): MemorySourceRef {
	const conversationId = identifier(query.conversationId, 'conversationId');
	const kind: MemorySourceKind = query.kind ?? (query.messageId ? 'message' : query.taskId ? 'task' : 'conversation');
	const taskId = query.taskId === undefined ? undefined : identifier(query.taskId, 'taskId');
	const messageId = query.messageId === undefined ? undefined : identifier(query.messageId, 'messageId');
	if (kind === 'conversation' && taskId) throw new MemoryError('invalid', '会话来源不应携带任务定位。');
	if (kind !== 'conversation' && !taskId) throw new MemoryError('invalid', '任务与消息来源必须包含任务标识。');
	if (kind !== 'message' && messageId) throw new MemoryError('invalid', '非消息来源不应携带消息定位。');
	if (kind === 'message' && !messageId && !taskId) throw new MemoryError('invalid', '消息来源需要消息编号或任务标识。');
	if (kind === 'conversation' && snapshot.runs.length === 0) throw new MemoryError('invalid', '找不到已提交的会话记录。');
	const explicitBranch = query.branch === undefined ? undefined : identifier(query.branch, 'branch');

	let sourceVersion: string;
	let branch: string;
	if (kind === 'conversation') {
		branch = explicitBranch ?? conversationId;
		const runs = snapshot.runs.map(run => [
			run.state.taskId,
			sha256(instructionOf(run)),
			run.state.status ?? null,
			run.state.messages.map(message => messageDigest(message)),
		]);
		sourceVersion = sha256('scribe-memory-conversation\0' + JSON.stringify([conversationId, runs]));
	} else {
		const run = snapshot.runs.find(item => item.state.taskId === taskId);
		if (!run) throw new MemoryError('invalid', '找不到已提交的任务记录。');
		const instruction = instructionOf(run);
		const instructionHash = sha256(instruction);
		branch = explicitBranch ?? taskBranchKey(taskId!, instruction);
		if (kind === 'task') {
			const messages = run.state.messages.map(message => messageDigest(message));
			sourceVersion = sha256('scribe-memory-task\0' + JSON.stringify([taskId, instructionHash, run.state.status ?? null, messages]));
		} else if (messageId) {
			const message = run.state.messages.find(item => item.id === messageId);
			if (!message) throw new MemoryError('invalid', '找不到已提交的消息记录。');
			sourceVersion = sha256('scribe-memory-message\0' + JSON.stringify([taskId, messageId, instructionHash, messageDigest(message)]));
		} else {
			// 首条用户消息可能没有消息编号；使用 request.instruction 与首条用户消息作为稳定定位。
			const firstUser = run.state.messages.find(message => message.role === 'user');
			if (!instruction && !firstUser) throw new MemoryError('invalid', '找不到可定位的首条用户指令。');
			sourceVersion = sha256('scribe-memory-message-instruction\0' + JSON.stringify([
				taskId, instructionHash, firstUser ? messageDigest(firstUser) : null,
			]));
		}
	}
	const ref: MemorySourceRef = { kind, conversationId, sourceVersion, branch };
	if (taskId) ref.taskId = taskId;
	if (messageId) ref.messageId = messageId;
	return sanitizeSourceRef(ref);
}

/**
 * 通过 ConversationStore 加载还原后的已提交记录，生成只含定位与内容指纹的来源引用。
 * 不直接读取归档文件，也不把消息原文写入记忆。
 */
export async function createConversationSourceRef(store: Pick<ConversationSourceStore, 'load'>, query: ConversationSourceQuery): Promise<MemorySourceRef> {
	let snapshot: Awaited<ReturnType<ConversationSourceStore['load']>>;
	try {
		snapshot = await store.load(identifier(query.conversationId, 'conversationId'));
	} catch {
		throw new MemoryError('invalid', '找不到已提交的会话记录。');
	}
	return buildConversationSourceRef(snapshot, query);
}

export type ConversationSourceCheck =
	| { valid: true }
	| { valid: false; reason: 'source-missing' | 'source-changed' }
	| { valid: false; reason: 'read-failed'; retryable: true };

function isMissingConversationError(error: unknown): boolean {
	return error instanceof MissingConversationError
		|| (error instanceof Error && error.name === 'MissingConversationError');
}

/**
 * 核对来源。只有加载成功却发现任务/消息消失或版本不符，或者明确的对话不存在错误，才判定为确证失效；
 * 其他读取异常按暂时不可用返回，避免永久撤回。
 */
export async function checkConversationSource(
	store: Pick<ConversationSourceStore, 'load'>,
	ref: MemorySourceRef,
): Promise<ConversationSourceCheck> {
	let snapshot: Awaited<ReturnType<ConversationSourceStore['load']>>;
	try {
		snapshot = await store.load(ref.conversationId);
	} catch (error) {
		if (isMissingConversationError(error)) return { valid: false, reason: 'source-missing' };
		return { valid: false, reason: 'read-failed', retryable: true };
	}
	let current: MemorySourceRef;
	try {
		current = buildConversationSourceRef(snapshot, {
			conversationId: ref.conversationId,
			kind: ref.kind,
			...(ref.taskId ? { taskId: ref.taskId } : {}),
			...(ref.messageId ? { messageId: ref.messageId } : {}),
			...(ref.branch ? { branch: ref.branch } : {}),
		});
	} catch {
		return { valid: false, reason: 'source-missing' };
	}
	return current.sourceVersion === ref.sourceVersion ? { valid: true } : { valid: false, reason: 'source-changed' };
}