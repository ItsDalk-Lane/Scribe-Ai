import { createHash } from 'node:crypto';
import { MissingConversationError, type ConversationSnapshot, type Message } from '../../types';
import type { MemorySourceRef } from '../memory/types';
import { sha256, targetVersionOf } from './scope';
import { isRoundMemoryDisabled, userTurnDenied } from './grants';
import { entryForRequest } from './capture';
import { MemoryV2Error, type MemoryV2EntryKind, type MemoryV2ReceiptVerification, type MemoryV2RecipientBinding, type MemoryV2SourceLocator, type MemoryV2SourceQuery } from './types';

export interface SourceDescriptor {
	kind: 'conversation' | 'task' | 'message' | 'receipt';
	identityKey: string;
	blockKey: string;
	independenceKey: string;
	fingerprint: string;
	branchKey: string;
	conversationId: string;
	taskId?: string;
	messageId?: string;
	callId?: string;
	ordinal?: number;
	instructionFingerprint?: string;
	contentFingerprint?: string;
	verification?: MemoryV2ReceiptVerification;
	locator: MemoryV2SourceLocator;
	messageCount?: number;
}

interface SourceRun {
	request?: {
		instruction?: string;
		conversationKind?: string;
		intent?: string;
		automation?: unknown;
		goalRound?: unknown;
		approvedPlanTaskId?: string;
		conversationSource?: unknown;
		subagentNotice?: unknown;
		selection?: unknown;
		target?: unknown;
		subagentCallerTaskId?: string;
		memoryV2Disabled?: true;
		memoryGrant?: { allowed?: boolean };
		memoryV2Grant?: { id?: string; purposes?: { read?: { decision?: string }; 'auto-extract'?: { decision?: string } }; revokedAt?: number };
		workspace?: import('../workspace').Workspace;
	};
	state: { taskId: string; status?: string; messages: readonly Message[] };
}

export interface SourceSnapshot {
	id: string;
	forkedFrom?: string;
	forkRoot?: string;
	runs: readonly SourceRun[];
}

export interface AuthorizerDecision {
	allowed: boolean;
	permanent?: boolean;
	reason?: string;
}

/** 面向具体接收方与用途的来源原文转交判定；缺省时只做排除与删除核验。 */
export interface SourceAuthorizeContext {
	recipient?: MemoryV2RecipientBinding | import('./types').MemoryV2RecipientInput;
	purpose?: 'source-excerpt' | 'deep-evidence';
	recordId?: string;
}
export type SourceAuthorizer = (ref: MemorySourceRef, snapshot: SourceSnapshot, context?: SourceAuthorizeContext) => AuthorizerDecision | Promise<AuthorizerDecision>;

const memoryToolNames = new Set([
	'SearchMemory', 'WriteMemory', 'MemoryWrite', 'MemorySave', 'MemoryRemove', 'MemoryRead', 'MemorySearch',
	'SearchLocal', 'SearchChatHistory', 'HistorySearch',
]);

function isMemoryToolName(name: string | undefined): boolean {
	return Boolean(name && (memoryToolNames.has(name) || name.startsWith('Memory')));
}

function instructionOf(run: SourceRun): string {
	return typeof run.request?.instruction === 'string' ? run.request.instruction : '';
}

function isSyntheticUserMessage(message: Message): boolean {
	if (message.conversationSource || message.subagentActivity || message.local || message.progressUpdate || message.incomplete) return true;
	if (message.taskPrompt?.notice || message.taskPrompt?.assignment) return true;
	if (message.promptSections?.length) return true;
	if (!message.content.trim()) return true;
	return false;
}

function isDisallowedMessageSource(message: Message): boolean {
	if (isSyntheticUserMessage(message)) return true;
	if (message.role === 'tool') return true;
	if (message.subagentActivity || message.conversationSource || message.local || message.progressUpdate || message.incomplete) return true;
	if (message.promptSections?.length || message.taskPrompt?.notice || message.taskPrompt?.assignment) return true;
	return false;
}

function messageDigest(message: Message): string {
	return sha256(JSON.stringify([
		message.id ?? null, message.role ?? null, message.content ?? '',
		message.toolCallId ?? null, message.toolName ?? null,
		message.isError ?? null, message.shellStatus ?? null,
		message.skipped ?? null, message.truncated ?? null, message.incomplete ?? null,
		message.execution?.exitCode ?? null, message.execution?.truncated ?? null,
		message.toolCalls?.map(call => [call.id, call.name, sha256(JSON.stringify(call.input ?? null))]) ?? null,
	]));
}

function instructionFingerprintOf(instruction: string): string {
	return sha256('scribe-memory-v2-instruction\0' + instruction.trim());
}

function contentFingerprintOf(message: Message): string {
	return messageDigest(message);
}

function lineageRootOf(snapshot: SourceSnapshot): string {
	return snapshot.forkRoot ?? snapshot.forkedFrom ?? snapshot.id;
}

function taskBranchKey(snapshot: SourceSnapshot, taskId: string, instruction: string): string {
	return sha256('scribe-memory-v2-branch\0' + JSON.stringify([
		lineageRootOf(snapshot), taskId, instructionFingerprintOf(instruction),
	]));
}

function conversationBranchKey(snapshot: SourceSnapshot): string {
	return sha256('scribe-memory-v2-branch\0' + JSON.stringify([lineageRootOf(snapshot)]));
}

function conversationFingerprint(snapshot: SourceSnapshot, conversationId: string): string {
	const runs = snapshot.runs.map(run => [
		run.state.taskId,
		instructionFingerprintOf(instructionOf(run)),
		run.state.status ?? null,
		run.state.messages.map(messageDigest),
	]);
	return sha256('scribe-memory-v2-conversation-version\0' + JSON.stringify([conversationId, runs]));
}

function findTask(snapshot: SourceSnapshot, taskId: string | undefined): SourceRun {
	if (!taskId) throw new MemoryV2Error('unlocatable', '来源缺少任务标识。');
	const run = snapshot.runs.find(item => item.state.taskId === taskId);
	if (!run) throw new MemoryV2Error('unlocatable', '找不到已提交的任务记录。');
	return run;
}

function findMessage(snapshot: SourceSnapshot, query: MemoryV2SourceQuery): { run: SourceRun; message: Message; ordinal: number } {
	if (snapshot.runs.length === 0) throw new MemoryV2Error('unlocatable', '找不到已提交的会话记录。');
	if (query.messageId) {
		const candidates = query.taskId ? [findTask(snapshot, query.taskId)] : snapshot.runs;
		for (const run of candidates) {
			const index = run.state.messages.findIndex(message => message.id === query.messageId);
			if (index < 0) continue;
			const message = run.state.messages[index]!;
			if (isDisallowedMessageSource(message)) throw new MemoryV2Error('unlocatable', '合成资料或记忆工具回执不能作为独立原话来源。');
			return { run, message, ordinal: index };
		}
		throw new MemoryV2Error('unlocatable', '找不到已提交的消息记录。');
	}
	const run = findTask(snapshot, query.taskId);
	const messages = run.state.messages;
	if (query.ordinal !== undefined) {
		const message = messages[query.ordinal];
		if (!message) throw new MemoryV2Error('unlocatable', '找不到指定顺序的消息记录。');
		if (isDisallowedMessageSource(message)) throw new MemoryV2Error('unlocatable', '合成资料或记忆工具回执不能作为独立原话来源。');
		return { run, message, ordinal: query.ordinal };
	}
	const instruction = instructionOf(run).trim();
	const realUsers = messages.map((message, index) => ({ message, index }))
		.filter(({ message }) => message.role === 'user' && !isSyntheticUserMessage(message));
	if (!realUsers.length) throw new MemoryV2Error('unlocatable', '任务没有可定位的用户原话。');
	// 首条用户消息可能无编号：只认首条真实用户消息；首条不匹配时不能拿后续消息冒充。
	const first = realUsers[0]!;
	if (instruction && first.message.content.trim() !== instruction) {
		throw new MemoryV2Error('unlocatable', '首条用户消息与任务指令不一致，无法可靠定位原话。');
	}
	if (!instruction && !first.message.content.trim()) throw new MemoryV2Error('unlocatable', '找不到可定位的首条用户指令。');
	return { run, message: first.message, ordinal: first.index };
}

interface ReceiptCall { id: string; name: string; input?: unknown }

function receiptVerification(run: SourceRun, callId: string): { verification: MemoryV2ReceiptVerification; call?: ReceiptCall; result?: Message } {
	let call: ReceiptCall | undefined;
	for (const message of run.state.messages) {
		const found = message.toolCalls?.find(item => item.id === callId);
		if (found) { call = found; break; }
	}
	if (!call) return { verification: 'missing' };
	if (isMemoryToolName(call.name)) return { verification: 'excluded', call };
	const result = [...run.state.messages].reverse().find(message => message.role === 'tool' && message.toolCallId === callId
		&& (!message.toolName || message.toolName === call.name));
	if (!result) return { verification: 'missing', call };
	if (result.skipped) return { verification: 'excluded', call, result };
	if (result.truncated || result.incomplete || result.execution?.truncated) return { verification: 'truncated', call, result };
	const exit = result.execution?.exitCode;
	if (result.isError === true || (result.shellStatus && result.shellStatus !== 'success') || (typeof exit === 'number' && exit !== 0)) {
		return { verification: 'failed', call, result };
	}
	// 仅有非空输出不足以证明成功：命令类工具必须有状态或退出码，其他工具必须有明确的成功标记。
	const shellLike = call.name === 'Bash' || call.name === 'PowerShell' || result.shellStatus !== undefined || result.execution !== undefined;
	const explicitSuccess = result.shellStatus === 'success' || exit === 0 || (result.isError === false && !shellLike);
	if (!explicitSuccess) return { verification: 'unverified', call, result };
	if (!result.content.trim()) return { verification: 'unverified', call, result };
	if (run.state.status !== 'done' && run.state.status !== 'file-changes-done') {
		return { verification: 'unverified', call, result };
	}
	return { verification: 'verified', call, result };
}

function queryForRecord(record: {
	kind: 'conversation' | 'task' | 'message' | 'receipt';
	conversationId?: string;
	taskId?: string;
	messageId?: string;
	callId?: string;
	branchKey?: string;
	locatorJson: MemoryV2SourceLocator;
}): MemoryV2SourceQuery | undefined {
	if (!record.conversationId) return undefined;
	if (record.kind === 'receipt') return { kind: 'receipt', conversationId: record.conversationId, taskId: record.taskId, callId: record.callId };
	if (record.kind === 'message') {
		return {
			kind: 'message', conversationId: record.conversationId,
			...(record.taskId ? { taskId: record.taskId } : {}),
			...(record.messageId ? { messageId: record.messageId } : {}),
			...(record.locatorJson.ordinal !== undefined ? { ordinal: record.locatorJson.ordinal } : {}),
		};
	}
	if (record.kind === 'task') return { kind: 'task', conversationId: record.conversationId, taskId: record.taskId };
	return { kind: 'conversation', conversationId: record.conversationId };
}

/** 找出某条来源对应的真实任务运行；用于事件授权与工作区归属核验。 */
export function runsForSourceQuery(snapshot: SourceSnapshot, query: MemoryV2SourceQuery): SourceRun[] {
	if (query.kind === 'conversation') return [...snapshot.runs];
	if (query.kind === 'task' || query.kind === 'receipt') return [findTask(snapshot, query.taskId)];
	return [findMessage(snapshot, query).run];
}

/** 任务是否明确拒绝记忆（区别于旧记录完全缺授权）。 */
export function runExplicitlyDeniesMemory(run: SourceRun): boolean {
	const request = run.request;
	if (!request) return false;
	if (request.memoryV2Disabled || request.memoryGrant?.allowed === false || userTurnDenied(run.state?.messages)) return true;
	const v2 = request.memoryV2Grant;
	if (v2) {
		const readDecision = v2.purposes?.read?.decision;
		if (readDecision !== 'allowed' || v2.revokedAt!==undefined) return true;
	}
	return isRoundMemoryDisabled(instructionOf(run));
}

export function runGrantId(run: SourceRun): string | undefined {
	const id = run.request?.memoryV2Grant?.id;
	return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}

export interface SourceGrantBinding {
	id: string;
	conversationId?: string;
	taskId?: string;
	entry: MemoryV2EntryKind;
	targetVersion: string;
}

/** 从已提交任务的请求快照提取用于核对数据库授权的完整事件绑定，不信任快照里声明的用途决定。 */
export function sourceGrantBinding(run: SourceRun, conversationId: string): SourceGrantBinding | undefined {
	const id = runGrantId(run);
	if (!id) return undefined;
	const raw = { ...(run.request ?? {}), instruction: instructionOf(run) };
	const entry = entryForRequest(raw as unknown as Parameters<typeof entryForRequest>[0]);
	const targetVersion = targetVersionOf(raw);
	return {
		id, conversationId, ...(run.state.taskId ? { taskId: run.state.taskId } : {}),
		entry, targetVersion,
	};
}

/** 从任务事件本身取得发生时的真实工作区；缺失或存在多个不同工作区时不补填当前目录。 */
export function sourceEventWorkspace(snapshot: SourceSnapshot, query: MemoryV2SourceQuery): import('../workspace').Workspace | undefined {
	const runs = query.kind === 'conversation'
		? [...snapshot.runs]
		: query.kind === 'task' || query.kind === 'receipt'
			? [findTask(snapshot, query.taskId)]
			: [findMessage(snapshot, query).run];
	const workspaces = new Map<string, import('../workspace').Workspace>();
	for (const run of runs) {
		const workspace = run.request?.workspace;
		// 任一相关事件缺少工作区或归属不一致时，不按当前目录补填。
		if (!workspace) return undefined;
		workspaces.set(sha256(JSON.stringify([workspace.mode, workspace.path, workspace.version ?? '', workspace.device ?? ''])), workspace);
	}
	if (workspaces.size !== 1) return undefined;
	return [...workspaces.values()][0];
}

function branchFromLineage(declared: string | undefined, actual: string): string {
	if (declared !== undefined && declared !== actual) {
		throw new MemoryV2Error('source-invalid', '分支标识与已提交会话真实谱系不一致。', { reason: 'source-branch-mismatch' });
	}
	return actual;
}

/** 从已提交会话快照构造只含定位、版本指纹与身份键的来源描述，不保存正文。 */
export function describeSource(snapshot: SourceSnapshot, query: MemoryV2SourceQuery): SourceDescriptor {
	const conversationId = query.conversationId;
	if (!conversationId) throw new MemoryV2Error('unlocatable', '来源缺少会话标识。');
	if (query.kind === 'conversation') {
		if (!snapshot.runs.length) throw new MemoryV2Error('unlocatable', '找不到已提交的会话记录。');
		// 身份与屏蔽键只能来自真实谱系，调用方分支声明只用于比对。
		const branchKey = branchFromLineage(query.branch, conversationBranchKey(snapshot));
		const fingerprint = conversationFingerprint(snapshot, conversationId);
		return {
			kind: 'conversation', conversationId, branchKey,
			identityKey: sha256('scribe-memory-v2-source\0' + JSON.stringify(['conversation', branchKey])),
			blockKey: sha256('scribe-memory-v2-block\0' + JSON.stringify(['conversation', branchKey])),
			independenceKey: branchKey,
			fingerprint, locator: { conversationId },
		};
	}
	if (query.kind === 'task') {
		const run = findTask(snapshot, query.taskId);
		const instruction = instructionOf(run);
		const branchKey = branchFromLineage(query.branch, taskBranchKey(snapshot, run.state.taskId, instruction));
		const instructionFingerprint = instructionFingerprintOf(instruction);
		const fingerprint = sha256('scribe-memory-v2-task-version\0' + JSON.stringify([
			run.state.taskId, instructionFingerprint, run.state.status ?? null, run.state.messages.map(messageDigest),
		]));
		return {
			kind: 'task', conversationId, taskId: run.state.taskId, branchKey,
			instructionFingerprint,
			identityKey: sha256('scribe-memory-v2-source\0' + JSON.stringify(['task', branchKey, run.state.taskId])),
			blockKey: sha256('scribe-memory-v2-block\0' + JSON.stringify(['task', branchKey, run.state.taskId])),
			independenceKey: branchKey,
			fingerprint, locator: { conversationId, taskId: run.state.taskId, instructionFingerprint },
		};
	}
	if (query.kind === 'message') {
		const found = findMessage(snapshot, query);
		const instruction = instructionOf(found.run);
		const branchKey = branchFromLineage(query.branch, taskBranchKey(snapshot, found.run.state.taskId, instruction));
		const instructionFingerprint = instructionFingerprintOf(instruction);
		const contentFingerprint = contentFingerprintOf(found.message);
		const messageId = found.message.id;
		const fingerprint = sha256('scribe-memory-v2-message-version\0' + JSON.stringify([
			found.run.state.taskId, messageId ?? null, found.ordinal, instructionFingerprint,
			messageDigest(found.message), found.run.state.status ?? null,
		]));
		const locator: MemoryV2SourceLocator = {
			conversationId, taskId: found.run.state.taskId, ordinal: found.ordinal,
			instructionFingerprint, contentFingerprint,
			...(messageId ? { messageId } : {}),
		};
		const blockParts = messageId
			? ['message', branchKey, found.run.state.taskId, messageId]
			: ['message-ordinal', branchKey, found.run.state.taskId, found.ordinal];
		return {
			kind: 'message', conversationId, taskId: found.run.state.taskId,
			...(messageId ? { messageId } : {}), ordinal: found.ordinal,
			instructionFingerprint, contentFingerprint, branchKey,
			identityKey: sha256('scribe-memory-v2-source\0' + JSON.stringify(['message', branchKey, found.run.state.taskId, messageId ?? found.ordinal])),
			blockKey: sha256('scribe-memory-v2-block\0' + JSON.stringify(blockParts)),
			independenceKey: branchKey,
			fingerprint, locator,
		};
	}
	// receipt
	const run = findTask(snapshot, query.taskId);
	if (!query.callId) throw new MemoryV2Error('unlocatable', '回执来源缺少调用编号。');
	const instruction = instructionOf(run);
	const branchKey = branchFromLineage(query.branch, taskBranchKey(snapshot, run.state.taskId, instruction));
	const instructionFingerprint = instructionFingerprintOf(instruction);
	const { verification, call, result } = receiptVerification(run, query.callId);
	const contentFingerprint = sha256(JSON.stringify([
		call ? [call.id, call.name, sha256(JSON.stringify(call.input ?? null))] : null,
		result ? messageDigest(result) : null,
	]));
	const fingerprint = sha256('scribe-memory-v2-receipt-version\0' + JSON.stringify([
		run.state.taskId, query.callId, instructionFingerprint, contentFingerprint, run.state.status ?? null,
	]));
	return {
		kind: 'receipt', conversationId, taskId: run.state.taskId, callId: query.callId,
		instructionFingerprint, contentFingerprint, branchKey, verification,
		identityKey: sha256('scribe-memory-v2-source\0' + JSON.stringify(['receipt', branchKey, run.state.taskId, query.callId])),
		blockKey: sha256('scribe-memory-v2-block\0' + JSON.stringify(['receipt', branchKey, run.state.taskId, query.callId])),
		independenceKey: branchKey,
		fingerprint, locator: { conversationId, taskId: run.state.taskId, callId: query.callId, instructionFingerprint, contentFingerprint },
	};
}

/** 从来源记录还原查询条件，用于再次核对同一版本。 */
export function queryFromLocator(kind: MemoryV2SourceQuery['kind'], locator: MemoryV2SourceLocator): MemoryV2SourceQuery {
	return {
		kind, conversationId: locator.conversationId,
		...(locator.taskId ? { taskId: locator.taskId } : {}),
		...(locator.messageId ? { messageId: locator.messageId } : {}),
		...(locator.callId ? { callId: locator.callId } : {}),
		...(locator.ordinal !== undefined ? { ordinal: locator.ordinal } : {}),
	};
}

export function isMissingConversation(error: unknown): boolean {
	return error instanceof MissingConversationError || (error instanceof Error && error.name === 'MissingConversationError');
}

/** 把 V2 来源映射为旧原话计账使用的引用形状，兼容既有会话谱系与排除账本判定。 */
export function legacySourceRef(source: {
	kind: 'conversation' | 'task' | 'message' | 'receipt';
	conversationId: string;
	taskId?: string;
	messageId?: string;
	callId?: string;
	branchKey?: string;
	fingerprint: string;
	verification?: MemoryV2ReceiptVerification;
	locator?: MemoryV2SourceLocator;
}): MemorySourceRef {
	const kind = source.kind === 'receipt' ? 'message' : source.kind;
	return {
		kind,
		conversationId: source.conversationId,
		sourceVersion: source.fingerprint,
		...(source.taskId ? { taskId: source.taskId } : {}),
		...(source.messageId ? { messageId: source.messageId } : {}),
		...(source.callId ? { callId: source.callId } : {}),
		...(source.locator?.ordinal !== undefined ? { ordinal: source.locator.ordinal } : {}),
		...(source.locator?.contentFingerprint ? { contentFingerprint: source.locator.contentFingerprint } : {}),
		...(source.branchKey ? { branch: source.branchKey } : {}),
	};
}

export interface SourceVerifyOutcome {
	status: 'active' | 'changed' | 'deleted' | 'excluded' | 'unreadable';
	verification?: MemoryV2ReceiptVerification;
	reason?: string;
	eventWorkspace?: import('../workspace').Workspace;
	grantIds?: string[];
	grantBindings?: SourceGrantBinding[];
	explicitDeny?: boolean;
}

/** 核对已提交来源：区分删除、排除、版本变化、可恢复读取失败与工具回执可信度。 */
export async function verifyCommittedSource(
	store: { load(id: string): Promise<ConversationSnapshot> },
	record: {
		kind: 'conversation' | 'task' | 'message' | 'receipt';
		conversationId?: string;
		taskId?: string;
		messageId?: string;
		callId?: string;
		branchKey?: string;
		fingerprint: string;
		identityKey: string;
		verification?: MemoryV2ReceiptVerification;
		locatorJson: MemoryV2SourceLocator;
	},
	authorize?: SourceAuthorizer,
	authorizeContext?: SourceAuthorizeContext,
): Promise<SourceVerifyOutcome> {
	if (!record.conversationId) return { status: 'changed', reason: 'missing-locator' };
	let snapshot: SourceSnapshot;
	try {
		snapshot = await store.load(record.conversationId);
	} catch (error) {
		if (isMissingConversation(error)) return { status: 'deleted', reason: 'conversation-deleted' };
		return { status: 'unreadable', reason: 'read-failed' };
	}
	// 真实加载器对已删除会话返回空快照（没有运行记录也没有目标）；来源原本不可能来自空会话，按删除处理。
	if (!snapshot.runs.length && !(snapshot as unknown as { hasGoal?: boolean }).hasGoal) {
		return { status: 'deleted', reason: 'conversation-missing' };
	}
	const query = queryForRecord(record);
	let runs: SourceRun[] = [];
	if (query) {
		try { runs = runsForSourceQuery(snapshot, query); } catch { runs = []; }
	}
	// 事件当时明确拒绝记忆的任务不能被旧原话接口的允许结果覆盖。
	if (runs.some(runExplicitlyDeniesMemory)) {
		return { status: 'excluded', reason: 'task-denied-memory', explicitDeny: true };
	}
	const grantIds = [...new Set(runs.map(runGrantId).filter((id): id is string => Boolean(id)))];
	const grantBindings = runs.map(run => sourceGrantBinding(run, record.conversationId!)).filter((item): item is SourceGrantBinding => Boolean(item));
	// 复核先按已提交快照重算真实谱系，不能沿用来源行里保存的分支声明。
	let current: SourceDescriptor | undefined;
	if (query) {
		try { current = describeSource(snapshot, query); } catch { current = undefined; }
	}
	// 先复核原话排除/删除账本。
	if (authorize) {
		try {
			const decision = await authorize(legacySourceRef({
				kind: record.kind, conversationId: record.conversationId,
				...(record.taskId ? { taskId: record.taskId } : {}),
				...(record.messageId ? { messageId: record.messageId } : {}),
				...(record.callId ? { callId: record.callId } : {}),
				...(current?.branchKey ? { branchKey: current.branchKey } : {}),
				fingerprint: record.fingerprint,
				locator: record.locatorJson,
				...(record.verification ? { verification: record.verification } : {}),
			}), snapshot, authorizeContext);
			if (!decision.allowed) {
				return { status: decision.permanent ? 'deleted' : 'excluded', reason: decision.reason ?? 'source-excluded' };
			}
		} catch {
			return { status: 'unreadable', reason: 'authorization-unavailable' };
		}
	}
	if (!query) return { status: 'changed', reason: 'missing-locator' };
	if (!current) return { status: 'changed', reason: 'source-missing' };
	if (record.branchKey !== undefined && current.branchKey !== record.branchKey) {
		return { status: 'changed', reason: 'source-branch-changed' };
	}
	if (current.identityKey !== record.identityKey || current.fingerprint !== record.fingerprint) {
		return { status: 'changed', reason: 'source-identity-changed' };
	}
	if (record.kind === 'receipt' && current.verification !== record.verification) {
		if (current.verification !== 'verified') return {
			status: current.verification === 'excluded' ? 'excluded' : 'active',
			verification: current.verification, reason: `receipt-${current.verification}`,
		};
	}
	if (record.kind === 'receipt' && current.verification === 'excluded') {
		return { status: 'excluded', verification: 'excluded', reason: 'receipt-excluded' };
	}
	let eventWorkspace: import('../workspace').Workspace | undefined;
	try { eventWorkspace = sourceEventWorkspace(snapshot, query); } catch { eventWorkspace = undefined; }
	if (current.fingerprint !== record.fingerprint) return { status: 'changed', reason: 'source-version-changed', ...(current.verification ? { verification: current.verification } : {}) };
	return { status: 'active', ...(current.verification ? { verification: current.verification } : {}),
		...(eventWorkspace ? { eventWorkspace } : {}), ...(grantIds.length ? { grantIds } : {}),
		...(grantBindings.length ? { grantBindings } : {}) };
}

export function manualSourceFields(recordId: string, version: number, content: string, now: number, actor: string) {
	const fingerprint = sha256('scribe-memory-v2-manual\0' + JSON.stringify([recordId, version, content, actor]));
	return {
		id: 'src_manual_' + createHash('sha256').update(JSON.stringify([recordId, version])).digest('hex').slice(0, 16),
		kind: 'manual' as const,
		identityKey: sha256('scribe-memory-v2-source\0' + JSON.stringify(['manual', recordId, version])),
		blockKey: sha256('scribe-memory-v2-block\0' + JSON.stringify(['manual', recordId])),
		independenceKey: 'manual:' + recordId,
		fingerprint,
		manualVersion: version,
		manualAt: now,
		contentFingerprint: sha256(content),
		createdAt: now,
		verifiedAt: now,
		locator: { conversationId: '' } as MemoryV2SourceLocator,
	};
}