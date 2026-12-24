import { test } from 'node:test';
import { setTimeout } from 'node:timers';
import assert from 'node:assert/strict';
import type { Api, AssistantMessage, Context, Model } from '@earendil-works/pi-ai';
import { getCacheWarmingDelayMs } from '@earendil-works/pi-ai';
import { addRollingCacheBreakpoint, anthropicBlockFingerprint, countCacheBreakpoints, extractAnthropicCacheBreakpoints, messageBreakpointReferences, sortToolsByName } from '../prefixCache';
import {
	MAX_PREFIX_MESSAGE_HASHES,
	PREFIX_FINGERPRINT_VERSION,
	PrefixTracker,
	canReusePreviousBreakpoints,
	comparePrefixInput,
	estimateStablePrefixTokens,
	isSavedPrefixBaseline,
	isPrefixVerdict,
	isSavedPrefixDiagnostic,
	prefixRouteKey,
	preparePrefixPayload,
	toSavedPrefixBaseline,
} from '../prefixStability';
import {
	CacheWarmer,
	isSavedCacheWarmingEvent,
	summarizeWarmingForNextRequest,
	type CacheWarmingReason,
	type SavedCacheWarmingEvent,
} from '../cacheWarmer';
import { buildSystemPrompt } from '../../orchestration/context/systemPrompt';
import { buildWorkspaceSystemPrompt } from '../../orchestration/context/workspacePrompt';

// T1：同一状态重复组装必须产生完全相同的字节。
void test('system prompt is byte-stable across rebuilds', () => {
	for (const kind of ['chat', 'focused', 'child', 'analysis', 'dialog', 'calculation'] as const) {
		assert.equal(buildSystemPrompt(kind, 'en'), buildSystemPrompt(kind, 'en'));
		assert.equal(buildSystemPrompt(kind, 'zh-CN'), buildSystemPrompt(kind, 'zh-CN'));
	}
	assert.equal(buildWorkspaceSystemPrompt('en'), buildWorkspaceSystemPrompt('en'));
});

// T4：静态系统块禁止携带时钟、随机编号等每次都会变的内容。
void test('system prompt carries no volatile clock or identifier content', () => {
	const texts = [
		buildSystemPrompt('chat', 'en'), buildSystemPrompt('chat', 'zh-CN'),
		buildWorkspaceSystemPrompt('en'), buildWorkspaceSystemPrompt('zh-CN'),
	];
	const volatile = [
		/\d{4}-\d{2}-\d{2}/u, // ISO 日期
		/\d{1,2}:\d{2}(:\d{2})?/u, // 时刻
		/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu, // UUID
		/\bDate\b/u, /\b当前日期\b/u, /\bDate and timezone\b/u,
	];
	for (const text of texts) {
		for (const pattern of volatile) assert.ok(!pattern.test(text), `volatile content ${pattern} found in system prompt`);
	}
});

// T3：工具表规范序——同一集合无论输入顺序如何都序列化出相同字节，且不改动入参。
void test('tool table serializes deterministically regardless of input order', () => {
	const a = { name: 'Write' }, b = { name: 'Read' }, c = { name: 'Edit' };
	const input = [a, b, c];
	const sorted = sortToolsByName(input);
	assert.deepEqual(sorted.map(t => t.name), ['Edit', 'Read', 'Write']);
	assert.deepEqual(sortToolsByName([c, a, b]), sorted);
	assert.deepEqual(input, [a, b, c], 'must not mutate the input array');
	assert.equal(JSON.stringify(sortToolsByName([b, c, a])), JSON.stringify(sorted));
});

function anthropicPayload(messageCount: number, breakpoints: number) {
	const messages = Array.from({ length: messageCount }, (_, index) => ({
		role: index % 2 ? 'assistant' : 'user',
		content: [{ type: 'text', text: `message ${index}` }],
	}));
	const payload: Record<string, unknown> = {
		system: [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }],
		tools: [{ name: 'Read', description: 'd', input_schema: {} }],
		messages,
	};
	const last = messages[messageCount - 1]!.content[0] as Record<string, unknown>;
	last.cache_control = { type: 'ephemeral' };
	let extra = breakpoints - 2;
	const tools = payload.tools as Array<Record<string, unknown>>;
	while (extra-- > 0) tools.push({ name: `T${extra}`, description: 'd', input_schema: {}, cache_control: { type: 'ephemeral' } });
	return payload;
}

// T2：滚动断点只追加、不改动已有字节，并遵守 4 断点上限。
void test('rolling breakpoint appends to penultimate message without touching prior bytes', () => {
	const payload = anthropicPayload(4, 3);
	const before = JSON.stringify(payload);
	const beforeMessages = JSON.stringify((payload.messages as unknown[]).slice(0, 2));
	const result = addRollingCacheBreakpoint(payload, 'anthropic-messages') as typeof payload;
	assert.equal(countCacheBreakpoints(result), 4);
	const penultimate = (result.messages as Array<{ content: Array<Record<string, unknown>> }>)[2]!;
	assert.deepEqual(penultimate.content[0]!.cache_control, { type: 'ephemeral' });
	assert.equal(JSON.stringify((result.messages as unknown[]).slice(0, 2)), beforeMessages);
	assert.equal(addRollingCacheBreakpoint(payload, 'openai-completions'), payload);
	const full = anthropicPayload(4, 4);
	const fullBefore = JSON.stringify(full);
	addRollingCacheBreakpoint(full, 'anthropic-messages');
	assert.equal(JSON.stringify(full), fullBefore);
	const tiny = anthropicPayload(1, 2);
	assert.equal(addRollingCacheBreakpoint(tiny, 'anthropic-messages'), tiny);
	assert.ok(before.length > 0);
});

void test('rolling breakpoint inherits the existing cache TTL tier and refuses mixed TTL payloads', () => {
	const payload = anthropicPayload(3, 2);
	(payload.system as Array<Record<string, unknown>>)[0]!.cache_control = { type: 'ephemeral', ttl: '1h' };
	const last = (payload.messages as Array<{ content: Array<Record<string, unknown>> }>)[2]!;
	last.content[0]!.cache_control = { type: 'ephemeral', ttl: '1h' };
	const result = addRollingCacheBreakpoint(payload, 'anthropic-messages') as typeof payload;
	const penultimate = (result.messages as Array<{ content: Array<Record<string, unknown>> }>)[1]!;
	assert.deepEqual(penultimate.content[0]!.cache_control, { type: 'ephemeral', ttl: '1h' });
	const mixed = anthropicPayload(3, 2);
	(mixed.system as Array<Record<string, unknown>>)[0]!.cache_control = { type: 'ephemeral', ttl: '1h' };
	const mixedBefore = JSON.stringify(mixed);
	assert.equal(JSON.stringify(addRollingCacheBreakpoint(mixed, 'anthropic-messages')), mixedBefore, '已有混合 TTL 时不追加新断点');
});

// 前缀诊断：精确定位系统、工具、历史首处改写、同时缩短+改写、纯缩短、纯追加和相同。
void test('prefix tracker locates first real diff across system, tools, history and shrink', () => {
	const tracker = new PrefixTracker();
	const payload = (messages: unknown[], system = 'rules', tools: unknown[] = [{ name: 'Read' }]) => ({ system, tools, messages });
	const m = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });

	assert.deepEqual(tracker.observe('s', payload([m('a'), m('b'), m('c')])), { kind: 'first' });
	assert.deepEqual(tracker.observe('s', payload([m('a'), m('b'), m('c'), m('d')])), { kind: 'append', added: 1 });
	assert.deepEqual(tracker.observe('s', payload([m('a'), m('b'), m('c'), m('d')])), { kind: 'identical' });

	// 改写第 2 条（index 1）且同时改写第 4 条（index 3）→ 必须定位到第一处真实差异 index 1，而非末条。
	assert.deepEqual(tracker.observe('s', payload([m('a'), m('B'), m('c'), m('D')])), {
		kind: 'break', reason: 'history', segment: 'messages', atMessage: 1, previousCount: 4, currentCount: 4,
	});

	// 既改写第 1 条（index 0）又缩短长度（4 -> 2）→ 第一处真实差异在 index 0，不能误判成纯缩短。
	assert.deepEqual(tracker.observe('s', payload([m('A'), m('B')])), {
		kind: 'break', reason: 'history', segment: 'messages', atMessage: 0, previousCount: 4, currentCount: 2,
	});

	// 前缀完全一致但条数减少（2 -> 1）→ 纯缩短，定位到首个缺失位置 index 1。
	assert.deepEqual(tracker.observe('s', payload([m('A')])), {
		kind: 'break', reason: 'shrink', segment: 'messages', atMessage: 1, previousCount: 2, currentCount: 1,
	});

	// 工具声明变化 → 区分出 tools 而非笼统 static。
	assert.deepEqual(tracker.observe('s', payload([m('A')], 'rules', [{ name: 'Read' }, { name: 'Edit' }])), {
		kind: 'break', reason: 'tools', segment: 'tools',
	});

	// 系统提示变化（即使工具也变了）→ 优先报告最靠前的系统段变化。
	assert.deepEqual(tracker.observe('s', payload([m('A')], 'rules2', [{ name: 'Write' }])), {
		kind: 'break', reason: 'system', segment: 'system',
	});

	// 非请求体不判定。
	assert.equal(tracker.observe('s', null), undefined);
});

// 兼容多种协议载荷：Anthropic 滚动断点、OpenAI Completions、Responses input、Google、Bedrock、Pi Messages。
void test('prefix fingerprinting supports messages, Responses input, Anthropic rolling breakpoints, Google, Bedrock and Pi messages', () => {
	// 1. Anthropic：首轮末条字符串消息被 SDK 包装为带 cache_control 的块数组，次轮退回纯字符串并在尾部追加新消息 → 必须判为纯追加，不误报断裂。
	const anthropicTracker = new PrefixTracker();
	const routeA = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	assert.deepEqual(anthropicTracker.observe('a', {
		system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
		tools: [{ name: 'Read', cache_control: { type: 'ephemeral' } }],
		messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] }],
	}, { api: 'anthropic-messages', route: routeA }), { kind: 'first' });
	assert.deepEqual(anthropicTracker.observe('a', {
		system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
		tools: [{ name: 'Read', cache_control: { type: 'ephemeral' } }],
		messages: [
			{ role: 'user', content: 'hello' },
			{ role: 'assistant', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] },
			{ role: 'user', content: [{ type: 'text', text: 'next', cache_control: { type: 'ephemeral' } }] },
		],
	}, { api: 'anthropic-messages', route: routeA }), { kind: 'append', added: 2 });

	// 2. OpenAI Responses API：instructions + input（数组或字符串），含前导 developer 项；previous_response_id 不误报。
	const respTracker = new PrefixTracker();
	const routeR = prefixRouteKey({ providerId: 'openai', model: 'gpt-5', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' });
	assert.deepEqual(respTracker.observe('r', {
		instructions: 'base instructions',
		tools: [{ type: 'function', name: 'Read' }],
		input: [
			{ role: 'developer', content: 'dev rule' },
			{ role: 'user', content: [{ type: 'input_text', text: 'turn 1' }] },
		],
	}, { api: 'openai-responses', route: routeR }), { kind: 'first' });
	assert.deepEqual(respTracker.observe('r', {
		instructions: 'base instructions',
		tools: [{ type: 'function', name: 'Read' }],
		input: [
			{ role: 'developer', content: 'dev rule' },
			{ role: 'user', content: [{ type: 'input_text', text: 'turn 1' }] },
			{ type: 'function_call', call_id: 'c1', name: 'Read', arguments: '{}' },
			{ type: 'function_call_output', call_id: 'c1', output: 'ok' },
		],
	}, { api: 'openai-responses', route: routeR }), { kind: 'append', added: 2 });
	assert.deepEqual(respTracker.observe('r', {
		instructions: 'base instructions',
		tools: [{ type: 'function', name: 'Read' }],
		input: [
			{ role: 'developer', content: 'dev rule' },
			{ role: 'user', content: [{ type: 'input_text', text: 'turn 1' }] },
			{ type: 'function_call', call_id: 'c1', name: 'Read', arguments: '{}' },
			{ type: 'function_call_output', call_id: 'c1', output: 'CHANGED' },
		],
	}, { api: 'openai-responses', route: routeR }), {
		kind: 'break', reason: 'history', segment: 'messages', atMessage: 2, previousCount: 3, currentCount: 3, category: 'receipt',
	});
	// 服务端续接携带 previous_response_id 时跳过，不误判。
	assert.equal(preparePrefixPayload({ previous_response_id: 'resp_123', input: 'delta' }, { api: 'openai-responses' }), undefined);

	// 3. OpenAI Completions：前导 system 消息归入 system 段，改写它报 system 而不是 message #0。
	const oaiTracker = new PrefixTracker();
	assert.deepEqual(oaiTracker.observe('o', {
		messages: [{ role: 'system', content: 'S1' }, { role: 'user', content: 'u1' }],
		tools: [],
	}, { api: 'openai-completions' }), { kind: 'first' });
	assert.deepEqual(oaiTracker.observe('o', {
		messages: [{ role: 'system', content: 'S2' }, { role: 'user', content: 'u1' }],
		tools: [],
	}, { api: 'openai-completions' }), { kind: 'break', reason: 'system', segment: 'system' });

	// 4. Google Generative AI、Bedrock（剥离滚动 cachePoint）和 Pi Messages（剥离运行期 timestamp）。
	const googleTracker = new PrefixTracker();
	assert.deepEqual(googleTracker.observe('g', {
		config: { systemInstruction: 'gsys', tools: [{ functionDeclarations: [{ name: 'Read' }] }] },
		contents: [{ role: 'user', parts: [{ text: 'q1' }] }],
	}, { api: 'google-generative-ai' }), { kind: 'first' });
	assert.deepEqual(googleTracker.observe('g', {
		config: { systemInstruction: 'gsys', tools: [{ functionDeclarations: [{ name: 'Read' }] }] },
		contents: [{ role: 'user', parts: [{ text: 'q1' }] }, { role: 'model', parts: [{ text: 'a1' }] }],
	}, { api: 'google-generative-ai' }), { kind: 'append', added: 1 });

	const bedrockTracker = new PrefixTracker();
	assert.deepEqual(bedrockTracker.observe('b', {
		system: [{ text: 'bsys' }],
		toolConfig: { tools: [{ toolSpec: { name: 'Read' } }] },
		messages: [{ role: 'user', content: [{ text: 'q1' }, { cachePoint: { type: 'default' } }] }],
	}, { api: 'bedrock-converse-stream' }), { kind: 'first' });
	assert.deepEqual(bedrockTracker.observe('b', {
		system: [{ text: 'bsys' }],
		toolConfig: { tools: [{ toolSpec: { name: 'Read' } }] },
		messages: [{ role: 'user', content: [{ text: 'q1' }] }, { role: 'assistant', content: [{ text: 'a1' }] }],
	}, { api: 'bedrock-converse-stream' }), { kind: 'append', added: 1 });

	const piTracker = new PrefixTracker();
	assert.deepEqual(piTracker.observe('p', {
		context: { systemPrompt: 'psys', tools: [], messages: [{ role: 'user', content: 'q1', timestamp: 1000 }] },
	}, { api: 'pi-messages' }), { kind: 'first' });
	assert.deepEqual(piTracker.observe('p', {
		context: { systemPrompt: 'psys', tools: [], messages: [
			{ role: 'user', content: 'q1', timestamp: 9999 },
			{ role: 'assistant', content: [{ type: 'text', text: 'a1' }], timestamp: 10000 },
		] },
	}, { api: 'pi-messages' }), { kind: 'append', added: 1 });
});

// 路由变更、旧会话、损坏基准与跨重启恢复，均不误报；超长消息有界分桶且零明文隐私泄露。
void test('prefix baseline is bounded, versioned, irreversible, and handles route changes and legacy/invalid baselines', () => {
	const secretSystem = 'SECRET_SYSTEM_INSTRUCTIONS_API_KEY_sk-live-123456';
	const secretMsg = 'CONFIDENTIAL_ATTACHMENT_CONTENT_TOKEN_987654';
	const bigMessages = Array.from({ length: 600 }, (_, i) => ({ role: 'user', content: `${secretMsg}-${i}` }));
	const route1 = prefixRouteKey({
		providerId: 'openai', model: 'gpt-5', api: 'openai-completions',
		baseUrl: 'https://user:pass@api.example.com/v1?api_key=sk-secret',
	});
	const route1Clean = prefixRouteKey({
		providerId: 'openai', model: 'gpt-5', api: 'openai-completions',
		baseUrl: 'https://api.example.com/v1/',
	});
	assert.equal(route1, route1Clean, '路由指纹去敏且规范化末尾斜杠');

	const prepared1 = preparePrefixPayload({ system: secretSystem, tools: [{ name: 'SecretTool' }], messages: bigMessages }, { api: 'openai-completions', route: route1 });
	assert.ok(prepared1);
	const baseline = toSavedPrefixBaseline(prepared1, {
		sessionId: 'conv-1', requestId: 'req-1', attempt: 0, send: 0, at: 1000, bootId: 'boot-1', warmingEnabled: false,
	});
	assert.equal(baseline.version, PREFIX_FINGERPRINT_VERSION);
	assert.ok(baseline.messageHashes.length <= MAX_PREFIX_MESSAGE_HASHES, '分段哈希必须有界');
	assert.ok(baseline.bucketSize > 1);
	assert.equal(isSavedPrefixBaseline(baseline), true);

	// 隐私校验：序列化后的基准不含任何正文、工具名、URL 或密钥。
	const serialized = JSON.stringify(baseline);
	assert.doesNotMatch(serialized, /SECRET_SYSTEM|CONFIDENTIAL_ATTACHMENT|SecretTool|sk-live|sk-secret|api\.example\.com|user:pass/u);
	assert.ok(Buffer.byteLength(serialized) <= 16 * 1024);

	// 跨重启比对：改写第 310 条消息仍能定位到包含该消息的分桶范围。
	const edited = bigMessages.slice();
	edited[310] = { role: 'user', content: 'EDITED_310' };
	const preparedEdited = preparePrefixPayload({ system: secretSystem, tools: [{ name: 'SecretTool' }], messages: edited }, { api: 'openai-completions', route: route1 })!;
	const diff = comparePrefixInput(baseline, preparedEdited);
	assert.equal(diff.kind, 'break');
	if (diff.kind === 'break') {
		assert.equal(diff.reason, 'history');
		assert.equal(diff.segment, 'messages');
		assert.ok(diff.atMessage !== undefined && diff.atMessageEnd !== undefined);
		assert.ok(diff.atMessage <= 310 && 310 <= diff.atMessageEnd);
	}

	// 纯追加 2 条消息（600 -> 602）→ 准确判为 append。
	const appended = preparePrefixPayload({
		system: secretSystem, tools: [{ name: 'SecretTool' }],
		messages: [...bigMessages, { role: 'assistant', content: 'r' }, { role: 'user', content: 'u' }],
	}, { api: 'openai-completions', route: route1 })!;
	assert.deepEqual(comparePrefixInput(baseline, appended), { kind: 'append', added: 2 });

	// 路由变更 → route-changed，不误报前缀断裂。
	const route2 = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const changedRoute = preparePrefixPayload({ system: 'other', tools: [], messages: [{ role: 'user', content: 'x' }] }, { api: 'anthropic-messages', route: route2 })!;
	assert.deepEqual(comparePrefixInput(baseline, changedRoute), { kind: 'route-changed' });

	// 旧会话无基准 / 基准损坏 → no-baseline，不误报断裂。
	assert.deepEqual(comparePrefixInput(undefined, prepared1, { hasPriorHistory: true }), { kind: 'no-baseline', reason: 'legacy' });
	assert.deepEqual(comparePrefixInput(undefined, prepared1, { hadInvalidBaseline: true }), { kind: 'no-baseline', reason: 'invalid' });

	// 版本或结构无效的基准/诊断被严格拒绝。
	assert.equal(isSavedPrefixBaseline({ ...baseline, version: 99 }), false);
	assert.equal(isSavedPrefixBaseline({ ...baseline, systemHash: 'not-a-hash' }), false);
	assert.equal(isSavedPrefixDiagnostic({ version: 2, requestId: 'r' }), false);
});

// 保温器：默认关闭时绝不重放；成本/适用性保护、取消、在途中止、重验失败、失败降级与卸载停机。
void test('cache warmer never replays while disabled', async () => {
	let replays = 0;
	const warmer = new CacheWarmer({
		enabled: () => false,
		replay: () => { replays++; return { result: () => Promise.resolve({} as never) }; },
	});
	const model = { id: 'm', api: 'anthropic-messages' } as never;
	const context = { messages: [] } as never;
	const options = {} as never;
	warmer.note(model, context, options, Promise.resolve({ stopReason: 'stop', usage: { input: 100, cacheRead: 0, cacheWrite: 0 } } as never));
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(replays, 0);
	assert.equal(warmer.status().phase, 'disabled');
	warmer.cancel();
});

function warmableModel(ttlSeconds = 11): Model<Api> {
	return {
		id: 'claude-warm-test',
		name: 'Claude Warm Test',
		api: 'anthropic-messages',
		provider: 'anthropic',
		baseUrl: 'https://api.anthropic.com',
		reasoning: false,
		input: ['text'],
		// 高写入/低读取差价，确保 300k token 净省钱远超 $0.05 门槛。
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 8192,
		promptCache: { short: ttlSeconds, long: 3600 },
	};
}

const okMessage = (promptTokens = 300_000): AssistantMessage => ({
	role: 'assistant',
	content: [{ type: 'text', text: 'done' }],
	api: 'anthropic-messages',
	provider: 'anthropic',
	model: 'claude-warm-test',
	usage: { input: promptTokens, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: promptTokens + 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: 'stop',
	timestamp: Date.now(),
});

void test('cache warmer enforces applicability and cost guards without scheduling timers', async () => {
	const events: SavedCacheWarmingEvent[] = [];
	let replays = 0;
	const warmer = new CacheWarmer({
		enabled: () => true,
		bootId: 'boot-guard',
		replay: () => { replays++; return { result: () => Promise.resolve(okMessage(1)) }; },
		onEvent: (event) => { events.push(event); },
	});
	const ctx: Context = { messages: [] };
	const meta = { sessionId: 's1', providerId: 'anthropic', modelId: 'claude-warm-test' };

	// 1. 非自适应推理的 Anthropic 模型不可安全重放 → unreplayable。
	warmer.note(warmableModel(), ctx, { reasoning: 'high' }, Promise.resolve(okMessage()), meta);
	await new Promise(r => setImmediate(r));
	assert.equal(events.at(-1)?.state, 'skipped');
	assert.equal(events.at(-1)?.reason, 'unreplayable');
	assert.equal(warmer.status().phase, 'idle');

	// 2. cacheRetention === 'none' → no-ttl。
	warmer.note(warmableModel(), ctx, { cacheRetention: 'none' }, Promise.resolve(okMessage()), meta);
	await new Promise(r => setImmediate(r));
	assert.equal(events.at(-1)?.state, 'skipped');
	assert.equal(events.at(-1)?.reason, 'no-ttl');

	// 3. 预计净收益低于阈值（prompt 太小）→ uneconomical。
	warmer.note(warmableModel(), ctx, { cacheRetention: 'short' }, Promise.resolve(okMessage(100)), meta);
	await new Promise(r => setImmediate(r));
	assert.equal(events.at(-1)?.state, 'skipped');
	assert.equal(events.at(-1)?.reason, 'uneconomical');

	assert.equal(replays, 0);
	assert.ok(events.every(isSavedCacheWarmingEvent));
	warmer.dispose();
});

void test('cache warmer aborts in-flight replay on unload, blocks stale replay on permission invalidation, and handles failure safely', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	let enabled = true;
	const events: SavedCacheWarmingEvent[] = [];
	let abortedSignal: AbortSignal | undefined;
	let replayCalls = 0;
	let replayMode: 'hang' | 'ok' | 'fail' = 'hang';

	const warmer = new CacheWarmer({
		enabled: () => enabled,
		bootId: 'boot-1',
		replay: (_model, _context, options) => {
			replayCalls++;
			abortedSignal = options.signal;
			assert.equal(options.maxTokens, 1);
			assert.equal(options.disableContinuation, true);
			assert.equal(options.maxRetries, 0);
			if (replayMode === 'fail') return { result: () => Promise.reject(new Error('network down')) };
			if (replayMode === 'ok') return { result: () => Promise.resolve(okMessage(1)) };
			return {
				result: () => new Promise<AssistantMessage>((_resolve, reject) => {
					options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
				}),
			};
		},
		onEvent: (event) => { events.push(event); },
	});

	// 1. 权限在定时触发前失效 → 绝不重发过期数据。
	let allowRevalidate = false;
	warmer.note(warmableModel(11), { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage()), {
		sessionId: 's-perm',
		providerId: 'anthropic',
		modelId: 'claude-warm-test',
		revalidate: () => allowRevalidate ? { ok: true } : { ok: false, reason: 'permission-invalid' },
	});
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(warmer.status().phase, 'scheduled');
	t.mock.timers.tick(1_500);
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(replayCalls, 0, '权限失效时不得发出重放请求');
	assert.equal(events.at(-1)?.state, 'cancelled');
	assert.equal(events.at(-1)?.reason, 'permission-invalid');

	// 2. 重放失败 → 记录 failed，不影响后续状态。
	allowRevalidate = true;
	replayMode = 'fail';
	warmer.note(warmableModel(11), { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage()), {
		sessionId: 's-fail', providerId: 'anthropic', modelId: 'claude-warm-test',
		revalidate: () => ({ ok: true }),
	});
	await Promise.resolve();
	await Promise.resolve();
	t.mock.timers.tick(1_500);
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(replayCalls, 1);
	assert.equal(events.at(-1)?.state, 'failed');
	assert.equal(events.at(-1)?.reason, 'request-failed');

	// 3. 在途保温期间插件卸载 → 立即中止 AbortSignal 并记录 stopped(unload)，此后不再接受调度。
	replayMode = 'hang';
	warmer.note(warmableModel(11), { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage()), {
		sessionId: 's-unload', providerId: 'anthropic', modelId: 'claude-warm-test',
		revalidate: () => ({ ok: true }),
	});
	await Promise.resolve();
	await Promise.resolve();
	t.mock.timers.tick(1_500);
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(warmer.status().phase, 'warming');
	assert.equal(abortedSignal?.aborted, false);
	warmer.dispose();
	assert.equal(abortedSignal?.aborted, true, '卸载必须中止在途保温请求');
	assert.equal(warmer.status().phase, 'disposed');
	assert.equal(events.at(-1)?.state, 'stopped');
	assert.equal(events.at(-1)?.reason, 'unload');

	// 卸载后再调用 note 不会调度或重放。
	const beforeCount = replayCalls;
	warmer.note(warmableModel(11), { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage()));
	t.mock.timers.tick(5_000);
	assert.equal(replayCalls, beforeCount);
	enabled = false;
	assert.equal(warmer.status().enabled, false);
});

void test('warming restart summary distinguishes unload, crash restart, disabled and in-process states without guessing TTL', () => {
	const baseBoot1 = {
		version: 1 as const, sessionId: 's1', route: 'a'.repeat(32), api: 'anthropic-messages',
		requestId: 'r1', attempt: 0, send: 0, at: 1000, bootId: 'boot-1', warmingEnabled: true,
		systemHash: 'b'.repeat(32), toolsHash: 'c'.repeat(32), messagesHash: 'd'.repeat(32),
		messageCount: 1, bucketSize: 1, messageHashes: ['e'.repeat(32)],
	};
	// 明确卸载停止 → stopped-on-unload。
	assert.equal(summarizeWarmingForNextRequest({
		enabledNow: true,
		currentBootId: 'boot-2',
		previousBaseline: baseBoot1,
		previousEvent: { version: 1, at: 2000, sessionId: 's1', bootId: 'boot-1', state: 'stopped', reason: 'unload', model: 'claude' },
	}).state, 'stopped-on-unload');

	// 崩溃/未刷盘 unload，但上次处于 scheduled 且 bootId 不同 → stopped-on-restart。
	assert.equal(summarizeWarmingForNextRequest({
		enabledNow: true,
		currentBootId: 'boot-2',
		previousBaseline: baseBoot1,
		previousEvent: { version: 1, at: 2000, sessionId: 's1', bootId: 'boot-1', state: 'scheduled', model: 'claude' },
	}).state, 'stopped-on-restart');

	// 重启前未开启（即使重启后新开了开关）→ disabled-before-restart。
	assert.equal(summarizeWarmingForNextRequest({
		enabledNow: true,
		currentBootId: 'boot-2',
		previousBaseline: { ...baseBoot1, warmingEnabled: false },
	}).state, 'disabled-before-restart');

	// 同一进程内曾保温 → warmed（即使过了很久也不自行推断服务商已过期）。
	assert.equal(summarizeWarmingForNextRequest({
		enabledNow: true,
		currentBootId: 'boot-1',
		previousBaseline: baseBoot1,
		inProcessEvent: { version: 1, at: 2000, sessionId: 's1', bootId: 'boot-1', state: 'warmed', model: 'claude' },
	}).state, 'warmed');

	// 重启前已完成一次保温 → 保留 warmed 且标注 restarted，绝不误报成仍有保温任务被打断。
	const warmedRestart = summarizeWarmingForNextRequest({
		enabledNow: true,
		currentBootId: 'boot-2',
		previousBaseline: baseBoot1,
		previousEvent: { version: 1, at: 2000, sessionId: 's1', bootId: 'boot-1', state: 'warmed', model: 'claude' },
	});
	assert.equal(warmedRestart.state, 'warmed');
	assert.equal(warmedRestart.restarted, true);

	// 跨重启已有新基准（boot-2，关闭保温）后，boot-1 的旧 unload 事件不得继续覆盖本次或下一次重启状态。
	const baseBoot2 = { ...baseBoot1, requestId: 'r2', at: 3000, bootId: 'boot-2', warmingEnabled: false };
	const staleUnload = { version: 1 as const, at: 2000, sessionId: 's1', bootId: 'boot-1', state: 'stopped' as const, reason: 'unload' as const, model: 'claude' };
	const sameBootDisabled = summarizeWarmingForNextRequest({
		enabledNow: false,
		currentBootId: 'boot-2',
		previousBaseline: baseBoot2,
		previousEvent: staleUnload,
	});
	assert.equal(sameBootDisabled.state, 'disabled');
	assert.equal(sameBootDisabled.restarted, undefined);
	const nextBootDisabled = summarizeWarmingForNextRequest({
		enabledNow: false,
		currentBootId: 'boot-3',
		previousBaseline: baseBoot2,
		previousEvent: staleUnload,
	});
	assert.equal(nextBootDisabled.state, 'disabled-before-restart');
	assert.equal(nextBootDisabled.restarted, true);
});

// 仅剥离协议规定位置上的滚动 cache_control，保留用户/工具嵌套业务字段的真实变化。
void test('prefix fingerprinting strips only protocol-level rolling cache_control and preserves nested tool/user data', () => {
	const tracker = new PrefixTracker();
	const toolMsg = (value: unknown, rolling = false) => ({
		messages: [{
			role: 'assistant',
			content: [{
				type: 'tool_use',
				id: 'call_1',
				name: 'call',
				input: { cache_control: value },
				...(rolling ? { cache_control: { type: 'ephemeral' } } : {}),
			}],
		}],
	});

	assert.deepEqual(tracker.observe('anth', toolMsg('a', true), { api: 'anthropic-messages' }), { kind: 'first' });
	// 仅协议块顶层的滚动断点撤下，嵌套 tool_use.input.cache_control 未变 → identical。
	assert.deepEqual(tracker.observe('anth', toolMsg('a', false), { api: 'anthropic-messages' }), { kind: 'identical' });
	// 嵌套 tool_use.input.cache_control 从 'a' 变为 'b' → 必须定位到 history @ 0，绝不误判 identical。
	assert.deepEqual(tracker.observe('anth', toolMsg('b', false), { api: 'anthropic-messages' }), {
		kind: 'break', reason: 'history', segment: 'messages', atMessage: 0, previousCount: 1, currentCount: 1,
	});
	// 即使嵌套字段形状与协议对象相同，仍属于工具入参，改动必须检出。
	assert.deepEqual(tracker.observe('anth', toolMsg({ type: 'ephemeral' }), { api: 'anthropic-messages' }), {
		kind: 'break', reason: 'history', segment: 'messages', atMessage: 0, previousCount: 1, currentCount: 1,
	});
	assert.deepEqual(tracker.observe('anth', toolMsg({ type: 'ephemeral', ttl: '1h' }), { api: 'anthropic-messages' }), {
		kind: 'break', reason: 'history', segment: 'messages', atMessage: 0, previousCount: 1, currentCount: 1,
	});

	// OpenAI Completions：tool_calls 参数内的 cache_control 不剥离，正文 text 块上的滚动断点正常剥离。
	const oai = new PrefixTracker();
	assert.deepEqual(oai.observe('oai', {
		messages: [
			{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] },
			{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"cache_control":"a"}' } }] },
		],
	}, { api: 'openai-completions' }), { kind: 'first' });
	assert.deepEqual(oai.observe('oai', {
		messages: [
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"cache_control":"b"}' } }] },
		],
	}, { api: 'openai-completions' }), {
		kind: 'break', reason: 'history', segment: 'messages', atMessage: 1, previousCount: 2, currentCount: 2,
	});
});

// 待定（pending）请求在切换、不适用、遗忘会话、关闭时必须一并失效；慢速过期回调不得取消更新请求，也不产生未处理拒绝。
void test('cache warmer invalidates pending requests on cancel/ineligible/forget/dispose and isolates stale callbacks and rejections', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_100_000_000 });
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
	process.on('unhandledRejection', onUnhandled);
	t.after(() => process.off('unhandledRejection', onUnhandled));

	const settle = async () => {
		for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	};

	const model = warmableModel(11);
	const warmer = new CacheWarmer({
		enabled: () => true,
		bootId: 'boot-pending',
		replay: () => { throw new Error('stale replay must not run'); },
	});
	t.after(() => warmer.dispose());

	// 1. 旧请求 a 仍在 pending 时，新请求 b 取消并记为 ineligible → a 后完成时不得安排保温。
	let resolveA!: (value: AssistantMessage) => void;
	const pendingA = new Promise<AssistantMessage>((resolve) => { resolveA = resolve; });
	warmer.note(model, { messages: [] }, { sessionId: 'a', cacheRetention: 'short' }, pendingA, {
		sessionId: 'a', providerId: model.provider, modelId: model.id,
	});
	warmer.cancelForNewRequest('b');
	warmer.noteIneligible({ sessionId: 'b', providerId: model.provider, modelId: model.id });
	resolveA(okMessage(300_000));
	await settle();
	assert.equal(warmer.status().phase, 'idle');

	// 2. pending 请求所在会话被 forgetSession 后，完成回调不得再安排。
	let resolveForget!: (value: AssistantMessage) => void;
	const pendingForget = new Promise<AssistantMessage>((resolve) => { resolveForget = resolve; });
	warmer.note(model, { messages: [] }, { sessionId: 'forget-me', cacheRetention: 'short' }, pendingForget, {
		sessionId: 'forget-me', providerId: model.provider, modelId: model.id,
	});
	warmer.forgetSession('forget-me');
	resolveForget(okMessage(300_000));
	await settle();
	assert.equal(warmer.status().phase, 'idle');

	// 3. 慢速不适用请求（持有旧代次令牌）晚于更新请求完成时，不得取消更新请求已排期的保温。
	const slowToken = warmer.beginRequest('slow-session');
	const freshToken = warmer.beginRequest('fresh-session');
	warmer.note(model, { messages: [] }, { sessionId: 'fresh-session', cacheRetention: 'short' }, Promise.resolve(okMessage(300_000)), {
		sessionId: 'fresh-session', providerId: model.provider, modelId: model.id,
	}, freshToken);
	await settle();
	assert.equal(warmer.status().phase, 'scheduled');
	assert.equal(warmer.status().sessionId, 'fresh-session');
	warmer.noteIneligible({ sessionId: 'slow-session', providerId: model.provider, modelId: model.id }, 'ineligible', slowToken);
	assert.equal(warmer.status().phase, 'scheduled');
	assert.equal(warmer.status().sessionId, 'fresh-session');

	// 4. 关闭、已清理、未派发（isDispatched=false）和拒绝 Promise 均不得产生未处理拒绝或误排期。
	const disabledWarmer = new CacheWarmer({
		enabled: () => false,
		replay: () => { throw new Error('must not replay'); },
	});
	disabledWarmer.note(model, { messages: [] }, { cacheRetention: 'short' }, Promise.reject(new Error('blocked while disabled')));
	disabledWarmer.dispose();
	disabledWarmer.note(model, { messages: [] }, { cacheRetention: 'short' }, Promise.reject(new Error('blocked after dispose')));

	const undispWarmer = new CacheWarmer({
		enabled: () => true,
		replay: () => { throw new Error('must not replay'); },
	});
	t.after(() => undispWarmer.dispose());
	undispWarmer.note(model, { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage(300_000)), {
		sessionId: 'undisp', providerId: model.provider, modelId: model.id,
		isDispatched: () => false,
	});
	await settle();
	assert.equal(undispWarmer.status().phase, 'idle');
	assert.deepEqual(unhandled, []);
});

void test('rolling breakpoint supports plain strings, moves transient-tail breakpoints to stable boundary and skips thinking blocks', () => {
	// 普通字符串倒数第二条：转换为文本块并补断点，不改动其余已有字节。
	const plain = {
		system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
		tools: [],
		messages: [
			{ role: 'user', content: 'first' },
			{ role: 'assistant', content: 'stable answer' },
			{ role: 'user', content: [{ type: 'text', text: 'last', cache_control: { type: 'ephemeral' } }] },
		],
	};
	const plainResult = addRollingCacheBreakpoint(plain, 'anthropic-messages') as typeof plain;
	assert.deepEqual(plainResult.messages[1]!.content, [{ type: 'text', text: 'stable answer', cache_control: { type: 'ephemeral' } }]);
	assert.equal(countCacheBreakpoints(plainResult), 3);

	// 尾部临时提示上的断点撤下，移到稳定历史末端；过期提示不固定进历史。
	const tail = '<system-reminder>only table</system-reminder>';
	const transient = {
		system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
		tools: [],
		messages: [
			{ role: 'user', content: 'stable question' },
			{ role: 'assistant', content: 'stable answer' },
			{ role: 'user', content: [{ type: 'text', text: tail, cache_control: { type: 'ephemeral' } }] },
		],
	};
	const moved = addRollingCacheBreakpoint(transient, 'anthropic-messages', { transientTail: [tail] }) as typeof transient;
	assert.deepEqual(moved.messages[1]!.content, [{ type: 'text', text: 'stable answer', cache_control: { type: 'ephemeral' } }]);
	assert.doesNotMatch(JSON.stringify(moved.messages[2]), /cache_control/u);
	assert.equal(countCacheBreakpoints(moved), 2);

	// 多条临时尾部提示一起撤下；不可标记的思考块跳过，断点落到更早的稳定文本。
	const transientA = '<system-reminder>progress</system-reminder>';
	const transientB = '<system-reminder>mode</system-reminder>';
	const blocks = {
		system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
		tools: [],
		messages: [
			{ role: 'user', content: 'stable question' },
			{ role: 'assistant', content: [{ type: 'thinking', thinking: 'private thought' }] },
			{ role: 'user', content: [{ type: 'text', text: transientA, cache_control: { type: 'ephemeral' } }] },
			{ role: 'user', content: [{ type: 'text', text: transientB, cache_control: { type: 'ephemeral' } }] },
		],
	};
	const skipped = addRollingCacheBreakpoint(blocks, 'anthropic-messages', { transientTail: [transientA, transientB] }) as typeof blocks;
	assert.deepEqual(skipped.messages[0]!.content, [{ type: 'text', text: 'stable question', cache_control: { type: 'ephemeral' } }]);
	assert.doesNotMatch(JSON.stringify(skipped.messages[1]), /cache_control/u, '思考块不被标记');
	assert.equal(countCacheBreakpoints(skipped), 2);

	// 关闭缓存（没有任何缓存标记）时原样返回，不新增断点。
	const disabled = { system: [{ type: 'text', text: 'sys' }], tools: [], messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] };
	assert.equal(addRollingCacheBreakpoint(disabled, 'anthropic-messages'), disabled);
});

void test('cache warmer adapts idle horizon to actual long TTL tier and skips expired wake-ups', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
	const events: SavedCacheWarmingEvent[] = [];
	let replays = 0;
	const warmer = new CacheWarmer({
		enabled: () => true,
		bootId: 'boot-long-ttl',
		replay: () => { replays++; return { result: () => Promise.resolve(okMessage(1)) }; },
		onEvent: (event) => { events.push(event); },
	});
	warmer.note(warmableModel(), { messages: [] }, { cacheRetention: 'long' }, Promise.resolve(okMessage()), {
		sessionId: 's-long', providerId: 'anthropic', modelId: 'claude-warm-test',
	});
	await Promise.resolve();
	await Promise.resolve();
	const scheduled = events.find((event) => event.state === 'scheduled');
	assert.ok(scheduled, '1 小时档位可以调度保温');
	assert.equal(scheduled.ttlMs, 3_600_000);
	assert.equal(scheduled.dueAt, scheduled.at + 3_240_000, '约 54 分钟触发');
	t.mock.timers.tick(3_240_000);
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(replays, 1, '1 小时档位在约 54 分钟实际触发');
	assert.equal(events.at(-1)?.state, 'warmed');
	warmer.dispose();

	// 睡眠唤醒后已超过实际 TTL：跳过过期保温，既不重放也不误报完成。
	let clock = 1_700_000_000_000;
	const expiredEvents: SavedCacheWarmingEvent[] = [];
	let expiredReplays = 0;
	const sleepy = new CacheWarmer({
		enabled: () => true,
		bootId: 'boot-sleep',
		now: () => clock,
		replay: () => { expiredReplays++; return { result: () => Promise.resolve(okMessage(1)) }; },
		onEvent: (event) => { expiredEvents.push(event); },
	});
	sleepy.note(warmableModel(), { messages: [] }, { cacheRetention: 'long' }, Promise.resolve(okMessage()), {
		sessionId: 's-sleep', providerId: 'anthropic', modelId: 'claude-warm-test',
	});
	await Promise.resolve();
	await Promise.resolve();
	clock += 3_600_001;
	t.mock.timers.tick(3_240_000);
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(expiredReplays, 0, '超过实际 TTL 的唤醒不重放');
	assert.equal(expiredEvents.at(-1)?.state, 'skipped');
	assert.equal(expiredEvents.at(-1)?.reason, 'idle-limit');
	sleepy.dispose();
});

void test('cache warmer rechecks expiry after async revalidation and immediately before outbound replay', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_300_000_000 });
	const micro = async (count = 8) => { for (let i = 0; i < count; i++) await Promise.resolve(); };

	// 定时触发后的异步权限复核跨过了 TTL：不得开始重放。
	const events: SavedCacheWarmingEvent[] = [];
	let replays = 0;
	const warmer = new CacheWarmer({
		enabled: () => true,
		bootId: 'boot-async-expiry',
		now: () => Date.now(),
		replay: () => { replays++; return { result: () => Promise.resolve(okMessage()) }; },
		onEvent: event => events.push(event),
	});
	warmer.note(warmableModel(), { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage()), {
		sessionId: 's-async-expiry', providerId: 'anthropic', modelId: 'claude-warm-test',
		revalidate: async () => {
			await Promise.resolve();
			t.mock.timers.tick(20_000);
			return { ok: true };
		},
	});
	await micro(2);
	t.mock.timers.tick(1_500);
	await micro();
	assert.equal(replays, 0, '异步复核耗时跨过 TTL 后不得重放');
	assert.equal(events.at(-1)?.state, 'skipped');
	assert.equal(events.at(-1)?.reason, 'idle-limit');
	warmer.dispose();

	// 模拟实际出网前守卫：首次定时复核通过，但真正发请求前再次复核耗时跨过 TTL，必须拦截。
	const outboundEvents: SavedCacheWarmingEvent[] = [];
	let outboundReplays = 0;
	let blockedReason: CacheWarmingReason | undefined;
	let revalidateCount = 0;
	let outboundMode: 'expire' | 'route' = 'expire';
	const outbound = new CacheWarmer({
		enabled: () => true,
		bootId: 'boot-outbound-expiry',
		now: () => Date.now(),
		onEvent: event => outboundEvents.push(event),
		replay: (_model, _context, _options, _meta, guard) => {
			const result = (async () => {
				const check = await guard?.('https://api.anthropic.com/v1/messages');
				if (!check?.ok) {
					blockedReason = check?.reason;
					throw new Error('outbound blocked');
				}
				outboundReplays++;
				return okMessage();
			})();
			return { result: () => result, blockedReason: () => blockedReason };
		},
	});
	outbound.note(warmableModel(), { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage()), {
		sessionId: 's-outbound-expiry', providerId: 'anthropic', modelId: 'claude-warm-test',
		revalidate: async () => {
			revalidateCount++;
			if (revalidateCount === 1) return { ok: true };
			await Promise.resolve();
			if (outboundMode === 'expire') {
				t.mock.timers.tick(20_000);
				return { ok: true };
			}
			return { ok: false, reason: 'route-changed' };
		},
	});
	await micro(2);
	t.mock.timers.tick(1_500);
	await micro();
	assert.equal(revalidateCount, 2, '真正出网前应再次执行复核');
	assert.equal(outboundReplays, 0);
	assert.equal(blockedReason, 'idle-limit');
	assert.equal(outboundEvents.at(-1)?.state, 'skipped');
	assert.equal(outboundEvents.at(-1)?.reason, 'idle-limit');

	// 出网前路由变化同样在真正 fetch 前取消。
	outboundMode = 'route';
	revalidateCount = 0;
	blockedReason = undefined;
	outbound.note(warmableModel(), { messages: [] }, { cacheRetention: 'short' }, Promise.resolve(okMessage()), {
		sessionId: 's-outbound-route', providerId: 'anthropic', modelId: 'claude-warm-test',
		revalidate: async () => {
			revalidateCount++;
			if (revalidateCount === 1) return { ok: true };
			await Promise.resolve();
			return { ok: false, reason: 'route-changed' };
		},
	});
	await micro(2);
	t.mock.timers.tick(1_500);
	await micro();
	assert.equal(outboundReplays, 0);
	assert.equal(blockedReason, 'route-changed');
	assert.equal(outboundEvents.at(-1)?.state, 'cancelled');
	assert.equal(outboundEvents.at(-1)?.reason, 'route-changed');
	outbound.dispose();
});

void test('protocol media detection distinguishes embedded media from text and tool arguments', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const anthropic = (messages: unknown[]) => preparePrefixPayload({ messages }, { api: 'anthropic-messages', route })!;
	const plain = anthropic([{ role: 'user', content: 'hello' }]);
	const textTool = anthropic([{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'x', input: { type: 'image', image_url: 'data:image/png;base64,SECRET_TOOL' } }] }]);
	const fakeToolMedia = anthropic([{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'x', input: { nested: 'image' } }] }]);
	assert.equal(textTool.optionHashes.media, fakeToolMedia.optionHashes.media, '工具参数里伪造的媒体字段不算媒体');
	const withImage = preparePrefixPayload({ messages: [
		{ role: 'user', content: 'hello' },
		{ role: 'user', content: [{ type: 'text', text: '看' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SECRET_IMAGE_BYTES' } }] },
	] }, { api: 'anthropic-messages', route })!;
	assert.notEqual(withImage.optionHashes.media, plain.optionHashes.media);
	assert.doesNotMatch(JSON.stringify(withImage.optionHashes), /SECRET_IMAGE_BYTES|SECRET_TOOL/u, '媒体选项只保存不可逆摘要');
	const toolResultText = anthropic([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'image' }] }] }]);
	const toolResultImage = anthropic([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [
		{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'SECRET_TOOL_RESULT' } },
	] }] }]);
	assert.notEqual(toolResultImage.optionHashes.media, toolResultText.optionHashes.media, '工具结果内嵌媒体应计入');

	const responseRoute = prefixRouteKey({ providerId: 'openai', model: 'gpt', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' });
	const responses = (input: unknown[]) => preparePrefixPayload({ input }, { api: 'openai-responses', route: responseRoute })!;
	const respPlain = responses([{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }]);
	const respFake = responses([{ type: 'function_call', call_id: 'c', name: 'x', arguments: '{"image_url":"data:image/png;base64,FAKE"}' }]);
	assert.equal(responses([{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }, { type: 'function_call', call_id: 'c', name: 'x', arguments: '{}' }]).optionHashes.media,
		respPlain.optionHashes.media);
	assert.equal(respFake.optionHashes.media, respPlain.optionHashes.media, '函数调用参数不误判为媒体');
	const respImage = responses([{ role: 'user', content: [{ type: 'input_text', text: 'hello' }, { type: 'input_image', detail: 'high', image_url: 'data:image/png;base64,SECRET_RESP' }] }]);
	assert.notEqual(respImage.optionHashes.media, respPlain.optionHashes.media);
	const respToolImage = responses([{ type: 'function_call_output', call_id: 'c', output: [{ type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,SECRET_OUT' }] }]);
	assert.notEqual(respToolImage.optionHashes.media, respPlain.optionHashes.media, 'Responses 工具输出内媒体应计入');

	const chatRoute = prefixRouteKey({ providerId: 'openai', model: 'gpt', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' });
	const chat = (messages: unknown[]) => preparePrefixPayload({ messages }, { api: 'openai-completions', route: chatRoute })!;
	const chatPlain = chat([{ role: 'user', content: 'hello' }]);
	const chatFake = chat([{ role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'x', arguments: '{"type":"image_url"}' } }] }]);
	assert.equal(chatFake.optionHashes.media, chatPlain.optionHashes.media, 'Chat 工具参数不误判为媒体');
	const chatImage = chat([{ role: 'user', content: [{ type: 'text', text: '看' }, { type: 'image_url', image_detail: 'low', image_url: { url: 'data:image/webp;base64,SECRET_CHAT' } }] }]);
	assert.notEqual(chatImage.optionHashes.media, chatPlain.optionHashes.media);
	const chatToolImage = chat([{ role: 'tool', tool_call_id: 'c', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,SECRET_CHAT_TOOL' } }] }]);
	assert.notEqual(chatToolImage.optionHashes.media, chatPlain.optionHashes.media, 'Chat 工具消息媒体应计入');

	// 历史图片未变续聊只追加消息：媒体选项保持不变。
	const withHistory = anthropic([{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A' } }] }]);
	const continued = anthropic([{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A' } }] }, { role: 'assistant', content: 'ok' }, { role: 'user', content: '继续' }]);
	assert.equal(continued.optionHashes.media, withHistory.optionHashes.media, '历史图未变不误报媒体变化');
});

void test('prefix diagnostics isolate model options from content and do not report system changes on cache tier switches', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const payload = (cache: { type: string; ttl?: string }, extra: Record<string, unknown> = {}) => ({
		system: [{ type: 'text', text: 'stable system', cache_control: cache }],
		tools: [{ name: 'Read', description: 'read', input_schema: {}, cache_control: cache }],
		messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: cache }] }],
		...extra,
	});
	const short = preparePrefixPayload(payload({ type: 'ephemeral' }), { api: 'anthropic-messages', route })!;
	const long = preparePrefixPayload(payload({ type: 'ephemeral', ttl: '1h' }), { api: 'anthropic-messages', route })!;
	assert.equal(short.systemHash, long.systemHash, '缓存档位不改变系统正文指纹');
	assert.equal(short.toolsHash, long.toolsHash);
	assert.equal(short.messagesHash, long.messagesHash);
	assert.notEqual(short.optionHashes.cacheSettings, long.optionHashes.cacheSettings);

	const tracker = new PrefixTracker();
	assert.deepEqual(tracker.commit('s', short, { requestId: 'r1', attempt: 0, send: 0, at: 1 }).verdict, { kind: 'first' });
	const switched = tracker.commit('s', long, { requestId: 'r2', attempt: 0, send: 0, at: 2 });
	assert.deepEqual(switched.verdict, { kind: 'identical' }, '短长档位切换不误报系统变化');
	assert.deepEqual(switched.optionsChanged, ['cacheSettings']);

	const choice = preparePrefixPayload(payload({ type: 'ephemeral', ttl: '1h' }, { tool_choice: { type: 'tool', name: 'SecretTool' } }), { api: 'anthropic-messages', route })!;
	const changed = tracker.commit('s', choice, { requestId: 'r3', attempt: 0, send: 0, at: 3 });
	assert.deepEqual(changed.verdict, { kind: 'identical' });
	assert.deepEqual(changed.optionsChanged, ['toolChoice']);
	assert.doesNotMatch(JSON.stringify(changed.baseline), /SecretTool/u, '模型选项只保存不可逆哈希');
	assert.equal(isSavedPrefixBaseline(changed.baseline), true);
	assert.equal(isSavedPrefixDiagnostic({ version: 1, requestId: 'r', attempt: 0, send: 0, at: 1, sessionId: 's', api: 'anthropic-messages',
		verdict: { kind: 'identical' }, options: { changed: ['cacheSettings'] } }), true);
	assert.equal(isSavedPrefixDiagnostic({ version: 1, requestId: 'r', attempt: 0, send: 0, at: 1, sessionId: 's', api: 'anthropic-messages',
		verdict: { kind: 'identical' }, options: { changed: ['bogus'] } }), false);
});

void test('cache warmer uses one trusted dispatch or captured baseline for absolute target and remaining delay', async t => {
	const base = 1_700_400_000_000;
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: base });
	const micro = async (count = 8) => { for (let i = 0; i < count; i++) await Promise.resolve(); };
	const modelFor = (ttlSeconds: number): Model<Api> => ({ ...warmableModel(ttlSeconds), promptCache: { short: ttlSeconds, long: 3600 } });
	const makeWarmer = () => {
		const events: SavedCacheWarmingEvent[] = [];
		let replays = 0;
		const warmer = new CacheWarmer({
			enabled: () => true, bootId: 'boot-timing', now: () => Date.now(),
			replay: () => { replays++; return { result: () => Promise.resolve(okMessage(1)) }; },
			onEvent: (event) => { events.push(event); },
		});
		return { warmer, events, replays: () => replays };
	};
	const startSlow = (warmer: CacheWarmer, model: Model<Api>, options: { cacheRetention: 'short' | 'long' }, meta: {
		sessionId: string; providerId: string; modelId: string; dispatchedAt?: () => number | undefined;
	}) => {
		let resolve!: (message: AssistantMessage) => void;
		const result = new Promise<AssistantMessage>((done) => { resolve = done; });
		warmer.note(model, { messages: [] }, options, result, meta);
		return resolve;
	};

	// 5 分钟档位、回复耗时 40 秒：仍按第 0 秒起的绝对目标第 270 秒保温，不是回复后再等 270 秒。
	const five = makeWarmer();
	assert.equal(getCacheWarmingDelayMs(300_000), 270_000);
	const resolveFive = startSlow(five.warmer, modelFor(300), { cacheRetention: 'short' },
		{ sessionId: 's-40', providerId: 'anthropic', modelId: 'claude-warm-test' });
	t.mock.timers.tick(40_000);
	resolveFive(okMessage());
	await micro();
	const fiveScheduled = five.events.find((event) => event.state === 'scheduled')!;
	assert.equal(fiveScheduled.at, base + 40_000);
	assert.equal(fiveScheduled.dueAt, base + 270_000, '绝对目标从开始等待回复前的统一基准计算');
	assert.equal(fiveScheduled.ttlMs, 300_000);
	t.mock.timers.tick(229_999);
	await micro();
	assert.equal(five.replays(), 0, '剩余延迟应为 230 秒，不额外等待完整 90%');
	t.mock.timers.tick(1);
	await micro();
	assert.equal(five.replays(), 1);
	const fiveWarmed = five.events.find((event) => event.state === 'warmed')!;
	assert.equal(fiveWarmed.at, base + 270_000);
	assert.ok(fiveWarmed.at < base + 300_000, '在本地 TTL 期限内完成保温');
	t.mock.timers.tick(600_000);
	await micro();
	assert.equal(five.replays(), 1, '一次请求最多保温一次');
	five.warmer.dispose();

	// 1 小时档位、回复耗时 370 秒：在第 3,240 秒触发而不是 3,610 秒。
	t.mock.timers.setTime(base);
	const hourly = makeWarmer();
	const resolveHourly = startSlow(hourly.warmer, modelFor(11), { cacheRetention: 'long' },
		{ sessionId: 's-370', providerId: 'anthropic', modelId: 'claude-warm-test' });
	t.mock.timers.tick(370_000);
	resolveHourly(okMessage());
	await micro();
	const hourlyScheduled = hourly.events.find((event) => event.state === 'scheduled')!;
	assert.equal(hourlyScheduled.dueAt, base + 3_240_000);
	assert.equal(hourlyScheduled.ttlMs, 3_600_000);
	t.mock.timers.tick(3_240_000 - 370_000);
	await micro();
	assert.equal(hourly.replays(), 1);
	assert.equal(hourly.events.find((event) => event.state === 'warmed')!.at, base + 3_240_000);
	hourly.warmer.dispose();

	// 回复耗时已超过本地 TTL 期限：直接跳过过期保温，不排定时器也不重放。
	t.mock.timers.setTime(base);
	const expired = makeWarmer();
	const resolveExpired = startSlow(expired.warmer, modelFor(300), { cacheRetention: 'short' },
		{ sessionId: 's-expired', providerId: 'anthropic', modelId: 'claude-warm-test' });
	t.mock.timers.tick(300_000);
	resolveExpired(okMessage());
	await micro();
	assert.equal(expired.replays(), 0);
	assert.equal(expired.events.find((event) => event.state === 'scheduled'), undefined, '过期请求不排保温');
	assert.equal(expired.events.at(-1)?.state, 'skipped');
	assert.equal(expired.events.at(-1)?.reason, 'idle-limit');
	t.mock.timers.tick(600_000);
	await micro();
	assert.equal(expired.replays(), 0);
	expired.warmer.dispose();

	// 可信的实际派发时刻优先作为统一基准；异常值（未来/非有限）退回保守基准。
	t.mock.timers.setTime(base);
	const dispatched = makeWarmer();
	const resolveDispatched = startSlow(dispatched.warmer, modelFor(300), { cacheRetention: 'short' },
		{ sessionId: 's-dispatch', providerId: 'anthropic', modelId: 'claude-warm-test', dispatchedAt: () => base + 5_000 });
	t.mock.timers.tick(40_000);
	resolveDispatched(okMessage());
	await micro();
	const dispatchedScheduled = dispatched.events.find((event) => event.state === 'scheduled')!;
	assert.equal(dispatchedScheduled.dueAt, base + 275_000, '目标 = 实际派发时刻 + 延迟');
	t.mock.timers.tick(235_000);
	await micro();
	assert.equal(dispatched.replays(), 1);
	assert.equal(dispatched.events.find((event) => event.state === 'warmed')!.at, base + 275_000);
	dispatched.warmer.dispose();

	t.mock.timers.setTime(base);
	const invalid = makeWarmer();
	const resolveInvalid = startSlow(invalid.warmer, modelFor(300), { cacheRetention: 'short' },
		{ sessionId: 's-invalid-dispatch', providerId: 'anthropic', modelId: 'claude-warm-test', dispatchedAt: () => base + 999_999 });
	t.mock.timers.tick(40_000);
	resolveInvalid(okMessage());
	await micro();
	assert.equal(invalid.events.find((event) => event.state === 'scheduled')!.dueAt, base + 270_000, '不可信派发时刻退回开始等待基准');
	invalid.warmer.dispose();
});

void test('Claude rolling breakpoints measure converted block distance, retain a findable previous position across large tool batches, and persist it across restart', () => {
	const system = [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }];
	const tools = [{ name: 'Read', description: 'd', input_schema: {}, cache_control: { type: 'ephemeral' } }];
	const payload = <T extends unknown[]>(messages: T, extra: Record<string, unknown> = {}) => ({ system, tools, messages, ...extra });
	const positions = (body: unknown) => {
		const found = extractAnthropicCacheBreakpoints(body).filter((item) => item.segment === 'messages').map((item) => item.position);
		return found.sort((a, b) => a - b);
	};
	const withLastMarker = (messages: unknown[]) => {
		const last = messages.at(-1) as { content?: unknown };
		if (Array.isArray(last.content)) {
			const block = last.content.at(-1) as Record<string, unknown>;
			block.cache_control = { type: 'ephemeral' };
		}
		return messages;
	};

	// 21 次并行工具调用：前一请求断点在第 2、3 块，新请求滚动目标在第 24 块，SDK 最后消息断点在第 45 块。
	const assistantBlocks = [
		{ type: 'text', text: '说明' },
		{ type: 'text', text: '计划' },
		...Array.from({ length: 21 }, (_, index) => ({ type: 'tool_use', id: `call-${index}`, name: 'Read', input: { file_path: `${index}.md` } })),
	];
	const toolResults = Array.from({ length: 21 }, (_, index) => ({ type: 'tool_result', tool_use_id: `call-${index}`, content: 'ok' }));
	const batch = withLastMarker([
		{ role: 'user', content: [{ type: 'text', text: '问题' }] },
		{ role: 'assistant', content: assistantBlocks },
		{ role: 'user', content: toolResults },
	]);
	assert.equal(assistantBlocks.length, 23, '助手消息 23 个块占第 2-24 块，工具回执占第 25-45 块');
	const batchBody = payload(batch);
	const previousPath = [
		{ position: 2, fingerprint: anthropicBlockFingerprint(batchBody, 2)! },
		{ position: 3, fingerprint: anthropicBlockFingerprint(batchBody, 3)! },
	];
	const retained = addRollingCacheBreakpoint(batchBody, 'anthropic-messages', { previous: previousPath }) as typeof batchBody;
	assert.deepEqual(positions(retained), [3, 45], '跨大批次保留可查找的上一稳定位置并保护当前末端');
	assert.equal(countCacheBreakpoints(retained), 4, '总数不超过 4');
	const kept = extractAnthropicCacheBreakpoints(retained).find((item) => item.segment === 'messages' && item.position === 3)!;
	assert.equal(kept.fingerprint, previousPath[1]!.fingerprint, '旧前缀未变时保留原断点位置与指纹');

	// 距离在 20 位置回看窗口内（差 19）：由当前稳定末端直接覆盖，不再额外保留旧位置。
	const nearBlocks = [
		{ type: 'text', text: '说明' },
		...Array.from({ length: 19 }, (_, index) => ({ type: 'tool_use', id: `near-${index}`, name: 'Read', input: {} })),
	];
	const nearResults = Array.from({ length: 21 }, (_, index) => ({ type: 'tool_result', tool_use_id: `near-${index}`, content: 'ok' }));
	const nearBody = payload(withLastMarker([
		{ role: 'user', content: [{ type: 'text', text: '问题' }] },
		{ role: 'assistant', content: nearBlocks },
		{ role: 'user', content: nearResults },
	]));
	assert.equal(nearBlocks.length, 20, '助手消息占第 2-21 块，末端目标在第 21 块');
	const nearPrev = [{ position: 2, fingerprint: anthropicBlockFingerprint(nearBody, 2)! }];
	const near = addRollingCacheBreakpoint(nearBody, 'anthropic-messages', { previous: nearPrev }) as typeof nearBody;
	assert.deepEqual(positions(near), [21, 42], '窗口内不额外保留旧位置');

	// 历史变更（旧指纹不匹配）：不保留失效位置，只按正常滚动目标补齐。
	const changedBody = payload(withLastMarker(JSON.parse(JSON.stringify(batch)) as unknown[]));
	const changed = addRollingCacheBreakpoint(changedBody, 'anthropic-messages', {
		previous: [{ position: 3, fingerprint: 'f'.repeat(32) }],
	}) as typeof changedBody;
	assert.deepEqual(positions(changed), [24, 45], '历史变化后不把断点放回失效位置');
	assert.equal(countCacheBreakpoints(changed), 4);

	// 不可标记块（思考块）不作为旧稳定位置；临时尾部（含动态记忆）不标记。
	const thinkingBody = payload([
		{ role: 'user', content: [{ type: 'text', text: '问题' }] },
		{ role: 'assistant', content: [{ type: 'thinking', thinking: '思考' }, { type: 'text', text: '答复' }] },
		{ role: 'user', content: [{ type: 'text', text: '下一问', cache_control: { type: 'ephemeral' } }] },
	]);
	const thinkingPrev = [{ position: 2, fingerprint: anthropicBlockFingerprint(thinkingBody, 2)! }];
	const thinking = addRollingCacheBreakpoint(thinkingBody, 'anthropic-messages', { previous: thinkingPrev }) as typeof thinkingBody;
	assert.deepEqual(positions(thinking), [3, 4], '思考块不承接断点，只标记可标记文本');
	assert.equal((thinking.messages[1]!.content as Array<Record<string, unknown>>)[0]!.cache_control, undefined, '思考块本身不被标记');

	const transientA = '<system-reminder>本轮提醒</system-reminder>';
	const transientMemory = '<system-reminder>intro\n<memories>[]</memories></system-reminder>';
	const transientBody = payload([
		{ role: 'user', content: [{ type: 'text', text: '稳定问题' }] },
		{ role: 'assistant', content: [{ type: 'text', text: '稳定回答' }] },
		{ role: 'user', content: [{ type: 'text', text: transientA }] },
		{ role: 'user', content: [{ type: 'text', text: transientMemory, cache_control: { type: 'ephemeral' } }] },
	]);
	const transient = addRollingCacheBreakpoint(transientBody, 'anthropic-messages', { transientTail: [transientA, transientMemory] }) as typeof transientBody;
	assert.deepEqual(positions(transient), [2], '断点移到临时尾部（含动态记忆）之前的稳定末端');
	assert.equal(JSON.stringify(transient.messages.slice(2)).includes('cache_control'), false);
	assert.equal(countCacheBreakpoints(transient), 3);

	// 临时尾部撤下 SDK 标记后若还需保留前次旧位置：同时保护当前稳定末端，不因尾部变化丢掉末端断点。
	const tailedBatch = payload(withLastMarker([
		{ role: 'user', content: [{ type: 'text', text: '问题' }] },
		{ role: 'assistant', content: assistantBlocks },
		{ role: 'user', content: [{ type: 'text', text: transientA }] },
	]));
	const tailT = (tailedBatch.messages[2] as { content: Array<Record<string, unknown>> }).content[0]!.text as string;
	const tailPrev = [{ position: 1, fingerprint: anthropicBlockFingerprint(tailedBatch, 1)! }];
	const tailedRetained = addRollingCacheBreakpoint(tailedBatch, 'anthropic-messages', { transientTail: [tailT], previous: tailPrev }) as typeof tailedBatch;
	assert.deepEqual(positions(tailedRetained), [1, 24], '保留旧位置的同时保护当前稳定末端');
	assert.equal(countCacheBreakpoints(tailedRetained), 4);
	assert.equal(JSON.stringify(tailedRetained.messages[2]).includes('cache_control'), false);

	// 线程增量续接只发送增量并省略历史块：不重新布置断点。
	const threaded = { ...payload([{ role: 'user', content: '增量' }]), thread: { type: 'continue', previous_message_id: 'msg_1' } };
	assert.equal(addRollingCacheBreakpoint(threaded, 'anthropic-messages', { previous: previousPath }), threaded);

	// 混用档位与断点上限：保留原样不超过 4 个；长档位在新位置保持。
	const longSystem = [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }];
	const longTools = [{ name: 'Read', description: 'd', input_schema: {}, cache_control: { type: 'ephemeral', ttl: '1h' } }];
	const longBody = { system: longSystem, tools: longTools, messages: JSON.parse(JSON.stringify(batch)) as unknown[] };
	(longBody.messages.at(-1) as { content: Array<Record<string, unknown>> }).content.at(-1)!.cache_control = { type: 'ephemeral', ttl: '1h' };
	const longRetained = addRollingCacheBreakpoint(longBody, 'anthropic-messages', { previous: previousPath }) as typeof longBody;
	assert.deepEqual(positions(longRetained), [3, 45]);
	assert.deepEqual(((longRetained.messages[1] as { content: Array<Record<string, unknown>> }).content)[1]!.cache_control, { type: 'ephemeral', ttl: '1h' });

	// 前次实际断点与指纹落盘后可跨重启恢复（旧基准校验通过并保留位置）。
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const previousPayload = payload([
		{ role: 'user', content: [{ type: 'text', text: '问题' }] },
		{ role: 'assistant', content: assistantBlocks.slice(0, 2) },
	]);
	const prevBody = withLastMarker(previousPayload.messages);
	(prevBody[1] as { content: Array<Record<string, unknown>> }).content[1]!.cache_control = { type: 'ephemeral' };
	const previousPrepared = preparePrefixPayload(previousPayload, { api: 'anthropic-messages', route })!;
	const savedBaseline = toSavedPrefixBaseline(previousPrepared, { sessionId: 'bp-session', requestId: 'r', attempt: 0, send: 0, at: 1 });
	const reloaded = JSON.parse(JSON.stringify(savedBaseline)) as typeof savedBaseline;
	assert.equal(isSavedPrefixBaseline(reloaded), true);
	assert.ok(reloaded.cacheBreakpoints?.length);
	const restoredRefs = messageBreakpointReferences(reloaded.cacheBreakpoints);
	assert.ok(restoredRefs.some((item) => item.position === 3));
	const afterRestart = addRollingCacheBreakpoint(payload(withLastMarker(JSON.parse(JSON.stringify(batch)) as unknown[])),
		'anthropic-messages', { previous: restoredRefs }) as typeof batchBody;
	assert.deepEqual(positions(afterRestart), [3, 45], '重启后仍能凭持久化位置与指纹保留旧稳定位置');
});

void test('prefix tools split resident, deferred, references and tool breakpoints; only legal Claude deferred additions avoid a resident tools break', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const read = { name: 'Read', description: 'read fixture', input_schema: {} };
	const task = { name: 'TaskCreate', description: 'create fixture', input_schema: {} };
	const modifiedTask = { ...task, description: 'changed deferred fixture' };
	const addedMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'search-1', content: [
		{ type: 'text', text: '{"tools":[{"name":"TaskCreate","direct":true}]}' }, { type: 'tool_reference', tool_name: 'TaskCreate' },
	] }] };
	const make = (tools: unknown[], extraMessages: unknown[] = []) => preparePrefixPayload({
		system: 'sys', tools, messages: [{ role: 'user', content: 'q' }, ...extraMessages],
	}, { api: 'anthropic-messages', route })!;
	const tracker = new PrefixTracker();
	const first = tracker.commit('s', make([read]), { requestId: 'r1', attempt: 0, send: 0, at: 1 });
	assert.deepEqual(first.verdict, { kind: 'first' });
	const deferred = tracker.commit('s', make([read, { ...task, defer_loading: true }], [addedMessage]), {
		requestId: 'r2', attempt: 0, send: 0, at: 2, persistedBaseline: first.baseline,
	});
	assert.deepEqual(deferred.verdict, { kind: 'append', added: 1 }, '仅新增合法延迟工具不报常驻工具前缀中断');
	assert.equal(deferred.toolChanges?.changed, true, '原始工具声明变化仍可追踪');
	assert.equal(deferred.toolChanges?.residentChanged, false);
	assert.equal(deferred.toolChanges?.deferredChanged, true);
	assert.equal(deferred.toolChanges?.deferredAdded, 1);
	assert.equal(deferred.toolChanges?.referencesChanged, true, '实际工具引用位置/内容单独追踪');
	assert.equal(deferred.toolChanges?.breakpointsChanged, false);
	assert.equal(deferred.baseline.residentToolsHash, first.baseline.residentToolsHash);
	assert.notEqual(deferred.baseline.toolsHash, first.baseline.toolsHash);
	assert.deepEqual(deferred.baseline.toolReferences, [{ message: 1, block: 0 }], '记录实际工具引用的消息/块位置');
	assert.equal(isSavedPrefixBaseline(deferred.baseline), true);

	// 常驻声明改版仍是真正的工具前缀中断。
	const residentChanged = tracker.commit('s', make([{ ...read, description: 'changed resident' }, { ...task, defer_loading: true }], [addedMessage]), {
		requestId: 'r3', attempt: 0, send: 0, at: 3, persistedBaseline: deferred.baseline,
	});
	assert.deepEqual(residentChanged.verdict, { kind: 'break', reason: 'tools', segment: 'tools' });
	assert.equal(residentChanged.toolChanges?.residentChanged, true);

	// 延迟声明本身被改版（不是新增）：不属于合法延迟追加，仍按工具前缀变化报告。
	const deferredModified = tracker.commit('s', make([read, { ...modifiedTask, defer_loading: true }], [addedMessage]), {
		requestId: 'r4', attempt: 0, send: 0, at: 4, persistedBaseline: deferred.baseline,
	});
	assert.deepEqual(deferredModified.verdict, { kind: 'break', reason: 'tools', segment: 'tools' });

	// 其他协议不套用 Claude 延迟工具规则。
	const chatRoute = prefixRouteKey({ providerId: 'openai', model: 'gpt', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' });
	const chatTracker = new PrefixTracker();
	const chatFirst = preparePrefixPayload({ messages: [{ role: 'user', content: 'q' }], tools: [{ type: 'function', name: 'Read' }] }, { api: 'openai-completions', route: chatRoute })!;
	chatTracker.commit('c', chatFirst, { requestId: 'c1', attempt: 0, send: 0, at: 1 });
	const chatSecond = preparePrefixPayload({ messages: [{ role: 'user', content: 'q' }], tools: [{ type: 'function', name: 'Read' }, { type: 'function', name: 'TaskCreate', defer_loading: true }] }, { api: 'openai-completions', route: chatRoute })!;
	const chatResult = chatTracker.commit('c', chatSecond, { requestId: 'c2', attempt: 0, send: 0, at: 2 });
	assert.deepEqual(chatResult.verdict, { kind: 'break', reason: 'tools', segment: 'tools' });
	assert.equal(chatResult.toolChanges, undefined);

	// 工具缓存断点是独立维度：位置移动只记录断点变化，不影响声明指纹或系统变化判断。
	const bpTracker = new PrefixTracker();
	const bpFirst = bpTracker.commit('b', make([{ ...read, cache_control: { type: 'ephemeral' } }, task]), { requestId: 'b1', attempt: 0, send: 0, at: 1 });
	const bpMoved = bpTracker.commit('b', make([read, { ...task, cache_control: { type: 'ephemeral' } }]), {
		requestId: 'b2', attempt: 0, send: 0, at: 2, persistedBaseline: bpFirst.baseline,
	});
	assert.deepEqual(bpMoved.verdict, { kind: 'identical' });
	assert.equal(bpMoved.toolChanges?.changed, true);
	assert.equal(bpMoved.toolChanges?.residentChanged, false);
	assert.equal(bpMoved.toolChanges?.deferredChanged, false);
	assert.equal(bpMoved.toolChanges?.referencesChanged, false);
	assert.equal(bpMoved.toolChanges?.breakpointsChanged, true);
});

void test('prefix baseline persists option-only changes so restart does not repeat a false change, while identical retries stay unchanged', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const prepared = (choice: string) => preparePrefixPayload({
		system: [{ type: 'text', text: 'stable', cache_control: { type: 'ephemeral' } }],
		tools: [{ name: 'Read', input_schema: {}, cache_control: { type: 'ephemeral' } }],
		messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] }],
		tool_choice: { type: 'tool', name: choice },
	}, { api: 'anthropic-messages', route })!;
	const tracker = new PrefixTracker();
	const optionA = prepared('Read');
	const optionB = prepared('Write');
	const first = tracker.commit('s', optionA, { requestId: 'r1', attempt: 0, send: 0, at: 1 });
	assert.deepEqual(first.verdict, { kind: 'first' });
	tracker.markPersisted('s', first.baseline);

	// 同内容重试（选项不变）：不重复写基准。
	const retry = tracker.commit('s', optionA, { requestId: 'r1', attempt: 0, send: 1, at: 2, persistedBaseline: first.baseline });
	assert.deepEqual(retry.verdict, { kind: 'identical' });
	assert.equal(retry.baselineChanged, false);
	assert.deepEqual(retry.optionsChanged, []);

	// 只改工具选择：正文相同仍判 identical，但基准内容变化必须落盘。
	const switched = tracker.commit('s', optionB, { requestId: 'r2', attempt: 0, send: 0, at: 3, persistedBaseline: first.baseline });
	assert.deepEqual(switched.verdict, { kind: 'identical' });
	assert.deepEqual(switched.optionsChanged, ['toolChoice']);
	assert.equal(switched.baselineChanged, true, '仅选项变化也必须更新落盘基准');
	tracker.markPersisted('s', switched.baseline);

	// 重启后沿用已保存的选项基准：不再重复报告同一选项差异。
	const reopened = new PrefixTracker();
	const reopenedFirst = reopened.commit('s', optionB, { requestId: 'r3', attempt: 0, send: 0, at: 4, persistedBaseline: switched.baseline });
	assert.deepEqual(reopenedFirst.verdict, { kind: 'identical' });
	assert.deepEqual(reopenedFirst.optionsChanged, [], '重启后不重复误报工具选择变化');
	assert.equal(reopenedFirst.baselineChanged, false);
	reopened.markPersisted('s', reopenedFirst.baseline);

	// 切回旧选项：再次变化并落盘；再重启又不再重复报告。
	const back = reopened.commit('s', optionA, { requestId: 'r4', attempt: 0, send: 0, at: 5, persistedBaseline: switched.baseline });
	assert.deepEqual(back.optionsChanged, ['toolChoice']);
	assert.equal(back.baselineChanged, true);
	reopened.markPersisted('s', back.baseline);
	const reopenedAgain = new PrefixTracker();
	const afterBack = reopenedAgain.commit('s', optionA, { requestId: 'r5', attempt: 0, send: 0, at: 6, persistedBaseline: back.baseline });
	assert.deepEqual(afterBack.optionsChanged, [], '切回后重启不再重复报告');
	assert.equal(afterBack.baselineChanged, false);
});

void test('prefix diagnostics classify first real difference by content category and validate bounded new fields', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const trackerFor = () => new PrefixTracker();
	const textMessage = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
	const payload = (messages: unknown[]) => ({ system: 'sys', tools: [{ name: 'Read' }], messages });
	const check = (before: unknown[], after: unknown[], category: string, transientTail?: readonly string[]) => {
		const tracker = trackerFor();
		const options = { api: 'anthropic-messages', route, ...(transientTail && { transientTail }) };
		tracker.observe('cat', payload(before), options);
		const verdict = tracker.observe('cat', payload(after), options);
		assert.equal(verdict?.kind, 'break');
		if (verdict?.kind === 'break') {
			assert.equal(verdict.reason, 'history');
			assert.equal(verdict.category, category);
		}
	};
	// 规则、技能、记忆、附件、摘要、临时尾部各归类到具体类别。
	check([textMessage('<project-rules>旧规则</project-rules>')], [textMessage('<project-rules>新规则</project-rules>')], 'rules');
	check([textMessage('<available-skills>旧目录</available-skills>')], [textMessage('<available-skills>新目录</available-skills>')], 'skills');
	check([textMessage('<memory-index>旧索引</memory-index>')], [textMessage('<memory-index>新索引</memory-index>')], 'memory');
	check([textMessage('<selected-material>旧附件</selected-material>')], [textMessage('<selected-material>新附件</selected-material>')], 'attachments');
	check([textMessage('<reference-material>Earlier conversation summary (reference only)\n旧摘要</reference-material>')],
		[textMessage('<reference-material>Earlier conversation summary (reference only)\n新摘要</reference-material>')], 'summary');
	check([textMessage('旧问题'), textMessage('<system-reminder>只输出表格</system-reminder>')], [textMessage('旧问题'), textMessage('新问题')], 'transient-tail',
		['<system-reminder>只输出表格</system-reminder>']);
	// 普通持久提醒不是临时尾部。
	check([textMessage('<system-reminder>Current permission mode: Full Access.</system-reminder>')],
		[textMessage('<system-reminder>Current permission mode: Ask for Approval.</system-reminder>')], 'reminder');
	// 工具回执变化归为历史回执类别。
	const receipt = (content: string) => [textMessage('问题'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content }] }];
	check(receipt('旧结果'), receipt('新结果'), 'receipt');
	// 动态记忆块归入记忆类别（即使它也属于临时尾部边界）。
	check([textMessage('<system-reminder>intro\n<memories>[{"id":"a"}]</memories></system-reminder>')],
		[textMessage('<system-reminder>intro\n<memories>[{"id":"b"}]</memories></system-reminder>')], 'memory');

	const verdict = { kind: 'break', reason: 'history', segment: 'messages', atMessage: 1, category: 'transient-tail' } as const;
	assert.equal(isPrefixVerdict(verdict), true);
	assert.equal(isPrefixVerdict({ ...verdict, category: 'bogus' }), false);
	const diagnostic = {
		version: 1, requestId: 'r', attempt: 0, send: 0, at: 10, sessionId: 's', api: 'anthropic-messages', verdict,
		pluginBuild: 'scribe-ai@1.2.5', recordVersion: 2, previousAt: 5, lastWarmedAt: 8, restarted: true,
		cacheRetention: 'long', transport: 'thread-continue', threadRebuilt: false, wireMessageCount: 1, logicalMessageCount: 3,
		breakpoints: { previous: [{ segment: 'messages', position: 2, fingerprint: 'a'.repeat(32), ttl: '1h' }],
			current: [{ segment: 'messages', position: 3, fingerprint: 'b'.repeat(32) }], lookbackPositions: 20 },
		tools: { changed: true, residentChanged: false, deferredChanged: true, deferredAdded: 1, referencesChanged: true, breakpointsChanged: false },
		estimatedStableTokens: 120,
	};
	assert.equal(isSavedPrefixDiagnostic(diagnostic), true);
	assert.equal(isSavedPrefixDiagnostic({ ...diagnostic, recordVersion: -1 }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...diagnostic, transport: 'wire-unknown' }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...diagnostic, breakpoints: { ...diagnostic.breakpoints, lookbackPositions: 0 } }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...diagnostic, tools: { ...diagnostic.tools, changed: 'yes' } }), false);
	// 旧格式诊断（没有新字段）继续有效。
	assert.equal(isSavedPrefixDiagnostic({ version: 1, requestId: 'old', attempt: 0, send: 0, at: 1, sessionId: 's', api: 'anthropic-messages', verdict: { kind: 'first' } }), true);
});

void test('Claude 常驻记忆独立块：断点保护其前稳定历史与本轮稳定末端，排除动态记忆与临时尾巴', () => {
	const system = [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }];
	const tools = [{ name: 'Read', description: 'd', input_schema: {}, cache_control: { type: 'ephemeral', ttl: '1h' } }];
	const payload = (messages: unknown[]) => ({ system, tools, messages });
	const messagePositions = (body: unknown) => extractAnthropicCacheBreakpoints(body)
		.filter((item) => item.segment === 'messages').map((item) => item.position).sort((a, b) => a - b);
	const tailText = '<system-reminder>本轮临时提醒</system-reminder>';
	const dynamicMemory = '<system-reminder>intro\n<memories>[{"id":"a"}]</memories></system-reminder>';
	const messages = [
		{ role: 'user', content: [{ type: 'text', text: '<session-snapshot>开场</session-snapshot>' }] }, // 1
		{ role: 'user', content: [{ type: 'text', text: '历史问题' }] }, // 2
		{ role: 'assistant', content: [{ type: 'text', text: '历史回答' }] }, // 3
		{ role: 'user', content: [{ type: 'text', text: 'RESIDENT_MEMORY_BLOCK' }] }, // 4 常驻记忆
		{ role: 'user', content: [{ type: 'text', text: '本轮问题' }] }, // 5
		{ role: 'assistant', content: [{ type: 'text', text: '调用工具' }, { type: 'tool_use', id: 'c1', name: 'Read', input: {} }] }, // 6-7
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] }, // 8 同轮工具回执
		{ role: 'user', content: [{ type: 'text', text: tailText }] }, // 9 临时尾巴（SDK 原本在此打标）
		{ role: 'user', content: [{ type: 'text', text: dynamicMemory, cache_control: { type: 'ephemeral', ttl: '1h' } }] }, // 10 动态记忆
	];
	const body = payload(messages);
	// 常驻记忆在转换后消息下标 3；临时尾部包含提醒与动态记忆。
	const result = addRollingCacheBreakpoint(body, 'anthropic-messages', {
		transientTail: [tailText, dynamicMemory], residentMemoryMessage: 3,
	}) as typeof body;
	assert.deepEqual(messagePositions(result), [3, 8], '断点落在常驻记忆之前的稳定历史与同轮工具回执末端');
	assert.equal(countCacheBreakpoints(result), 4, '系统/工具 + 两个消息断点仍不超过 4');
	assert.equal(JSON.stringify(result.messages[3]).includes('cache_control'), false, '常驻记忆块本身不当作跨轮稳定位置');
	assert.equal(JSON.stringify(result.messages.slice(8)).includes('cache_control'), false, '临时尾巴与动态记忆不写入断点');
	assert.deepEqual(((result.messages[2] as { content: Array<Record<string, unknown>> }).content)[0]!.cache_control, { type: 'ephemeral', ttl: '1h' });

	// 新一轮：有临时提醒与动态记忆尾巴，断点仍指向历史边界（记忆块前）与本轮问题（尾巴前）。
	const newTurn = payload([
		{ role: 'user', content: [{ type: 'text', text: '<session-snapshot>开场</session-snapshot>' }] }, // 1
		{ role: 'user', content: [{ type: 'text', text: '历史问题' }] }, // 2
		{ role: 'assistant', content: [{ type: 'text', text: '历史回答' }] }, // 3
		{ role: 'user', content: [{ type: 'text', text: 'RESIDENT_MEMORY_BLOCK' }] }, // 4 常驻记忆
		{ role: 'user', content: [{ type: 'text', text: '下一问' }] }, // 5
		{ role: 'user', content: [{ type: 'text', text: tailText }] }, // 6
		{ role: 'user', content: [{ type: 'text', text: dynamicMemory }] }, // 7
	]);
	const withTail = addRollingCacheBreakpoint(newTurn, 'anthropic-messages', {
		transientTail: [tailText, dynamicMemory], residentMemoryMessage: 3,
	}) as typeof newTurn;
	assert.deepEqual(messagePositions(withTail), [3, 5], '新结构下历史边界与本轮稳定末端均被保护');
	assert.equal(JSON.stringify(withTail.messages.slice(5)).includes('cache_control'), false, '临时尾部不标记');
	// 预算仅剩一个消息名额且末端尚未被标记时，优先真正可复用的跨轮历史边界。
	const budgeted = payload([
		{ role: 'user', content: [{ type: 'text', text: '历史一' }] },
		{ role: 'user', content: [{ type: 'text', text: '历史二' }] },
		{ role: 'user', content: [{ type: 'text', text: 'RESIDENT' }] },
		{ role: 'user', content: [{ type: 'text', text: '本轮' }] },
	]);
	// 已有三个断点：系统、工具与一个本轮内容断点（占掉剩余名额）。
	(budgeted.messages[3] as { content: Array<Record<string, unknown>> }).content[0]!.cache_control = { type: 'ephemeral', ttl: '1h' };
	const budgetResult = addRollingCacheBreakpoint(budgeted, 'anthropic-messages', { residentMemoryMessage: 2 }) as typeof budgeted;
	assert.deepEqual(messagePositions(budgetResult), [2, 4], '历史边界断点与已有本轮末端断点共存，总数仍为 4');
});

void test('Claude 断点前次位置只保留最新未被覆盖的有效位置，指纹包含角色与消息边界', () => {
	const system = [{ type: 'text', text: 'sys' }];
	const tools = [{ name: 'Read', input_schema: {} }];
	// 构造 40 个内容块的助手前序消息 + 最后一条短消息，滚动目标落在第 40 块。
	const blocks = Array.from({ length: 40 }, (_, index) => ({ type: 'text', text: `块 ${index}` }));
	const withExistingStyle = (): Record<string, unknown> => ({
		system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
		tools: [{ name: 'Read', input_schema: {}, cache_control: { type: 'ephemeral' } }],
		messages: [
			{ role: 'user', content: blocks },
			{ role: 'assistant', content: [{ type: 'text', text: '末尾' }] },
		],
	});
	const positions = (body: unknown) => extractAnthropicCacheBreakpoints(body)
		.filter((item) => item.segment === 'messages').map((item) => item.position).sort((a, b) => a - b);
	const payload = withExistingStyle();
	const previousBoth = [
		{ position: 1, fingerprint: anthropicBlockFingerprint(payload, 1)! },
		{ position: 15, fingerprint: anthropicBlockFingerprint(payload, 15)! },
	];
	const retained = addRollingCacheBreakpoint(payload, 'anthropic-messages', { previous: previousBoth }) as typeof payload;
	assert.deepEqual(positions(retained), [15, 40], '只保留最新且未被覆盖的前次位置');
	// 更近的有效前次位置已被新断点覆盖时，不再保留更早的位置。
	const coveredPayload = {
		system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
		tools: [{ name: 'Read', input_schema: {}, cache_control: { type: 'ephemeral' } }],
		messages: [
			{ role: 'user', content: Array.from({ length: 30 }, (_, index) => ({ type: 'text', text: `段 ${index}` })) },
			{ role: 'assistant', content: [{ type: 'text', text: '尾' }] },
		],
	};
	const fp30 = anthropicBlockFingerprint(coveredPayload, 30)!;
	const fp15 = anthropicBlockFingerprint(coveredPayload, 15)!;
	const covered = addRollingCacheBreakpoint(coveredPayload, 'anthropic-messages', {
		previous: [{ position: 1, fingerprint: anthropicBlockFingerprint(coveredPayload, 1)! }, { position: 15, fingerprint: fp15 }],
	}) as typeof coveredPayload;
	assert.deepEqual(positions(covered), [30], '更近位置被覆盖后不锁死旧位置');
	assert.ok(anthropicBlockFingerprint(coveredPayload, 30) === fp30);

	// 指纹包含角色与消息边界：同文字换角色或拆分消息边界都不能视为旧位置未变。
	const asUser = { messages: [{ role: 'user', content: '同一段文字' }] };
	const asAssistant = { messages: [{ role: 'assistant', content: '同一段文字' }] };
	assert.notEqual(anthropicBlockFingerprint(asUser, 1), anthropicBlockFingerprint(asAssistant, 1), '换角色指纹不同');
	const splitMessages = { messages: [{ role: 'user', content: '甲' }, { role: 'user', content: '乙' }] };
	const mergedBlocks = { messages: [{ role: 'user', content: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] }] };
	assert.notEqual(anthropicBlockFingerprint(splitMessages, 2), anthropicBlockFingerprint(mergedBlocks, 2), '消息边界不同指纹不同');
	void system; void tools;
});

void test('首差异按真正变化的分段分类：多段消息、Responses input_text、旧基准与持久提醒不误判', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const multi = (note: string) => ({
		role: 'user',
		content: [{ type: 'text', text: `<available-subagents>\n{"name":"worker"}\n</available-subagents>\n\n<session-snapshot>\nOS fixture.\nCurrently open note: ${note}\n</session-snapshot>` }],
	});
	const anthropicPayload = (messages: unknown[]) => ({ system: 'sys', messages });
	const tracker = new PrefixTracker();
	tracker.observe('multi-tag', anthropicPayload([multi('a.md')]), { api: 'anthropic-messages', route });
	const changedOpening = tracker.observe('multi-tag', anthropicPayload([multi('No authorized open note')]), { api: 'anthropic-messages', route });
	assert.equal(changedOpening?.kind, 'break');
	if (changedOpening?.kind === 'break') {
		assert.equal(changedOpening.category, 'opening', '同一消息里只有 session-snapshot 变化，不能因为第一个标签是 agents 就误报');
	}

	// 旧基准没有分段摘要、只有旧的单标签提示：不能继续信旧 agents 标签，应保持未知/混合。
	const oldPayload = preparePrefixPayload(anthropicPayload([multi('a.md')]), { api: 'anthropic-messages', route })!;
	const oldBaseline = toSavedPrefixBaseline(oldPayload, { sessionId: 'old-seg', requestId: 'r1', attempt: 0, send: 0, at: 1 });
	delete oldBaseline.messageSegments;
	oldBaseline.messageKinds = ['agents'];
	assert.equal(isSavedPrefixBaseline(oldBaseline), true);
	const oldTracker = new PrefixTracker();
	const oldVerdict = oldTracker.commit('old-seg', preparePrefixPayload(anthropicPayload([multi('No authorized open note')]), { api: 'anthropic-messages', route })!, {
		persistedBaseline: oldBaseline, requestId: 'r2', attempt: 0, send: 0, at: 2,
	});
	assert.ok(oldVerdict.verdict.kind === 'break');
	if (oldVerdict.verdict.kind === 'break') {
		assert.notEqual(oldVerdict.verdict.category, 'agents');
		assert.ok(oldVerdict.verdict.category === undefined || oldVerdict.verdict.category === 'mixed');
	}

	// OpenAI Responses 的 input_text 块同样识别并可按分段定位。
	const responsesRoute = prefixRouteKey({ providerId: 'openai', model: 'gpt', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' });
	const responses = (text: string) => ({
		instructions: 'sys',
		input: [{ role: 'user', content: [{ type: 'input_text', text }] }],
	});
	const respTracker = new PrefixTracker();
	const respBefore = `<available-skills>["outline","旧说明"]</available-skills>\n\n<project-rules>稳定规则</project-rules>`;
	const respAfter = `<available-skills>["outline","新说明"]</available-skills>\n\n<project-rules>稳定规则</project-rules>`;
	respTracker.observe('resp', responses(respBefore), { api: 'openai-responses', route: responsesRoute });
	const respVerdict = respTracker.observe('resp', responses(respAfter), { api: 'openai-responses', route: responsesRoute });
	assert.equal(respVerdict?.kind, 'break');
	if (respVerdict?.kind === 'break') assert.equal(respVerdict.category, 'skills');
	respTracker.observe('resp-plain', responses('旧文本'), { api: 'openai-responses', route: responsesRoute });
	const plainVerdict = respTracker.observe('resp-plain', responses('新文本'), { api: 'openai-responses', route: responsesRoute });
	if (plainVerdict?.kind === 'break') assert.equal(plainVerdict.category, undefined, '普通 input_text 不算特定段落类别');

	// 普通持久提醒（非 transient）归类为 reminder；实际 transient 才归类为临时尾部。
	// 即使历史里出现与临时尾部相同文字的持久提醒，也只为末尾实际 transient 的那一条标记临时尾部。
	const sameReminder = '<system-reminder>同一段提醒文本</system-reminder>';
	const trailingPrepared = preparePrefixPayload(anthropicPayload([
		{ role: 'user', content: sameReminder },
		{ role: 'user', content: sameReminder },
	]), { api: 'anthropic-messages', route, transientTail: [sameReminder] })!;
	assert.deepEqual(trailingPrepared.itemKinds, ['reminder', 'transient-tail']);
	const reminderBefore = '<system-reminder>Current permission mode: Full Access.</system-reminder>';
	const reminderAfter = '<system-reminder>Current permission mode: Ask for Approval.</system-reminder>';
	for (const [label, before, after, transientTail, expected] of [
		['persistent', reminderBefore, reminderAfter, undefined, 'reminder'],
		['transient', reminderBefore, reminderAfter, [reminderBefore, reminderAfter], 'transient-tail'],
	] as const) {
		const reminderTracker = new PrefixTracker();
		const options = { api: 'anthropic-messages', route, ...(transientTail && { transientTail }) };
		reminderTracker.observe(`reminder-${label}`, anthropicPayload([{ role: 'user', content: before }]), options);
		const verdict = reminderTracker.observe(`reminder-${label}`, anthropicPayload([{ role: 'user', content: after }]), options);
		assert.equal(verdict?.kind, 'break');
		if (verdict?.kind === 'break') assert.equal(verdict.category, expected);
	}
});

void test('Claude 稳定复用估算按工具→系统→消息层次，排除顶层延期工具字节，不盲套其他协议', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const baseline = (prepared: NonNullable<ReturnType<typeof preparePrefixPayload>>) =>
		toSavedPrefixBaseline(prepared, { sessionId: 'estimate', requestId: 'r', attempt: 0, send: 0, at: 1 });
	const make = (tools: unknown[], system: string, messages: unknown[]) =>
		preparePrefixPayload({ system, tools, messages }, { api: 'anthropic-messages', route })!;
	const read = { name: 'Read', description: 'read', input_schema: {} };
	const deferredTask = { name: 'TaskCreate', description: 'create', input_schema: {}, defer_loading: true };
	const user = { role: 'user', content: 'q' };

	// 常驻工具变化：其后的系统与消息不能继续算作稳定复用。
	const previousTools = make([read], 'S', [user]);
	const currentChangedTools = make([{ ...read, description: 'changed' }], 'S', [user]);
	assert.equal(estimateStablePrefixTokens(baseline(previousTools), currentChangedTools), 0, '常驻工具变化时不应把系统算为稳定复用');

	// 工具未变但含顶层延期工具：估算排除延期工具字节。
	const withDeferred = make([read, deferredTask], 'S', [user]);
	const expectedResident = Math.ceil(((withDeferred.residentToolsBytes ?? 0) + (withDeferred.systemBytes ?? 0) + (withDeferred.itemBytes?.[0] ?? 0)) / 4);
	assert.equal(estimateStablePrefixTokens(baseline(withDeferred), withDeferred), expectedResident);
	assert.ok((withDeferred.toolsBytes ?? 0) > (withDeferred.residentToolsBytes ?? 0));
	const naiveWithDeferred = Math.ceil(((withDeferred.toolsBytes ?? 0) + (withDeferred.systemBytes ?? 0) + (withDeferred.itemBytes?.[0] ?? 0)) / 4);
	assert.ok(expectedResident < naiveWithDeferred, '未变时也必须排除顶层延期工具字节');

	// 合法延迟追加：常驻工具+系统+未变消息仍可复用，新增引用按协议消息计算，不纳入稳定前缀。
	const appendedMessages = [
		user,
		{ role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'search_tools', input: {} }] },
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: [
			{ type: 'text', text: '{"tools":[{"name":"TaskCreate","direct":true}]}' }, { type: 'tool_reference', tool_name: 'TaskCreate' },
		] }] },
	];
	const added = make([read, deferredTask], 'S', appendedMessages);
	const addedExpected = Math.ceil(((added.residentToolsBytes ?? 0) + (added.systemBytes ?? 0) + (added.itemBytes?.[0] ?? 0)) / 4);
	assert.equal(estimateStablePrefixTokens(baseline(previousTools), added), addedExpected, '引用所在的新消息不提前算入稳定前缀');

	// 工具未变而系统变化：工具层仍稳定，系统及其后不计。
	const systemChanged = make([read, deferredTask], 'S2', [user]);
	assert.equal(estimateStablePrefixTokens(baseline(withDeferred), systemChanged), Math.ceil((systemChanged.residentToolsBytes ?? 0) / 4));

	// 其他协议保持系统→工具顺序，不套用 Claude 的规则。
	const chatRoute = prefixRouteKey({ providerId: 'openai', model: 'gpt', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' });
	const chat = (tools: unknown[]) => preparePrefixPayload({ system: 'S', tools, messages: [user] }, { api: 'openai-completions', route: chatRoute })!;
	const chatBefore = chat([{ type: 'function', name: 'Read' }]);
	const chatAfter = chat([{ type: 'function', name: 'Read' }, { type: 'function', name: 'Edit' }]);
	assert.equal(estimateStablePrefixTokens(baseline(chatBefore), chatAfter), Math.ceil((chatAfter.systemBytes ?? 0) / 4), '其他协议工具变化时仍按原顺序估算系统段');
});

void test('插件构建标识在版本号后补充可复现内容摘要，不含本地信息', async () => {
	const { PLUGIN_BUILD_DIGEST, pluginBuildId } = await import('../../buildInfo');
	assert.match(PLUGIN_BUILD_DIGEST, /^[a-f0-9]{16}$/u, '构建标识应注入可复现的内容摘要');
	const id = pluginBuildId({ id: 'scribe-ai', version: '1.2.5' });
	assert.equal(id, `scribe-ai@1.2.5+${PLUGIN_BUILD_DIGEST}`);
	assert.equal(pluginBuildId({ id: 'scribe-ai', version: '1.2.5' }), id);
	assert.doesNotMatch(id, /Users|Desktop|tmp|\d{4}-\d{2}-\d{2}/u);
});

void test('前次断点复用保守判定的共享条件：同路由/档位/系统/常驻工具与合法尾部延迟追加', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const routeOther = prefixRouteKey({ providerId: 'anthropic', model: 'claude-other', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const read = { name: 'Read', description: 'read', input_schema: {}, cache_control: { type: 'ephemeral' } };
	const search = { name: 'search_tools', description: 'search', input_schema: {}, cache_control: { type: 'ephemeral' } };
	const task = { name: 'TaskCreate', description: 'create', input_schema: {}, defer_loading: true };
	const make = (tools: unknown[], system = 'S', apiRoute = route) => preparePrefixPayload({
		system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
		tools, messages: [{ role: 'user', content: 'q' }],
	}, { api: 'anthropic-messages', route: apiRoute })!;
	const baselineOf = (prepared: ReturnType<typeof preparePrefixPayload>) =>
		toSavedPrefixBaseline(prepared!, { sessionId: 'reuse', requestId: 'r', attempt: 0, send: 0, at: 1, cacheBreakpoints: prepared!.cacheBreakpoints });
	const previous = make([read, search]);
	const previousBaseline = baselineOf(previous);
	assert.equal(canReusePreviousBreakpoints(previousBaseline, previous), true, '相同工具表可复用');
	const deferredAdded = make([read, search, task]);
	assert.equal(canReusePreviousBreakpoints(previousBaseline, deferredAdded), true, '仅尾部追加合法延迟工具可复用');
	assert.equal(canReusePreviousBreakpoints(previousBaseline, make([{ ...read, description: 'changed' }, search])), false, '常驻工具变化不复用');
	assert.equal(canReusePreviousBreakpoints(previousBaseline, make([read, { ...search, description: 'changed' }])), false, '常驻尾部工具变化不复用');
	const withDeferred = make([read, search, task]);
	const withDeferredBaseline = baselineOf(withDeferred);
	assert.equal(canReusePreviousBreakpoints(withDeferredBaseline, make([read, search, { ...task, description: 'changed' }])), false, '改版延迟工具不属于合法追加');
	assert.equal(canReusePreviousBreakpoints(previousBaseline, make([read, search], 'S2')), false, '系统变化不复用');
	assert.equal(canReusePreviousBreakpoints(previousBaseline, make([read, search], 'S', routeOther)), false, '跨路由不复用');
	// 缓存档位切换（长档 1h）不复用短档前次位置。
	const longPrevious = make([{ ...read, cache_control: { type: 'ephemeral', ttl: '1h' } }, { ...search, cache_control: { type: 'ephemeral', ttl: '1h' } }]);
	const longBaseline = baselineOf(longPrevious);
	const shortCurrent = make([read, search]);
	assert.equal(canReusePreviousBreakpoints(longBaseline, shortCurrent), false, '跨缓存档位不复用');
	assert.equal(canReusePreviousBreakpoints(longBaseline, longPrevious), true);
});

void test('多项同时改变时保留同路由系统与消息层证据，Claude 首差异按常驻工具→系统→消息', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const chatRoute = prefixRouteKey({ providerId: 'openai', model: 'gpt', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' });
	const read = { name: 'Read', description: 'read', input_schema: {} };
	const readEdited = { ...read, description: 'read edited' };
	const messages = (receipt: string, append = false) => [
		{ role: 'user', content: [{ type: 'text', text: '问题' }] },
		{ role: 'assistant', content: [{ type: 'text', text: '回答' }] },
		{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: receipt }] },
		...(append ? [{ role: 'user', content: [{ type: 'text', text: '追问' }] }] : []),
	];
	const make = (system: string, tools: unknown[], receipt: string, apiRoute = route, api = 'anthropic-messages', append = false) =>
		preparePrefixPayload({ system, tools, messages: messages(receipt, append) }, { api, route: apiRoute })!;
	const tracker = new PrefixTracker();
	const first = tracker.commit('multi', make('S1', [read], '旧结果'), { requestId: 'm1', attempt: 0, send: 0, at: 1 });
	const prior = first.baseline;

	// Claude：常驻工具、系统与历史同时改变 → 首差异工具优先，证据同时保留系统变化与首个消息差异类别/位置。
	const allChanged = tracker.commit('multi', make('S2', [readEdited], '新结果'), {
		requestId: 'm2', attempt: 0, send: 0, at: 2, persistedBaseline: prior,
	});
	assert.deepEqual(allChanged.verdict, { kind: 'break', reason: 'tools', segment: 'tools' });
	assert.equal(allChanged.differences?.systemChanged, true);
	assert.deepEqual(allChanged.differences?.messages, {
		kind: 'break', atMessage: 2, previousCount: 3, currentCount: 3, category: 'receipt',
	});
	const serialized = JSON.stringify({
		version: PREFIX_FINGERPRINT_VERSION, requestId: 'multi', attempt: 0, send: 0, at: 2, sessionId: 'multi',
		api: 'anthropic-messages', verdict: allChanged.verdict, tools: allChanged.toolChanges,
		differences: allChanged.differences,
	});
	const stored: unknown = JSON.parse(serialized) as unknown;
	assert.equal(isSavedPrefixDiagnostic(stored), true, '新证据可通过持久化校验');
	assert.doesNotMatch(serialized, /新结果|旧结果|read edited/u, '证据只含位置/类别，不存原文');

	// Claude：仅系统与历史改变（常驻工具未变）→ 系统优先，消息层首差异仍单独保留。
	const systemChanged = tracker.commit('multi', make('S3', [readEdited], '更新结果'), {
		requestId: 'm3', attempt: 0, send: 0, at: 3, persistedBaseline: allChanged.baseline,
	});
	assert.deepEqual(systemChanged.verdict, { kind: 'break', reason: 'system', segment: 'system' });
	assert.equal(systemChanged.differences?.systemChanged, true);
	assert.equal(systemChanged.differences?.messages.kind, 'break');
	assert.equal(systemChanged.differences?.messages.atMessage, 2);
	assert.equal(systemChanged.differences?.messages.category, 'receipt');

	// Claude：只追加合法延迟工具不会遮住系统变化；消息层纯追加独立记录。
	const deferred = { name: 'TaskCreate', description: 'create', input_schema: {}, defer_loading: true };
	const deferredAndSystem = tracker.commit('multi', make('S4', [readEdited, deferred], '更新结果', route, 'anthropic-messages', true), {
		requestId: 'm4', attempt: 0, send: 0, at: 4, persistedBaseline: systemChanged.baseline,
	});
	assert.deepEqual(deferredAndSystem.verdict, { kind: 'break', reason: 'system', segment: 'system' });
	assert.equal(deferredAndSystem.differences?.systemChanged, true);
	assert.deepEqual(deferredAndSystem.differences?.messages, {
		kind: 'append', added: 1, previousCount: 3, currentCount: 4,
	});
	const identical = tracker.commit('multi', make('S4', [readEdited, deferred], '更新结果', route, 'anthropic-messages', true), {
		requestId: 'm5', attempt: 0, send: 0, at: 5, persistedBaseline: deferredAndSystem.baseline,
	});
	assert.equal(identical.differences?.systemChanged, false);
	assert.equal(identical.differences?.messages.kind, 'identical');
	const shrunk = tracker.commit('multi', make('S4', [readEdited, deferred], '更新结果'), {
		requestId: 'm6', attempt: 0, send: 0, at: 6, persistedBaseline: identical.baseline,
	});
	assert.equal(shrunk.verdict.kind, 'break');
	assert.equal(shrunk.differences?.messages.kind, 'shrink');
	assert.equal(shrunk.differences?.messages.atMessage, 3);

	// 其他协议保持系统→工具顺序，消息层证据仍独立保留。
	const chat = (system: string, tools: unknown[], receipt: string) => make(system, tools, receipt, chatRoute, 'openai-completions');
	const chatTracker = new PrefixTracker();
	const chatFirst = chatTracker.commit('chat', chat('S1', [{ type: 'function', name: 'Read' }], '旧结果'), { requestId: 'c1', attempt: 0, send: 0, at: 1 });
	const chatChanged = chatTracker.commit('chat', chat('S2', [{ type: 'function', name: 'Write' }], '新结果'), {
		requestId: 'c2', attempt: 0, send: 0, at: 2, persistedBaseline: chatFirst.baseline,
	});
	assert.deepEqual(chatChanged.verdict, { kind: 'break', reason: 'system', segment: 'system' });
	assert.equal(chatChanged.differences?.systemChanged, true);
	assert.equal(chatChanged.differences?.messages.kind, 'break');
	assert.equal(chatChanged.differences?.messages.category, 'receipt');

	// 跨路由不做同路由证据比较；旧诊断缺字段仍有效，畸形/夹带字段被拒绝。
	const rerouted = tracker.commit('multi', make('S4', [readEdited, deferred], '更新结果', chatRoute, 'openai-completions'), {
		requestId: 'm7', attempt: 0, send: 0, at: 7, persistedBaseline: shrunk.baseline,
	});
	assert.ok(rerouted.verdict.kind === 'route-changed');
	assert.equal(rerouted.differences, undefined);
	const baseDiagnostic = {
		version: PREFIX_FINGERPRINT_VERSION, requestId: 'legacy', attempt: 0, send: 0, at: 1, sessionId: 's',
		api: 'anthropic-messages', verdict: { kind: 'first' as const },
	};
	assert.equal(isSavedPrefixDiagnostic(baseDiagnostic), true, '旧记录缺少证据字段仍兼容');
	const evidence = { systemChanged: true, messages: { kind: 'break', atMessage: 1, previousCount: 3, currentCount: 3, category: 'receipt' } };
	assert.equal(isSavedPrefixDiagnostic({ ...baseDiagnostic, differences: evidence }), true);
	assert.equal(isSavedPrefixDiagnostic({ ...baseDiagnostic, differences: { ...evidence, text: 'secret' } }), false, '证据不允许夹带额外字段');
	assert.equal(isSavedPrefixDiagnostic({ ...baseDiagnostic, differences: { ...evidence, messages: { ...evidence.messages, category: 'not-a-category' } } }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...baseDiagnostic, differences: { ...evidence, messages: { kind: 'append', added: 0, previousCount: 3, currentCount: 3 } } }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...baseDiagnostic, differences: { ...evidence, messages: { kind: 'break', previousCount: 3, currentCount: 3 } } }), false);
});

void test('前缀基准按最终序列化字节动态降级：保留核心指纹与实际断点，先丢可选详情再扩大分桶，覆盖 16 KiB 与 256/257 条', () => {
	const route = prefixRouteKey({ providerId: 'anthropic', model: 'claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const richSegment = Array.from({ length: 10 }, (_, index) => `${['attachments', 'receipt', 'other', 'opening'][index % 4]}:${'a'.repeat(8)}`).join('|');
	const hex = (char: string, length = 32) => char.repeat(length);
	const prepared = (count: number, segment: string, hashLength = 32, withKinds = true) => ({
		api: 'anthropic-messages', route, systemHash: hex('1'), toolsHash: hex('2'), messagesHash: hex('3'),
		messageCount: count,
		itemHashes: Array.from({ length: count }, (_, index) => (index % 16).toString(16).repeat(hashLength)),
		optionsHash: hex('4'), optionHashes: { toolChoice: hex('5'), thinkingBudget: hex('6'), reasoningEffort: hex('7'),
			cacheSettings: hex('8'), media: hex('9'), outputFormat: hex('a') },
		itemKinds: withKinds ? Array.from({ length: count }, (_, index) => index % 3 === 0 ? 'receipt' as const : index % 3 === 1 ? 'attachments' as const : 'other' as const) : undefined,
		itemSegments: Array.from({ length: count }, () => segment),
		itemBlockCounts: Array.from({ length: count }, () => 1),
		systemBytes: 1200, toolsBytes: 2400,
	} as unknown as Parameters<typeof toSavedPrefixBaseline>[0]);
	const breakpoints = [{ segment: 'messages' as const, position: 7, fingerprint: (32 as number, hex('b')), ttl: '1h' }];
	const meta = { sessionId: 'byte-limit', requestId: 'req-1', attempt: 0, send: 0, at: 1700000000000,
		bootId: 'boot-1', cacheBreakpoints: breakpoints, providerCache: { read: 1200, write: 300 } };

	// 在 16 KiB 以内：保留逐段摘要。
	const small = toSavedPrefixBaseline(prepared(40, richSegment), meta);
	assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 16 * 1024);
	assert.equal(isSavedPrefixBaseline(small), true);
	assert.ok(small.messageSegments?.length, '未超限时保留可选分段摘要');
	assert.deepEqual(small.cacheBreakpoints, breakpoints, '保留实际发送断点');
	assert.deepEqual(small.providerCache, { read: 1200, write: 300 });

	// 200/240/256 条真实规模：超限先丢弃分段详情，哈希与断点仍完整且能被读取端校验。
	for (const count of [200, 240, 256]) {
		const saved = toSavedPrefixBaseline(prepared(count, richSegment), meta);
		assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= 16 * 1024, `count=${count} 不超过 16 KiB`);
		assert.equal(isSavedPrefixBaseline(saved), true, `count=${count} 往返校验通过`);
		assert.equal(saved.messageSegments, undefined, '超限时丢弃可选分段详情');
		assert.equal(saved.messageCount, count);
		assert.equal(saved.bucketSize, 1);
		assert.equal(saved.messageHashes.length, count);
		assert.deepEqual(saved.cacheBreakpoints, breakpoints);
		assert.equal((JSON.parse(JSON.stringify(saved)) as typeof saved).route, route);
	}
	// 257 条按固定桶宽聚合，且重开读回不变。
	const large = toSavedPrefixBaseline(prepared(257, richSegment), meta);
	assert.equal(isSavedPrefixBaseline(large), true);
	assert.equal(large.bucketSize, 2);
	assert.equal(large.messageHashes.length, Math.ceil(257 / 2));
	assert.equal(large.messageSegments, undefined);
	assert.equal((JSON.parse(JSON.stringify(large)) as typeof large).bucketSize, 2);

	// 即使去掉分段详情仍超限（超长哈希/超长会话）：逐步扩大分组宽度直到合法，核心证据和断点不动。
	const wide = toSavedPrefixBaseline(prepared(256, '', 64), meta);
	assert.equal(isSavedPrefixBaseline(wide), true);
	assert.ok(wide.bucketSize > 1, '逐步扩大分组宽度');
	assert.ok(wide.messageHashes.length < 256);
	assert.deepEqual(wide.cacheBreakpoints, breakpoints);
	assert.equal(wide.route, route);
	const reopened = toSavedPrefixBaseline(prepared(1200, '', 64), meta);
	assert.equal(isSavedPrefixBaseline(reopened), true);
	assert.equal(reopened.messageCount, 1200);
	assert.ok(reopened.bucketSize >= Math.ceil(1200 / 256));
	assert.ok(reopened.messageHashes.length <= MAX_PREFIX_MESSAGE_HASHES);
	assert.equal((JSON.parse(JSON.stringify(reopened)) as typeof reopened).messageHashes.length, reopened.messageHashes.length);
});

void test('结构化输出格式指纹覆盖各协议位置并与推理选项分开；选项变化保守标注消息层复用不确定', () => {
	const route = prefixRouteKey({ providerId: 'p', model: 'm', api: 'x', baseUrl: 'https://x.test' });
	const formatHashes = (api: string, payload: Record<string, unknown>) =>
		preparePrefixPayload({ system: 'sys', tools: [], ...payload }, { api, route })!.optionHashes;
	const anthropicBase = { messages: [{ role: 'user', content: 'hi' }] };
	const anthropicA = formatHashes('anthropic-messages', { ...anthropicBase, output_config: { effort: 'high', format: { type: 'json_schema', schema: { type: 'object' } } } });
	const anthropicB = formatHashes('anthropic-messages', { ...anthropicBase, output_config: { effort: 'high', format: { type: 'json_schema', schema: { type: 'array' } } } });
	assert.notEqual(anthropicA.outputFormat, anthropicB.outputFormat, 'Anthropic output_config.format 独立指纹');
	assert.equal(anthropicA.reasoningEffort, anthropicB.reasoningEffort, '仅格式变化不误报推理强度变化');
	const responsesA = formatHashes('openai-responses', { input: [{ role: 'user', content: 'hi' }], text: { format: { type: 'json_schema', name: 'a' } } });
	const responsesB = formatHashes('openai-responses', { input: [{ role: 'user', content: 'hi' }], text: { format: { type: 'json_object' } } });
	assert.notEqual(responsesA.outputFormat, responsesB.outputFormat, 'Responses text.format 指纹');
	const chatA = formatHashes('openai-completions', { messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' } });
	const chatB = formatHashes('openai-completions', { messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_schema', json_schema: { name: 'x' } } });
	assert.notEqual(chatA.outputFormat, chatB.outputFormat, 'Completions response_format 指纹');
	const googleA = formatHashes('google-generative-ai', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], config: { responseMimeType: 'application/json', responseJsonSchema: { type: 'object' } } });
	const googleB = formatHashes('google-generative-ai', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], config: { responseMimeType: 'text/plain' } });
	assert.notEqual(googleA.outputFormat, googleB.outputFormat, 'Google 响应格式指纹');
	const bedrockA = formatHashes('bedrock-converse-stream', { messages: [{ role: 'user', content: [{ text: 'hi' }] }], outputConfig: { textFormat: { type: 'json_schema' } } });
	const bedrockB = formatHashes('bedrock-converse-stream', { messages: [{ role: 'user', content: [{ text: 'hi' }] }], outputConfig: { textFormat: { type: 'json_schema', structure: { jsonSchema: { schema: '{}' } } } } });
	assert.notEqual(bedrockA.outputFormat, bedrockB.outputFormat, 'Bedrock outputConfig.textFormat 指纹');
	// 旧基准缺少新类别时不误报一次变化。
	const routeMatched = prefixRouteKey({ providerId: 'p', model: 'm', api: 'openai-responses', baseUrl: 'https://x.test' });
	const prepared = preparePrefixPayload({ system: 's', tools: [], input: [{ role: 'user', content: 'a'.repeat(8000) }], text: { format: { type: 'json_object' } } }, { api: 'openai-responses', route: routeMatched })!;
	const tracker = new PrefixTracker();
	const first = tracker.commit('reuse', prepared, { requestId: 'r1', attempt: 0, send: 0, at: 1 });
	assert.equal(isSavedPrefixBaseline(first.baseline), true);
	const old: typeof first.baseline = { ...first.baseline };
	delete old.optionHashes!.outputFormat;
	const second = tracker.commit('reuse', { ...prepared, optionHashes: { ...prepared.optionHashes, outputFormat: 'f'.repeat(32) } },
		{ requestId: 'r2', attempt: 0, send: 0, at: 2, persistedBaseline: old });
	assert.equal(second.optionsChanged.includes('outputFormat'), false, '旧记录缺少 outputFormat 指纹不误报');
	// 仅思考/工具选择/图片变化：相同内容估算不变，但按协议保守的可复用估算与消息层状态分开标记。
	const basePayload = { system: [{ type: 'text', text: 'stable system', cache_control: { type: 'ephemeral' } }],
		tools: [{ name: 'Read', description: 'read', input_schema: {}, cache_control: { type: 'ephemeral' } }],
		messages: [{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(16_000), cache_control: { type: 'ephemeral' } }] }] };
	const reuse = new PrefixTracker();
	reuse.commit('reuse-options', preparePrefixPayload(basePayload, { api: 'anthropic-messages', route })!, { requestId: 'r0', attempt: 0, send: 0, at: 1 });
	const base = reuse.commit('reuse-options', preparePrefixPayload(basePayload, { api: 'anthropic-messages', route })!, { requestId: 'r1', attempt: 0, send: 0, at: 2 });
	assert.equal(base.verdict.kind, 'identical');
	assert.equal(base.messageReuse, 'reusable');
	assert.equal(base.reusableStableTokens, base.estimatedStableTokens);
	const thinking = reuse.commit('reuse-options', preparePrefixPayload({ ...basePayload, thinking: { type: 'adaptive' } }, { api: 'anthropic-messages', route })!,
		{ requestId: 'r2', attempt: 0, send: 0, at: 3 });
	assert.equal(thinking.verdict.kind, 'identical');
	assert.ok(thinking.optionsChanged.includes('thinkingBudget'));
	assert.equal(thinking.messageReuse, 'uncertain');
	assert.ok(thinking.reusableStableTokens! < thinking.estimatedStableTokens!, '保守可复用估算低于相同内容估算');
});

void test('失败、取消与空结果不推进可用候选，诊断校验新字段并兼容旧记录', () => {
	const route = prefixRouteKey({ providerId: 'p', model: 'm', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' });
	const prepared = preparePrefixPayload({ system: 'sys', tools: [], messages: [{ role: 'user', content: 'hello' }] }, { api: 'anthropic-messages', route })!;
	const tracker = new PrefixTracker();
	const ok = tracker.commit('fail-session', prepared, { requestId: 'r1', attempt: 0, send: 0, at: 10, confirmed: true, providerCache: { read: 100, write: 20 } });
	assert.equal(ok.verdict.kind, 'first');
	assert.deepEqual(ok.baseline.providerCache, { read: 100, write: 20 });
	const failed = tracker.commit('fail-session', prepared, { requestId: 'r2', attempt: 0, send: 1, at: 20, confirmed: false });
	assert.equal(failed.verdict.kind, 'identical');
	assert.equal(failed.baselineChanged, false);
	assert.equal(failed.previous?.requestId, 'r1', '失败不覆盖上次成功候选');
	const next = tracker.commit('fail-session', prepared, { requestId: 'r3', attempt: 0, send: 2, at: 30, confirmed: true });
	assert.equal(next.verdict.kind, 'identical');
	assert.equal(next.previous?.requestId, 'r1', '下一次成功仍与上次成功候选比较');

	const base = { version: 1 as const, requestId: 'r', attempt: 0, send: 0, at: 1, sessionId: 's', api: 'anthropic-messages', verdict: { kind: 'identical' as const } };
	assert.equal(isSavedPrefixDiagnostic(base), true, '旧记录字段可缺省');
	assert.equal(isSavedPrefixDiagnostic({ ...base, outcome: 'failed', providerCache: { read: 0, write: 12 }, messageReuse: 'uncertain',
		reusableStableTokens: 10, previousSuccessfulAt: 5, stablePrefix: { messages: 3, blocks: 4 } }), true);
	assert.equal(isSavedPrefixDiagnostic({ ...base, outcome: 'bogus' }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...base, providerCache: { read: -1 } }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...base, stablePrefix: { messages: 1, blocks: 'x' } }), false);
	assert.equal(isSavedPrefixDiagnostic({ ...base, messageReuse: 'bogus' }), false);
});

void test('Claude 线程增量续接断点协同：够得到时给早期新回执与稳定末端加标，够不到/不可标块/临时尾部/混合档位不越界', () => {
	const system = [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }];
	const tools = [{ name: 'Read', description: 'd', input_schema: {}, cache_control: { type: 'ephemeral' } }];
	const user = (text: string, control?: boolean) => ({ role: 'user', content: [{ type: 'text', text, ...(control ? { cache_control: { type: 'ephemeral' } } : {}) }] });
	const toolUses = (count: number) => Array.from({ length: count }, (_, index) => ({ type: 'tool_use', id: `u${index}`, name: 'Read', input: {} }));
	const toolResults = (count: number, lastMark = true) => ({ role: 'user', content: Array.from({ length: count }, (_, index) => ({
		type: 'tool_result', tool_use_id: `u${index}`, content: 'ok', ...(lastMark && index === count - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
	})) });
	const positions = (body: unknown) => extractAnthropicCacheBreakpoints(body).filter((item) => item.segment === 'messages')
		.map((item) => item.position).sort((a, b) => a - b);
	const makeBody = (count: number, prefixMessages: number) => {
		const messages: { role: string; content: unknown[] }[] = [
			user('问题'),
			user('前次稳定'), // 旧断点位置 2（前次实际断点由 options.previous 传入）
			{ role: 'assistant', content: toolUses(count) }, // 回复占 count 块
			toolResults(count), // 线程续接只发送从 prefixMessages=3 起的后缀
		];
		return { system, tools, messages };
	};
	const oldBody = makeBody(10, 3);
	const previous = [{ position: 2, fingerprint: anthropicBlockFingerprint(oldBody, 2)! }];

	// 10 路：旧断点 2，回复占 3..12，后缀工具回执 13..22；第一个可标记新回执 13 距旧断点 11 <= 19。
	const ten = makeBody(10, 3);
	let result = addRollingCacheBreakpoint(ten, 'anthropic-messages', { previous, threadContinue: { prefixMessages: 3 } }) as typeof ten;
	assert.deepEqual(positions(result), [13, 22], '给早期新回执与稳定末端加标');
	assert.equal(countCacheBreakpoints(result) <= 4, true);
	assert.equal((result.messages[3]!.content as Array<Record<string, unknown>>)[0]!.cache_control !== undefined, true);
	assert.equal((result.messages[3]!.content as Array<Record<string, unknown>>)[9]!.cache_control !== undefined, true);
	assert.equal((result.messages[0]!.content as Array<Record<string, unknown>>)[0]!.cache_control, undefined, '被裁去前缀不会被误标');

	// 21 路：回复更长，后缀首个可标记块距旧断点 > 19，不增加可忽略的早期位置，只保留稳定末端。
	const twentyOneOld = makeBody(21, 3);
	const previous21 = [{ position: 2, fingerprint: anthropicBlockFingerprint(twentyOneOld, 2)! }];
	const twentyOne = makeBody(21, 3);
	result = addRollingCacheBreakpoint(twentyOne, 'anthropic-messages', { previous: previous21, threadContinue: { prefixMessages: 3 } }) as typeof twentyOne;
	assert.deepEqual(positions(result), [44], '够不到旧断点时不在后缀外强加断点');

	// 首块不可标记（思考块）时跳过它，给后面第一个可标记文本块。
	const thinking = {
		system,
		tools,
		messages: [
			user('问题'),
			user('前次稳定'),
			{ role: 'assistant', content: [{ type: 'thinking', thinking: '想' }, ...toolUses(2)] },
			{ role: 'assistant', content: [{ type: 'thinking', thinking: '继续想' }, { type: 'text', text: '可标记回执' }] },
		],
	};
	const prevThinking = [{ position: 2, fingerprint: anthropicBlockFingerprint(thinking, 2)! }];
	result = addRollingCacheBreakpoint(thinking, 'anthropic-messages', { previous: prevThinking, threadContinue: { prefixMessages: 3 } }) as typeof thinking;
	const thinkingPositions = positions(result);
	assert.ok(thinkingPositions.includes(7), '思考块跳过，标在可标记文本上');
	assert.equal((result.messages[3]!.content as Array<Record<string, unknown>>)[0]!.cache_control, undefined, '思考块本身不可标记');

	// 临时尾部：后缀末尾临时提示上的 SDK 断点被撤下，早期回执与稳定末端都在它之前。
	const transientText = '<system-reminder>临时</system-reminder>';
	const tailed = makeBody(4, 3);
	tailed.messages.push({ role: 'user', content: [{ type: 'text', text: transientText, cache_control: { type: 'ephemeral' } }] });
	const prevTailed = [{ position: 2, fingerprint: anthropicBlockFingerprint({ ...tailed, messages: tailed.messages.slice(0, 4) }, 2)! }];
	result = addRollingCacheBreakpoint(tailed, 'anthropic-messages', { previous: prevTailed, transientTail: [transientText], threadContinue: { prefixMessages: 3 } }) as typeof tailed;
	assert.ok(positions(result).every((position) => position < 11), '不标记临时尾部');
	assert.equal(JSON.stringify(result.messages.at(-1)).includes('cache_control'), false);
	assert.ok(positions(result).includes(10), '稳定末端仍在临时尾部之前');

	// 前次指纹不匹配、缓存关闭、混合档位时都不复用旧位置/不新增断点。
	const changed = makeBody(10, 3);
	result = addRollingCacheBreakpoint(changed, 'anthropic-messages', { previous: [{ position: 2, fingerprint: 'f'.repeat(32) }], threadContinue: { prefixMessages: 3 } }) as typeof changed;
	assert.deepEqual(positions(result), [22], '指纹不匹配不保留失效位置');
	const disabled = { messages: [{ role: 'user', content: 'x' }] };
	assert.equal(addRollingCacheBreakpoint(disabled, 'anthropic-messages', { threadContinue: { prefixMessages: 1 } }), disabled, '关闭缓存不改动');
	const longTier = makeBody(10, 3);
	(longTier.messages[3]!.content[0] as Record<string, unknown>).cache_control = { type: 'ephemeral', ttl: '1h' };
	const mixed = addRollingCacheBreakpoint(longTier, 'anthropic-messages', { previous, threadContinue: { prefixMessages: 3 } }) as typeof longTier;
	assert.deepEqual(positions(mixed), [13, 22], '混合档位保持原样不新增断点');
	assert.equal(mixed, longTier);
});

void test('Claude 线程续接五断点：系统工具占额度、历史旧断点不占，保留末端与早期断点不被冗余位置抢占', () => {
	const control = { type: 'ephemeral' };
	const system = [{ type: 'text', text: 'sys', cache_control: control }];
	const tools = [{ name: 'Read', description: 'd', input_schema: {}, cache_control: control }];
	const toolUses = Array.from({ length: 10 }, (_, index) => ({ type: 'tool_use', id: `u${index}`, name: 'Read', input: {} }));
	const toolResults = Array.from({ length: 10 }, (_, index) => ({ type: 'tool_result', tool_use_id: `u${index}`, content: 'ok' }));
	const body = {
		system, tools,
		messages: [
			{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, // pos 1：被裁去前缀里的旧断点位置
			{ role: 'assistant', content: toolUses }, // pos 2..11
			{ role: 'user', content: toolResults }, // pos 12..21
			{ role: 'user', content: [{ type: 'text', text: 'checkpoint', cache_control: control }] }, // pos 22：末端已有标记
		],
	};
	const positions = (value: unknown) => extractAnthropicCacheBreakpoints(value)
		.filter((item) => item.segment === 'messages').map((item) => item.position).sort((a, b) => a - b);
	const previous = [{ position: 1, fingerprint: anthropicBlockFingerprint(body, 1)! }];
	const continued = addRollingCacheBreakpoint(body, 'anthropic-messages', { previous, threadContinue: { prefixMessages: 2 } }) as typeof body;
	assert.deepEqual(positions(continued), [12, 22], '只保留可命中旧断点的早期位置和已有稳定末端，再加冗余 21 会超 5 个');
	assert.equal(countCacheBreakpoints(continued), 4, '系统与工具标记仍占额度，总数最多 4');
	assert.notEqual((continued.messages[2]!.content as Array<Record<string, unknown>>)[0]!.cache_control, undefined, '首个新回执被标记以命中旧断点');
	assert.equal((continued.messages[2]!.content as Array<Record<string, unknown>>)[9]!.cache_control, undefined, '前一条消息末端 21 不被冗余标记');
	// 全量回退同样合法：保留旧位置 1 与末端 22，不超过 4 个。
	const full = addRollingCacheBreakpoint(body, 'anthropic-messages', { previous }) as typeof body;
	assert.ok(countCacheBreakpoints(full) <= 4);
	assert.deepEqual(positions(full), [1, 22]);
});
