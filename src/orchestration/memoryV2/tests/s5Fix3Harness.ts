import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ConversationStore, Message, ModelRequest, ModelResponse } from '../../../types';
import type { MemoryV2Context, MemoryV2RecipientBinding } from '../types';
import type { MemoryV2Service } from '../service';
import { withBackgroundCommitObserver } from '../backgroundOps';
import { captureTaskGrant } from '../capture';
import { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, ordinaryMessages, TEST_OWNER } from './fixtures';
import { R, CHAT, ADDRESS, USER_PREFIX, BELIEF, response, payloadOf, waitFor, openDb, quotaCounts, fictionalEmbedder } from './s5Fix2Harness';
import { serializeMemoryMarkdown, type MemoryEntryContent } from '../../memory/markdown';
import { DEFAULT_MEMORY_ROOT, memoryEntryPath, workspaceScopeId } from '../../memory/paths';

/** S5-FIX3 共享夹具：沿用 S5-FIX2 的真实会话存储与产品落盘观察器，另补独立子进程、可控发送前复核与旧库材料构造。
 *  只使用虚构资料与本机模拟接收方；不触碰真实用户数据。 */

export { R, CHAT, ADDRESS, USER_PREFIX, BELIEF, response, payloadOf, waitFor, openDb, quotaCounts, fictionalEmbedder };
export { makeService, ownerContext, tempVault, conversationStore, startEntry, messagesEntry, ordinaryMessages, TEST_OWNER };

export const R2: MemoryV2RecipientBinding = { providerId: 'bg', model: 'bg-model-2', protocol: 'openai-completions', baseUrl: 'https://bg.example/v1', fingerprint: 'fp-bg' };

export interface Fix3Harness {
	vault: string;
	service: MemoryV2Service;
	ctx: MemoryV2Context;
	calls: ModelRequest[];
	dispatches: number;
	raw: ConversationStore;
	store: ConversationStore;
	state: {
		extract: MemoryV2RecipientBinding | undefined;
		consolidate: MemoryV2RecipientBinding | undefined;
		limits: { dailyLimit?: number; monthlyLimit?: number; maxInputBytes?: number; maxOutputTokens?: number };
	};
	authorize: { allowed: boolean; reason?: string; blockOrdinal?: number };
	/** 每次实际发送前由测试决定是否放行；用于在适配器取得请求之后、真正发送之前改变来源。 */
	gate?: (request: ModelRequest, h: Fix3Harness) => Promise<void> | void;
}

export async function harness3(t: TestContext, options: {
	send?: (request: ModelRequest, h: Fix3Harness) => Promise<ModelResponse>;
	limits?: { dailyLimit?: number; monthlyLimit?: number; maxInputBytes?: number; maxOutputTokens?: number };
	consolidate?: boolean;
	embedder?: import('../quickTypes').MemoryV2QuickEmbedder;
	idleDelayMs?: number;
	now?: () => number;
	leaseMs?: number;
	ownerContext?: string;
	verifyWorkspace?: (workspace: import('../../workspace').Workspace) => Promise<boolean> | boolean;
	authorizeSource?: (ref: { kind?: string; ordinal?: number; taskId?: string; conversationId?: string }, snapshot: unknown) => { allowed: boolean; reason?: string };
	/** 为真时发送通道不预先调用 beforeSend，由测试在真实变更之后自行触发发送前复核。 */
	deferBeforeSend?: boolean;
	vectorCachePath?: string;
} = {}): Promise<Fix3Harness> {
	const vault = await tempVault(t);
	const raw = conversationStore(vault);
	const calls: ModelRequest[] = [];
	const state: Fix3Harness['state'] = { extract: R, consolidate: R, limits: { ...(options.limits ?? {}) } };
	const authorize: Fix3Harness['authorize'] = { allowed: true };
	const h: Fix3Harness = { vault, service: undefined as never, ctx: undefined as never, calls, dispatches: 0, raw, store: undefined as never, state, authorize };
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
			...(options.vectorCachePath ? { vectorCachePath: options.vectorCachePath } : {}),
			send: async (request: ModelRequest) => {
				calls.push(request);
				const originalDispatch = request.onDispatch;
				request.onDispatch = async (...args: Parameters<NonNullable<typeof originalDispatch>>) => {
					h.dispatches++;
					return originalDispatch?.(...args);
				};
				if (!options.deferBeforeSend) await request.beforeSend?.(ADDRESS);
				if (h.gate) await h.gate(request, h);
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

/** 真实产品提交路径：捕获授权、随任务落盘，再经产品落盘观察器提交完成事件。 */
export async function commitTask3(h: Fix3Harness, options: {
	id?: string; taskId?: string; instruction?: string; status?: 'done' | 'file-changes-done';
	messages?: Message[]; extractRecipient?: MemoryV2RecipientBinding; extra?: Record<string, unknown>;
	finishedAt?: number; store?: ConversationStore;
} = {}) {
	const id = options.id ?? 'conv-fix3';
	const taskId = options.taskId ?? 'task-fix3';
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

/** 独立子进程：运行当前测试打包文件本身，按环境变量进入子进程分支，保证真正跨进程。 */
export function runChildProcess(bundleFile: string, mode: string, payload: Record<string, unknown>, timeoutMs = 60_000): { code: number; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [bundleFile], {
		env: { ...process.env, SCRIBE_FIX3_CHILD: mode, SCRIBE_FIX3_PAYLOAD: JSON.stringify(payload) },
		encoding: 'utf8', timeout: timeoutMs,
	});
	return { code: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function childPayload(): Record<string, unknown> {
	try { return JSON.parse(process.env.SCRIBE_FIX3_PAYLOAD ?? '{}') as Record<string, unknown>; } catch { return {}; }
}

/** 旧三类 Markdown 材料构造（虚构）。 */
export function oldEntry3(id: string, summary: string, scope: MemoryEntryContent['scope'], overrides: Partial<MemoryEntryContent> = {}): MemoryEntryContent {
	return {
		version: 1, status: 'active', title: id, summary, tags: [], conditions: [],
		experience: { success: '', steps: [] }, failures: [], result: '', verification: '', evidence: [], supersedes: [],
		notes: '', createdAt: 1, updatedAt: 1, category: 'decision', scope, id, ...overrides,
	};
}

export async function writeOldEntry(vault: string, entry: MemoryEntryContent, root = DEFAULT_MEMORY_ROOT): Promise<string> {
	const path = memoryEntryPath(root, entry.scope, entry.category, entry.id);
	const absolute = join(vault, path);
	await mkdir(join(absolute, '..'), { recursive: true });
	await writeFile(absolute, serializeMemoryMarkdown(entry), 'utf8');
	return absolute;
}

export async function writeOldTopic(vault: string, topic: string, body: string, identity = TEST_OWNER, summary?: string): Promise<string> {
	const dir = join(vault, '.scribe-ai', 'memory', identity);
	await mkdir(dir, { recursive: true });
	const absolute = join(dir, topic + '.txt');
	const header = JSON.stringify({ topic, summary: summary ?? '摘要 ' + topic, updatedAt: '2026-06-03T00:00:00.000Z' });
	await writeFile(absolute, header + '\n' + body, 'utf8');
	return absolute;
}

export async function writeOldJournal(vault: string, state: Record<string, unknown>, root = DEFAULT_MEMORY_ROOT): Promise<void> {
	const dir = join(vault, '.scribe-ai', 'long-term-memory');
	await mkdir(dir, { recursive: true });
	const { sha256 } = await import('../scope');
	const file = root === DEFAULT_MEMORY_ROOT ? 'state.json' : `state-${sha256(root).slice(0, 16)}.json`;
	await writeFile(join(dir, file), JSON.stringify({ version: 1, revision: 1, entries: {}, tombstones: {}, exclusions: {}, undo: [], ...state }), 'utf8');
}

export const PENDING_TRANSACTION = {
	pending: { id: 'op', at: 5, label: '未完成', kind: 'create', entryIds: [], files: [], locationsBefore: {}, tombstonesBefore: {}, exclusionsBefore: {}, locationsAfter: {}, tombstonesAfter: {}, exclusionsAfter: {} },
};

export function fictionalWorkspaceId(path = '/tmp/fictional-workspace'): string {
	return workspaceScopeId(path);
}

/** 读取后台待办的进度与结果原文字段，用于核对彻底清除后是否残留可恢复副本。 */
export async function jobTextFields(dbPath: string): Promise<{ progress: string[]; result: string[] }> {
	const handle = await openDb(dbPath);
	const rows = handle.prepare('SELECT progress_json, result_json FROM background_jobs').all() as { progress_json?: string; result_json?: string }[];
	handle.close();
	return {
		progress: rows.map(row => row.progress_json ?? '').filter(Boolean),
		result: rows.map(row => row.result_json ?? '').filter(Boolean),
	};
}

export type { MemoryV2Context, ModelRequest, ModelResponse, ConversationStore };