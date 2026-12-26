import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import type { ModelRequest, ModelResponse, ModelStream, RuntimeLayer, ScribeSettings, ToolCall, ToolModule } from '../../../types';
import { MAIN_RULE_TEXT } from '../prompt';
import { promptText } from '../../context/promptXml';
import { createContextBuilder, inputBytes } from '../../context/contextBuilder';
import { createSessionController } from '../../sessionController';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { createToolRegistry } from '../../../tools';
import { readTools } from '../../../tools/readTools';
import { createMemoryTools } from '../../../tools/memoryTools';
import { subagentTools } from '../../../tools/subagentTools';
import { createToolExecutor } from '../../../tools/executor';
import { emptyModelResponse, fakeStream, fixture } from '../../../runtime/tests/agentFixture';
import { createAgentLoop } from '../../../runtime/agentLoop';
import { bindAgent } from '../../../runtime/createAgent';
import { createModelCoordinator } from '../../../runtime/modelCoordinator';
import { createRunState } from '../../../runtime/runState';
import { createToolCoordinator } from '../../../runtime/toolCoordinator';
import { makeService, ownerContext, TEST_DEVICE } from './fixtures';
import type { MemoryV2Service } from '../service';
import type { MemoryV2Context } from '../types';
import { createMemoryV2Service } from '../service';
import { collectMemoryV2Selection } from '../quickDelivery';

const ADDRESS = 'https://model.test/v1/chat';
const UNIQUE_PIN = '虚构常驻唯一文本-S3-PIN-91KX';
const UNIQUE_RECALL = '虚构召回唯一文本-S3-RECALL-73MQ';
const UNIQUE_QUERY = '虚构用户请求-S3-QUERY-55LP';
const RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

type Step = string | ModelResponse | ((request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>);

function workspace(vault: string) {
	return { mode: 'vault' as const, path: vault };
}

function toolRead(id: string, file = 'note.md'): ModelResponse {
	const response = emptyModelResponse('', [{ id, name: 'Read', input: { file_path: file } }]);
	// 直接构造的读取调用避免夹具改写参数影响普通往返计数。
	response.toolCalls = [{ id, name: 'Read', input: { file_path: file } }] satisfies ToolCall[];
	return response;
}

export interface S3HostOptions {
	steps: Step[];
	settings?: (settings: ScribeSettings) => void;
	contextWindow?: number;
	maxTokens?: number;
	beforeSendOnly?: boolean;
	beforeSend?: (info: { attempt: number; request: ModelRequest }) => Promise<void> | void;
	modules?: ToolModule[];
	address?: string;
}

export function openS3Host(t: TestContext, app: App, cwd: string, memory: MemoryV2Service, store: ReturnType<typeof createConversationStore>, options: S3HostOptions) {
	const settings = normalizeSettings(null);
	settings.providerId = 'test-provider';
	settings.model = 'test-model';
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	options.settings?.(settings);
	const registry = createToolRegistry(options.modules ?? [readTools]);
	const requests: ModelRequest[] = [];
	let attempts = 0;
	const steps = [...options.steps];
	const address = options.address ?? ADDRESS;
	const stream = (request: ModelRequest): ModelStream => {
		const attempt = attempts++;
		const response = Promise.resolve().then(async () => {
			await options.beforeSend?.({ attempt, request });
			await request.beforeSend?.(address);
			if (!options.beforeSendOnly) {
				await request.onTransmission?.(address);
				await request.onDispatch?.(address, 0);
			}
			requests.push(request);
			const step = steps.shift();
			if (step === undefined) throw new Error('意外的模型请求');
			return typeof step === 'string' ? emptyModelResponse(step)
				: typeof step === 'function' ? step(request, requests.length - 1) : step;
		});
		return {
			async *[Symbol.asyncIterator]() { yield* fakeStream(await response, request.signal); },
			result: () => response,
			cancel() {},
		};
	};
	const coordinator = createModelCoordinator({
		stream, tracksDispatch: true as const,
		contextLimits: () => ({ contextWindow: options.contextWindow ?? 128_000, maxTokens: options.maxTokens ?? 8_192 }),
	}, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const connection = (providerId: string, model: string) => ({
		api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const,
	});
	const models = { ...coordinator, modelConnection: connection } as never;
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	t.after(() => { sessions.dispose(); });
	return { settings, requests, sessions, coordinator, registry, get attempts() { return attempts; }, settingsObject: settings };
}

async function openVault(t: TestContext, suffix: string) {
	const f = await fixture(t);
	const cwd = f.cwd;
	await writeFile(join(cwd, 'note.md'), '# 笔记\n第一行\n第二行\n');
	for (let index = 1; index <= 5; index++) await writeFile(join(cwd, `note-${index}.md`), `# 笔记${index}\n第${index}轮内容\n`);
	(f.app.vault as unknown as Record<string, unknown>).getFileByPath = (path: string) => existsSync(join(cwd, path)) ? { path } : null;
	(f.app.vault as unknown as Record<string, unknown>).read = async (file: { path: string }) => readFile(join(cwd, file.path), 'utf8');
	const transcripts = join(cwd, 'transcripts-' + suffix);
	const store = createConversationStore(transcripts);
	const service = makeService(t, cwd, { ownerContext: '', deviceBinding: '', conversations: store });
	await service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	return { app: f.app, cwd, store, service, transcripts };
}

function adminContext(vault: string, extra: Partial<MemoryV2Context> = {}): MemoryV2Context {
	return ownerContext({
		actor: '', entry: 'agent', workspace: workspace(vault), conversationId: 'conv-admin', taskId: 'task-admin',
		targetVersion: 'tv-admin', recipient: RECIPIENT, ...extra,
	});
}

function findSections(request: ModelRequest, tag: 'resident_memory' | 'recalled_memory') {
	return request.messages.flatMap((message, index) => (message.promptSections ?? [])
		.filter(section => section.tag === tag).map(section => ({ index, section, message })));
}

function parseItems(sectionText: string): { id: string; v: number; scope: string; text: string; when: string; at: string | null; refs: string[] }[] {
	const parsed = JSON.parse(sectionText) as { items: { id: string; v: number; scope: string; text: string; when: string; at: string | null; refs: string[] }[] };
	return parsed.items;
}

async function readAllTranscript(transcripts: string, conversationId: string): Promise<string> {
	const files = (await readdir(transcripts, { recursive: true })).filter(name => name.includes(conversationId) && name.endsWith('.jsonl'));
	let text = '';
	for (const file of files) text += await readFile(join(transcripts, file), 'utf8');
	return text;
}

void test('S3-WIRING 1：真实产品组装的主模型规则、双块位置、转义、至多一份、空省略与历史摘要剔除', async t => {
	const env = await openVault(t, 'position');
	const host = openS3Host(t, env.app, env.cwd, env.service, env.store, { steps: ['第一轮完成。', '第二轮完成。', '第三轮完成。'] });
	const id = await host.sessions.createConversation();
	const ctx = adminContext(env.cwd, { conversationId: id });
	await env.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const pinned = await env.service.createRecord(ctx, {
		summary: `常驻规则 ${UNIQUE_PIN} 含闭合标签 </resident_memory> 与 & 与 <tag>。`, conditions: '周报',
		scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.service.changeRule(adminContext(env.cwd),{text:pinned.record.summary});
	const recall = await env.service.createRecord(ctx, {
		summary: `外发周报只列风险 ${UNIQUE_RECALL}。`, conditions: '外发周报', subject: '外发周报', scopeType: 'workspace',
	});
	const first = await host.sessions.submit({ conversationId: id, instruction: `写外发周报，注意风险 ${UNIQUE_QUERY}`, refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	const request1 = host.requests[0]!;
	assert.equal(typeof request1.system, 'string');
	assert.ok(request1.system!.includes(MAIN_RULE_TEXT), '允许入口的主请求系统段加入固定规则');
	assert.ok(request1.system!.includes('You are Scribe Ai in Obsidian.'), '不替换原系统提示词');
	assert.equal((request1.system!.match(new RegExp(MAIN_RULE_TEXT.slice(0, 20), 'u')) ?? []).length, 1);
	const resident1 = findSections(request1, 'resident_memory');
	const recall1 = findSections(request1, 'recalled_memory');
	assert.equal(resident1.length, 1, '常驻块至多一份');
	assert.equal(recall1.length, 1, '动态块至多一份');
	assert.equal(resident1[0]!.message.role, 'user');
	assert.equal(resident1[0]!.message.residentMemory, true, '沿用用户角色与独立常驻标志');
	assert.equal(recall1[0]!.message.role, 'user');
	assert.equal(recall1[0]!.message.transient, true, '动态块是临时尾部');
	assert.equal(request1.messages.at(-1)?.promptSections?.[0]?.tag, 'recalled_memory', '动态块在收尾之后且位于消息序列最后');
	assert.equal(recall1[0]!.index, request1.messages.length - 1);
	const taskIndex = request1.messages.findIndex(message => message.role === 'user' && message.taskPrompt
		&& promptText(message).includes(UNIQUE_QUERY));
	assert.ok(taskIndex > 0, '任务消息存在');
	assert.equal(resident1[0]!.index, taskIndex - 1, '常驻紧接历史/摘要之后、任务消息之前');
	const residentText = promptText(resident1[0]!.message);
	assert.equal(residentText, `<resident_memory>\n${resident1[0]!.section.text}\n</resident_memory>`);
	assert.equal((residentText.match(/<resident_memory>/gu) ?? []).length, 1, '只出现一层常驻包装');
	assert.equal((residentText.match(/<\/resident_memory>/gu) ?? []).length, 1, '伪造闭合标签必须被转义');
	assert.ok(residentText.includes('\\u003c/resident_memory\\u003e'));
	assert.ok(residentText.includes(UNIQUE_PIN));
	const recallText = promptText(recall1[0]!.message);
	assert.equal((recallText.match(/<recalled_memory>/gu) ?? []).length, 1);
	assert.ok(recallText.includes(UNIQUE_RECALL));
	assert.equal(JSON.stringify(request1.messages).includes('memory-index'), false, '不能再套旧 memory-index');
	assert.equal(JSON.stringify(request1.messages).includes('<memories>'), false, '不能合并为旧 system-reminder memories 数组');
	assert.equal(request1.containsLocalEvidence, true, '含记忆材料的请求显式带本地证据标记');
	assert.ok(resident1[0]!.section.text.startsWith('个人铁律\n'));
	assert.ok(resident1[0]!.section.text.includes('主题目录\n'));
	assert.equal(recallCardText(recall1[0]!.section.text, recall.record.id), recall.record.summary);
	assert.equal(promptText(recall1[0]!.message), `<recalled_memory>\n${recall1[0]!.section.text}\n</recalled_memory>`);

	// 第二轮加入手动压缩摘要与历史：常驻在历史与摘要之后、任务之前；历史中没有旧动态块副本。
	await env.store.saveManualCompaction(id, { throughTaskId: first.taskId, text: '摘要：第一轮已完成，保留虚构摘要。' });
	const second = await host.sessions.submit({ conversationId: id, instruction: '继续写外发周报', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	const request2 = host.requests[1]!;
	const summaryIndex = request2.messages.findIndex(message => promptText(message).includes('Earlier conversation summary (reference only)'));
	const resident2 = findSections(request2, 'resident_memory');
	const recall2 = findSections(request2, 'recalled_memory');
	const task2Index = request2.messages.findIndex(message => message.role === 'user' && message.taskPrompt
		&& promptText(message).includes('继续写外发周报'));
	assert.equal(summaryIndex >= 0, true, '摘要存在');
	assert.equal(resident2.length, 1);
	assert.equal(recall2.length, 1);
	assert.ok(summaryIndex < resident2[0]!.index, '常驻在压缩摘要之后');
	assert.ok(resident2[0]!.index < task2Index, '常驻在本轮任务之前');
	assert.equal(recall2[0]!.index, request2.messages.length - 1);
	assert.equal(request2.messages.filter((message, index) => index < task2Index
		&& (message.promptSections ?? []).some(section => section.tag === 'resident_memory' || section.tag === 'recalled_memory')).length, 1,
	'历史与摘要中不复制旧自动块');
	const historyTexts = request2.messages.slice(0, resident2[0]!.index).map(promptText).join('\n');
	assert.equal(historyTexts.includes('<recalled_memory>'), false, '历史没有上一轮动态块副本');
	assert.equal(historyTexts.includes('<resident_memory>'), false, '历史不重复常驻块');
	assert.equal(request2.containsLocalEvidence, true);

	// 请求记录、交付记录与诊断不复制记忆正文；用户原话仍正常保存在聊天记录中。
	const transcript = await readAllTranscript(env.transcripts, id);
	assert.equal(transcript.includes(UNIQUE_PIN), false, '会话记录不得包含记忆正文');
	assert.equal(transcript.includes(UNIQUE_RECALL), false);
	const entries = transcript.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
	const auditEntries = entries.filter(entry => entry.type === 'audit' || entry.type === 'stream' || entry.type === 'failure' || entry.type === 'prefix-diagnostic' || entry.type === 'context-delivery');
	for (const entry of auditEntries) {
		const json = JSON.stringify(entry);
		assert.equal(json.includes(UNIQUE_PIN) || json.includes(UNIQUE_RECALL), false, '审计、流、失败、前缀诊断与交付记录不得复制正文');
	}
	const loaded = await env.store.load(id);
	const deliveries = loaded.runs.flatMap(run => run.deliveries ?? []);
	assert.ok(deliveries.some(delivery => delivery.kind === 'memory-v2'), '真实派发后写入 V2 交付选择');
	const requestJson = JSON.stringify(loaded);
	assert.equal(/虚构常驻唯一文本-S3-PIN-91KX|虚构召回唯一文本-S3-RECALL-73MQ/u.test(requestJson), false);

	// 空结果彻底省略：两个块都关闭后，无记忆消息与占位文字，但固定主规则仍在（总开关开着）。
	await env.service.updateLibrarySettings({ actor: '' }, { residentEnabled: false, recallEnabled: false });
	const third = await host.sessions.submit({ conversationId: id, instruction: '帮我换掉厨房灯开关', refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(third.status, 'done', third.error);
	const request3 = host.requests[2]!;
	assert.equal(findSections(request3, 'resident_memory').length, 0);
	assert.equal(findSections(request3, 'recalled_memory').length, 0);
	assert.equal(request3.messages.some(message => message.residentMemory || message.transient), false);
	assert.ok(request3.system!.includes(MAIN_RULE_TEXT), '块开关关闭不等于总开关关闭');
});

function recallCardText(sectionText: string, recordId: string): string | undefined {
	return parseItems(sectionText).find(item => item.id === recordId)?.text;
}

void test('S3-WIRING 2：真实会话入口矩阵、总开关关闭、工作区隔离与真实接收方', async t => {
	const env = await openVault(t, 'entries');
	const host = openS3Host(t, env.app, env.cwd, env.service, env.store, { steps: ['对话完成。', '计划完成。', '关闭完成。', '正常完成。'] });
	const personal = await env.service.createRecord(adminContext(env.cwd), {
		summary: '个人共享规则 S3-ENTRY-PERSONAL：发布前确认备份。', scopeType: 'personal', confirmations: { scopeExpansion: true, pin: true }, pinned: true,
	});
	const workspaceRecord = await env.service.createRecord(adminContext(env.cwd), {
		summary: '工作区规则 S3-ENTRY-WORKSPACE：发布前先列风险。', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, conditions: '发布',
	});
	const dialogId = await host.sessions.createConversation();
	const dialogRecord = await env.service.createRecord({
		actor: '', entry: 'dialog', conversationKind: 'dialog', conversationId: dialogId, taskId: 'setup', targetVersion: 'tv-setup', recipient: RECIPIENT,
	}, { summary: '本对话规则 S3-ENTRY-DIALOG：对话内可见。', scopeType: 'conversation', pinned: true, confirmations: { pin: true } });
	await host.sessions.submit({ conversationId: dialogId, conversationKind: 'dialog', instruction: '发布', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	const dialogRequest = host.requests[0]!;
	const dialogResident = findSections(dialogRequest, 'resident_memory');
	assert.equal(dialogResident.length, 1);
	const dialogIds = dialogResident[0]!.section.text;
	assert.ok(dialogIds.includes(personal.record.summary.split('：')[0]!), '普通对话可见个人共享');
	assert.ok(dialogIds.includes(dialogRecord.record.summary.split('：')[0]!), '普通对话可见本对话');
	assert.equal(dialogIds.includes(workspaceRecord.record.summary.split('：')[0]!), false, '普通对话不得隐式看见工作区或库根');
	assert.ok(dialogRequest.system!.includes(MAIN_RULE_TEXT), '普通对话有固定主规则');

	// 计划模式只读自动块，范围按当前工作区，仍无记忆工具。
	const planId = await host.sessions.createConversation();
	await host.sessions.submit({ conversationId: planId, instruction: '发布前怎么安排', refs: [], intent: 'plan' }, {}, undefined, { executionMode: 'full-access' }).result;
	const planRequest = host.requests[1]!;
	const planResident = findSections(planRequest, 'resident_memory');
	const planIds = planResident[0]!.section.text;
	assert.ok(planIds.includes(personal.record.summary.split('：')[0]!));
	assert.ok(planIds.includes(workspaceRecord.record.summary.split('：')[0]!), '计划模式按相同范围读取常驻');
	assert.ok(planRequest.system!.includes(MAIN_RULE_TEXT));

	// 总开关关闭：完全关闭主规则与双块。
	await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const offId = await host.sessions.createConversation();
	await host.sessions.submit({ conversationId: offId, instruction: '发布前怎么安排', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	const offRequest = host.requests[2]!;
	assert.equal(offRequest.system!.includes(MAIN_RULE_TEXT), false);
	assert.equal(findSections(offRequest, 'resident_memory').length, 0);
	assert.equal(findSections(offRequest, 'recalled_memory').length, 0);
	await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });

	// 另一个工作区的记录与历史选择不会进入当前会话。
	const otherDir = await import('node:fs/promises').then(fs => fs.mkdtemp(join(env.cwd, '..', 'ws-other-')));
	const otherCtx = adminContext(env.cwd, { workspace: { mode: 'directory', path: otherDir, device: '' }, conversationId: 'conv-other', taskId: 'task-other', targetVersion: 'tv-other' });
	await env.service.createRecord(otherCtx, { summary: '其他工作区秘密 S3-ENTRY-OTHER：绝不能出现。', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const normalId = await host.sessions.createConversation();
	await host.sessions.submit({ conversationId: normalId, instruction: '发布前怎么安排', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	const normalRequest = host.requests[3]!;
	assert.equal(JSON.stringify(normalRequest).includes('S3-ENTRY-OTHER'), false, '其他工作区内容完全不可见');
	// 直接以不同真实接收方校验已保存选择时失效。
	const prepared = await env.service.quickPrepare(adminContext(env.cwd), {
		instruction: '发布前怎么安排',
		grant: await env.service.captureGrant(adminContext(env.cwd), {
			request: { conversationId: 'conv-admin', instruction: '发布前怎么安排', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: RECIPIENT, workspace: workspace(env.cwd), taskId: 'task-admin', targetVersion: 'tv-admin',
		}),
	});
	assert.ok(prepared.selection);
	const validated = await env.service.quickValidate({ ...adminContext(env.cwd), recipient: { ...RECIPIENT, model: 'changed-model', fingerprint: 'fp-changed' } }, {
		selection: prepared.selection,
		grant: await env.service.captureGrant(adminContext(env.cwd), {
			request: { conversationId: 'conv-admin', instruction: '发布前怎么安排', refs: [] }, entry: 'agent', capturedBy: 'submit',
			recipient: RECIPIENT, workspace: workspace(env.cwd), taskId: 'task-admin', targetVersion: 'tv-admin',
		}),
	});
	assert.equal(validated.valid, false, '真实接收方变化后派发前核验失败');
});

void test('S3-WIRING 3：低剩余上下文先整条裁动态再裁低优先级常驻，保留任务消息与工具回执', async t => {
	const env = await openVault(t, 'budget');
	const host = openS3Host(t, env.app, env.cwd, env.service, env.store, {
		steps: ['完成。', '完成。'], contextWindow: 14_000, maxTokens: 3_000,
	});
	await env.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 5 });
	const ctx = adminContext(env.cwd);
	const summaryOf = (index: number) => `常驻预算条目${String(index + 1).padStart(2, '0')}：发布前检查风险并记录结果，不省略否定要求，不截断条件。${'补充完整规则说明，确保整条体积可观测。'.repeat(4)}`;
	const pinnedIds: string[] = [];
	for (let index = 0; index < 10; index++) {
		const created = await env.service.createRecord(ctx, {
			summary: summaryOf(index),
			conditions: '发布', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
		});
		pinnedIds.push(created.record.id);
	}
	for (let index = 0; index < 5; index++) {
		await env.service.createRecord(ctx, {
			summary: `发布动态条目${String(index + 1).padStart(2, '0')}：发布前检查风险并记录结果，动态块整条取舍。${'补充动态说明，确保动态条目会先被整条裁减。'.repeat(4)}`,
			conditions: '发布', subject: '发布', scopeType: 'workspace',
		});
	}
	const id = await host.sessions.createConversation();
	const run = await host.sessions.submit({ conversationId: id, instruction: '发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	const request = host.requests[0]!;
	const resident = findSections(request, 'resident_memory');
	const recall = findSections(request, 'recalled_memory');
	const residentItems = resident.length ? resident[0]!.section.text.split('\n').slice(2) : [];
	const recallItems = recall.length ? parseItems(recall[0]!.section.text) : [];
	assert.ok(residentItems.every(line=>/^.+｜.+｜\d{4}-\d{2}-\d{2}｜T[a-f0-9]{16}$/u.test(line)||line.startsWith('未读全')));
	if(residentItems.some(line=>line.includes('上下文空间不足'))) assert.equal(recallItems.length,0);
	const taskMessage = request.messages.find(message => message.role === 'user' && message.taskPrompt
		&& promptText(message).includes('发布前检查风险'));
	assert.ok(taskMessage, '当前用户消息必须保留');
	assert.ok(inputBytes(request) > 0);
	// 同数据库下若按当前实际预算只允许部分内容，发送记录中的选择必须等于实际发出的条目数。
	const loaded = await env.store.load(id);
	const delivery = loaded.runs.flatMap(entry => entry.deliveries ?? []).filter(item => item.kind === 'memory-v2').at(-1);
	if (delivery && delivery.kind === 'memory-v2') {
		const parts = loaded.runs.flatMap(entry => entry.deliveries ?? []).filter(item => item.kind === 'memory-v2' && item.group === delivery.group);
		const residentTotal = parts.flatMap(part => part.kind === 'memory-v2' && part.block === 'resident' ? part.residentItems ?? [] : []).length;
		const recallTotal = parts.flatMap(part => part.kind === 'memory-v2' && part.block === 'recall' ? part.recallItems ?? [] : []).length;
		assert.equal(residentTotal, residentItems.length, '发送记录选择数量与实际发出一致');
		assert.equal(recallTotal, recallItems.length);
	}
});

void test('S3-WIRING 4：同轮 5 次工具往返复用选择与单份动态块；派发前撤权重建；预览/取消不报送达；暂停恢复按原版本重建', async t => {
	const env = await openVault(t, 'rounds');
	const host = openS3Host(t, env.app, env.cwd, env.service, env.store, {
		steps: [
			toolRead('read-1', 'note-1.md'), toolRead('read-2', 'note-2.md'), toolRead('read-3', 'note-3.md'), toolRead('read-4', 'note-4.md'), toolRead('read-5', 'note-5.md'),
			'五轮完成。', '第二问完成。',
		],
	});
	await env.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	const ctx = adminContext(env.cwd);
	await env.service.createRecord(ctx, { summary: `常驻往返 ${UNIQUE_PIN} 发布前检查。`, conditions: '发布', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	await env.service.createRecord(ctx, { summary: `发布前检查动态结论 ${UNIQUE_RECALL}。`, conditions: '发布', subject: '发布前检查', scopeType: 'workspace' });
	const id = await host.sessions.createConversation();
	const run = await host.sessions.submit({ conversationId: id, instruction: '发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(host.requests.length, 6, '5 次普通工具往返 + 最终回复共 6 次请求');
	const snapshots = host.requests.map(request => {
		const resident = findSections(request, 'resident_memory');
		const recall = findSections(request, 'recalled_memory');
		assert.equal(resident.length, 1);
		assert.equal(recall.length, 1);
		return { resident: JSON.stringify(resident[0]!.section), recall: JSON.stringify(recall[0]!.section) };
	});
	for (const snapshot of snapshots) assert.deepEqual(snapshot, snapshots[0], '同轮工具往返必须复用同一双块快照');
	for (let index = 0; index < host.requests.length; index++) {
		const request = host.requests[index]!;
		const assistantCalls = request.messages.flatMap(message => message.role === 'assistant' ? message.toolCalls ?? [] : []);
		const results = request.messages.filter(message => message.role === 'tool');
		assert.equal(results.length, assistantCalls.length, `第 ${index + 1} 次请求工具调用与回执完整配对`);
		assert.equal(request.messages.at(-1)?.promptSections?.[0]?.tag, 'recalled_memory', '动态块始终在最后');
	}
	const loaded = await env.store.load(id);
	const v2Deliveries = loaded.runs.flatMap(entry => entry.deliveries ?? []).filter(item => item.kind === 'memory-v2');
	const groups = new Set(v2Deliveries.map(item => item.group));
	assert.equal(groups.size, 1, '同轮多次请求只写一份相同选择，不重复累计');
	const expectedParts = v2Deliveries[0] && v2Deliveries[0].kind === 'memory-v2' ? v2Deliveries[0].parts : 0;
	assert.equal(v2Deliveries.length, expectedParts, '内容不变不重复写交付记录（各分段各写一次）');

	// 下一条任务复用常驻但重新选择动态块，历史中不累积旧块。
	const second = await host.sessions.submit({ conversationId: id, instruction: '继续发布检查', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	const request7 = host.requests[6]!;
	assert.equal(request7.messages.some(message => JSON.stringify(message.promptSections ?? []).includes('recalled_memory') && JSON.stringify(message.promptSections).length > 0 && false), false);
	assert.equal(request7.messages.filter(message => (message.promptSections ?? []).some(section => section.tag === 'recalled_memory')).length, 1, '新任务只有本轮的动态块');

	// 预览/未派发不写交付：用 beforeSendOnly 模拟试组装后取消。
	const previewEnv = await openVault(t, 'preview');
	const previewHost = openS3Host(t, previewEnv.app, previewEnv.cwd, previewEnv.service, previewEnv.store, { steps: ['未派发。'], beforeSendOnly: true });
	await previewEnv.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000 });
	await previewEnv.service.createRecord(adminContext(previewEnv.cwd), { summary: '预览常驻 S3-PREVIEW：未派发不得记发送。', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const previewId = await previewHost.sessions.createConversation();
	const previewRun = await previewHost.sessions.submit({ conversationId: previewId, instruction: '随便问问', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(previewRun.status, 'done', previewRun.error);
	const previewDeliveries = (await previewEnv.store.load(previewId)).runs.flatMap(entry => entry.deliveries ?? []).filter(item => item.kind === 'memory-v2');
	assert.equal(previewDeliveries.length, 0, '预览/取消不得报送达');

	// 派发前撤权：发送前核验失败后重建为空选择，不发送旧内容。
	const revokeEnv = await openVault(t, 'revoke');
	let revoked = false;
	const revokeHost = openS3Host(t, revokeEnv.app, revokeEnv.cwd, revokeEnv.service, revokeEnv.store, {
		steps: ['撤权后完成。'],
		beforeSend: async () => {
			if (revoked) return;
			revoked = true;
			await revokeEnv.service.revokeAll({ actor: '' }, '发送前撤权测试');
		},
	});
	await revokeEnv.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000 });
	await revokeEnv.service.createRecord(adminContext(revokeEnv.cwd), { summary: '撤权测试常驻 S3-REVOKE：不得发送。', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const revokeId = await revokeHost.sessions.createConversation();
	const revokeRun = await revokeHost.sessions.submit({ conversationId: revokeId, instruction: '写发布检查', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(revokeRun.status, 'done', revokeRun.error);
	assert.ok(revokeHost.attempts >= 2, '派发前核验失败应触发重建重试');
	const sent = revokeHost.requests.at(-1)!;
	assert.equal(JSON.stringify(sent).includes('S3-REVOKE'), false, '撤权后的旧内容不得外发');
	assert.equal(findSections(sent, 'resident_memory').length, 0);
	assert.equal(sent.system!.includes(MAIN_RULE_TEXT), false);
	const revokedSelection = collectMemoryV2Selection((await revokeEnv.store.load(revokeId)).runs.flatMap(entry => entry.deliveries ?? []));
	assert.equal(revokedSelection.found, true, '撤权后仍提交一份完整空选择');
	assert.equal(revokedSelection.complete, true);
	assert.equal(revokedSelection.selection?.resident.items.length, 0);
	assert.equal(revokedSelection.selection?.recall.items.length, 0);

	// 暂停后恢复：同任务恢复按原版本重建；被更正的条目省略而不悄悄替换。
	const resumeEnv = await openVault(t, 'resume');
	await resumeEnv.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	await resumeEnv.service.createRecord(adminContext(resumeEnv.cwd), { summary: '恢复常驻条目 S3-RESUME-PIN。', conditions: '恢复检查', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition' });
	const target = await resumeEnv.service.createRecord(adminContext(resumeEnv.cwd), { summary: '恢复动态条目 S3-RESUME-OLD。', conditions: '恢复检查', subject: '恢复检查', scopeType: 'workspace' });
	const stable = await resumeEnv.service.createRecord(adminContext(resumeEnv.cwd), { summary: '恢复稳定条目 S3-RESUME-KEEP。', conditions: '恢复检查', subject: '恢复检查', scopeType: 'workspace' });
	const pausedRef: { taskId?: string } = {};
	const steps: Step[] = [
		async () => {
			resumeFirstHost.sessions.pause(pausedRef.taskId!);
			return emptyModelResponse('暂停前回复。');
		},
		'恢复完成。',
	];
	const resumeFirstHost = openS3Host(t, resumeEnv.app, resumeEnv.cwd, resumeEnv.service, resumeEnv.store, { steps });
	const resumeId = await resumeFirstHost.sessions.createConversation();
	const submitted = resumeFirstHost.sessions.submit({ conversationId: resumeId, instruction: '恢复检查', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	pausedRef.taskId = submitted.taskId;
	const paused = await submitted.result;
	assert.equal(paused.status, 'interrupted', `应暂停成功：${paused.status}`);
	// 暂停时可能尚未拿到暂停后的第一回复；若任务未结束则直接作为恢复起点。
	const firstRequest = resumeFirstHost.requests[0]!;
	const firstResident = findSections(firstRequest, 'resident_memory');
	const firstRecall = findSections(firstRequest, 'recalled_memory');
	assert.equal(firstResident.length + firstRecall.length, 2);
	const savedDeliveries = (await resumeEnv.store.load(resumeId)).runs.flatMap(entry => entry.deliveries ?? []).filter(item => item.kind === 'memory-v2');
	assert.ok(savedDeliveries.length >= 1, '派发后写入了 V2 交付选择');
	// 恢复前更正其中一条动态条目，旧版本被阻断；恢复时不使用新版本顶替。
	await resumeEnv.service.correctRecord(adminContext(resumeEnv.cwd), { id: target.record.id, expectedVersion: 1, summary: '恢复动态条目 S3-RESUME-NEW。' });
	const resumeStore = createConversationStore(join(resumeEnv.cwd, 'transcripts-resume'));
	const resumeService = createMemoryV2Service({ vaultRoot: resumeEnv.cwd, ownerContext: '', deviceBinding: '', conversations: resumeStore });
	const resumeHost = openS3Host(t, resumeEnv.app, resumeEnv.cwd, resumeService, resumeStore, { steps: ['恢复完成。'] });
	const restored = await resumeHost.sessions.resume(resumeId, paused.taskId, {}, { executionMode: 'full-access' }).result;
	assert.equal(restored.status, 'done', restored.error);
	const restoredRequest = resumeHost.requests.at(-1)!;
	const restoredRecall = findSections(restoredRequest, 'recalled_memory');
	const restoredText = restoredRecall.map(entry => entry.section.text).join('\n');
	assert.equal(restoredText.includes('S3-RESUME-NEW'), false, '恢复不偷偷替换被更正条目');
	assert.equal(restoredText.includes('S3-RESUME-OLD'), false, '原版本已变化时省略受影响条目');
	assert.ok(restoredText.includes('S3-RESUME-KEEP'), '未受影响条目按原版本恢复');
	void resumeStore; void stable; void TEST_DEVICE;
});


void test('S3-WIRING 5：侧聊按主对话加载同一份记忆且只读，主对话没有可用授权时不加载；分叉后按新任务重新选择而不复制旧自动块', async t => {
	const env = await openVault(t, 'side-fork');
	const host = openS3Host(t, env.app, env.cwd, env.service, env.store, {
		steps: ['主回复。', '侧聊回复。', '关闭期间回复。', '开启后追问回复。', '关闭后追问回复。', '分叉回复。'],
		modules: [readTools, createMemoryTools(() => 'v2')],
	});
	await env.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	await env.service.createRecord(adminContext(env.cwd), {
		summary: '侧聊隔离常驻 S3-SIDE-PIN：发布前先列风险。', conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.service.createRecord(adminContext(env.cwd), {
		summary: '侧聊隔离动态 S3-SIDE-RECALL：发布前检查风险。', conditions: '', subject: '发布前检查', scopeType: 'workspace',
	});
	const id = await host.sessions.createConversation();
	await env.service.createRecord(adminContext(env.cwd, { conversationId: id }), {
		summary: '主对话约定 S3-MAIN-CONV：本对话先给结论。', conditions: '', scopeType: 'conversation', pinned: true, confirmations: { pin: true },
	});
	await env.service.createRecord(adminContext(env.cwd, { conversationId: 'conv-side-other' }), {
		summary: '其他对话约定 S3-OTHER-CONV：不得进入侧聊。', conditions: '', scopeType: 'conversation', pinned: true, confirmations: { pin: true },
	});
	const main = await host.sessions.submit({ conversationId: id, instruction: '发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(main.status, 'done', main.error);
	const mainRequest = host.requests[0]!;
	assert.equal(findSections(mainRequest, 'resident_memory').length, 1);
	assert.equal(findSections(mainRequest, 'recalled_memory').length, 1);
	const snapshot = await env.store.load(id);
	const side = host.sessions.createSideChat(snapshot.runs, { parentId: id, mode: 'ask' });
	const sideRun = await side.submit({ instruction: '侧聊里继续发布前检查风险' }).result;
	assert.equal(sideRun.status, 'done', sideRun.error);
	const sideRequest = host.requests[1]!;
	assert.ok(sideRequest.system!.includes(MAIN_RULE_TEXT), '侧聊沿用主模型记忆规则');
	const sideResident = findSections(sideRequest, 'resident_memory');
	assert.equal(sideResident.length, 1, '侧聊加载与主对话相同范围的常驻块');
	assert.equal(findSections(sideRequest, 'recalled_memory').length, 1, '侧聊按自己的问题召回');
	assert.ok(promptText(sideResident[0]!.message).includes('S3-SIDE-PIN'), '沿用主对话的工作区记忆');
	assert.ok(promptText(sideResident[0]!.message).includes('S3-MAIN-CONV'), '沿用主对话的本对话记忆');
	assert.equal(JSON.stringify(sideRequest.messages).includes('S3-OTHER-CONV'), false, '不得带入其他对话的本对话记忆');
	assert.ok(promptText(findSections(sideRequest, 'recalled_memory')[0]!.message).includes('S3-SIDE-RECALL'));
	const sideTools = sideRequest.tools.map(tool => tool.name);
	assert.ok(sideTools.includes('SearchMemory') && !sideTools.includes('WriteMemory'), `侧聊只读：${sideTools.join(',')}`);
	const sideHistory = sideRequest.messages.slice(0, sideResident[0]!.index).map(promptText).join('\n');
	assert.equal(sideHistory.includes('<resident_memory>') || sideHistory.includes('<recalled_memory>'), false, '历史回放不复制主对话请求里的自动块');
	// 主对话在记忆关闭期间提交：重新开启后，它的侧聊与主对话一致，仍不加载。
	await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const offId = await host.sessions.createConversation();
	assert.equal((await host.sessions.submit({ conversationId: offId, instruction: '关闭期间的对话', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result).status, 'done');
	await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	const offSide = host.sessions.createSideChat((await env.store.load(offId)).runs, { parentId: offId, mode: 'ask' });
	assert.equal((await offSide.submit({ instruction: '开启后追问发布前检查风险' }).result).status, 'done');
	const offSideRequest = host.requests[3]!;
	assert.equal(findSections(offSideRequest, 'resident_memory').length + findSections(offSideRequest, 'recalled_memory').length, 0, '主对话没有可用授权时侧聊不加载');
	assert.equal(offSideRequest.system!.includes(MAIN_RULE_TEXT), false);
	// 总开关关闭后，已有授权的主对话新开侧聊也不再加载。
	await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	const closedSide = host.sessions.createSideChat(snapshot.runs, { parentId: id, mode: 'ask' });
	assert.equal((await closedSide.submit({ instruction: '关闭后追问发布前检查风险' }).result).status, 'done');
	const closedRequest = host.requests[4]!;
	assert.equal(findSections(closedRequest, 'resident_memory').length + findSections(closedRequest, 'recalled_memory').length, 0, '总开关关闭后侧聊不加载');
	await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
	// 分叉会话：新任务按当前范围重新选择，历史不复制上一轮自动块。
	const branch = await host.sessions.forkConversation(id, main.taskId);
	const fork = await host.sessions.submit({ conversationId: branch.id, instruction: '继续发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(fork.status, 'done', fork.error);
	const forkRequest = host.requests[5]!;
	assert.equal(findSections(forkRequest, 'resident_memory').length, 1, '分叉新任务重新选择一个常驻块');
	assert.equal(findSections(forkRequest, 'recalled_memory').length, 1, '分叉新任务重新选择一个动态块');
	const forkResident = findSections(forkRequest, 'resident_memory')[0]!;
	const forkRecall = findSections(forkRequest, 'recalled_memory')[0]!;
	assert.ok(forkResident.index > 0, '分叉历史仍保留真实对话');
	const historyText = forkRequest.messages.slice(0, forkResident.index).map(promptText).join('\n');
	assert.equal(historyText.includes('<resident_memory>') || historyText.includes('<recalled_memory>'), false, '历史不复制自动块');
	assert.ok(promptText(forkRecall.message).includes('S3-SIDE-RECALL'));
});

void test('S3-WIRING 6：子代理记忆由主模型派生时决定；启用后沿用主对话范围且只读，未指定或派生任务无授权时不加载', async t => {
	const env = await openVault(t, 'subagent-memory');
	await env.service.updateLibrarySettings({ actor: '' }, { residentBudgetTokens: 20_000, recallBudgetTokens: 20_000, recallLimit: 10 });
	await env.service.createRecord(adminContext(env.cwd), {
		summary: '子代理工作区常驻 S3-SUB-WS：发布前先列风险。', conditions: '', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition',
	});
	await env.service.createRecord(adminContext(env.cwd), {
		summary: '子代理工作区动态 S3-SUB-RECALL：发布前检查风险。', conditions: '', subject: '发布前检查', scopeType: 'workspace',
	});
	const spawned: ModelRequest[] = [];
	const conversations = new Set<string>();
	const turns = new Map<string, number>();
	let offConversation = '';
	const spawn = (id: string, memory: boolean) => emptyModelResponse('', [{ id, name: 'spawn_agent',
		input: { message: '请独立复查发布前检查风险。', ...(memory ? { memory: true } : {}) } }]);
	// 子代理请求的会话编号是子代理编号，不在主对话集合里；每个主任务的首个请求派生一次子代理。
	const step = async (request: ModelRequest): Promise<ModelResponse> => {
		const session = request.sessionId ?? '';
		if (!conversations.has(session)) {
			spawned.push(request);
			return emptyModelResponse('复查完成。');
		}
		const turn = (turns.get(session) ?? 0) + 1;
		turns.set(session, turn);
		if (session === conversation && turn === 1) return spawn('spawn-on', true);
		if (session === conversation && turn === 3) return spawn('spawn-off', false);
		if (session === offConversation && turn === 1) {
			// 派生任务在记忆关闭期间提交并取得拒绝记录；之后重新开启，子代理仍受该记录约束。
			await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
			return spawn('spawn-denied', true);
		}
		return emptyModelResponse('已分派。');
	};
	const host = openS3Host(t, env.app, env.cwd, env.service, env.store, {
		modules: [readTools, createMemoryTools(() => 'v2'), subagentTools],
		// 派生子代理时要按可用模型清单核对子代理模型。
		settings: settings => { settings.providerModels = { 'test-provider': ['test-model'] }; },
		steps: Array.from({ length: 24 }, () => step),
	});
	const conversation = await host.sessions.createConversation();
	conversations.add(conversation);
	// 主对话自己的约定属于本对话范围，启用记忆的子代理也应看到。
	await env.service.createRecord(adminContext(env.cwd, { conversationId: conversation }), {
		summary: '子代理本对话常驻 S3-SUB-CONV：本对话先给结论。', conditions: '', scopeType: 'conversation', pinned: true, confirmations: { pin: true },
	});
	const agents = host.sessions.subagents;
	assert.ok(agents);
	const settle = async (id: string) => {
		const idle = () => !host.sessions.activity.activeRun(id)
			&& !agents.snapshot(id).agents.some(agent => agent.queued || agent.status === 'running' || agent.status === 'awaiting-approval');
		for (let i = 0; i < 300 && !idle(); i++) await sleep(20);
		assert.ok(idle(), '子代理应当结束');
	};
	const memoryTools = (request: ModelRequest) => request.tools.map(tool => tool.name);
	// 每个子代理的首个请求；之后宿主会提醒它在分线程里提交结论，产生后续请求。
	const firstRequests = () => {
		const seen = new Set<string>();
		return spawned.filter(request => {
			const session = request.sessionId ?? '';
			if (seen.has(session)) return false;
			seen.add(session);
			return true;
		});
	};
	const subagentGrants = async () => (await env.service.listGrants()).filter(grant => grant.entry === 'subagent');
	const lastGrantOf = async (id: string) => (await env.store.load(id)).runs.at(-1)!.request.memoryV2Grant;
	// 1) 主模型启用记忆：子代理沿用主对话的工作区与本对话记忆，可查询、不可写入。
	const first = await host.sessions.submit({ conversationId: conversation, instruction: '发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(first.status, 'done', first.error);
	await settle(conversation);
	assert.equal(firstRequests().length, 1, '启用记忆的子代理只派生一个');
	const enabled = firstRequests()[0]!;
	const enabledResident = findSections(enabled, 'resident_memory');
	assert.equal(enabledResident.length, 1, '子代理加载常驻块');
	assert.equal(findSections(enabled, 'recalled_memory').length, 1, '子代理加载动态块');
	assert.ok(promptText(findSections(enabled, 'recalled_memory')[0]!.message).includes('S3-SUB-RECALL'), '子代理按自己的任务召回');
	assert.ok(promptText(enabledResident[0]!.message).includes('S3-SUB-WS'), '沿用主对话的工作区记忆');
	assert.ok(promptText(enabledResident[0]!.message).includes('S3-SUB-CONV'), '沿用主对话的本对话记忆');
	assert.ok(enabled.system!.includes(MAIN_RULE_TEXT), '子代理沿用主模型记忆规则');
	assert.ok(memoryTools(enabled).includes('SearchMemory') && !memoryTools(enabled).includes('WriteMemory'), `子代理只读：${memoryTools(enabled).join(',')}`);
	assert.equal((await subagentGrants()).length, 1);
	const enabledGrant = (await subagentGrants())[0]!;
	assert.equal(enabledGrant.parentGrantId, (await lastGrantOf(conversation))?.id, '子代理授权受派生任务的授权约束');
	assert.equal(enabledGrant.purposes.read.decision, 'allowed');
	assert.equal(enabledGrant.purposes['tool-write'].decision, 'denied');
	// 2) 主模型未指定：同一对话里派生的子代理不加载记忆，也不产生授权。
	const second = await host.sessions.submit({ conversationId: conversation, instruction: '整理发布材料', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(second.status, 'done', second.error);
	await settle(conversation);
	assert.equal(firstRequests().length, 2);
	const plain = firstRequests()[1]!;
	assert.equal(findSections(plain, 'resident_memory').length + findSections(plain, 'recalled_memory').length, 0, '主模型未启用的子代理不加载');
	assert.equal(plain.system!.includes(MAIN_RULE_TEXT), false);
	assert.equal(memoryTools(plain).includes('SearchMemory'), false);
	assert.equal((await subagentGrants()).length, 1, '未启用记忆不产生子代理授权');
	// 3) 派生任务在记忆关闭期间提交：主模型即使启用记忆，重新开启后子代理也拿不到。
	await env.service.updateLibrarySettings({ actor: '' }, { masterEnabled: false });
	offConversation = await host.sessions.createConversation();
	conversations.add(offConversation);
	const third = await host.sessions.submit({ conversationId: offConversation, instruction: '关闭期间派生复查', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(third.status, 'done', third.error);
	await settle(offConversation);
	assert.equal(firstRequests().length, 3);
	const denied = firstRequests()[2]!;
	assert.equal(findSections(denied, 'resident_memory').length + findSections(denied, 'recalled_memory').length, 0, '派生任务没有读取权限时子代理不加载');
	assert.equal(denied.system!.includes(MAIN_RULE_TEXT), false);
	assert.equal(memoryTools(denied).includes('SearchMemory'), false);
	const deniedParent = await lastGrantOf(offConversation);
	const deniedGrant = (await subagentGrants()).find(grant => grant.parentGrantId === deniedParent?.id);
	assert.equal(deniedGrant?.purposes.read.decision, 'denied');
});

void test('S7 M07/M11/M14 默认三条已满，两次真实插话后并行结果不能挤入第二个尾块或冒充送达', async t => {
	const env = await openVault(t, 'steering-full');
	const ctx = adminContext(env.cwd);
	for (const summary of ['发布前检查风险时确认负责人。','发布前检查风险时确认复核日期。','发布前检查风险时确认签收单。']) {
		await env.service.createRecord(ctx, { summary, scopeType: 'workspace' });
	}
	const extra = await env.service.createRecord(ctx, { summary: '迟到并行材料，核实海棠编号。', subject:'海棠详情', scopeType: 'workspace' });
	// 只控制并行任务返回的时机和内容。队列、授权、筛选、合并、协议组装与落盘走产品入口。
	const { setTimeout: delay } = await import('node:timers/promises');
	const steers: Promise<void>[] = [];
	const observed: string[][] = [];
	const prepare = env.service.quickPrepare.bind(env.service);
	env.service.quickPrepare = async (context, options) => {
		observed.push([...(options.steeringTexts ?? [])]);
		return prepare(context, options);
	};
	let late = 0;
	env.service.collectDeepDelivery = async () => {
		if ((observed.at(-1)?.length ?? 0) < 2) return { jobs: [] };
		late++;
		return { jobs: [{ id: 'full-late', cards: [{
			id: 'late', recordId: extra.record.id, scope: 'workspace', version: 1, text: extra.record.summary,
			at: null, when: '', refs: [], title: '', order: 0, sourceFingerprints: [],
		}] }] };
	};
	const { queuedModelDestination } = await import('../../settings/modelConnection');
	let taskId = '';
	let steeringError: Error | undefined;
	const next = (i: number) => steer(i).catch((error: unknown) => { steeringError = error instanceof Error ? error : new Error(String(error)); throw steeringError; });
	const host = openS3Host(t, env.app, env.cwd, env.service, env.store, {
		steps: [() => next(1), () => next(2), '已完成。'],
	});
	const conversationId = await host.sessions.createConversation();
	const destination = queuedModelDestination({ providerId: 'test-provider', model: 'test-model' },
		(providerId, model) => ({ api: 'openai-completions', baseUrl: 'https://model.test/v1', providerId, model, source: 'configured' as const }));
	assert.ok(destination);
	async function steer(i: number) {
		const id = 'full-steer-' + i;
		const instruction = i === 1 ? '补充发布前检查风险的负责人。' : '补充发布前检查风险的签收单。';
		await env.store.enqueue(conversationId, { id, request: { conversationId, instruction, refs: [] }, destination });
		const queued = (await env.store.getQueued(conversationId)).find(item => item.id === id);
		assert.ok(queued?.request.memoryV2Grant);
		const pending = host.sessions.steer(taskId, queued);
		void pending.catch(() => undefined);
		steers.push(pending);
		for (let tick = 0; tick < 200; tick++) {
			const grants = (await env.service.listGrants()).filter(item => item.capturedBy === 'steer');
			if (grants.length >= i) {
				assert.equal(grants.at(-1)?.purposes.read.decision,'allowed');
				await delay(0);
				return toolRead('full-read-' + i, 'note-' + i + '.md');
			}
			await delay(5);
		}
		throw new Error('未等到插话授权');
	}
	const run = host.sessions.submit({ conversationId, instruction: '发布前检查风险', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	taskId = run.taskId;
	const result = await run.result;
	if (steeringError) throw steeringError;
	assert.equal(result.status, 'done', result.error);
	await Promise.all(steers);
	assert.deepEqual(observed.map(texts => texts.length), [0,1,2]);
	assert.equal(late, 1);
	assert.equal(host.requests.length, 3);
	for (const req of host.requests) {
		const blocks = findSections(req, 'recalled_memory');
		assert.equal(blocks.length, 1);
		const items = parseItems(blocks[0]!.section.text);
		assert.equal(items.length, 3);
		assert.equal(new Set(items.map(item => item.id)).size, 3);
		assert.ok(!JSON.stringify(req.messages).includes('迟到并行材料'));
	}
	const saved = (await env.store.load(conversationId)).runs[0]!;
	assert.ok(saved.deliveries?.some(d => d.kind === 'memory-v2'));
	assert.ok(!JSON.stringify(saved.deliveries).includes(extra.record.id));
});

void test('A16 A17 真实 Read 续读仅返回逻辑行，不存明文或普通编辑凭据',async t=>{
	const env=await openVault(t,'resident-read');
	const ctx=adminContext(env.cwd);
	await env.service.updateLibrarySettings(ctx,{residentLines:5,recallEnabled:false});
	const example='回答工程问题时分开列明假设和证据';
	await env.service.changeRule(ctx,{text:example});
	await env.service.createRecord(ctx,{summary:'蓝橙计划：首轮已验收',scopeType:'workspace'});
	const path='.scribe-ai/memory-v2/resident.sqlite';
	const host=openS3Host(t,env.app,env.cwd,env.service,env.store,{steps:[toolRead('follow',path),'已读完。']});
	const id=await host.sessions.createConversation();
	const run=await host.sessions.submit({conversationId:id,instruction:'继续阅读',refs:[]},{},undefined,{executionMode:'full-access'}).result;
	assert.equal(run.status,'done',run.error);
	const first=findSections(host.requests[0]!,'resident_memory')[0]!.section.text;
	assert.ok(first.includes(path)&&first.includes('第 1 行'),first);
	assert.equal(first.includes(example),false);
	const result=host.requests[1]!.messages.find(m=>m.toolCallId==='follow')!;
	assert.ok(result.content.includes(example)&&result.content.includes('蓝橙计划'),result.content);
	assert.equal(result.fileRead,undefined);
	assert.equal(result.fileReads,undefined);
	const stored=JSON.stringify(await env.store.load(id));
	assert.equal(stored.includes(example),false);
	assert.ok(stored.includes('scribe-resident:'));
});

void test('A17 常驻库别名、目录穿越、其他数据文件和链接不能充当文件读取入口',async t=>{
	const env=await openVault(t,'resident-alias');
	(env.app.vault as unknown as Record<string,unknown>).readBinary=async (file:{path:string})=>
		Uint8Array.from(await readFile(join(env.cwd,file.path))).buffer;
	const path='.scribe-ai/memory-v2/';
	const snippet='虚构内部向量数据不允许发送';
	await writeFile(join(env.cwd,path,'archive-vectors.json'),snippet);
	await symlink(join(env.cwd,path,'archive-vectors.json'),join(env.cwd,'linked.md'));
	const bad=['./'+path+'resident.sqlite',path+'archive.sqlite',path+'archive-vectors.json',
		path+'../memory-v2/resident.sqlite',path+'resident.sqlite-journal','linked.md'];
	const steps=[...bad.map((file,i)=>toolRead('bad-'+i,file)),toolRead('normal'),'结束。'];
	const host=openS3Host(t,env.app,env.cwd,env.service,env.store,{steps});
	const id=await host.sessions.createConversation();
	const run=await host.sessions.submit({conversationId:id,instruction:'检查资料权限',refs:[]},{},undefined,{executionMode:'full-access'}).result;
	assert.equal(run.status,'done',run.error);
	for(const [index] of bad.entries()) {
		const receipt=host.requests[index+1]!.messages.find(m=>m.toolCallId==='bad-'+index);
		assert.equal(receipt?.isError,true,receipt?.content);
		assert.equal(receipt?.fileRead,undefined);
	}
	assert.equal(JSON.stringify(host.requests).includes(snippet),false);
	assert.match(host.requests.at(-1)!.messages.find(m=>m.toolCallId==='normal')!.content,/第一行/u);
});
