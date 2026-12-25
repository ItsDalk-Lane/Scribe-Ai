import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ModelRequest, ModelResponse, ModelStream, RuntimeLayer } from '../../../types';
import { createContextBuilder } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { createToolExecutor } from '../../../tools/executor';
import { createMemoryTools } from '../../../tools/memoryTools';
import { readTools } from '../../../tools/readTools';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { makeService } from './fixtures';
import { createMemoryV2Service } from '../service';
import type { MemoryV2Context } from '../types';
import type { RunObserver } from '../../../types';
import {
	allMemoryV2ReceiptsAt, isSavedMemoryV2ReceiptsDelivery, latestMemoryV2ReceiptsGroup,
	serializeMemoryV2ReceiptParts, type SavedMemoryV2Receipt,
} from '../toolReceipts';

const ADDRESS = 'https://model.test/v1/chat';
const MAIN_RECIPIENT = { providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture' };

function openHost(t: TestContext, app: App, cwd: string, memory: ReturnType<typeof makeService>, store: ReturnType<typeof createConversationStore>, steps: (string | ModelResponse | ((request: ModelRequest) => ModelResponse))[]) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider'; settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' }; settings.memory = { enabled: false };
	const registry = createToolRegistry([readTools, createMemoryTools(() => 'v2')]);
	const requests: ModelRequest[] = [];
	const queue = [...steps];
	const stream = (request: ModelRequest): ModelStream => {
		const response = Promise.resolve().then(async () => {
			await request.beforeSend?.(ADDRESS);
			await request.onTransmission?.(ADDRESS);
			await request.onDispatch?.(ADDRESS, 0);
			requests.push(request);
			const step = queue.shift();
			if (step === undefined) throw new Error('意外的模型请求');
			return typeof step === 'string' ? emptyModelResponse(step) : typeof step === 'function' ? step(request) : step;
		});
		return { async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); }, result: () => response, cancel() {} };
	};
	const coordinator = createModelCoordinator({ stream, tracksDispatch: true as const, contextLimits: () => ({ contextWindow: 128_000, maxTokens: 8_192 }) }, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = { newState: createRunState, tools, models: coordinator, createAgent: bindAgent(createAgentLoop(coordinator, tools)) };
	const models = { ...coordinator, modelConnection: (providerId: string, model: string) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }) } as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => sessions.dispose());
	const observer: RunObserver = { approve: async () => true };
	return { requests, sessions, observer };
}

async function vaultFixture(t: TestContext, suffix: string) {
	const f = await fixture(t);
	await writeFile(join(f.cwd, 'note.md'), '# 笔记\n第一行\n');
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(f.cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(f.cwd, file.path), 'utf8');
	const store = createConversationStore(join(f.cwd, 'transcripts-' + suffix));
	const service = makeService(t, f.cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true, residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	return { app: f.app, cwd: f.cwd, store, service };
}

for(const limit of [17,18,19,20]) void test('S4-RECEIPT 1：'+limit+' 条查询回执只保存引用并在重启后完整恢复；混合工具批次保持配对', async t => {
	const { app, cwd, store, service } = await vaultFixture(t, 'twenty');
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	for (let index = 0; index < 22; index++) {
		await service.createRecord(admin, {
			summary: `批量周报规则 ${String(index).padStart(2, '0')} S4-RECEIPT-${index}`,
			scopeType: 'personal', confirmations: { scopeExpansion: true },
		});
	}
	const host = openHost(t, app, cwd, service, store, [
		(request) => emptyModelResponse('', [
			{ id: 'search-20', name: 'SearchMemory', input: { query: '批量周报规则 检索', limit } },
			{ id: 'read-1', name: 'Read', input: { file_path: 'note.md' } },
		]),
		(request) => {
			const receipt = request.messages.find(message => message.toolCallId === 'search-20');
			const read = request.messages.find(message => message.toolCallId === 'read-1');
			assert.ok(receipt && read, '搜索回执与读取回执保持同一批配对');
			const parsed = JSON.parse(receipt.content) as { status: string; items: unknown[] };
			assert.equal(parsed.status, 'ok');
			assert.equal(parsed.items.length, limit, '逐个验证 17～20 条上限');
			assert.equal(receipt.content.includes('<!--scribe-memory-v2:'), false);
			return emptyModelResponse('完成。');
		},
	]);
	const id = await host.sessions.createConversation();
	const first = await host.sessions.submit({ conversationId: id, instruction: '核对批量周报规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	const snapshot = await store.load(id);
	const delivery = snapshot.runs[0]!.deliveries?.find(item => item.kind === 'memory-v2-receipts');
	assert.ok(delivery, '交付记录保存回执引用');
	assert.equal((delivery.receipts[0] as Extract<SavedMemoryV2Receipt, { tool: 'SearchMemory' }>).items.length, limit);
	assert.equal(JSON.stringify(snapshot).includes('批量周报规则 0'), false);
	// 使用新服务实例模拟重启：跨任务历史回执不得按旧引用恢复正文，只保留无正文失效结果。
	const reopenedStore = createConversationStore(join(cwd, 'transcripts-twenty'));
	const reopened = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	t.after(() => reopened.dispose().catch(() => undefined));
	const host2 = openHost(t, app, cwd, reopened, reopenedStore, [
		(request) => {
			const receipt = request.messages.find(message => message.toolCallId === 'search-20');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; items: unknown[] };
			assert.equal(parsed.status, 'stale', '跨任务不能按旧引用恢复正文');
			assert.deepEqual(parsed.items, []);
			assert.equal(receipt.content.includes('S4-RECEIPT-'), false);
			assert.equal(receipt.content.includes('<!--scribe-memory-v2:'), false);
			return emptyModelResponse('恢复完成。');
		},
	]);
	const second = await host2.sessions.submit({ conversationId: id, instruction: '继续核对', refs: [] }, host2.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
});

void test('S4-RECEIPT 2：回执引用失效或目标版本变化后返回无正文失效回执；旧格式历史回执安全省略', async t => {
	const { app, cwd, store, service } = await vaultFixture(t, 'stale');
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const unique = '虚构唯一回执文本-S4-STALE-441Z';
	const created = await service.createRecord(admin, { summary: `周报规则：${unique}`, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const host = openHost(t, app, cwd, service, store, [
		emptyModelResponse('', [{ id: 's1', name: 'SearchMemory', input: { query: '周报规则' } }]),
		emptyModelResponse('已查。'),
	]);
	const id = await host.sessions.createConversation();
	const first = await host.sessions.submit({ conversationId: id, instruction: '查询周报规则', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	// 版本变化后，旧回执在新任务里只能得到不含正文的 stale，保持调用配对。
	await service.correctRecord(admin, { id: created.record.id, expectedVersion: 1, summary: '规则已更新' });
	const reopenedStore = createConversationStore(join(cwd, 'transcripts-stale'));
	const reopened = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	t.after(() => reopened.dispose().catch(() => undefined));
	const host2 = openHost(t, app, cwd, reopened, reopenedStore, [
		(request) => {
			const receipt = request.messages.find(message => message.toolCallId === 's1');
			assert.ok(receipt);
			const parsed = JSON.parse(receipt.content) as { status: string; gaps: string[] };
			assert.equal(parsed.status, 'stale');
			assert.equal(JSON.stringify(parsed).includes(unique), false);
			return emptyModelResponse('继续。');
		},
	]);
	const second = await host2.sessions.submit({ conversationId: id, instruction: '继续查询', refs: [] }, host2.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	// 旧格式写回执与查询占位符在历史投影中安全省略，不泄露其中的旧正文。
	const oldStore = createConversationStore(join(cwd, 'transcripts-old'));
	await oldStore.append('conv-old', [
		{ type: 'start', task: { id: 'old-task', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-old', instruction: '旧记录', refs: [], workspace: { mode: 'vault', path: cwd } } }, model: { providerId: 'test-provider', model: 'test-model' } },
		{ type: 'messages', taskId: 'old-task', messages: [
			{ role: 'user', content: '旧记录' },
			{ role: 'assistant', content: '', toolCalls: [{ id: 'old-write', name: 'WriteMemory', input: { action: 'remember' } }, { id: 'old-read', name: 'Read', input: { file_path: 'note.md' } }] },
			{ role: 'tool', toolCallId: 'old-write', toolName: 'WriteMemory', content: JSON.stringify({ action: 'remember', status: 'active', entry: { summary: unique } }), isError: false },
			{ role: 'tool', toolCallId: 'old-read', toolName: 'Read', content: '旧读取内容', isError: false },
			{ role: 'assistant', content: '旧完成。' },
		] },
		{ type: 'finish', taskId: 'old-task', status: 'done', turn: 1, finishedAt: 2 },
	]);
	const reopenedOld = createConversationStore(join(cwd, 'transcripts-old'));
	const oldService = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: reopenedOld });
	t.after(() => oldService.dispose().catch(() => undefined));
	const host3 = openHost(t, app, cwd, oldService, reopenedOld, [
		(request) => {
			assert.equal(JSON.stringify(request.messages).includes(unique), false, '旧写回执正文不出现在历史请求中');
			assert.ok(request.messages.some(message => (message.promptSections ?? []).some(section => section.text.includes('must be re-queried'))), '旧写回执按安全省略保留配对');
			return emptyModelResponse('旧记录已忽略。');
		},
	]);
	const oldResult = await host3.sessions.submit({ conversationId: 'conv-old', instruction: '新问题', refs: [] }, host3.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(oldResult.status, 'done', oldResult.error);
});

void test('S4-RECEIPT 3：回执引用分段必须按序完整，缺段、乱序或重复整份失效', () => {
	const bigFingerprints = Array.from({ length: 300 }, (_, index) => index.toString(16).padStart(64, '0'));
	const receipts: SavedMemoryV2Receipt[] = Array.from({ length: 6 }, (_, index) => ({
		version: 1, tool: 'SearchMemory', token: `r_token${index}`, mode: 'fast', status: 'ok',
		items: Array.from({ length: 20 }, (_, item) => ({
			alias: `M-${index}-${item}`, recordId: `M-${index}-${item}`, version: 1, scope: 'workspace' as const,
			sourceFingerprints: bigFingerprints,
		})),
	}));
	const parts = serializeMemoryV2ReceiptParts(receipts, 10);
	assert.ok(parts.length > 1, '超过单条存储事件容量时按组分段');
	assert.equal(parts.every(isSavedMemoryV2ReceiptsDelivery), true);
	assert.equal(parts.every(part => part.count === parts.length && part.group === parts[0]!.group), true);
	assert.equal(latestMemoryV2ReceiptsGroup(parts).length, parts.length);
	assert.equal(allMemoryV2ReceiptsAt(parts).size, 6);
	assert.equal(latestMemoryV2ReceiptsGroup(parts.slice(1)).length, 0, '缺段整份失效');
	assert.equal(latestMemoryV2ReceiptsGroup([...parts].reverse()).length, 0, '乱序整份失效');
	assert.equal(latestMemoryV2ReceiptsGroup([parts[0]!, parts[0]!]).length, 0, '重复分段整份失效');
});

void test('S4-RECEIPT 4：主动查询回执已含同一事实时，动态召回尾块不再重复注入', async t => {
	const { app, cwd, store, service } = await vaultFixture(t, 'dedupe');
	const admin: MemoryV2Context = { actor: '', entry: 'agent', workspace: { mode: 'vault', path: cwd }, conversationId: 'setup', taskId: 'setup', targetVersion: 'tv', recipient: MAIN_RECIPIENT };
	const unique = '外发周报只列风险 S4-TAIL-DEDUPE-33KQ';
	const created = await service.createRecord(admin, { summary: unique, scopeType: 'personal', confirmations: { scopeExpansion: true } });
	void created;
	const host = openHost(t, app, cwd, service, store, [
		emptyModelResponse('', [{ id: 'q1', name: 'SearchMemory', input: { query: '外发周报' } }]),
		(request) => {
			const recalled = request.messages.flatMap(message => message.promptSections ?? []).filter(section => section.tag === 'recalled_memory');
			const recalledText = recalled.map(section => section.text).join('\n');
			assert.equal(recalledText.includes(unique), false, '工具回执已有同一结论，尾块不得重复');
			const tool = request.messages.find(message => message.toolCallId === 'q1');
			assert.ok(tool?.content.includes(unique));
			return emptyModelResponse('已依据回执回答。');
		},
	]);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction: '外发周报只列什么内容？', refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
});
void test('S4-RECEIPT 5：写入回执持久化为引用，重启可恢复已应用与预览状态且不变成已保存', async t => {
	const { app, cwd, store, service } = await vaultFixture(t, 'write-receipt');
	const unique = '虚构写入回执唯一文本-S4-WREC-77QN';
	const instruction = `记住：${unique}。记住并设为常驻：${unique}。`;
	const host = openHost(t, app, cwd, service, store, [
		emptyModelResponse('', [
			{ id: 'w-applied', name: 'WriteMemory', input: { action: 'remember', quote: `记住：${unique}`, text: unique } },
			{ id: 'w-preview', name: 'WriteMemory', input: { action: 'remember', quote: instruction, text: unique, pin: true } },
		]),
		(request) => {
			const applied = JSON.parse(request.messages.find(message => message.toolCallId === 'w-applied')!.content) as { status: string; id: string; v: number; undo: string };
			const preview = JSON.parse(request.messages.find(message => message.toolCallId === 'w-preview')!.content) as { status: string; id: null };
			assert.equal(applied.status, 'applied');
			assert.equal(preview.status, 'preview');
			assert.equal(preview.id, null);
			return emptyModelResponse('完成。');
		},
	]);
	const id = await host.sessions.createConversation();
	const result = await host.sessions.submit({ conversationId: id, instruction, refs: [] }, host.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const snapshot = await store.load(id);
	const writes = snapshot.runs[0]!.state.messages.filter(message => message.role === 'tool' && message.toolName === 'WriteMemory');
	assert.equal(writes.length, 2);
	assert.equal(writes.every(message => message.content.startsWith('<!--scribe-memory-v2:w:')), true, '写入回执正文改存引用标记');
	assert.equal(snapshot.runs[0]!.state.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message)).join('\n').includes(unique), false);
	assert.equal(JSON.stringify(snapshot.runs[0]!.deliveries ?? []).includes(unique), false);
	const reopenedStore = createConversationStore(join(cwd, 'transcripts-write-receipt'));
	const reopened = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: reopenedStore });
	t.after(() => reopened.dispose().catch(() => undefined));
	const host2 = openHost(t, app, cwd, reopened, reopenedStore, [
		(request) => {
			const applied = JSON.parse(request.messages.find(message => message.toolCallId === 'w-applied')!.content) as { status: string; id: string | null; undo: string | null };
			const preview = JSON.parse(request.messages.find(message => message.toolCallId === 'w-preview')!.content) as { status: string; id: null; v: null; undo: null };
			assert.equal(applied.status, 'stale', '跨任务旧写入凭据必须失效');
			assert.equal(applied.id, null);
			assert.equal(applied.undo, null);
			assert.equal(preview.status, 'stale');
			assert.equal(preview.id, null);
			assert.ok(request.messages.filter(message => message.role === 'tool').every(message => !message.content.includes(unique)));
			return emptyModelResponse('继续。');
		},
	]);
	const second = await host2.sessions.submit({ conversationId: id, instruction: '继续核对记忆', refs: [] }, host2.observer, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
});
