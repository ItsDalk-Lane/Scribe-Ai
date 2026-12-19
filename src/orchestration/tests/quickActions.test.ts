import assert from 'node:assert/strict';
import test from 'node:test';
import { ChangeSet } from '@codemirror/state';
import type { ModelRequest, ModelResponse, ModelService, ModelStream } from '../../types';
import { mapQuickRange, quickActionModels, quickReceiver, streamQuickAction } from '../quickAction';
import { expandQuickActionLinks } from '../quickActionLinks';
import { normalizeSettings } from '../settings/defaults';
import { availableQuickMembers, normalizeQuickActions, quickPrompt, saveQuickEntry, visibleQuickEntries, type QuickAction, type QuickGroup } from '../settings/quickActions';
import { isUsageRecord } from '../storage/usageLedger';

const action: QuickAction = { id: 'rewrite', kind: 'action', name: '润色', visible: true, prompt: '改写：{} / {}' };

void test('quick action settings reopen with the same order, groups and visibility', () => {
	const group = { id: 'group', kind: 'group' as const, name: '写作', visible: true, children: [action] };
	const config = normalizeQuickActions({ enabled: true, limit: 5, entries: [group, { ...action, id: 'hidden', visible: false }] });
	assert.deepEqual(normalizeQuickActions(JSON.parse(JSON.stringify(config))), config);
	assert.deepEqual(visibleQuickEntries(config.entries), [group]);
	assert.deepEqual(normalizeSettings(null).quickActions, { enabled: true, limit: 4, entries: [] });
	const legacy = normalizeSettings({ providerId: 'previous', model: 'previous-text', quickActions: { ...config, entries: [action] } });
	assert.deepEqual(legacy.quickActions?.entries[0], { ...action, model: { providerId: 'previous', model: 'previous-text' } });
	assert.equal(quickPrompt('处理选区', '原文\n第二行'), '处理选区\n\n原文\n第二行');
	assert.equal(quickPrompt('{} / {}', '$&{}'), '$&{} / $&{}');
	assert.equal(isUsageRecord({ at: 1, providerId: 'test', model: 'test', kind: 'quick-action' }), true);
});

void test('quick action range follows unrelated edits and invalidates when its original text changes', () => {
	const range = { from: 3, to: 9 };
	assert.deepEqual(mapQuickRange(range, ChangeSet.of([{ from: 3, insert: '前' }, { from: 9, insert: '后' }], 14)), { from: 4, to: 10 });
	assert.equal(mapQuickRange(range, ChangeSet.of({ from: 5, insert: '新' }, 14)), undefined);
	assert.equal(mapQuickRange(range, ChangeSet.of({ from: 2, to: 4 }, 14)), undefined);
});

void test('saving a group moves existing nested members once and releases removed members', () => {
	const removed = { ...action, id: 'removed' };
	const group: QuickGroup = { id: 'group', kind: 'group', name: '组', visible: true, children: [removed] };
	const subgroup: QuickGroup = { id: 'subgroup', kind: 'group', name: '子组', visible: true, children: [action] };
	const added = { ...action, id: 'new-action' };
	const draft = { ...group, children: [subgroup, added] };
	const initial = [action, group];
	assert.deepEqual(availableQuickMembers([action, subgroup, removed], draft.children, 0), [removed]);
	assert.deepEqual(availableQuickMembers([action, subgroup], [], 2), [action]);
	assert.deepEqual(initial, [action, group]);
	const saved = normalizeQuickActions({ entries: saveQuickEntry(initial, draft) });
	assert.deepEqual(saved.entries, [draft, removed]);
	const elsewhere = { ...group, id: 'elsewhere', children: [action] };
	assert.deepEqual(saveQuickEntry([elsewhere], draft), [{ ...elsewhere, children: [] }, draft]);
});

function fixture(configuredAction = action) {
	const settings = normalizeSettings({ providerId: 'test', model: 'second-text', providerModels: { test: ['first-text', 'second-text', 'not-text'] } });
	const requests: ModelRequest[] = [];
	let active = true;
	let address = 'https://example.test/v1';
	const models = {
		modelType: (_provider: string, model: string) => model === 'not-text' ? 'image' : 'text',
		modelConnection: () => ({ api: 'openai-completions', baseUrl: address, source: 'configured' }),
		thinkingOptions: () => ({ levels: ['off', 'medium', 'high'], level: 'medium' }),
		stream(request: ModelRequest) {
			requests.push(request);
			return {
				async *[Symbol.asyncIterator]() {
					await request.beforeSend?.(address + '/chat/completions');
					yield { type: 'text_delta', delta: '前半' };
					yield { type: 'text_delta', delta: '后半' };
				},
				result: async () => ({ stopReason: 'end', content: '前半后半' }) as ModelResponse,
				cancel: () => {},
			} as unknown as ModelStream;
		},
	} as unknown as ModelService;
	const receiver = quickReceiver(configuredAction, settings, models);
	const controller = new AbortController();
	const chunks: string[] = [];
	const execute = (onText = (text: string) => { chunks.push(text); }) => streamQuickAction({
		action: configuredAction, settings, models, receiver, selection: '选区', signal: controller.signal, onText, verifySelection: async () => active,
	});
	return { execute, controller, settings, models, requests, chunks, disconnect: () => { active = false; },
		switchAddress: () => { address = 'https://changed.example.test/v1'; } };
}

void test('quick action streams the selection alone and ignores deltas after cancellation', async () => {
	const success = fixture();
	assert.equal(await success.execute(), '前半后半');
	assert.deepEqual(success.chunks, ['前半', '前半后半']);
	const [request] = success.requests;
	assert.ok(request);
	assert.deepEqual(request.messages, [{ role: 'user', content: '改写：选区 / 选区' }]);
	assert.deepEqual(request.tools, []);
	assert.equal(request.usageKind, 'quick-action');
	assert.equal(request.model, 'first-text');
	assert.equal(request.reasoning, 'medium');
	assert.ok(request.system);
	assert.doesNotMatch(request.system, /\p{Script=Han}/u);
	assert.ok(request.system.includes("Respond in the user's language unless the user explicitly requests another language."));
	const cancelled = fixture();
	await assert.rejects(cancelled.execute(text => {
		cancelled.chunks.push(text);
		cancelled.controller.abort();
	}), { name: 'AbortError' });
	assert.deepEqual(cancelled.chunks, ['前半']);
});

void test('quick actions persist explicit models and send only a currently available thinking level', async () => {
	const choice = { providerId: 'test', model: 'second-text' };
	const configured = { ...action, model: choice, thinkingLevel: 'high' };
	assert.deepEqual(normalizeQuickActions({ entries: [configured] }).entries, [configured]);
	const selected = fixture(configured);
	assert.deepEqual(quickActionModels(selected.settings, selected.models).map(({ model }) => model), ['first-text', 'second-text']);
	await selected.execute();
	assert.equal(selected.requests[0]?.model, 'second-text');
	assert.equal(selected.requests[0]?.reasoning, 'high');
	const off = fixture({ ...configured, thinkingLevel: 'off' });
	await off.execute();
	assert.equal(off.requests[0]?.reasoning, null);
	const removed = fixture({ ...configured, thinkingLevel: 'unsupported' });
	await removed.execute();
	assert.equal(removed.requests[0]?.reasoning, 'medium');
});

void test('quick actions reject removed selections, disabled models and changed receivers', async () => {
	const stale = fixture();
	stale.disconnect();
	await assert.rejects(stale.execute(), /原选区/u);
	assert.equal(stale.requests.length, 0);
	const disabled = fixture();
	disabled.settings.disabledProviderIds.push('test');
	await assert.rejects(disabled.execute(), /模型不可用/u);
	assert.equal(disabled.requests.length, 0);
	const changed = fixture();
	changed.switchAddress();
	await assert.rejects(changed.execute(), /接收方已变化/u);
	assert.equal(changed.requests.length, 0);
});

void test('quick actions expand wikilinks, aliased links and local markdown links in place with at most one nested level', async () => {
	const files = new Map<string, string>([
		['Source.md', '源笔记'],
		['Folder/A.md', 'A内容 [[B|B别名]] 和 [D链接](D.md) 以及 [外链](https://example.com)'],
		['B.md', 'B内容 [[C]] 和 [[Source]]'],
		['C.md', 'C内容（不应展开）'],
		['D.md', 'D内容 [[C]]'],
		['Space Dir/My Note.md', '空格笔记内容'],
	]);
	const reads: string[] = [];
	const resolver = {
		resolveNote(target: string) {
			const clean = target.trim();
			const match = [...files.keys()].find((path) => path === clean || path === `${clean}.md` || path.endsWith(`/${clean}.md`) || path.endsWith(`/${clean}`));
			return match ? { path: match } : undefined;
		},
		async readNote(path: string) {
			reads.push(path);
			return files.get(path);
		},
	};
	const selection = [
		'开头 [[A]]',
		'别名 [[Folder/A|看A]]',
		'章节 [[D#小节|跳D]]',
		'空格 [打开](<Space Dir/My Note.md>)',
		'编码 [再看](Space%20Dir/My%20Note.md "标题")',
		'代码 `[[A]]`',
		'嵌入 ![[A]]',
		'外链 [网站](https://example.com)',
		'锚点 [本节](#heading)',
		'缺失 [[Missing]]',
		'自引用 [[Source]]',
		'```md',
		'[[A]]',
		'```',
	].join('\n');

	const expanded = await expandQuickActionLinks(selection, 'Source.md', resolver);
	assert.equal(expanded, [
		'开头 A内容 B内容 [[C]] 和 [[Source]] 和 D内容 [[C]] 以及 [外链](https://example.com)',
		'别名 A内容 B内容 [[C]] 和 [[Source]] 和 D内容 [[C]] 以及 [外链](https://example.com)',
		'章节 D内容 C内容（不应展开）',
		'空格 空格笔记内容',
		'编码 空格笔记内容',
		'代码 `[[A]]`',
		'嵌入 ![[A]]',
		'外链 [网站](https://example.com)',
		'锚点 [本节](#heading)',
		'缺失 [[Missing]]',
		'自引用 [[Source]]',
		'```md',
		'[[A]]',
		'```',
	].join('\n'));
	// 同一份笔记只读取一次，且 A -> B -> C 这类两层嵌套不会读取 C.md（顶层 D -> C 属一层嵌套会被读取）。
	assert.deepEqual([...new Set(reads)].sort(), ['B.md', 'C.md', 'D.md', 'Folder/A.md', 'Space Dir/My Note.md']);
	assert.equal(reads.filter((path) => path === 'Folder/A.md').length, 1);

	// 端到端通过 streamQuickAction 发送展开后的全文，且最多只解析一层嵌套（A -> B -> [[C]]）。
	const run = fixture();
	await streamQuickAction({
		action, settings: run.settings, models: run.models, receiver: quickReceiver(action, run.settings, run.models),
		selection: '摘要：[[A]]', signal: run.controller.signal, onText() {}, verifySelection: async () => true,
		expandSelection: (text, signal) => expandQuickActionLinks(text, 'Source.md', resolver, signal),
	});
	const expectedA = '摘要：A内容 B内容 [[C]] 和 [[Source]] 和 D内容 [[C]] 以及 [外链](https://example.com)';
	assert.deepEqual(run.requests[0]?.messages, [{ role: 'user', content: `改写：${expectedA} / ${expectedA}` }]);
});
