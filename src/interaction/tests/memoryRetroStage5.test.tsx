import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { createSharedCompressedFixture, createStage5Harness, STAGE5_CANDIDATE } from './memoryStage5Fixture';

configure({ getElementError: message => new Error(message ?? 'element not found') });

void test('历史复盘先预览再确认：真实压缩会话、变化强制重预览、预计用量与确认入队；经验以临时 memories 召回且原话不自动注入', async (t) => {
	mockModalHost(t);
	const { HistoryRetrospectiveContent } = await import('../memory/MemoryHistoryPreview');
	const { createMemoryRetrospectiveService } = await import('../../orchestration/memory/retrospective');
	const { createMemoryRetrospectiveStateStore } = await import('../../orchestration/memory/retrospectiveState');
	const { normalizeMemoryRetrospectiveSettings, normalizeMemorySettings } = await import('../../orchestration/memory/settings');
	const { createConversationSourceRef } = await import('../../orchestration/memory/sources');
	const { createContextBuilder, taskMessage } = await import('../../orchestration/context/contextBuilder');
	const { promptText } = await import('../../orchestration/context/promptXml');
	const { createTask } = await import('../../orchestration/taskManager');
	const { createReadDelivery } = await import('../../runtime/readDelivery');
	const harness = await createStage5Harness(t);
	const compressed = await createSharedCompressedFixture(t, harness.root);
	// 确认会话确实经过共享正文与 Brotli 归档后由 ConversationStore 还原。
	assert.equal(compressed.archive?.endsWith('.jsonl.br'), true);
	assert.equal(compressed.sharedEncoded, true, '共享正文压缩后仍可还原');
	const restored = await compressed.store.load(compressed.id);
	assert.equal(restored.runs[0]?.state.taskId, compressed.taskId);
	assert.equal(restored.runs[0]?.state.messages[0]?.content, compressed.instruction);
	assert.match(restored.runs[0]?.state.messages[2]?.content ?? '', /9 tests passed/u);
	const stateStore = createMemoryRetrospectiveStateStore();
	const service = createMemoryRetrospectiveService({
		vaultRoot: harness.root, memory: harness.memory, conversationStore: compressed.store,
		masterEnabled: () => harness.settings.memory?.enabled === true,
		settings: () => harness.settings.memory?.retrospective,
		models: harness.models, isModelAvailable: () => true,
		receiverIdentity: () => 'stage5-receiver',
		state: stateStore, now: () => Date.now(),
	});
	t.after(() => service.dispose());
	await service.refresh();
	harness.services.memoryRetrospective = service;
	(harness.services.orchestration as unknown as { conversations: unknown }).conversations = compressed.store;
	(harness.services as unknown as { retrieval: { authorizeMemorySource: () => Promise<{ allowed: boolean; permanent: boolean }> } }).retrieval.authorizeMemorySource = async () => ({ allowed: true, permanent: false });
	let queuedCallback = 0;
	const view = renderInDom(t, <HistoryRetrospectiveContent host={harness.host} close={() => undefined}
		defaultWorkspace={harness.root} workspaces={[{ path: harness.root, root: true }]} onQueued={() => { queuedCallback += 1; }} />);
	const settle = () => new Promise<void>(resolve => window.setTimeout(resolve, 120));
	const container = view.container;
	await waitFor(() => assert.match(container.textContent ?? '', /Receiver: Use each task.s original model/u));
	// 生产 React 模式下真实点击具体历史会话的勾选与取消，不能因事件对象失效而崩成空弹窗。
	await waitFor(() => assert.equal(Boolean(container.querySelector('input[aria-label="修复测试并验证"]')), true));
	const conversationCheckbox = container.querySelector<HTMLInputElement>('input[aria-label="修复测试并验证"]')!;
	dispatchInDom(() => fireEvent.click(conversationCheckbox));
	assert.equal(container.querySelector<HTMLInputElement>('input[aria-label="修复测试并验证"]')?.checked, true);
	assert.match(container.textContent ?? '', /Receiver: Use each task.s original model/u);
	dispatchInDom(() => fireEvent.click(container.querySelector<HTMLInputElement>('input[aria-label="修复测试并验证"]')!));
	assert.equal(container.querySelector<HTMLInputElement>('input[aria-label="修复测试并验证"]')?.checked, false);
	assert.match(container.textContent ?? '', /Preview first, then confirm the exact tasks/u);
	assert.match(container.textContent ?? '', /Per-call input limit 2000 bytes · daily 10 · monthly 100 calls/u);
	assert.match(container.textContent ?? '', /Older chats did not save fork origin/u);
	assert.match(container.textContent ?? '', /chats fetch originals on demand through search tools/u);
	// 首次预览：真实压缩会话中的旧任务可提炼，显示检查项、接收方与预计用量。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Preview' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Preview · 2 task\(s\)/u));
	assert.match(container.textContent ?? '', /Ready · 1 verification fact/u);
	assert.match(container.textContent ?? '', /No verifiable result or durable decision\./u);
	assert.match(container.textContent ?? '', /Unavailable/u);
	assert.match(container.textContent ?? '', /About 1 review call\(s\)/u);
	assert.match(container.textContent ?? '', /Up to 2000 input \+ 1500 output tokens per call, at most 3 attempts \(including retries\), total up to 10500 tokens/u);
	assert.match(container.textContent ?? '', /Receiver: p \/ m · https:\/\/p\.example\/v1/u, '每项展示真实接收模型与脱敏地址');
	assert.match(container.textContent ?? '', /Pricing is unavailable for this receiver/u, '缺少费率时明确提示费用未知');
	assert.match(container.textContent ?? '', /Remaining today: 10 calls · this month: 100 calls/u);
	await waitFor(() => assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Confirm and distill 1' }).disabled, false));
	// 取消勾选后选区变化，必须重新预览；主动清空后再预览不得自动全选。
	const taskCheckbox = container.querySelector<HTMLInputElement>('input[aria-label="task-old"]')!;
	assert.equal(taskCheckbox.checked, true);
	dispatchInDom(() => fireEvent.click(taskCheckbox));
	assert.match(container.textContent ?? '', /The selection or receiver changed. Preview again before confirming./u);
	assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Confirm and distill 0' }).disabled, true);
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Preview again' })));
	await settle();
	// 清空选区后重预览仍显示全部可选任务，但默认 0 项选中，可重新勾选。
	const clearedTask = container.querySelector<HTMLInputElement>('input[aria-label="task-old"]');
	assert.ok(clearedTask, '重预览仍显示任务列表');
	assert.equal(clearedTask.checked, false, '主动清空后重预览不得自动全选');
	assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Confirm and distill 0' }).disabled, true);
	// 更换接收方：切换模型会撤权，重新授权后已打开的预览仍失效，必须重新预览并确认；实际请求走新模型。
	harness.settings.memory = normalizeMemorySettings({
		...harness.settings.memory,
		retrospective: normalizeMemoryRetrospectiveSettings({ ...harness.settings.memory?.retrospective, model: { providerId: 'q', model: 'm2' }, authorized: false }),
	});
	await service.refresh();
	harness.settings.memory = normalizeMemorySettings({
		...harness.settings.memory,
		retrospective: normalizeMemoryRetrospectiveSettings({ ...harness.settings.memory?.retrospective, authorized: true }),
	});
	await service.refresh();
	// 触发组件重渲染（选区变化）后识别到接收方变化。
	const workspaceCheckbox = container.querySelector<HTMLInputElement>(`input[aria-label="Current vault · ${harness.root}"]`)!;
	dispatchInDom(() => fireEvent.click(workspaceCheckbox));
	dispatchInDom(() => fireEvent.click(workspaceCheckbox));
	await waitFor(() => assert.match(container.textContent ?? '', /Receiver: q \/ m2/u));
	assert.match(container.textContent ?? '', /The selection or receiver changed. Preview again before confirming./u);
	assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Confirm and distill 0' }).disabled, true);
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Preview again' })));
	await waitFor(() => assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Preview again' }).disabled, false));
	await waitFor(() => assert.equal(Boolean(container.querySelector<HTMLInputElement>('input[aria-label="task-old"]')), true));
	assert.equal(container.querySelector<HTMLInputElement>('input[aria-label="task-old"]')?.checked, false, '重预览保留空选区');
	dispatchInDom(() => fireEvent.click(container.querySelector<HTMLInputElement>('input[aria-label="task-old"]')!));
	await waitFor(() => assert.match(container.textContent ?? '', /The selection or receiver changed. Preview again before confirming\./u));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Preview again' })));
	await waitFor(() => assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Preview again' }).disabled, false));
	await waitFor(() => assert.equal(container.querySelector<HTMLInputElement>('input[aria-label="task-old"]')?.checked, true));
	await waitFor(() => assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Confirm and distill 1' }).disabled, false));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Confirm and distill 1' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Queued 1 task\(s\), skipped 0\./u));
	await waitFor(() => assert.equal(queuedCallback, 1));
	await service.flush();
	assert.equal(harness.models.requests.length, 1);
	const sent = harness.models.requests[0]!;
	assert.equal(sent.providerId, 'q');
	assert.equal(sent.model, 'm2');
	assert.equal(sent.usageKind, 'memory-retro');
	assert.deepEqual(sent.tools, []);
	assert.match(sent.messages[0]?.content ?? '', /\[V1\] command:/u);
	assert.match(sent.messages[0]?.content ?? '', /npm test/u);
	const persisted = JSON.stringify(await stateStore.load());
	assert.doesNotMatch(persisted, /修复测试并验证|npm test|9 tests passed|修复测试失败前/u);
	const store = await harness.memory.storeFor(harness.root);
	const experiences = await store.list({ categories: ['experience'], statuses: ['active'] });
	assert.equal(experiences.length, 1, JSON.stringify((await store.list({ includeDeleted: true, crossScope: true })).map(entry => [entry.title, entry.status]))
		+ ' ' + JSON.stringify(service.status().diagnostics));
	const entry = experiences[0]!;
	assert.equal(entry.title, STAGE5_CANDIDATE.title);
	assert.equal(entry.evidence[0]?.source.conversationId, compressed.id);
	// 真实复盘落盘后只记录限量元数据反馈，不复制记忆正文。
	const feedback = await service.feedback(compressed.id);
	assert.equal(feedback.some(item => item.taskId === compressed.taskId && item.entries.some(saved => saved.id === entry.id)), true);
	assert.doesNotMatch(JSON.stringify(feedback), /修复测试并验证|npm test|9 tests passed|修复测试失败前/u);
	// 记忆文件不重复保存用户原话与请求正文。
	const entryFile = harness.drive.files.get(entry.path) ?? '';
	assert.doesNotMatch(entryFile, /修复测试并验证|已完成修复，测试通过/u);
	// 后续新聊天自动以临时 <memories> 伪用户消息召回经验；原话不会被自动注入。
	const run = harness.memory.createRun({ workspacePath: harness.root, conversationId: 'conv-live', taskId: 'task-live' });
	t.after(() => run.dispose());
	const query = '修复测试失败前怎么定位失败用例';
	const task = createTask({ conversationId: 'conv-live', instruction: query, refs: [] });
	task.request.workspace = { mode: 'vault', path: harness.root };
	const ctx = {
		cwd: harness.root, vaultRoot: harness.root, model: { providerId: 'p', model: 'm' }, task, observer: {},
		permissions: { canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => true },
		signal: new AbortController().signal, readFiles: new Map(), readDelivery: createReadDelivery(), memory: run,
	} as unknown as Parameters<ReturnType<typeof createContextBuilder>['build']>[0];
	const request = await createContextBuilder({ all: () => [], find: () => undefined }).build(ctx, [taskMessage(task.request)], 100_000);
	const synthetic = request.messages.filter(message => message.role === 'user'
		&& message.promptSections?.some(section => section.nested?.some(child => child.tag === 'memories')));
	assert.equal(synthetic.length, 1, '经验通过临时 memories 伪用户消息提供');
	assert.match(synthetic[0]!.promptSections![0]!.nested![0]!.text, new RegExp(entry.id, 'u'));
	const rendered = request.messages.map(promptText).join('\n');
	assert.match(rendered, /<memories>/u);
	assert.doesNotMatch(rendered, /修复测试并验证|npm test/u, '原话与工具正文不在未调用工具时自动注入');
	assert.equal(request.memoryTrace?.some(item => item.origin === 'experience' && item.selected), true);
	assert.equal((await store.list({ statuses: ['active'] })).some(item => item.category === 'experience'), true);
	assert.ok(Buffer.byteLength(JSON.stringify((await compressed.store.load(compressed.id)).runs[0]?.state.messages)) > 0);
	// 来源仍可由 ConversationStore 按需读取（分叉/原话核对路径不读归档文件本身）。
	const source = await createConversationSourceRef(compressed.store, { conversationId: compressed.id, taskId: compressed.taskId, kind: 'task' });
	const { loadMemorySourceOriginal } = await import('../memory/memoryCommon');
	const original = await loadMemorySourceOriginal(harness.services, source);
	assert.equal(original.status, 'ok');
	assert.ok(original.parts.some(part => part.text.includes(compressed.instruction)));
	await harness.memory.pruneVectors();
	await new Promise<void>(resolve => window.setTimeout(resolve, 20));
});
