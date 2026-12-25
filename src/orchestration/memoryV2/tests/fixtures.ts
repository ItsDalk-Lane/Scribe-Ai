import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ConversationEntry, ConversationStore, Message, TaskRequest } from '../../../types';
import { createConversationStore } from '../../storage/conversationStore';
import { createMemoryV2Service, type MemoryV2Service, type MemoryV2ServiceOptions } from '../service';
import type { MemoryV2Context } from '../types';
import type { Workspace } from '../../workspace';

export const TEST_OWNER = 'owner-fixture';
export const TEST_DEVICE = 'device-fixture';

export function workspaceObject(path: string, device = TEST_DEVICE): Workspace {
	return { mode: 'directory', path, device, version: '11111111-1111-4111-8111-111111111111' };
}

export async function tempVault(t: TestContext, prefix = 'scribe-memv2-vault-'): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => undefined));
	return root;
}

export async function tempDirectory(t: TestContext, prefix = 'scribe-memv2-dir-'): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => undefined));
	await mkdir(join(root, 'workspace'), { recursive: true });
	return join(root, 'workspace');
}

export async function symlinkAlias(t: TestContext, target: string): Promise<string> {
	const parent = await realpath(await mkdtemp(join(tmpdir(), 'scribe-memv2-alias-')));
	t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => undefined));
	const alias = join(parent, 'alias');
	await symlink(target, alias);
	return alias;
}

export function makeService(t: TestContext, vaultRoot: string, overrides: Partial<MemoryV2ServiceOptions> = {}): MemoryV2Service {
	const service = createMemoryV2Service({
		vaultRoot,
		ownerContext: TEST_OWNER,
		deviceBinding: TEST_DEVICE,
		...overrides,
	});
	t.after(() => service.dispose().catch(() => undefined));
	return service;
}

export function ownerContext(extra: Partial<MemoryV2Context> = {}): MemoryV2Context {
	return { actor: TEST_OWNER, ...extra };
}

export function conversationStore(root: string): ConversationStore {
	return createConversationStore(join(root, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
}

export function startEntry(conversationId: string, taskId: string, instruction: string, extra: Partial<TaskRequest> = {}): ConversationEntry {
	return {
		type: 'start',
		task: {
			id: taskId, status: 'pending', createdAt: 1, updatedAt: 1,
			request: { conversationId, instruction, refs: [], ...extra },
		},
		model: { providerId: 'p', model: 'm' },
	};
}

export function messagesEntry(taskId: string, messages: Message[]): ConversationEntry {
	return { type: 'messages', taskId, messages };
}

export function finishEntry(taskId: string, status: 'done' | 'file-changes-done' | 'failed' | 'cancelled' | 'interrupted' = 'done'): ConversationEntry {
	return { type: 'finish', taskId, status, turn: 1, finishedAt: 20 };
}

/** 无消息编号的首条用户原话 + 成功的命令回执。 */
export function ordinaryMessages(instruction: string, overrides: { receipt?: Partial<Message>; withReceipt?: boolean } = {}): Message[] {
	const messages: Message[] = [
		{ role: 'user', content: instruction },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
	];
	if (overrides.withReceipt !== false) {
		messages.push({
			role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false,
			shellStatus: 'success', ...overrides.receipt,
		});
	}
	messages.push({ role: 'assistant', content: '已完成。' });
	return messages;
}

export async function seedConversation(
	root: string,
	options: { id?: string; taskId?: string; instruction?: string; messages?: Message[]; extra?: Partial<TaskRequest>; status?: 'done' | 'failed' } = {},
) {
	const id = options.id ?? 'conv-1';
	const taskId = options.taskId ?? 'task-1';
	const instruction = options.instruction ?? '记住：发布前先跑测试。';
	const store = conversationStore(root);
	await store.append(id, [
		startEntry(id, taskId, instruction, { workspace: { mode: 'vault', path: root }, ...options.extra }),
		messagesEntry(taskId, options.messages ?? ordinaryMessages(instruction)),
		finishEntry(taskId, options.status ?? 'done'),
	]);
	return { store, id, taskId, instruction };
}

/** 用真实存储生成共享正文、流式增量并归档压缩后的会话。 */
export async function compressedConversation(root: string) {
	const sha = '共享系统正文🧩 保留 "引号" 与路径\\ 和空格。'.repeat(160);
	const id = 'conv-compressed';
	const taskId = 'task-old';
	const instruction = '整理发布步骤';
	const store = conversationStore(root);
	const payload = { system: sha, messages: [{ role: 'user', content: `<user-request>\n${instruction}\n</user-request>` }] };
	await store.append(id, [
		startEntry(id, taskId, instruction, { workspace: { mode: 'vault', path: root } }),
		messagesEntry(taskId, ordinaryMessages(instruction)),
		{
			type: 'request', taskId,
			snapshot: {
				taskId, requestId: 'assistant:old:1', attempt: 0, send: 0, providerId: 'p', model: 'm', at: 2,
				api: 'test', baseUrl: 'https://example.invalid', address: 'https://example.invalid/api', method: 'POST',
				headers: {}, source: 'wire', body: payload, bodyBytes: Buffer.byteLength(JSON.stringify(payload)),
			},
		},
		{
			type: 'audit', taskId,
			audit: { kind: 'prompt-sources', requestId: 'assistant:old:1', at: 2, sections: [{ tag: 'system-reminder', text: sha }] },
		},
		{
			type: 'stream', taskId,
			batch: { requestId: 'assistant:old:1', attempt: 0, send: 0, at: 10, deltas: [{ kind: 'text', contentIndex: 0, dt: 1, text: '已完成' }], end: { at: 12, outcome: 'ok' } },
		},
		finishEntry(taskId),
	]);
	await store.archiveInactive(1, Date.now() + 3 * 86_400_000);
	const reopened = conversationStore(root);
	const snapshot = await reopened.load(id);
	return { store: reopened, id, taskId, instruction, snapshot };
}

/** 直接写入两段明文记录，模拟分段历史（不含共享引用，避免跨段字节偏移）。 */
export async function createSegmentedConversation(root: string, options: { id?: string; taskId?: string; instruction?: string } = {}) {
	const id = options.id ?? 'conv-segmented';
	const taskId = options.taskId ?? 'task-seg';
	const instruction = options.instruction ?? '分段会话的虚构原话';
	const directory = join(root, '.scribe-ai', 'conversations', id);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const env = { at: 1, rv: 1, vis: 'ui', sk: false };
	const first = [
		JSON.stringify({ seq: 1, ...env, type: 'session', conversationId: id, createdAt: 1 }),
		JSON.stringify({ seq: 2, ...env, type: 'start', task: { id: taskId, status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: id, instruction, refs: [], workspace: { mode: 'vault', path: root } } }, model: { providerId: 'p', model: 'm' } }),
	];
	const second = [
		JSON.stringify({ seq: 3, ...env, type: 'segment', segment: 2, firstSeq: 4 }),
		JSON.stringify({ seq: 4, ...env, type: 'messages', taskId, messages: ordinaryMessages(instruction, { withReceipt: false }) }),
		JSON.stringify({ seq: 5, ...env, type: 'finish', taskId, status: 'done', turn: 1, finishedAt: 20 }),
	];
	await writeFile(join(directory, `${id}.jsonl`), first.join('\n') + '\n', { mode: 0o600 });
	await writeFile(join(directory, `${id}.seg2.jsonl`), second.join('\n') + '\n', { mode: 0o600 });
	return conversationStore(root);
}
