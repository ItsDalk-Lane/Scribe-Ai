import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { flushSync } from 'react-dom';
import { within } from '@testing-library/react/pure';
import type { App, WorkspaceLeaf } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { normalizePromptCacheSettings, normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import type { CacheWarmingReason, CacheWarmingRuntimeStatus } from '../../communication/cacheWarmer';
import type { ConversationEntry } from '../../types';
import { mockModalHost } from './modalHost';

const document = testWindow.document as unknown as Document;
const event = (type: string) => new testWindow.Event(type, { bubbles: true }) as unknown as Event;

void test('normalizeSettings preserves valid promptCache preferences and keeps warming off by default', () => {
	assert.equal(normalizeSettings(null).promptCache, undefined);
	assert.equal(normalizePromptCacheSettings({ warming: false }), undefined);
	assert.deepEqual(normalizePromptCacheSettings({ retention: 'long', warming: true }), { retention: 'long', warming: true });
	assert.deepEqual(normalizeSettings({ promptCache: { retention: 'none', warming: false } }).promptCache, { retention: 'none' });
	assert.equal(normalizeSettings({ promptCache: { retention: 'invalid' as never, warming: 'yes' as never } }).promptCache, undefined);
});

void test('UsageTrace renders prefix stability diagnosis and warming stop state separately from provider cache reads', async (t) => {
	mockModalHost(t);
	const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'scribe-prefix-trace-ui-'));
	const store = createConversationStore(join(sandbox, 'sessions'), undefined, undefined, undefined, true);
	t.after(() => rm(sandbox, { recursive: true, force: true }));

	const t1 = new Date(2026, 11, 2, 10, 0).getTime();
	const t2 = new Date(2026, 11, 3, 10, 0).getTime();
	const entries: ConversationEntry[] = [
		{ type: 'start', task: { id: 'task-1', status: 'pending', createdAt: t1, updatedAt: t1, request: { conversationId: 'diag-session', instruction: 'Prefix check session', refs: [] } }, model: { providerId: 'p', model: 'claude-x' } },
		{ type: 'request', taskId: 'task-1', snapshot: { taskId: 'task-1', requestId: 'assistant:task-1:1', attempt: 0, send: 0, at: t1, providerId: 'p', model: 'claude-x', api: 'anthropic-messages', baseUrl: 'https://example.invalid', address: 'https://example.invalid/v1/messages', source: 'wire', delivery: 'prepared', method: 'POST', headers: {}, bodyBytes: 32, body: { system: 'S', messages: [{ role: 'user', content: 'hi' }] } } },
		{ type: 'audit', taskId: 'task-1', audit: { kind: 'transmission', requestId: 'assistant:task-1:1', attempt: 0, send: 0, at: t1, phase: 'dispatched' } },
		{ type: 'prefix-diagnostic', taskId: 'task-1', diagnostic: { version: 1, requestId: 'assistant:task-1:1', attempt: 0, send: 0, at: t1, sessionId: 'diag-session', api: 'anthropic-messages', verdict: { kind: 'first' }, warming: { state: 'not-scheduled' },
			tools: { changed: false, residentChanged: false, deferredChanged: false, referencesChanged: false, breakpointsChanged: true } } },
		{ type: 'audit', taskId: 'task-1', audit: { kind: 'model-usage-checkpoint', requestId: 'assistant:task-1:1', attempt: 0, send: 0, at: t1 + 200, receipt: { usageStatus: 'final', reportStatus: 'reported', reportedUsage: { prompt: 1000, cacheRead: 0, output: 20, total: 1020 } } } },
		{ type: 'cache-warming', taskId: 'task-1', event: { version: 1, at: t1 + 500, sessionId: 'diag-session', bootId: 'boot-old', state: 'stopped', reason: 'unload', model: 'claude-x' } },
		{ type: 'finish', taskId: 'task-1', status: 'done', turn: 1 },
		{ type: 'start', task: { id: 'task-2', status: 'pending', createdAt: t2, updatedAt: t2, request: { conversationId: 'diag-session', instruction: 'After restart', refs: [] } }, model: { providerId: 'p', model: 'claude-x' } },
		{ type: 'request', taskId: 'task-2', snapshot: { taskId: 'task-2', requestId: 'assistant:task-2:1', attempt: 0, send: 0, at: t2, providerId: 'p', model: 'claude-x', api: 'anthropic-messages', baseUrl: 'https://example.invalid', address: 'https://example.invalid/v1/messages', source: 'wire', delivery: 'prepared', method: 'POST', headers: {}, bodyBytes: 64, body: { system: 'S', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }] } } },
		{ type: 'audit', taskId: 'task-2', audit: { kind: 'transmission', requestId: 'assistant:task-2:1', attempt: 0, send: 0, at: t2, phase: 'dispatched' } },
		{ type: 'prefix-diagnostic', taskId: 'task-2', diagnostic: { version: 1, requestId: 'assistant:task-2:1', attempt: 0, send: 0, at: t2, sessionId: 'diag-session', api: 'anthropic-messages', verdict: { kind: 'break', reason: 'history', segment: 'messages', atMessage: 1, previousCount: 2, currentCount: 3 }, warming: { state: 'stopped-on-unload', reason: 'unload', restarted: true, model: 'claude-x' }, options: { changed: ['cacheSettings'] },
			tools: { changed: false, residentChanged: false, deferredChanged: false, referencesChanged: true, breakpointsChanged: false } } },
		{ type: 'audit', taskId: 'task-2', audit: { kind: 'model-usage-checkpoint', requestId: 'assistant:task-2:1', attempt: 0, send: 0, at: t2 + 200, receipt: { usageStatus: 'final', reportStatus: 'reported', reportedUsage: { prompt: 1200, cacheRead: 0, output: 20, total: 1220 } } } },
		{ type: 'finish', taskId: 'task-2', status: 'done', turn: 1 },
		{ type: 'start', task: { id: 'task-3', status: 'pending', createdAt: t2 + 1, updatedAt: t2 + 1, request: { conversationId: 'diag-session', instruction: 'Third request', refs: [] } }, model: { providerId: 'p', model: 'claude-x' } },
		{ type: 'request', taskId: 'task-3', snapshot: { taskId: 'task-3', requestId: 'assistant:task-3:1', attempt: 0, send: 0, at: t2 + 10, providerId: 'p', model: 'claude-x', api: 'anthropic-messages', baseUrl: 'https://example.invalid', address: 'https://example.invalid/v1/messages', source: 'wire', delivery: 'prepared', method: 'POST', headers: {}, bodyBytes: 32, body: { system: 'S', messages: [{ role: 'user', content: 'next' }] } } },
		{ type: 'audit', taskId: 'task-3', audit: { kind: 'transmission', requestId: 'assistant:task-3:1', attempt: 0, send: 0, at: t2 + 1_500, phase: 'dispatched' } },
		{ type: 'prefix-diagnostic', taskId: 'task-3', diagnostic: { version: 1, requestId: 'assistant:task-3:1', attempt: 0, send: 0, at: t2 + 1_500, sessionId: 'diag-session', api: 'anthropic-messages',
			verdict: { kind: 'break', reason: 'history', segment: 'messages', atMessage: 1, previousCount: 3, currentCount: 3, category: 'transient-tail' },
			options: { changed: ['reasoningEffort'] }, pluginBuild: 'scribe-ai@1.2.5', recordVersion: 2,
			previousAt: t2, lastWarmedAt: t2 - 2_000, restarted: true, cacheRetention: 'long',
			transport: 'thread-continue', threadRebuilt: false, wireMessageCount: 1, logicalMessageCount: 3,
			breakpoints: { previous: [{ segment: 'messages', position: 2, fingerprint: 'a'.repeat(32) }],
				current: [{ segment: 'messages', position: 3, fingerprint: 'b'.repeat(32), ttl: '1h' }], lookbackPositions: 20 },
			tools: { changed: true, residentChanged: false, deferredChanged: true, deferredAdded: 1, referencesChanged: true, breakpointsChanged: false },
			differences: { systemChanged: true, messages: { kind: 'break', atMessage: 1, previousCount: 3, currentCount: 3, category: 'receipt' } },
			estimatedStableTokens: 777 } },
		{ type: 'finish', taskId: 'task-3', status: 'done', turn: 1 },
	];
	await store.append('diag-session', entries);

	const { UsageView } = await import('../usage/UsageView');
	const host = document.body.createDiv();
	const plugin = {
		app: { modalHost: host, keymap: { pushScope() {}, popScope() {} } },
		services: {
			usageLedger: { load: async () => [{ at: t2, providerId: 'p', model: 'claude-x', kind: 'main', prompt: 1200, cacheRead: 0, output: 20, total: 1220 }], subscribe: () => () => {} },
			settings: { communication: { providerNames: {} }, customProviders: {} },
			communication: { models: { providers: () => [], runtimeInstanceId: 'boot-new' } },
			orchestration: { conversations: { modelTraces: store.modelTraces } },
		},
	} as unknown as ScribeAiPlugin;
	const view = new UsageView({ contentEl: host } as unknown as WorkspaceLeaf, plugin);
	flushSync(() => { void view.onOpen(); });
	t.after(() => { void view.onClose(); host.remove(); });

	const waitFor = async (selector: string) => {
		for (let i = 0; i < 100 && !document.querySelector(selector); i++) await new Promise((r) => window.setTimeout(r, 10));
		assert.ok(document.querySelector(selector), selector);
	};
	await waitFor('.scribe-trace tbody tr');
	dispatchInDom(() => fireEvent.click(within(host).getByRole('button', { name: 'Prefix check session' })));
	await waitFor('.scribe-trace-request');

	const dialog = within(document.body).getByRole('dialog', { name: 'Prefix check session' });
	const detailText = dialog.textContent ?? '';
	assert.match(detailText, /Cache warming stopped when the plugin closed or restarted/u);
	assert.match(detailText, /Prefix changed: message #2/u);
	assert.match(detailText, /Warming: stopped on plugin close \(not resumed after restart\)/u);
	assert.match(detailText, /Cache reads\s*0/u);
	assert.match(detailText, /Model options changed: cache settings/u);
	assert.match(detailText, /Model options changed: reasoning effort/u);
	assert.match(detailText, /Previous request input:\s*1,000/u);
	assert.match(detailText, /Previous request input:\s*1,200/u);
	assert.match(detailText, /Provider cache reads:\s*0/u);
	assert.match(detailText, /Provider cache reads:\s*unknown \(not reported\)/u, '服务商未报告读取量时标为未知');
	// 新增持久化诊断字段：重启/线程证据、断点与查找范围、工具分段、估算与实报分开、构建标识与记录版本。
	// 距上次派发/保温按本次诊断提交时刻（t2+1500ms）计算，而非请求快照时刻（t2+10ms）。
	assert.match(detailText, /Since previous dispatch:\s*1\.5s/u);
	assert.match(detailText, /Since last successful warming:\s*3\.5s/u);
	assert.match(detailText, /System comparison:\s*changed/u);
	assert.match(detailText, /Message comparison:\s*first message difference at #2 \(tool receipts\)/u, '工具/选项等变化不应遮住消息层首个差异证据');
	assert.match(detailText, /System comparison:\s*unknown/u, '旧记录缺少证据时显示未知');
	assert.match(detailText, /Cache tier:\s*long \(1 hour\)/u);
	assert.match(detailText, /Plugin restarted:\s*yes/u);
	assert.match(detailText, /Transport:\s*server thread continued \(delta only\)/u);
	assert.match(detailText, /Thread continuation sends only the delta/u, '传输方式改变不当作整段前缀失效');
	assert.match(detailText, /Logical input 3 messages; wire sent 1 messages/u);
	assert.match(detailText, /Previous breakpoints:\s*#2/u);
	assert.match(detailText, /Current breakpoints:\s*#3/u);
	assert.match(detailText, /Lookback window: 20 positions · #3 looks back to #1/u);
	assert.match(detailText, /Tool declarations:\s*deferred tools changed \(1 added\), tool references changed/u);
	assert.match(detailText, /Tool declarations:\s*tool cache breakpoints changed/u, '仅工具断点变化时不得显示工具未变');
	assert.match(detailText, /Tool declarations:\s*tool references changed/u, '仅实际引用变化时不得显示工具未变');
	assert.match(detailText, /Same-content estimated tokens \(local estimate\):\s*777/u);
	assert.match(detailText, /Build \/ record version:\s*scribe-ai@1\.2\.5 · v2/u);
	assert.match(detailText, /First difference category:\s*temporary tail/u);
	assert.match(detailText, /Prefix changed: temporary tail reminder changed or removed/u);
	dispatchInDom(() => fireEvent.keyDown(dialog, { key: 'Escape' }));
});

void test('Settings Advanced tab exposes working prompt cache retention, idle warming switch, and live warming status', async (t) => {
	mockModalHost(t);
	const { ScribeAiSettingTab } = await import('../SettingsTab');
	const settings = normalizeSettings(null);
	const cancelledReasons: Array<CacheWarmingReason | undefined> = [];
	const listeners = new Set<() => void>();
	let status: CacheWarmingRuntimeStatus = { enabled: false, phase: 'disabled' };
	const host = document.body.createDiv();
	t.after(() => host.remove());
	const app = { settingsHost: host, secretStorage: { getSecret: () => null }, vault: { configDir: 'plugin-config', getAllFolders: () => [] } } as unknown as App;
	const plugin = {
		app,
		subscribeSettings: () => () => {},
		register() {},
		saveSettings: async () => {},
		async savePromptCacheSettings(update: (current: NonNullable<typeof settings.promptCache>) => typeof settings.promptCache) {
			const next = normalizePromptCacheSettings(update({ ...settings.promptCache }));
			if (next) settings.promptCache = next;
			else delete settings.promptCache;
			const enabled = settings.promptCache?.warming === true;
			if (!enabled) {
				cancelledReasons.push('disabled');
				status = { enabled: false, phase: 'disabled' };
			} else {
				status = { enabled: true, phase: 'idle' };
			}
			for (const listener of listeners) listener();
		},
		manifest: { name: 'Scribe Ai', version: '1.2.5' },
		services: {
			settings,
			paths: { cache: '', data: '', logs: '' },
			logs: { size: () => 0 },
			communication: {
				models: {
					providers: () => [],
					cacheWarmingStatus: () => status,
					subscribeCacheWarming: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
					cancelCacheWarming: (reason?: CacheWarmingReason) => { cancelledReasons.push(reason); },
				},
				modelCatalog: { clearSettings() {} },
			},
			orchestration: { skills: { library: { list: async () => [], builtinStatus: async () => [] } } },
		},
	} as unknown as ScribeAiPlugin;

	const tab = new ScribeAiSettingTab(app, plugin);
	tab.containerEl = host;
	const legacyHost: { display(): void } = tab;
	legacyHost.display();
	t.after(() => tab.hide());

	flushSync(() => host.querySelector<HTMLElement>('#scribe-ai-settings-tab-advanced')!.click());
	const advanced = host.querySelector<HTMLElement>('#scribe-ai-settings-advanced')!;
	const rowFor = (name: string) => Array.from(advanced.querySelectorAll('.setting-item'))
		.find((row) => row.querySelector('.setting-item-name')?.textContent === name);

	const retentionRow = rowFor('Prompt cache retention');
	const warmingRow = rowFor('Idle cache warming');
	const statusRow = rowFor('Cache warming status');
	assert.ok(retentionRow && warmingRow && statusRow);

	const toggle = warmingRow.querySelector<HTMLInputElement>('input')!;
	assert.equal(toggle.checked, false, '缓存保温默认关闭');
	assert.match(statusRow.querySelector('.setting-item-description')?.textContent ?? '', /Off\./u);

	// 开启保温开关并验证状态更新。
	toggle.checked = true;
	toggle.dispatchEvent(event('change'));
	await (toggle as HTMLInputElement & { changeResult?: Promise<void> }).changeResult;
	assert.equal(settings.promptCache?.warming, true);
	assert.match(statusRow.querySelector('.setting-item-description')?.textContent ?? '', /Enabled and idle/u);

	// 切换保留档位为 long。
	const select = retentionRow.querySelector<HTMLSelectElement>('select')!;
	select.value = 'long';
	select.dispatchEvent(event('change'));
	await (select as HTMLSelectElement & { changeResult?: Promise<void> }).changeResult;
	assert.equal(settings.promptCache?.retention, 'long');

	// 关闭保温开关 → 状态回到 Off 且触发取消。
	toggle.checked = false;
	toggle.dispatchEvent(event('change'));
	await (toggle as HTMLInputElement & { changeResult?: Promise<void> }).changeResult;
	assert.equal(settings.promptCache?.warming, undefined);
	assert.deepEqual(cancelledReasons, ['disabled']);
	assert.match(statusRow.querySelector('.setting-item-description')?.textContent ?? '', /Off\./u);
});

void test('traceText distinguishes completed warming before restart from interrupted warming across locales', async () => {
	const { traceText } = await import('../usage/traceText');
	const warmedEvent = {
		version: 1 as const, at: 1000, sessionId: 's1', bootId: 'boot-old', state: 'warmed' as const, model: 'claude-x',
	};
	const scheduledEvent = {
		version: 1 as const, at: 1000, sessionId: 's1', bootId: 'boot-old', state: 'scheduled' as const, model: 'claude-x',
	};
	for (const lang of ['en', 'zh-CN', 'zh-TW'] as const) {
		const text = traceText(lang);
		const completedSummary = text.warmingSummary({ state: 'warmed', restarted: true });
		const interruptedSummary = text.warmingSummary({ state: 'stopped-on-restart', restarted: true });
		assert.notEqual(completedSummary, interruptedSummary);
		const completedNote = text.sessionWarmingNote(warmedEvent, 'boot-new');
		const interruptedNote = text.sessionWarmingNote(scheduledEvent, 'boot-new');
		assert.ok(completedNote && interruptedNote);
		assert.notEqual(completedNote, interruptedNote);
		assert.match(text.prefixOptions(['cacheSettings', 'reasoningEffort']), /cache|缓存|快取/u);
		assert.match(text.label('unknownNotReported'), /unknown|未知/u);
		assert.match(text.diffCategory('memory'), /memory|记忆|記憶/u);
		assert.match(text.diffCategory('transient-tail'), /tail|尾部/u);
		assert.match(text.cacheRetention('long'), /long|长|長/u);
		assert.match(text.transportMode('thread-continue'), /thread|线程|執行緒/u);
		assert.match(text.label('prefixEstimatedStable'), /estimate|估算|預估/u);
		assert.match(text.label('prefixBreakTransientTail'), /temporary|临时|臨時/u);
		assert.match(text.systemEvidence(true), /changed|变化|變化/u);
		assert.match(text.systemEvidence(false), /unchanged|无变化|無變化/u);
		assert.equal(text.systemEvidence(undefined), text.label('prefixUnknown'));
		const evidenceBreak = text.messageEvidence({ kind: 'break', atMessage: 1, previousCount: 3, currentCount: 3, category: 'receipt' });
		assert.match(evidenceBreak, /#2|第 2/u);
		assert.match(evidenceBreak, /receipt|回执|回執/u);
		assert.match(text.messageEvidence({ kind: 'append', added: 2, previousCount: 3, currentCount: 5 }), /2/u);
		assert.match(text.messageEvidence({ kind: 'shrink', atMessage: 2, previousCount: 4, currentCount: 2 }), /4|2/u);
		assert.match(text.messageEvidence({ kind: 'identical', previousCount: 3, currentCount: 3 }), /unchanged|一致/u);
		assert.equal(text.messageEvidence(undefined), text.label('prefixUnknown'));
		const refsOnly = text.toolChanges({ changed: false, residentChanged: false, deferredChanged: false, referencesChanged: true, breakpointsChanged: false });
		const breakpointsOnly = text.toolChanges({ changed: false, residentChanged: false, deferredChanged: false, referencesChanged: false, breakpointsChanged: true });
		assert.notEqual(refsOnly, text.label('prefixToolsUnchanged'));
		assert.match(refsOnly, /reference|引用/u);
		assert.notEqual(breakpointsOnly, text.label('prefixToolsUnchanged'));
		assert.match(breakpointsOnly, /breakpoint|断点|斷點/u);
		assert.equal(text.toolChanges({ changed: false, residentChanged: false, deferredChanged: false, referencesChanged: false, breakpointsChanged: false }), text.label('prefixToolsUnchanged'));
		assert.equal(text.toolChanges(undefined), text.label('prefixUnknown'));
	}
});
