import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import {
	createSharedCompressedFixture,
	createStage5Harness,
} from './memoryStage5Fixture';

configure({ getElementError: message => new Error(message ?? 'element not found') });


void test('记忆中心：真实存储 CRUD、压缩会话原话回查、软删/彻底清除联动整理清理、跨区只读', async (t) => {
	mockModalHost(t);
	const { MemoryCenterContent } = await import('../memory/MemoryCenter');
	const { createConversationSourceRef } = await import('../../orchestration/memory/sources');
	const harness = await createStage5Harness(t);
	const compressed = await createSharedCompressedFixture(t, harness.root);
	const conversations = compressed.store;
	// 让工作区列表还包含一个其他工作区。
	const extraSummary = { id: 'conv-other', title: '另一个工作区的会话', workspacePath: '/其他工作区', updatedAt: Date.now() };
	(harness.services.orchestration as unknown as { conversations: unknown }).conversations = {
		...conversations,
		list: async (...args: Parameters<typeof conversations.list>) => [...await conversations.list(...args), extraSummary],
	};
	const source = await createConversationSourceRef(conversations, { conversationId: compressed.id, taskId: compressed.taskId, kind: 'task' });
	const store = await harness.memory.storeFor(harness.root);
	const preference = await store.save({
		category: 'preference', title: '偏好：先写测试', summary: '改代码前先写测试',
		conditions: ['写代码前'], experience: { success: '先写测试', steps: ['写测试', '实现'] },
		result: '测试通过', verification: '用户确认', sources: [source],
	});
	const pending = await store.save({ category: 'decision', title: '待确认决定', summary: '等待确认', status: 'pending' });
	const otherStore = await harness.memory.storeFor('/其他工作区');
	await otherStore.save({ category: 'decision', title: '乙区项目决定', summary: '只在乙区显示' });

	const cleanupCalls: { workspacePath?: string; entryIds?: readonly string[] }[] = [];
	const originalCleanup = harness.consolidation.cleanup.bind(harness.consolidation);
	harness.consolidation.cleanup = async (options) => {
		cleanupCalls.push(options ?? {});
		return originalCleanup(options);
	};
	let reconcileCalls = 0;
	const originalReconcile = harness.consolidation.reconcile.bind(harness.consolidation);
	harness.consolidation.reconcile = async (options) => {
		reconcileCalls += 1;
		return originalReconcile(options);
	};
	let pruneCalls = 0;
	const originalPrune = harness.memory.pruneVectors.bind(harness.memory);
	harness.memory.pruneVectors = async () => { pruneCalls += 1; return originalPrune(); };

	const view = renderInDom(t, <MemoryCenterContent host={harness.host} />);
	const container = view.container;
	await waitFor(() => assert.match(container.textContent ?? '', /偏好：先写测试/u));
	assert.match(container.textContent ?? '', /Recall budget 1600 tokens · up to 3 items/u);
	assert.match(container.textContent ?? '', /Review cost/u);
	// 选中偏好并查看来源原话：通过真实 ConversationStore 从共享正文与压缩归档还原。
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: '偏好：先写测试' })));
	await waitFor(() => assert.match(container.textContent ?? '', /改代码前先写测试/u));
	assert.match(container.textContent ?? '', /Sources/u);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'View original' })));
	await waitFor(() => assert.match(document.querySelector('.modal-container')?.textContent ?? '', /修复测试并验证/u));
	const sourceDialogEl = document.querySelector<HTMLElement>('.modal-container')!;
	assert.match(sourceDialogEl.textContent ?? '', new RegExp(compressed.taskId, 'u'));
	assert.match(sourceDialogEl.textContent ?? '', /Original messages are not stored in memory files/u);
	dispatchInDom(() => fireEvent.click(within(sourceDialogEl).getByRole('button', { name: 'Close' })));
	assert.equal(compressed.archive?.endsWith('.jsonl.br'), true, '会话已压缩为 Brotli 归档');
	assert.equal(compressed.sharedEncoded, true, '会话经过共享正文编码');

	// 在 Obsidian 打开同一 Markdown。
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Open Markdown' })));
	await waitFor(() => assert.equal(harness.openedFiles.length, 1));
	assert.deepEqual((harness.openedFiles[0] as { path: string }).path, preference.path);

	// 编辑并保存：版本冲突不会静默覆盖（先外部改动一次文件再保存）。
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.equal(Boolean(document.querySelector('input[aria-label="Title"]')), true));
	const titleInput = document.querySelector<HTMLInputElement>('input[aria-label="Title"]')!;
	dispatchInDom(() => fireEvent.change(titleInput, { target: { value: '偏好：先写测试（已编辑）' } }));
	const editor = document.querySelector<HTMLElement>('.scribe-memory-editor')!;
	dispatchInDom(() => fireEvent.click(within(editor).getByRole('button', { name: 'Save' })));
	await waitFor(async () => {
		const updated = await store.get(preference.id);
		assert.equal(updated?.title, '偏好：先写测试（已编辑）');
	});
	await waitFor(() => assert.match(container.textContent ?? '', /偏好：先写测试（已编辑）/u));

	// 停用与恢复。
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: 'Disable' })));
	await waitFor(() => assert.equal(Boolean(within(container).queryByRole('button', { name: 'Restore' })), true));
	assert.equal((await store.get(preference.id))?.status, 'disabled');
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Restore' })));
	await waitFor(() => assert.equal(Boolean(within(container).queryByRole('button', { name: 'Disable' })), true));
	assert.equal((await store.get(preference.id))?.status, 'active');

	// 待确认标签页批准待确认条目。
	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: 'Needs confirmation' })));
	await waitFor(() => assert.match(container.textContent ?? '', /待确认决定/u));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: '待确认决定' })));
	await waitFor(() => assert.equal(Boolean(within(container).queryByRole('button', { name: 'Confirm' })), true));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Confirm' })));
	await waitFor(async () => assert.equal((await store.get(pending.id))?.status, 'active'));

	// 软删与彻底清除：分别确认，触发整理清理/重算与向量清理，原始会话仍可读取。
	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: 'Personal' })));
	await waitFor(() => assert.match(container.textContent ?? '', /偏好：先写测试（已编辑）/u));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: '偏好：先写测试（已编辑）' })));
	await waitFor(() => assert.equal(Boolean(within(container).queryByRole('button', { name: 'Delete memory' })), true));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Delete memory' })));
	await waitFor(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	const deleteConfirm = document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!;
	dispatchInDom(() => fireEvent.click(deleteConfirm));
	await waitFor(async () => assert.equal((await store.get(preference.id))?.status, 'deleted'));
	await waitFor(() => assert.equal(cleanupCalls.some(call => call.entryIds?.includes(preference.id)), true));
	await waitFor(() => assert.equal(within(container).getByRole<HTMLButtonElement>('button', { name: 'Purge permanently' }).disabled, false));
	assert.ok(reconcileCalls >= 1);
	assert.ok(pruneCalls >= 1);
	assert.equal((await conversations.load(compressed.id)).runs[0]?.state.messages.some(message => message.content.includes('修复测试并验证')), true);

	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Purge permanently' })));
	await waitFor(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	const purgeConfirm = document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!;
	assert.match(document.querySelector('.scribe-confirm-modal')?.textContent ?? '', /hidden copies, undo history/u);
	dispatchInDom(() => fireEvent.click(purgeConfirm));
	await waitFor(async () => assert.equal(await store.get(preference.id), undefined));
	assert.ok(cleanupCalls.filter(call => call.entryIds?.includes(preference.id)).length >= 2);
	assert.equal(harness.drive.files.has(preference.path), false, '彻底清除移除记忆文件');

	// 跨工作区只读：显式选择其他工作区，不显示编辑/删除操作。
	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: 'Project' })));
	await waitFor(() => assert.match(container.textContent ?? '', /待确认决定/u));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Read across workspaces' })));
	await waitFor(() => assert.equal(Boolean(document.querySelector('input[aria-label="/其他工作区"]')), true));
	const otherCheckbox = document.querySelector<HTMLInputElement>('input[aria-label="/其他工作区"]')!;
	dispatchInDom(() => fireEvent.click(otherCheckbox));
	const rootCheckbox = document.querySelector<HTMLInputElement>(`input[aria-label="${harness.root}"]`)!;
	if (rootCheckbox.checked) dispatchInDom(() => fireEvent.click(rootCheckbox));
	const crossDialog = document.querySelector<HTMLElement>('.modal-container')!;
	dispatchInDom(() => fireEvent.click(within(crossDialog).getByRole('button', { name: 'Confirm selection' })));
	await waitFor(() => assert.match(container.textContent ?? '', /乙区项目决定/u));
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: '乙区项目决定' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Read-only/u));
	assert.equal(Boolean(within(container).queryByRole('button', { name: 'Edit' })), false);
	assert.doesNotMatch(container.textContent ?? '', /偏好：先写测试/u, '跨区只读只显示所选工作区的有效记忆');
	// 跨区只读时历史原话只能看明确选定区域，隐藏写入与历史提炼入口。
	dispatchInDom(() => fireEvent.click(view.getByRole('tab', { name: 'Chat originals' })));
	await waitFor(() => assert.match(container.textContent ?? '', /Read-only across: \/其他工作区/u));
	assert.equal(within(container).queryByRole('button', { name: /Distill from old chats/u }), null);
	assert.match(container.textContent ?? '', /View, exclude, restore or delete memories by chat or message/u);
});

void test('记忆中心整理与技能建议：展示证据和差异，确认后进入技能审核回调，确认前不写入', async (t) => {
	mockModalHost(t);
	const { MemorySuggestionsPanel } = await import('../memory/MemorySuggestionsTab');
	const { setupRegression, appendVerifiedTask, BASE_EXPERIENCE, factTextFor, pendingSuggestions } = await import('../../orchestration/memory/tests/consolidationFixture');
	const { saveMemoryCandidate } = await import('../../orchestration/memory/writes');
	const calls: string[] = [];
	let allowSave = true;
	const h = await setupRegression(t, {
		withSkills: true, createConfigDir: true,
		review: {
			async draft(content, save) {
				calls.push(content);
				if (!allowSave) return false;
				await save(content);
				return true;
			},
		},
	});
	const library = h.library!;
	for (let index = 0; index < 3; index++) {
		const suffix = `skill-${index}`;
		await appendVerifiedTask(h.conversations, `conv-${suffix}`, `task-${suffix}`, `整理发布记录并验证${index}`,
			undefined, { memoryGrant: true, factText: factTextFor({ ...BASE_EXPERIENCE, title: '发布前核对依赖', summary: BASE_EXPERIENCE.summary }) });
		const source = await h.source(`conv-${suffix}`, `task-${suffix}`);
		await saveMemoryCandidate(h.store, {
			category: 'experience', title: '发布前核对依赖', ...BASE_EXPERIENCE, summary: BASE_EXPERIENCE.summary, source,
		});
	}
	const run = await h.service.run({ workspacePath: h.root });
	const skill = pendingSuggestions(run.suggestions, 'skill')[0];
	assert.ok(skill, '三个独立成功来源应生成技能建议');
	assert.equal(calls.length, 0);
	const settings = (await import('../../orchestration/settings/defaults')).normalizeSettings(null);
	const host = {
		app: harnessAppStub(),
		services: {
			settings, longTermMemory: { storeFor: async () => h.store }, memoryConsolidation: h.service,
			orchestration: { conversations: h.conversations },
		},
	} as unknown as Parameters<typeof MemorySuggestionsPanel>[0]['host'];
	let changed = 0;
	const view = renderInDom(t, <MemorySuggestionsPanel host={host} workspacePath={h.root} revision={0} onChanged={() => { changed += 1; }} />);
	await waitFor(() => assert.match(view.container.textContent ?? '', /Skill/u));
	assert.match(view.container.textContent ?? '', /3 independent source/u);
	assert.match(view.container.textContent ?? '', /发布前核对依赖/u);
	const cards = Array.from(view.container.querySelectorAll<HTMLElement>('.scribe-memory-suggestion'));
	const skillCard = cards.find(card => card.querySelector('.scribe-ui-badge')?.textContent === 'Skill')!;
	assert.ok(skillCard, '应显示技能建议卡片');
	const skillView = within(skillCard);
	assert.ok(skillView.getByRole('button', { name: 'Edit draft' }));
	assert.ok(skillView.getByRole('button', { name: 'Ignore' }));
	let confirm = skillView.getByRole('button', { name: 'Confirm and apply' });
	const before = await library.list();
	assert.equal(before.some(item => item.name === skill.skillTarget?.name), false);
	allowSave = false;
	dispatchInDom(() => fireEvent.click(confirm));
	await waitFor(() => assert.equal(calls.length, 1));
	await waitFor(() => assert.equal((skillCard.querySelector('[role="alert"]')?.textContent?.length ?? 0) > 0, true));
	assert.equal((await library.list()).some(item => item.name === skill.skillTarget?.name), false, '确认前不写入技能');
	allowSave = true;
	// 失败后保留可确认状态；再次确认进入审核并落盘。
	confirm = skillView.getByRole('button', { name: 'Confirm and apply' });
	dispatchInDom(() => fireEvent.click(confirm));
	await waitFor(() => assert.equal(calls.length, 2));
	await waitFor(async () => {
		const after = await library.list();
		assert.equal(after.some(item => item.name === skill.skillTarget?.name), true);
	});
	await waitFor(() => assert.ok(changed >= 1));
});

function harnessAppStub() {
	return {
		vault: { adapter: { getBasePath: () => '/tmp' }, getFiles: () => [], getFileByPath: () => null },
		workspace: { getLeaf: () => ({ openFile: async () => {} }) },
		modalHost: document.body.createDiv(), keymap: {}, scope: { register() {} },
	};
}
