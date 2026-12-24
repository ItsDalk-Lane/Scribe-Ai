import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { createStage5Harness } from './memoryStage5Fixture';

configure({ getElementError: message => new Error(message ?? 'element not found') });

void test('长期记忆设置：根目录安全切换与历史排除、召回预算、复盘授权与额度、整理开关、旧版主题预览', async (t) => {
	mockModalHost(t);
	const { MemorySettingsContent } = await import('../memory/MemorySettingsPanel');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const {
		normalizeMemoryConsolidationSettings, normalizeMemoryRecallSettings, normalizeMemoryRetrospectiveSettings,
		normalizeMemorySettings, planMemoryRootChange, setMemoryEnabled,
	} = await import('../../orchestration/memory/settings');
	const harness = await createStage5Harness(t);
	const legacyDir = join(harness.root, '.scribe-ai', 'memory', 'device-scope');
	await mkdir(legacyDir, { recursive: true });
	const legacyFile = join(legacyDir, 'legacy-topic.txt');
	const legacyText = JSON.stringify({ topic: 'legacy-topic', summary: '旧主题摘要', updatedAt: '2025-02-03T04:05:06.000Z' }) + '\n旧主题正文';
	await writeFile(legacyFile, legacyText);
	// 计划逻辑本身：拒绝含普通笔记的目标目录并保留其它字段；关闭总开关保留目录/召回并撤销复盘授权。
	const base = normalizeMemorySettings({
		enabled: true, root: '自定义记忆', historicalRoots: ['旧记忆'], recall: { budgetTokens: 1_000, limit: 2 },
		retrospective: { enabled: true, authorized: true, dailyLimit: 8, monthlyLimit: 80, maxInputBytes: 3_000 },
		consolidation: { enabled: true, skillsEnabled: false },
	});
	assert.deepEqual(planMemoryRootChange(base, '含笔记目录', ['含笔记目录/普通.md']), { ok: false, reason: 'not-empty' });
	const planned = planMemoryRootChange(base, '新记忆目录', [{ path: '新记忆目录/偏好/existing-memory.md', content: '---\nscribe-memory: 1\n---\n## 摘要\n旧记忆\n' }]);
	assert.deepEqual(planMemoryRootChange(base, '资料', ['资料/偏好/普通项目笔记.md', '资料/picture.jpg']), { ok: false, reason: 'not-empty' });
	assert.deepEqual(planMemoryRootChange(base, '资料', [{ path: '资料/偏好/existing-memory.md', content: '# 普通笔记' }]), { ok: false, reason: 'not-empty' });
	assert.equal(planned.ok, true);
	if (planned.ok) {
		assert.equal(planned.memory.root, '新记忆目录');
		assert.ok(planned.memory.historicalRoots?.includes('旧记忆'));
		assert.ok(planned.memory.historicalRoots?.includes('自定义记忆'));
		assert.deepEqual(planned.memory.recall, { budgetTokens: 1_000, experienceBudgetTokens: 2_400, limit: 2 });
		assert.equal(planned.memory.retrospective?.dailyLimit, 8);
		assert.equal(planned.memory.consolidation?.skillsEnabled, false);
	}
	const disabled = setMemoryEnabled(base, false);
	assert.equal(disabled.root, '自定义记忆');
	assert.deepEqual(disabled.recall, { budgetTokens: 1_000, experienceBudgetTokens: 2_400, limit: 2 });
	assert.equal(disabled.consolidation?.skillsEnabled, false);
	assert.equal(disabled.retrospective?.authorized, false);
	assert.equal(disabled.retrospective?.dailyLimit, 8);

	const calls: { enabled: boolean[]; root: string[]; recall: unknown[]; retro: unknown[]; consolidation: unknown[] } = {
		enabled: [], root: [], recall: [], retro: [], consolidation: [],
	};
	const bridge = {
		async saveMemorySettings(enabled: boolean) {
			calls.enabled.push(enabled);
			harness.settings.memory = setMemoryEnabled(harness.settings.memory, enabled);
		},
		async saveMemoryRoot(root: string) {
			calls.root.push(root);
			const files = (harness.app.vault.getFiles?.() ?? []).map(file => file.path);
			const result = planMemoryRootChange(harness.settings.memory, root, files);
			if (!result.ok) throw new Error('That folder already contains other notes.');
			harness.settings.memory = result.memory;
		},
		async saveMemoryRecallSettings(update: { budgetTokens?: number; limit?: number }) {
			calls.recall.push(update);
			harness.settings.memory = normalizeMemorySettings({
				...harness.settings.memory,
				recall: normalizeMemoryRecallSettings({ ...harness.settings.memory?.recall, ...update }),
			});
		},
		async saveMemoryRetrospectiveSettings(update: Record<string, unknown>) {
			calls.retro.push(update);
			const current = normalizeMemoryRetrospectiveSettings(harness.settings.memory?.retrospective);
			const next = normalizeMemoryRetrospectiveSettings({ ...current, ...update });
			if (current.enabled && current.authorized && 'model' in update && JSON.stringify(current.model) !== JSON.stringify(next.model)) next.authorized = false;
			if (!next.enabled || !next.authorized) next.authorized = false;
			harness.settings.memory = normalizeMemorySettings({ ...harness.settings.memory, retrospective: next });
			await harness.retrospective.refresh();
		},
		async saveMemoryConsolidationSettings(update: { enabled?: boolean; skillsEnabled?: boolean }) {
			calls.consolidation.push(update);
			harness.settings.memory = normalizeMemorySettings({
				...harness.settings.memory,
				consolidation: normalizeMemoryConsolidationSettings({ ...harness.settings.memory?.consolidation, ...update }),
			});
		},
	};
	let pauseCalls = 0;
	let resumeCalls = 0;
	const originalPause = harness.retrospective.pause.bind(harness.retrospective);
	const originalResume = harness.retrospective.resume.bind(harness.retrospective);
	harness.retrospective.pause = async () => { pauseCalls += 1; return originalPause(); };
	harness.retrospective.resume = async () => { resumeCalls += 1; return originalResume(); };
	let historySettingsOpened = 0;
	harness.host.openOriginalSearchSettings = async () => { historySettingsOpened += 1; };
	const portalRoot = document.body.createDiv();
	t.after(() => portalRoot.remove());
	const view = renderInDom(t, <PortalProvider root={portalRoot}><MemorySettingsContent host={harness.host} bridge={bridge} /></PortalProvider>);
	const container = view.container;
	await waitFor(() => assert.match(container.textContent ?? '', /Control the memory folder/u));

	// 总开关保留其他字段。
	const master = () => within(container).getByRole<HTMLButtonElement>('switch', { name: 'Long-term memory' });
	dispatchInDom(() => fireEvent.click(master()));
	await waitFor(() => assert.equal(harness.settings.memory?.enabled, false));
	assert.equal(harness.settings.memory?.recall?.limit, 3);
	dispatchInDom(() => fireEvent.click(master()));
	await waitFor(() => assert.equal(harness.settings.memory?.enabled, true));

	// 根目录切换：记录历史目录并拒绝已含普通笔记的目标目录。
	const folderInput = () => within(container).getByRole<HTMLInputElement>('textbox', { name: 'Memory folder' });
	dispatchInDom(() => fireEvent.change(folderInput(), { target: { value: '自定义记忆' } }));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Apply folder' })));
	await waitFor(() => assert.equal(harness.settings.memory?.root, '自定义记忆'));
	assert.deepEqual(harness.settings.memory?.historicalRoots, ['Scribe 记忆']);
	await waitFor(() => assert.match(container.textContent ?? '', /Previous memory folders still excluded: Scribe 记忆/u));
	dispatchInDom(() => fireEvent.change(folderInput(), { target: { value: '第二记忆' } }));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Apply folder' })));
	await waitFor(() => assert.equal(harness.settings.memory?.root, '第二记忆'));
	assert.deepEqual(harness.settings.memory?.historicalRoots, ['Scribe 记忆', '自定义记忆']);
	await waitFor(() => assert.match(container.textContent ?? '', /Previous memory folders still excluded: Scribe 记忆 · 自定义记忆/u));
	harness.app.vault.getFiles = () => [{ path: '第三记忆/普通.md' }] as never;
	dispatchInDom(() => fireEvent.change(folderInput(), { target: { value: '第三记忆' } }));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Apply folder' })));
	await waitFor(() => assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /already contains other notes/u));
	assert.equal(harness.settings.memory?.root, '第二记忆');
	harness.app.vault.getFiles = () => [] as never;

	// 召回预算与条数。
	const budget = () => within(container).getByRole<HTMLInputElement>('spinbutton', { name: 'Resident memory budget (tokens)' });
	dispatchInDom(() => fireEvent.change(budget(), { target: { value: '900' } }));
	await waitFor(() => assert.equal(harness.settings.memory?.recall?.budgetTokens, 900));
	const recallLimit = () => within(container).getByRole<HTMLInputElement>('spinbutton', { name: 'Recalled experiences per turn' });
	dispatchInDom(() => fireEvent.change(recallLimit(), { target: { value: '4' } }));
	await waitFor(() => assert.equal(harness.settings.memory?.recall?.limit, 4));
	const experienceBudget = () => within(container).getByRole<HTMLInputElement>('spinbutton', { name: 'Recalled experience budget per turn (tokens)' });
	dispatchInDom(() => fireEvent.change(experienceBudget(), { target: { value: '3200' } }));
	await waitFor(() => assert.equal(harness.settings.memory?.recall?.experienceBudgetTokens, 3200));

	// 复盘授权需确认对话框，关闭后再开启保留其他限制。
	const allow = () => within(container).getByRole<HTMLButtonElement>('switch', { name: 'Allow automatic review' });
	assert.equal(harness.settings.memory?.retrospective?.authorized, false, '关闭总开关会撤销复盘授权');
	dispatchInDom(() => fireEvent.click(allow()));
	await waitFor(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	assert.match(document.querySelector('.scribe-confirm-modal')?.textContent ?? '', /Review will send checked short evidence to/u);
	dispatchInDom(() => fireEvent.click(document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!));
	await waitFor(() => assert.equal(harness.settings.memory?.retrospective?.authorized, true));
	assert.equal(calls.retro.some(call => (call as { authorized?: boolean }).authorized === true), true);
	// 选择固定的复盘模型：写入独立模型选择并立即撤销旧授权。
	const modelTrigger = within(container).getByRole<HTMLButtonElement>('combobox', { name: 'Review model' });
	modelTrigger.focus();
	dispatchInDom(() => modelTrigger.click());
	await waitFor(() => assert.equal(Boolean(document.querySelector('[role="option"]')), true));
	const modelOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
		.find(element => element.textContent?.includes('Provider Q / m2'));
	assert.ok(modelOption, '模型选项可发现');
	dispatchInDom(() => { fireEvent.pointerDown(modelOption, { pointerType: 'mouse' }); fireEvent.click(modelOption); });
	await waitFor(() => assert.deepEqual(harness.settings.memory?.retrospective?.model, { providerId: 'q', model: 'm2' }));
	assert.equal(harness.settings.memory?.retrospective?.authorized, false, '更换复盘模型会撤销授权');
	// 重新授权对话框展示真实固定模型、脱敏地址、输出与重试上限说明。
	dispatchInDom(() => fireEvent.click(allow()));
	await waitFor(() => assert.equal(Boolean(document.querySelector('.scribe-confirm-modal')), true));
	const authText = document.querySelector('.scribe-confirm-modal')?.textContent ?? '';
	assert.match(authText, /q \/ m2 · https:\/\/q\.example\/v1/u, '授权时展示固定模型与实际脱敏地址');
	assert.doesNotMatch(authText, /secret=hidden/u);
	assert.match(authText, /up to 1500 output tokens and 3 attempts per task/u);
	dispatchInDom(() => fireEvent.click(document.querySelector<HTMLButtonElement>('.scribe-confirm-modal button.mod-warning')!));
	await waitFor(() => assert.equal(harness.settings.memory?.retrospective?.authorized, true));
	const daily = () => within(container).getByRole<HTMLInputElement>('spinbutton', { name: 'Daily review call limit' });
	dispatchInDom(() => fireEvent.change(daily(), { target: { value: '7' } }));
	await waitFor(() => assert.equal(harness.settings.memory?.retrospective?.dailyLimit, 7));
	const monthly = () => within(container).getByRole<HTMLInputElement>('spinbutton', { name: 'Monthly review call limit' });
	dispatchInDom(() => fireEvent.change(monthly(), { target: { value: '70' } }));
	await waitFor(() => assert.equal(harness.settings.memory?.retrospective?.monthlyLimit, 70));
	const totalInput = () => within(container).getByRole<HTMLInputElement>('spinbutton', { name: 'Max input per call (bytes)' });
	dispatchInDom(() => fireEvent.change(totalInput(), { target: { value: '1500' } }));
	await waitFor(() => assert.equal(harness.settings.memory?.retrospective?.maxInputBytes, 1500));
	// 暂停与恢复真正调用复盘服务。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Pause review' })));
	await waitFor(() => assert.equal(pauseCalls, 1));
	await waitFor(() => assert.equal(harness.settings.memory?.retrospective?.paused, true));
	await waitFor(() => assert.equal(Boolean(within(container).queryByRole('button', { name: 'Resume review' })), true));
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Resume review' })));
	await waitFor(() => assert.equal(resumeCalls, 1));
	await waitFor(() => assert.equal(harness.settings.memory?.retrospective?.paused, false));

	// 整理与技能两个独立开关：单独关闭技能后，关开整理必须保留用户选择。
	const consolidate = () => within(container).getByRole<HTMLButtonElement>('switch', { name: 'Automatically organize memories' });
	const skills = () => within(container).getByRole<HTMLButtonElement>('switch', { name: 'Suggest new or updated skills' });
	dispatchInDom(() => fireEvent.click(skills()));
	await waitFor(() => assert.equal(harness.settings.memory?.consolidation?.skillsEnabled, false));
	dispatchInDom(() => fireEvent.click(consolidate()));
	await waitFor(() => assert.equal(harness.settings.memory?.consolidation?.enabled, false));
	assert.equal(harness.settings.memory?.consolidation?.skillsEnabled, false);
	assert.equal(skills().disabled, true);
	dispatchInDom(() => fireEvent.click(consolidate()));
	await waitFor(() => assert.equal(harness.settings.memory?.consolidation?.enabled, true));
	assert.equal(harness.settings.memory?.consolidation?.skillsEnabled, false, '重新开启整理不得自动开启技能建议');

	// 旧版主题导入预览与确认。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Preview legacy topics' })));
	await waitFor(() => assert.match(document.body.textContent ?? '', /legacy-topic/u));
	const importModal = document.querySelector<HTMLElement>('.modal-container')!;
	// 生产 React 模式下真实点击旧版导入复选框：默认取消勾选再勾回，弹窗不能变空。
	const topicCheckbox = importModal.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
	assert.equal(topicCheckbox.checked, true);
	dispatchInDom(() => fireEvent.click(topicCheckbox));
	assert.equal(importModal.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked, false);
	assert.match(importModal.textContent ?? '', /legacy-topic/u);
	assert.equal(Array.from(importModal.querySelectorAll<HTMLButtonElement>('button')).some(button => button.textContent?.trim() === 'Import 0 selected' && button.disabled), true);
	dispatchInDom(() => fireEvent.click(importModal.querySelector<HTMLInputElement>('input[type="checkbox"]')!));
	assert.equal(importModal.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked, true);
	const importButton = Array.from(importModal.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Import 1 selected');
	assert.ok(importButton, 'import button exists: ' + Array.from(importModal.querySelectorAll('button')).map(button => button.textContent).join('|'));
	dispatchInDom(() => fireEvent.click(importButton));
	await waitFor(() => assert.match(importModal.textContent ?? '', /Imported 1 as pending; skipped 0\./u));
	const stored = await (await harness.memory.storeFor(harness.root)).list({ includeDeleted: true });
	assert.equal(stored.some(entry => entry.title === 'legacy-topic' && entry.status === 'pending'), true);
	assert.equal(await readFile(legacyFile, 'utf8'), legacyText, '旧版主题文件保持不动');
	dispatchInDom(() => fireEvent.click(within(importModal).getByRole('button', { name: 'Close' })));
	// 原话检索保持独立开关入口。
	dispatchInDom(() => fireEvent.click(within(container).getByRole('button', { name: 'Open history search settings' })));
	await waitFor(() => assert.equal(historySettingsOpened, 1));
});

void test('个人设置页入口可发现地打开记忆中心与长期记忆设置', async (t) => {
	mockModalHost(t);
	const { renderContextPreferences } = await import('../ContextPreferences');
	const container = document.body.createDiv();
	t.after(() => container.remove());
	const settings = { memory: { enabled: false } };
	const plugin = {
		services: { localState: { directoryRulesTrusted: () => false }, settings },
		async saveMemorySettings(enabled: boolean) { settings.memory = { enabled }; },
	} as never;
	renderContextPreferences(container, plugin);
	const text = container.textContent ?? '';
	assert.match(text, /Long-term memory/u);
	assert.match(text, /Open memory center/u);
	assert.match(text, /Memory settings/u);
	const buttons = Array.from(container.querySelectorAll('button')).map(button => button.textContent);
	assert.ok(buttons.includes('Open memory center'));
	assert.ok(buttons.includes('Memory settings'));
});
