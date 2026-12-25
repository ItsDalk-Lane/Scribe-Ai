import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { conversationStore, makeService, ownerContext, seedConversation, tempVault, TEST_OWNER } from '../../orchestration/memoryV2/tests/fixtures';
import type { MemoryV2Context } from '../../orchestration/memoryV2/types';
import type { ModelResponse } from '../../types';

const MAIN_RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};
const DEEP_RECIPIENT = {
	providerId: 'deep-fixture', model: 'deep-model', protocol: 'anthropic-messages',
	baseUrl: 'https://deep.example/v1', fingerprint: 'fp-deep-fixture',
};

async function setupMountedPanel(t: Parameters<typeof makeService>[0], suffix: string, factText: string, cardSummary: string) {
	const vault = await tempVault(t);
	await writeFile(join(vault, 'note.md'), '# 虚构笔记\n');
	const store = conversationStore(vault);
	const { id: conversationId, taskId } = await seedConversation(vault, {
		id: `conv-${suffix}`,
		taskId: `task-${suffix}`,
		instruction: `准备外发周报 ${suffix}`,
		messages: [
			{ role: 'user', content: `准备外发周报 ${suffix}` },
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
		summary: cardSummary, eventDate: '2026-06-08', kind: 'episode', scopeType: 'workspace', sourceIds: [receipt.id],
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
	const resolvedWorkspace = await service.resolveWorkspace(ctx.workspace);
	return { vault, service, ctx, grant, jobId, record: record.record, receipt, conversationId, taskId, workspaceKey: resolvedWorkspace.key };
}

async function eventually(check: () => void, timeoutMs = 800): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let failure: unknown;
	while (Date.now() < deadline) {
		try { check(); return; } catch (error) { failure = error; }
		await delay(10);
	}
	if (failure instanceof Error) throw failure;
	if (failure) throw new Error('eventually check failed');
}

void test('S4-FIX4-6a：同一已挂载 DeepMemoryPanel 在遗忘条目、关闭总开关、关闭深度授权、屏蔽来源、中途收窄授权及切换范围后实时清除已显示事实与卡片', async t => {
	mockModalHost(t);
	const { DeepMemoryPanel } = await import('../memoryV2/DeepMemoryPanel');

	const actions: { name: string; trigger: (setup: Awaited<ReturnType<typeof setupMountedPanel>>) => Promise<void> }[] = [
		{ name: 'forget-selected', trigger: async setup => { await setup.service.forgetRecord(setup.ctx, { id: setup.record.id, expectedVersion: 1 }); } },
		{ name: 'master-off', trigger: async setup => { await setup.service.updateLibrarySettings(ownerContext(), { masterEnabled: false }); } },
		{ name: 'deep-auth-off', trigger: async setup => { await setup.service.updateLibrarySettings(ownerContext(), { deepAuthorized: false }); } },
		{ name: 'deep-disabled', trigger: async setup => { await setup.service.updateLibrarySettings(ownerContext(), { deepEnabled: false }); } },
		{ name: 'source-blocked', trigger: async setup => { await setup.service.blockSource(setup.ctx, { sourceId: setup.receipt.id, reason: 'fix4-block' }); } },
		{ name: 'record-edited', trigger: async setup => { await setup.service.correctRecord(setup.ctx, { id: setup.record.id, expectedVersion: 1, summary: '已更正的周报规则摘要。' }); } },
		{ name: 'grant-revoked', trigger: async setup => { await setup.service.revokeGrant(setup.ctx, { grantId: setup.grant.id, purposes: ['deep'], reason: 'fix4-revoke' }); } },
		{ name: 'steer-narrow', trigger: async setup => {
			await setup.service.captureGrant(ownerContext(), {
				request: { conversationId: setup.conversationId, instruction: '本轮不要使用记忆', refs: [] },
				entry: 'agent', capturedBy: 'steer', parentGrant: setup.grant, workspace: setup.ctx.workspace!,
				recipient: MAIN_RECIPIENT, taskId: setup.taskId, targetVersion: setup.ctx.targetVersion, deepAuthorized: false,
			});
		} },
	];

	for (const item of actions) {
		const fact = `已挂载面板事实-${item.name}-FIX4-P1`;
		const card = `外发周报只列风险-${item.name}-FIX4-C1。`;
		const setup = await setupMountedPanel(t, `fix4-${item.name}`, fact, card);
		const services = {
			app: { vault: { adapter: { getBasePath: () => setup.vault } } },
			localState: { memoryScope: TEST_OWNER },
			memoryV2: setup.service,
		} as never;
		const view = renderInDom(t, <DeepMemoryPanel services={services} conversationId={setup.conversationId} taskId={setup.taskId}
			{...({ chatWorkspace: { mode: 'vault', path: setup.vault } })} />);
		await eventually(() => {
			const text = view.container.textContent ?? '';
			assert.ok(text.includes(fact), `${item.name} 初始应显示事实`);
			assert.ok(text.includes(card), `${item.name} 初始应显示卡片`);
		});

		// 在同一已挂载组件内执行变更，不得依赖重新打开面板。
		await item.trigger(setup);
		assert.equal((await setup.service.getDeepJobResult(setup.ctx, setup.jobId))?.status, 'stale', `${item.name} 服务应返回 stale`);
		await eventually(() => {
			const text = view.container.textContent ?? '';
			assert.equal(text.includes(fact), false, `${item.name} 变更后已挂载面板不得继续显示原事实`);
			assert.equal(text.includes(card), false, `${item.name} 变更后已挂载面板不得继续显示原卡片`);
			assert.ok(view.container.querySelector('.scribe-deep-memory-stale'), `${item.name} 应显示失效提示`);
		});
	}

	// 作用范围改变（同一已挂载面板从工作区切换为普通对话）也须实时清除旧事实与卡片。
	const scopeFact = '作用范围切换实时清除事实-FIX4-SCOPE-1';
	const scopeCard = '外发周报只列风险-作用范围切换-FIX4-SCOPE-1。';
	const scopeSetup = await setupMountedPanel(t, 'fix4-panel-scope', scopeFact, scopeCard);
	const scopeServices = {
		app: { vault: { adapter: { getBasePath: () => scopeSetup.vault } } },
		localState: { memoryScope: TEST_OWNER },
		memoryV2: scopeSetup.service,
	} as never;
	const scopeView = renderInDom(t, <DeepMemoryPanel services={scopeServices} conversationId={scopeSetup.conversationId} taskId={scopeSetup.taskId}
		{...({ chatWorkspace: { mode: 'vault', path: scopeSetup.vault } })} />);
	await eventually(() => {
		const text = scopeView.container.textContent ?? '';
		assert.ok(text.includes(scopeFact) && text.includes(scopeCard));
	});
	scopeView.rerender(<DeepMemoryPanel services={scopeServices} conversationId={scopeSetup.conversationId} taskId={scopeSetup.taskId} dialog />);
	await eventually(() => {
		const text = scopeView.container.textContent ?? '';
		assert.equal(text.includes(scopeFact), false, '作用范围改变后已挂载面板不得继续显示原事实');
		assert.equal(text.includes(scopeCard), false, '作用范围改变后已挂载面板不得继续显示原卡片');
		assert.ok(scopeView.container.querySelector('.scribe-deep-memory-stale'), '作用范围改变后应显示失效提示');
	});
});

void test('S4-FIX4-6b：DeepMemoryPanel 防止早先较慢的异步刷新覆盖后到的失效状态', async t => {
	mockModalHost(t);
	const { DeepMemoryPanel } = await import('../memoryV2/DeepMemoryPanel');
	const fact = '异步乱序竞态事实-FIX4-RACE-9Z';
	const card = '外发周报只列风险-异步乱序竞态-FIX4-RACE-9Z。';
	const setup = await setupMountedPanel(t, 'fix4-race', fact, card);

	const originalGet = setup.service.getDeepJobResultForTask.bind(setup.service);
	let callCount = 0;
	let releaseSlowFirst!: () => void;
	let slowFirstStarted!: () => void;
	const slowStarted = new Promise<void>(resolve => { slowFirstStarted = resolve; });
	const wrappedService = setup.service;
	wrappedService.getDeepJobResultForTask = async input => {
		const seq = ++callCount;
		const result = await originalGet(input);
		if (seq === 1) {
			slowFirstStarted();
			await new Promise<void>(resolve => { releaseSlowFirst = resolve; });
		}
		return result;
	};
	const services = {
		app: { vault: { adapter: { getBasePath: () => setup.vault } } },
		localState: { memoryScope: TEST_OWNER },
		memoryV2: wrappedService,
	} as never;

	const view = renderInDom(t, <DeepMemoryPanel services={services} conversationId={setup.conversationId} taskId={setup.taskId}
		{...({ chatWorkspace: { mode: 'vault', path: setup.vault } })} />);
	await slowStarted;
	// 在第 1 次刷新仍在途且结果是 ok 时，遗忘条目触发第 2 次快速刷新并得到 stale。
	await setup.service.forgetRecord(setup.ctx, { id: setup.record.id, expectedVersion: 1 });
	await eventually(() => {
		assert.ok(view.container.querySelector('.scribe-deep-memory-stale'), '新状态应已显示 stale');
	});
	// 放行早先较慢且结果为 ok 的第 1 次刷新：绝不能把旧事实写回面板。
	releaseSlowFirst();
	await delay(40);
	const finalText = view.container.textContent ?? '';
	assert.equal(finalText.includes(fact), false, '早先异步刷新不得覆盖新状态重新显示旧事实');
	assert.equal(finalText.includes(card), false, '早先异步刷新不得覆盖新状态重新显示旧卡片');
	assert.ok(view.container.querySelector('.scribe-deep-memory-stale'));
});

void test('S4-FIX4-6c：撤权通知先清除已显示的材料，即使后续读取尚未返回', async t => {
	mockModalHost(t);
	const { DeepMemoryPanel } = await import('../memoryV2/DeepMemoryPanel');
	const fact = '撤权期间保密事实-FIX4-6C';
	const card = '外发周报只列风险-撤权期间保密卡片-FIX4-6C';
	const setup = await setupMountedPanel(t, 'fix4-block-refresh', fact, card);
	const services = {
		app: { vault: { adapter: { getBasePath: () => setup.vault } } },
		localState: { memoryScope: TEST_OWNER }, memoryV2: setup.service,
	} as never;
	const view = renderInDom(t, <DeepMemoryPanel services={services} conversationId={setup.conversationId} taskId={setup.taskId}
		chatWorkspace={{ mode: 'vault', path: setup.vault }} />);
	await eventually(() => assert.ok(view.container.textContent?.includes(fact)));
	const list = setup.service.listDeepJobs.bind(setup.service);
	let resume!: () => void;
	const gate = new Promise<void>(resolve => { resume = resolve; });
	setup.service.listDeepJobs = async ctx => { await gate; return list(ctx); };
	try {
		await setup.service.updateLibrarySettings(ownerContext(), { deepAuthorized: false });
		await eventually(() => {
			assert.ok(!view.container.textContent?.includes(fact));
			assert.ok(!view.container.textContent?.includes(card));
		});
	} finally {
		resume();
	}
	await eventually(() => assert.ok(view.container.querySelector('.scribe-deep-memory-stale')));
});
