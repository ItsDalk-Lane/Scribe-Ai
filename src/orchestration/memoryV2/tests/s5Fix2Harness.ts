import { setTimeout } from 'node:timers';
import type { TestContext } from 'node:test';
import type { ConversationStore, Message, ModelRequest, ModelResponse } from '../../../types';
import type { MemoryV2Context, MemoryV2RecipientBinding } from '../types';
import type { MemoryV2Service } from '../service';
import type { MemoryV2QuickEmbedder } from '../quickTypes';
import { withBackgroundCommitObserver } from '../backgroundOps';
import { captureTaskGrant } from '../capture';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, ordinaryMessages, TEST_OWNER } from './fixtures';

/** S5-FIX2 共享夹具：真实会话存储、真实提交授权捕获与产品落盘观察器；只使用虚构资料与本机模拟接收方。 */

export const R: MemoryV2RecipientBinding = { providerId: 'bg', model: 'bg-model', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };
export const R2: MemoryV2RecipientBinding = { providerId: 'bg', model: 'bg-model-2', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };
export const CHAT: MemoryV2RecipientBinding = { providerId: 'chat', model: 'chat-model', protocol: 'openai-completions', baseUrl: 'https://chat.example/v1', fingerprint: 'fp-chat' };
export const ADDRESS = 'https://bg.example/v1/chat/completions';
export const USER_PREFIX = '本次输入（只读 JSON）\n';

export const BELIEF = {
	cid: 'C1', kind: 'belief', subject: '周报', topic: '周报', summary: '周报先列风险，再列进展。',
	when: '周报', refs: ['U1'], quote: '以后周报先列风险，再列进展。', steps: [], result: '', limit: '',
};

export function response(content: string, stopReason: ModelResponse['stopReason'] = 'end'): ModelResponse {
	return { content, toolCalls: [], stopReason, raw: {} as never };
}

export function payloadOf(request: ModelRequest): Record<string, unknown> {
	return JSON.parse(request.messages[0]!.content.slice(USER_PREFIX.length)) as Record<string, unknown>;
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 6000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return true;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	return await check();
}

/** 虚构本机嵌入器：确定性向量，只验证接线与生命周期，不代表真实 BGE 推理。 */
export function fictionalEmbedder(identity = 'fictional-bge-v1', dimensions = 8): MemoryV2QuickEmbedder & { calls: string[][] } {
	const calls: string[][] = [];
	return {
		calls,
		identity: () => identity,
		dimensions: () => dimensions,
		isolated: true,
		available: () => true,
		embed: async (texts, _query, signal) => {
			calls.push([...texts]);
			if (signal.aborted) throw new Error('aborted');
			return texts.map(text => {
				const vector = new Float32Array(dimensions);
				for (let index = 0; index < dimensions; index++) vector[index] = ((text.charCodeAt(index % Math.max(1, text.length)) || 0) % 97) / 97;
				return vector;
			});
		},
	};
}

export interface Fix2Harness {
	vault: string;
	service: MemoryV2Service;
	ctx: MemoryV2Context;
	calls: ModelRequest[];
	dispatches: number;
	raw: ConversationStore;
	store: ConversationStore;
	state: { extract: MemoryV2RecipientBinding | undefined; consolidate: MemoryV2RecipientBinding | undefined; limits: { dailyLimit?: number; monthlyLimit?: number; maxInputBytes?: number; maxOutputTokens?: number } };
	authorize: { allowed: boolean; reason?: string; blockOrdinal?: number };
}

export async function harness(t: TestContext, options: {
	send?: (request: ModelRequest, h: Fix2Harness) => Promise<ModelResponse>;
	limits?: { dailyLimit?: number; monthlyLimit?: number; maxInputBytes?: number; maxOutputTokens?: number };
	consolidate?: boolean;
	embedder?: MemoryV2QuickEmbedder;
	idleDelayMs?: number;
	now?: () => number;
	leaseMs?: number;
	ownerContext?: string;
	verifyWorkspace?: (workspace: import('../../workspace').Workspace) => Promise<boolean> | boolean;
	authorizeSource?: (ref: { kind?: string; ordinal?: number; taskId?: string; conversationId?: string }, snapshot: unknown) => { allowed: boolean; reason?: string };
} = {}): Promise<Fix2Harness> {
	const vault = await tempVault(t);
	const raw = conversationStore(vault);
	const calls: ModelRequest[] = [];
	const state: Fix2Harness['state'] = { extract: R, consolidate: R, limits: { ...(options.limits ?? {}) } };
	const authorize: Fix2Harness['authorize'] = { allowed: true };
	const h: Fix2Harness = {
		vault, service: undefined as never, ctx: undefined as never, calls, dispatches: 0, raw, store: undefined as never, state, authorize,
	};
	const service = makeService(t, vault, {
		conversations: raw,
		ownerContext: options.ownerContext ?? TEST_OWNER,
		authorizeSource: (ref: { kind?: string; ordinal?: number }, snapshot: unknown) => {
			if (options.authorizeSource) return options.authorizeSource(ref, snapshot);
			if (authorize.blockOrdinal !== undefined && (ref as { ordinal?: number }).ordinal === authorize.blockOrdinal && ref.kind === 'message') {
				return { allowed: false, reason: 'message-excluded' };
			}
			return { allowed: authorize.allowed, ...(authorize.reason ? { reason: authorize.reason } : {}) };
		},
		...(options.now ? { now: options.now } : {}),
		...(options.verifyWorkspace ? { verifyWorkspace: options.verifyWorkspace } : {}),
		background: {
			resolveExtractReceiver: () => state.extract,
			resolveConsolidateReceiver: () => state.consolidate,
			resolveLimits: () => state.limits,
			idleDelayMs: options.idleDelayMs ?? 60_000,
			...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
			send: async (request: ModelRequest) => {
				calls.push(request);
				// 统一计数实际派发通知：无论默认还是自定义处理器，每次 onDispatch 都计一次真实尝试。
				const originalDispatch = request.onDispatch;
				request.onDispatch = async (...args: Parameters<NonNullable<typeof originalDispatch>>) => {
					h.dispatches++;
					return originalDispatch?.(...args);
				};
				await request.beforeSend?.(ADDRESS);
				if (options.send) return await options.send(request, h);
				await request.onDispatch?.(ADDRESS, 0);
				return response(JSON.stringify({ candidates: [] }));
			},
		},
		...(options.embedder ? { quick: { embedder: options.embedder } } : {}),
	});
	h.service = service;
	await service.updateLibrarySettings(ownerContext(), {
		masterEnabled: true, extractEnabled: true, extractAuthorized: true,
		...(options.consolidate ? { consolidateEnabled: true, consolidateAuthorized: true } : {}),
	});
	h.ctx = { actor: options.ownerContext ?? TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault } };
	h.store = withBackgroundCommitObserver(raw, {
		notifyCommitted: (id: string, entries: readonly unknown[]) => service.backgroundNotifyCommitted(id, entries),
		notifyConversationDeleted: (id: string) => service.backgroundNotifyConversationDeleted(id),
		flush: () => service.backgroundFlush(),
		persistIntent: (id: string, entries: readonly unknown[]) => service.backgroundPersistIntent(id, entries),
	});
	return h;
}

/** 真实产品提交路径：捕获授权并随任务落盘，再经产品落盘观察器提交完成事件。 */
export async function commitTask(h: Fix2Harness, options: {
	id?: string; taskId?: string; instruction?: string; status?: 'done' | 'file-changes-done';
	messages?: Message[]; extractRecipient?: MemoryV2RecipientBinding; extra?: Record<string, unknown>;
	finishedAt?: number; createdAt?: number; store?: ConversationStore;
} = {}) {
	const id = options.id ?? 'conv-fix2';
	const taskId = options.taskId ?? 'task-fix2';
	const instruction = options.instruction ?? '以后周报先列风险，再列进展。';
	const request = { conversationId: id, instruction, refs: [], workspace: { mode: 'vault' as const, path: h.vault }, ...(options.extra ?? {}) };
	const grant = await captureTaskGrant(h.service, {
		ownerContext: TEST_OWNER, request, capturedBy: 'submit',
		recipient: CHAT, workspace: { mode: 'vault', path: h.vault }, taskId,
		...(options.extractRecipient ? { extractRecipient: options.extractRecipient } : {}),
	});
	const store = options.store ?? h.store;
	await store.append(id, [
		startEntry(id, taskId, instruction, { ...request, memoryV2Grant: grant }),
		messagesEntry(taskId, options.messages ?? ordinaryMessages(instruction)),
		{ type: 'finish', taskId, status: options.status ?? 'done', turn: 1, finishedAt: options.finishedAt ?? Date.parse('2026-06-03T10:00:00Z') },
	]);
	return { id, taskId, instruction, grant };
}

/** 旧记录（无 V2 授权快照）直接落盘，只走历史提炼单次明示授权路径。 */
export async function seedOldTask(h: Fix2Harness, id: string, taskId: string, instruction: string, options: {
	messages?: Message[]; finishedAt?: number; extra?: Record<string, unknown>;
} = {}) {
	await h.raw.append(id, [
		startEntry(id, taskId, instruction, { workspace: { mode: 'vault', path: h.vault }, ...(options.extra ?? {}) } as never),
		messagesEntry(taskId, options.messages ?? ordinaryMessages(instruction)),
		{ type: 'finish', taskId, status: 'done', turn: 1, finishedAt: options.finishedAt ?? Date.parse('2026-06-03T10:00:00Z') },
	]);
}

export async function openDb(dbPath: string, readOnly = true): Promise<import('../../knowledge/sqlite').SqliteDatabase> {
	const sqlite = await import('../../knowledge/sqlite');
	const Sqlite = await sqlite.loadNodeSqlite();
	return readOnly ? new Sqlite!.DatabaseSync(dbPath, { readOnly: true }) : new Sqlite!.DatabaseSync(dbPath);
}

export async function quotaCounts(dbPath: string): Promise<{ day: number; month: number }> {
	const handle = await openDb(dbPath);
	const rows = handle.prepare("SELECT key, value FROM meta WHERE key LIKE 'bg_calls:%'").all() as { key: string; value: string }[];
	handle.close();
	const today = new Date();
	const pad = (value: number) => (value < 10 ? '0' + value : String(value));
	const dayKey = `bg_calls:day:${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
	const monthKey = `bg_calls:month:${today.getFullYear()}-${pad(today.getMonth() + 1)}`;
	return {
		day: Number(rows.find(row => row.key === dayKey)?.value ?? 0),
		month: Number(rows.find(row => row.key === monthKey)?.value ?? 0),
	};
}