import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { conversationStore, makeService, ownerContext, seedConversation, tempVault, TEST_OWNER } from '../../orchestration/memoryV2/tests/fixtures';
import type { MemoryV2Context } from '../../orchestration/memoryV2/types';
import type { ModelResponse } from '../../types';
import { setTimeout as delay } from 'node:timers/promises';

const MAIN_RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};
const DEEP_RECIPIENT = {
	providerId: 'deep-fixture', model: 'deep-model', protocol: 'anthropic-messages',
	baseUrl: 'https://deep.example/v1', fingerprint: 'fp-deep-fixture',
};

async function setupParallelPanel(t: Parameters<typeof makeService>[0], suffix: string, factText: string) {
	const vault = await tempVault(t);
	await writeFile(join(vault, 'note.md'), '# 虚构笔记\n');
	const store = conversationStore(vault);
	const { id: conversationId, taskId } = await seedConversation(vault, {
		id: `conv-${suffix}`,
		taskId: `task-${suffix}`,
		instruction: `准备外发周报：只列风险 ${suffix}`,
		messages: [
			{ role: 'user', content: `准备外发周报：只列风险 ${suffix}` },
			{ role: 'assistant', content: '', toolCalls: [{ id: `call-${suffix}`, name: 'Bash', input: { command: 'npm test' } }] },
			{ role: 'tool', toolCallId: `call-${suffix}`, toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success' },
			{ role: 'assistant', content: '完成。' },
		],
	});
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: () => ({ allowed: true }),
		deep: {
			parallel: true,
			resolveReceiver: () => DEEP_RECIPIENT,
			send: async request => {
				await request.beforeSend?.('https://deep.example/v1/messages');
				await request.onTransmission?.('https://deep.example/v1/messages');
				await request.onDispatch?.('https://deep.example/v1/messages', 0);
				const raw = request.messages[0]!.content;
				const payload = JSON.parse(raw.slice(raw.indexOf('\n') + 1)) as { items: { id: string }[] };
				return {
					content: JSON.stringify({
						selected: [payload.items[0]!.id],
						facts: [{ text: factText, ids: [payload.items[0]!.id] }],
						inferences: [], gaps: [], advice: '',
					}),
					toolCalls: [], stopReason: 'end', raw: {},
				} as unknown as ModelResponse;
			},
		},
	});
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true, deepEnabled: true, deepAuthorized: true });
	const ctx: MemoryV2Context = {
		actor: TEST_OWNER, entry: 'agent', workspace: { mode: 'vault', path: vault }, conversationId, taskId,
		targetVersion: `tv-${suffix}`, recipient: MAIN_RECIPIENT,
	};
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId, taskId, callId: `call-${suffix}` });
	const record = await service.createRecord(ctx, {
		summary: `外发周报只列风险 ${suffix}。`, eventDate: '2026-06-08', kind: 'episode', scopeType: 'workspace', sourceIds: [receipt.id],
	});
	const grant = await service.captureGrant(ownerContext(), {
		request: { conversationId, instruction: '核实外发周报规则', refs: [] }, entry: 'agent', capturedBy: 'submit',
		recipient: MAIN_RECIPIENT, workspace: ctx.workspace!, taskId, targetVersion: ctx.targetVersion,
		deepAuthorized: true, deepRecipient: DEEP_RECIPIENT,
	});
	const accepted = await service.search(ctx, { mode: 'deep', query: `外发周报 ${suffix}` }, { grant, instruction: '核实', parallelDeep: true });
	assert.equal(accepted.status, 'pending', JSON.stringify(accepted));
	const jobId = accepted.job!;
	for (let i = 0; i < 100; i++) {
		const info = await service.getDeepJob(ctx, jobId);
		if (info?.status === 'done' || info?.status === 'failed' || info?.status === 'stale') break;
		await delay(5);
	}
	return { vault, service, ctx, grant, jobId, record, conversationId, taskId };
}

async function eventually(check: () => void, timeoutMs = 1200): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let failure: unknown;
	while (Date.now() < deadline) {
		try { check(); return; } catch (error) { failure = error; }
		await delay(10);
	}
	if (failure instanceof Error) throw failure;
	if (failure) throw new Error('eventually check failed');
}

void test('S4-FIX3-6a：真实并行深度结果在有效任务面板中可见，任务释放后失效', async t => {
	mockModalHost(t);
	const { DeepMemoryPanel } = await import('../memoryV2/DeepMemoryPanel');
	const fact = '真实面板非空事实-FIX3-PANEL-11AA';
	const setup = await setupParallelPanel(t, 'fix3-panel', fact);
	const full = await setup.service.getDeepJobResult(setup.ctx, setup.jobId);
	assert.equal(full?.status, 'ok', JSON.stringify(full));
	assert.ok(full.analysis?.facts.some(item => item.text === fact), '服务接口应返回非空事实');
	const services = {
		app: { vault: { adapter: { getBasePath: () => setup.vault } } },
		localState: { memoryScope: TEST_OWNER },
		memoryV2: setup.service,
	} as never;
	const view = renderInDom(t, <DeepMemoryPanel services={services} conversationId={setup.conversationId} taskId={setup.taskId}
		{...({ chatWorkspace: { mode: 'vault', path: setup.vault } })} />);
	await eventually(() => assert.match(view.container.textContent ?? '', new RegExp(fact, 'u')));
	setup.service.releaseDeepTask(setup.ctx);
	await eventually(() => {
		assert.equal(view.container.textContent?.includes(fact) ?? false, false, '任务释放后事实必须从面板消失');
	});
});

void test('S4-FIX3-6b：真实任务面板在深度授权撤销后失效', async t => {
	mockModalHost(t);
	const { DeepMemoryPanel } = await import('../memoryV2/DeepMemoryPanel');
	const fact = '真实面板撤权事实-FIX3-PANEL-22BB';
	const setup = await setupParallelPanel(t, 'fix3-panel-revoke', fact);
	const services = {
		app: { vault: { adapter: { getBasePath: () => setup.vault } } },
		localState: { memoryScope: TEST_OWNER },
		memoryV2: setup.service,
	} as never;
	const view = renderInDom(t, <DeepMemoryPanel services={services} conversationId={setup.conversationId} taskId={setup.taskId}
		{...({ chatWorkspace: { mode: 'vault', path: setup.vault } })} />);
	await eventually(() => assert.match(view.container.textContent ?? '', new RegExp(fact, 'u')));
	await setup.service.revokeGrant(setup.ctx, { grantId: setup.grant.id, purposes: ['deep'], reason: 'fix3-panel-revoke' });
	await eventually(() => {
		assert.equal(view.container.textContent?.includes(fact) ?? false, false, '撤权后事实必须从面板消失');
	});
});
