import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { Validator } from '@cfworker/json-schema';
import type { App } from 'obsidian';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import { createReadDelivery } from '../../runtime/readDelivery';
import type { ApprovalRecord, ConversationAudit, ToolCall, ToolContext } from '../../types';
import { defineTool, objectSchema, omitUnsetOptions, textOutput } from '../defineTool';
import { deferredTools } from '../deferredTools';
import { createToolExecutor } from '../executor';
import { createMcpManager } from '../external/mcp';
import { normalizeMcpSettings } from '../external/mcpConfig';
import type { createMcpConnection, McpToolInfo } from '../external/mcpConnection';
import { createMcpRun, createMcpTools } from '../external/mcpTools';
import { snapshotToolCall, snapshotToolInput } from '../support/toolSnapshot';
import { ToolError } from '../toolErrors';
import { createToolRegistry } from '../toolRegistry';

async function createContext(overrides: Partial<ToolContext> = {}): Promise<ToolContext> {
	const task = createTask({ conversationId: 'snapshot-fixture', instruction: '测试参数快照', refs: [] });
	const run = await createRunContext(task, {
		cwd: process.cwd(),
		model: { providerId: 'fixture', model: 'fixture' },
		signal: new AbortController().signal,
		observer: {},
	}, 'fixture-vault-config', () => true, false, 'ask');
	return { ...run, app: {} as App, readDelivery: createReadDelivery(), ...overrides };
}

async function setupMockMcp(loading: 'direct' | 'deferred', local = false, failure?: 'lost' | 'invalid') {
	let settings = normalizeMcpSettings({
		loading,
		servers: [{ id: 'example', name: 'Example', ...(local ? { type: 'stdio', command: 'fixture' } : { type: 'http', url: 'https://example.test/mcp' }), enabled: true }],
	});
	const sentCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
	const readUris: string[] = [];
	const listing: McpToolInfo[] = [{
		name: 'mutate_item',
		description: 'Update nested remote item fields.',
		inputSchema: {
			type: 'object',
			properties: {
				nested: { type: 'object', properties: { target: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } } },
				i: { type: 'string' },
				intent: { type: 'string' },
			},
			required: ['nested'], additionalProperties: false,
		},
	}];
	const grants = new Map<string, string>();
	const manager = createMcpManager({
		settings: () => settings,
		commit: next => {
			settings = next;
			return Promise.resolve();
		},
		cwd: process.cwd(),
		clientInfo: { name: 'fixture', version: '0.1' },
		openBrowser: () => {},
		storage: { getSecret: key => grants.get(key) ?? null, setSecret: (key, value) => { grants.set(key, value); } },
		connect: (() => {
			const load = () => Promise.resolve({ tools: listing, resources: true, version: '1' });
			return {
				start: load,
				login: load,
				listTools: () => Promise.resolve(listing),
				listResources: () => Promise.resolve({ content: 'resources', isError: false }),
				readResource: (uri, signal) => {
					signal.throwIfAborted();
					readUris.push(uri);
					return Promise.resolve({ content: 'resource:' + uri, isError: false });
				},
				callTool: (name, args, signal) => {
					signal.throwIfAborted();
					sentCalls.push({ name, args });
					if (failure === 'lost') throw new Error('connection lost');
					if (failure === 'invalid') return Promise.resolve({ content: 'bad', isError: false, extra: true });
					return Promise.resolve({ content: 'ok', isError: false });
				},
				close: () => Promise.resolve(),
				redact: text => text,
			};
		}) satisfies typeof createMcpConnection,
	});
	if (local) await manager.setEnabled('example', true);
	manager.reconcile();
	await manager.waitForServer('example', new AbortController().signal);
	const registry = createToolRegistry([() => createMcpTools(manager), deferredTools(() => registry.all())]);
	const mcpTools = createMcpTools(manager);
	const remoteTool = mcpTools.find(tool => tool.mcp.remoteName === 'mutate_item')!;
	const readResourceTool = mcpTools.find(tool => tool.mcp.kind === 'resource' && tool.name.includes('read_resource'))!;
	return { manager, registry, remoteTool, readResourceTool, sentCalls, readUris };
}

void test('快照深冻结并复用自身，外部浅冻结不能跳过复制，也不冻结调用方数据', () => {
	const shared = { count: 1 };
	const original = Object.freeze({ nested: { items: [shared] }, matrix: [[1, 2]], alias: shared });
	const call = { id: '1', name: 'Write', label: 'Write note', input: original };
	const snapshot = snapshotToolCall(call);
	const input = snapshot.input as typeof original;
	assert.notEqual(snapshot, call);
	assert.notEqual(input, original);
	assert.ok([snapshot, input, input.nested, input.nested.items, input.alias, input.matrix, input.matrix[0]].every(Object.isFrozen));
	assert.ok([call, original.nested, original.nested.items, shared, original.matrix, original.matrix[0]].every(v => !Object.isFrozen(v)));
	assert.equal(input.alias, input.nested.items[0]);
	assert.equal(snapshotToolCall(snapshot), snapshot);
	assert.equal(snapshotToolInput(input), input);
	assert.equal(snapshotToolInput({ inner: input.nested }).inner, input.nested);
	call.id = 'changed';
	call.name = 'Bash';
	call.label = 'Changed';
	shared.count = 2;
	original.nested.items.push({ count: 3 });
	original.matrix[0]!.push(3);
	assert.deepEqual(snapshot, { id: '1', name: 'Write', label: 'Write note',
		input: { nested: { items: [{ count: 1 }] }, matrix: [[1, 2]], alias: { count: 1 } } });
	assert.equal('label' in snapshotToolCall({ id: '2', name: 'Read', input: null }), false);
	assert.equal(snapshotToolCall({ ...call, label: '' }).label, '');
});

void test('历史兼容：支持无原型纯对象、旧版已知可选 undefined、i/intent 原样保留且不经 JSON 改写 NaN 等数据', async () => {
	// 无原型纯对象（含嵌套及 __proto__ 自有键）正常复制且不污染原型。
	const nullNested = Object.create(null) as Record<string, unknown>;
	nullNested.value = 'ok';
	const nullRoot = Object.create(null) as Record<string, unknown>;
	nullRoot.nested = nullNested;
	nullRoot.i = 'keep-i';
	nullRoot.intent = 'keep-intent';
	Object.defineProperty(nullRoot, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
	const nullSnap = snapshotToolInput(nullRoot);
	assert.equal(Object.getPrototypeOf(nullSnap), Object.prototype);
	assert.equal('polluted' in nullSnap, false);
	assert.equal(Object.prototype.hasOwnProperty.call(nullSnap, '__proto__'), true);
	assert.deepEqual(nullSnap.nested, { value: 'ok' });
	assert.equal(nullSnap.i, 'keep-i');
	assert.equal(nullSnap.intent, 'keep-intent');
	assert.equal(Object.isFrozen(nullRoot), false);
	assert.equal(Object.isFrozen(nullNested), false);
	assert.equal(Object.isFrozen(nullSnap), true);
	assert.equal(Object.isFrozen(nullSnap.nested), true);

	// 旧版已知可选 undefined、数组中的 undefined、顶层 undefined 以及 NaN / Infinity / -0 原样保留。
	assert.equal(snapshotToolInput(undefined), undefined);
	const special = { path: 'note.md', offset: undefined, i: 'i', intent: 'intent',
		nested: { optional: undefined, i: 'inner-i', intent: 'inner-intent' },
		numbers: [Number.NaN, Infinity, -Infinity, -0, undefined] };
	assert.deepEqual(snapshotToolInput(special), special);

	// 与 defineTool 协作验证：旧版已知可选 undefined 可通过适配；未知 undefined 与 NaN 不会因序列化被误接受。
	const ctx = await createContext();
	const adaptedTool = defineTool({
		effects: [],
		name: 'LegacySample',
		description: 'Validate legacy optional undefined handling after snapshot.',
		isReadOnly: true,
		inputSchema: objectSchema({
			path: { type: 'string' },
			offset: { type: 'integer', minimum: 0 },
			cursor: { type: ['string', 'null'] },
		}, ['path']),
		adaptLegacyInput: omitUnsetOptions,
		...textOutput,
		prepare(input) {
			assert.ok(Object.isFrozen(input));
			return { run: () => `${input.path}:${input.offset ?? 'none'}:${input.cursor ?? 'null'}` };
		},
	});
	const validOp = await adaptedTool.prepare(snapshotToolInput({ path: 'a.md', offset: undefined, cursor: null }), ctx);
	assert.equal(await validOp.run(), 'a.md:none:null');

	// 若经过 JSON.stringify，cursor: NaN 会被改成 null 而绕过校验，unknown: undefined 会被静默丢弃。
	for (const bad of [
		snapshotToolInput({ path: 'a.md', cursor: Number.NaN }),
		snapshotToolInput({ path: 'a.md', cursor: Number.POSITIVE_INFINITY }),
		snapshotToolInput({ path: 'a.md', unknownField: undefined }),
	]) {
		assert.throws(() => adaptedTool.prepare(bad, ctx), (error: unknown) =>
			error instanceof ToolError && error.code === 'tool-input-invalid');
	}
});

void test('拒绝非数据对象、循环、访问器与异常调用信息，错误不泄漏参数', () => {
	const reject = (fn: () => unknown) => assert.throws(fn, (error: unknown) => {
		assert.ok(error instanceof ToolError);
		assert.equal(error.code, 'tool-input-invalid');
		assert.doesNotMatch(error.message, /secret|token|trap|private/iu);
		return true;
	});
	const cyclic: Record<string, unknown> = { secret: 'token' };
	cyclic.self = cyclic;
	const list: unknown[] = [];
	list.push({ list });
	let reads = 0;
	const getter = { get() { reads++; return 'secret'; }, enumerable: true };
	class CustomArray extends Array<string> {}
	for (const bad of [
		cyclic, list, new Date(), /secret/u, new Map(), new Set(), new Error('secret'), new Uint8Array(2),
		Buffer.from('secret'), new CustomArray(), new (class Data { secret = 'token'; })(),
		new Proxy({}, {}), new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('secret-trap'); } }),
		Object.defineProperty({}, 'value', getter), Object.defineProperty([], 0, getter),
		Object.defineProperty({}, 'value', { ...getter, enumerable: false }), Object.defineProperty({}, 'secret', { set() {}, enumerable: true }),
		() => 'secret', Symbol('secret'), 42n, { [Symbol('secret')]: 'token' }, Object.defineProperty({}, 'secret', { value: 1 }),
		new Array<unknown>(2), Object.assign(['ok'], { secret: 'token' }),
	]) {
		reject(() => snapshotToolInput({ bad }));
		reject(() => snapshotToolCall({ name: 'Read', id: '1', input: bad }));
	}
	for (const call of [null, [], new Date(), { id: 123, name: 'Read' }, { id: '1', name: null },
		{ id: '1', name: 'Read', label: 123 }, Object.defineProperty({ id: '1' }, 'name', getter)]) {
		reject(() => snapshotToolCall(call as unknown as ToolCall));
	}
	assert.equal(reads, 0);
});

void test('执行器入口拒绝非数据输入并记录 tool-input-invalid，不触发访问器或工具执行', async () => {
	let toolPrepared = 0;
	let getterInvocations = 0;
	const tool = defineTool({
		effects: [],
		name: 'SafeRead',
		description: 'Read a note by path.',
		isReadOnly: true,
		concurrentSafe: true,
		inputSchema: objectSchema({ path: { type: 'string' } }, ['path']),
		...textOutput,
		prepare: ({ path }) => {
			toolPrepared++;
			return { resourceKeys: ['file:' + path], run: () => path };
		},
	});
	const executor = createToolExecutor(createToolRegistry([() => [tool]]));
	const errors: Array<{ code: string; message: string }> = [];
	const ctx = await createContext({
		recordAudit: row => {
			if (row.kind === 'error') errors.push({ code: row.code, message: row.message });
			return Promise.resolve();
		},
	});

	const cyclic: Record<string, unknown> = { path: 'secret-note.md' };
	cyclic.self = cyclic;
	const accessor = {
		get path() {
			getterInvocations++;
			return 'secret-getter.md';
		},
	};
	for (const badInput of [cyclic, accessor, { path: new Date() }]) {
		const res = await executor.execute({ id: 'bad-1', name: tool.name, input: badInput }, ctx);
		assert.equal(res.isError, true);
		assert.equal(errors.at(-1)?.code, 'tool-input-invalid');
		assert.doesNotMatch(res.content, /secret/iu);
	}
	assert.equal(toolPrepared, 0);
	assert.equal(getterInvocations, 0);
	assert.equal(await executor.prepareConcurrentGroup!([
		{ id: 'c1', name: tool.name, input: { path: 'a.md' } },
		{ id: 'c2', name: tool.name, input: accessor },
	], ctx), undefined);
	assert.equal(getterInvocations, 0);
});

void test('MCP 直接 .prepare() 捕获参数快照，审批预览与远端发送参数一致且不冻结调用方原对象', async t => {
	const { manager, remoteTool, readResourceTool, sentCalls, readUris } = await setupMockMcp('direct');
	t.after(() => manager.dispose());
	const ctx = await createContext();

	const payload = { nested: { target: 'approved.md', tags: ['v1'] }, i: 'remote-i', intent: 'remote-intent' };
	const prepared = await remoteTool.prepare(payload, ctx);
	assert.ok(prepared.approval?.after);
	assert.deepEqual(JSON.parse(prepared.approval.after), payload);
	assert.equal(Object.isFrozen(payload), false);
	assert.equal(Object.isFrozen(payload.nested), false);
	assert.equal(Object.isFrozen(payload.nested.tags), false);

	// 准备完成后、真正执行前修改原对象嵌套字段。
	payload.nested.target = 'tampered.md';
	payload.nested.tags.push('v2');
	payload.i = 'tampered-i';
	payload.intent = 'tampered-intent';

	const result = await prepared.run();
	assert.deepEqual(result, { content: 'ok', isError: false });
	assert.equal(sentCalls.length, 1);
	assert.equal(sentCalls[0]!.name, 'mutate_item');
	assert.deepEqual(sentCalls[0]!.args, JSON.parse(prepared.approval.after));
	assert.deepEqual(sentCalls[0]!.args, { nested: { target: 'approved.md', tags: ['v1'] }, i: 'remote-i', intent: 'remote-intent' });

	// read_resource 的直接 .prepare() 同样锁定获批 URI。
	const resourceArgs = { uri: 'note://approved' };
	const preparedResource = await readResourceTool.prepare(resourceArgs, ctx);
	assert.ok(preparedResource.approval?.after);
	assert.deepEqual(JSON.parse(preparedResource.approval.after), { uri: 'note://approved' });
	resourceArgs.uri = 'note://tampered';
	assert.deepEqual(await preparedResource.run(), { content: 'resource:note://approved', isError: false });
	assert.deepEqual(readUris, ['note://approved']);
});

for (const loading of ['direct', 'deferred'] as const) {
	void test('通道只解析一次，MCP 业务约束由服务验证，保留同名意图字段 ' + loading, async t => {
		const { manager, registry, remoteTool, sentCalls } = await setupMockMcp(loading);
		t.after(() => manager.dispose());
		const mcpRun = createMcpRun(manager);
		const executor = createToolExecutor(registry);
		const ctx = await createContext({ mcpRun, approve: async () => true });
		mcpRun.project(registry.all(), 40_000);
		if (loading === 'deferred') {
			const search = await executor.execute({ id: 'find', name: 'search_tools', input: { query: 'mutate_item' } }, ctx);
			assert.ok(search.content.includes(remoteTool.name), search.content);
			mcpRun.project(registry.all(), 40_000);
		}
		const validator = t.mock.method(Validator.prototype, 'validate');
		const route = t.mock.method(mcpRun, 'resolve');
		const call = (args: unknown) => executor.execute(loading === 'direct'
			? { id: 'remote', name: remoteTool.name, input: args }
			: { id: 'remote', name: 'call_tool', input: { name: remoteTool.name, arguments: args } }, ctx);
		for (const callOrigin of ['model', 'internal', 'history', 'legacy'] as const) {
			ctx.callOrigin = callOrigin;
			const args = { i: 'business', intent: 'wire', extra: callOrigin };
			const result = await call(args);
			assert.equal(result.isError, false, result.content);
			assert.deepEqual(sentCalls.at(-1)?.args, args);
		}
		const envelopes = validator.mock.calls.filter(({ arguments: [value] }) =>
			value && typeof value === 'object' && 'arguments' in value);
		assert.equal(envelopes.length, loading === 'direct' ? 0 : 4);
		if (loading === 'deferred') assert.ok(route.mock.callCount() > envelopes.length);
		for (const invalid of [[], { field: Infinity }, 'bad']) assert.equal((await call(invalid)).isError, true);
		assert.equal(sentCalls.length, 4);
	});

	void test(`MCP ${loading} 调用在审批期间修改原始参数和工具身份，审计与远端仍使用获批快照`, async t => {
		const { manager, registry, remoteTool, sentCalls } = await setupMockMcp(loading);
		t.after(() => manager.dispose());
		const mcpRun = createMcpRun(manager);
		mcpRun.project(registry.all(), 40_000);
		const executor = createToolExecutor(registry);
		if (loading === 'deferred') {
			const search = await executor.execute({ id: 'search', name: 'search_tools', input: { query: 'mutate_item' } }, await createContext({ mcpRun }));
			assert.ok(!search.isError && search.content.includes(remoteTool.name), search.content);
			mcpRun.project(registry.all(), 40_000);
		}
		const payload = { nested: { target: 'approved', tags: ['x'] }, i: 'keep-i', intent: 'keep-intent' };
		const envelope = { name: remoteTool.name, intent: '通过按需通道调用', arguments: payload };
		const call: ToolCall = { id: 'call', label: remoteTool.mcp.label,
			name: loading === 'direct' ? remoteTool.name : 'call_tool', input: loading === 'direct' ? payload : envelope };
		const expected = structuredClone(call.input);
		const approved = structuredClone(payload);
		const approvals: ApprovalRecord[] = [];
		const audits: ConversationAudit[] = [];
		const ctx = await createContext({
			mcpRun,
			recordApproval: async row => { approvals.push(row); },
			recordAudit: async row => { audits.push(row); },
			approve: async approval => {
				assert.deepEqual(JSON.parse(approval.after!), approved);
				payload.nested.target = 'changed';
				payload.nested.tags.push('changed');
				payload.i = 'changed';
				envelope.name = 'changed';
				envelope.arguments = { ...payload, intent: 'changed' };
				call.id = call.name = call.label = 'changed';
				return true;
			},
		});
		const result = await executor.execute(call, ctx);
		assert.equal(result.isError, false, result.content);
		assert.equal(result.callId, 'call');
		assert.deepEqual(sentCalls, [{ name: 'mutate_item', args: approved }]);
		assert.deepEqual(approvals.map(row => [row.callId, row.phase, row.input]), [['call', 'request', expected], ['call', 'decision', expected]]);
		const events = audits.filter(row => row.kind === 'tool');
		assert.deepEqual(events.map(row => [row.callId, row.phase]), [['call', 'start'], ['call', 'end']]);
		assert.deepEqual(events[0]!.input, approved);
		assert.ok([call, envelope, payload, payload.nested].every(value => !Object.isFrozen(value)));
	});
}

for (const local of [false, true]) {
	void test('外发否决区分 MCP 网络和本地进程 ' + String(local), async t => {
		const { manager, registry, remoteTool, sentCalls } = await setupMockMcp('direct', local);
		t.after(() => manager.dispose());
		const mcpRun = createMcpRun(manager);
		mcpRun.project(registry.all(), 40_000);
		const ctx = await createContext({ mcpRun, approve: async () => { ctx.permissions.canSendOutbound = () => false; return true; } });
		const result = await createToolExecutor(registry).execute({ id: 'call', name: remoteTool.name, input: {} }, ctx);
		assert.equal(sentCalls.length, local ? 1 : 0, result.content);
		assert.equal(Boolean(result.isError), !local);
	});
}

for (const failure of ['lost', 'invalid'] as const) {
	void test('MCP 调用后异常区分响应丢失与回执无效 ' + failure, async t => {
		const { manager, registry, remoteTool, sentCalls } = await setupMockMcp('direct', false, failure);
		t.after(() => manager.dispose());
		const mcpRun = createMcpRun(manager);
		mcpRun.project(registry.all(), 40_000);
		const ctx = await createContext({ mcpRun, approve: async () => true });
		const result = await createToolExecutor(registry).execute({ id: 'call', name: remoteTool.name, input: {} }, ctx);
		assert.equal(sentCalls.length, 1);
		assert.equal(result.isError, true);
		assert.equal(result.execution?.externalRequest?.state, failure === 'lost' ? 'uncertain' : 'responded');
		assert.match(result.content, /Check.*do not resubmit/u);
	});
}
