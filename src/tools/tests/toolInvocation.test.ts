import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import { createTask } from '../../orchestration/taskManager';
import { createReadDelivery } from '../../runtime/readDelivery';
import type { ApprovalRecord, ConversationAudit, ToolCall, ToolContext, ToolDefinition } from '../../types';
import { browserTools } from '../external/browserTools';
import { planTools } from '../planTools';
import { catalogEntry, deferredToolNames } from '../toolCatalog';
import { conversationTools, conversationToolNames } from '../conversationTools';
import { deferredTools } from '../deferredTools';
import { createToolExecutor } from '../executor';
import { createToolRegistry, registerModule } from '../toolRegistry';
import { classifyTool, finalizeBehavior } from '../toolBehavior';
import { defineTool, objectSchema, textOutput } from '../defineTool';
import { receiptError, type ReceiptKind } from '../toolErrors';
import { resultLimit, toolMetadata } from '../toolMetadata';
import { readTool } from '../readTools';
import { resolveInvocation } from '../toolInvocation';

function context(overrides: Partial<ToolContext> = {}): ToolContext {
	return {
		app: {} as App, cwd: '/vault', signal: new AbortController().signal,
		task: createTask({ conversationId: 'fixture', instruction: '整理对话', refs: [] }),
		permissions: { canRead: () => true, canWrite: () => false, canCallTool: () => true, canSendOutbound: () => true },
		readFiles: new Map(), readDelivery: createReadDelivery(), ...overrides,
	};
}

const read: ToolDefinition = {
	name: 'Query', description: '查询', inputSchema: { type: 'object' }, isReadOnly: true, concurrentSafe: true, effects: [],
	prepare: () => ({ run: () => '完成' }),
};
const query = { name: read.name, id: 'q', input: {} };
const viaChannel = (name: string, args: unknown): ToolCall =>
	({ name: 'call_tool', id: 'c', input: { intent: '使用工具', name, arguments: args } });

void test('同一作用域的可用工具重名时拒绝执行，不按顺序覆盖或复用上一次查询', async () => {
	let enabled = false;
	const registry = createToolRegistry([() => [read], () => [{ ...read, isAvailable: () => enabled }]]);
	assert.equal(registry.all().length, 1);
	enabled = true;
	assert.throws(() => registry.all(), /Duplicate tool name/u);
	assert.throws(() => registry.find(read.name), /Duplicate tool name/u);
	assert.equal((await createToolExecutor(registry).execute(query, context())).isError, true);
	enabled = false;
	assert.equal(registry.find(read.name)?.name, read.name);
});

void test('同名声明、复制的定义、伪造准备结果不能获得内置工具的独立执行资格', async () => {
	const ctx = context();
	let executions = 0;
	const run = () => { executions++; return '不应执行'; };
	for (const name of ['TaskCreate', 'EnterPlanMode', 'UpdateConversation']) {
		const shadow = { ...read, name, isReadOnly: false, prepare: () => ({ independent: true as const, run }) };
		const result = await createToolExecutor(createToolRegistry([() => [shadow]])).execute({ ...query, name }, ctx);
		assert.match(result.content, /did not provide an operation preview/u);
	}
	const copy = { ...conversationTools().find(tool => tool.name === 'UpdateConversation')! };
	ctx.conversationTools = { allows: () => true, prepare: () => ({ independent: true, run }) };
	const spoof = { ...read, isReadOnly: false, prepare: () => ({ resolvedTool: read, run }) };
	const executor = createToolExecutor(createToolRegistry([() => [copy, spoof]]));
	assert.equal((await executor.execute({ ...query, name: copy.name }, ctx)).isError, true);
	assert.equal((await executor.execute(query, ctx)).isError, true);
	assert.equal(executions, 0);
});

void test('直接和按需调用使用同一注册身份与业务参数，通道不因此获得并发资格', async () => {
	const registry = createToolRegistry([conversationTools, deferredTools(() => registry.all())]);
	const executor = createToolExecutor(registry);
	const inputs: unknown[] = [];
	const ctx = context({ conversationTools: { allows: () => true, prepare: (...[, input]) => {
		inputs.push(input);
		return { independent: true, run: () => '完成' };
	} } });
	const args = { title: '改名', intent: '意图', i: '历史字段' };
	const direct = { id: 'direct', name: 'UpdateConversation', input: args };
	const channel = viaChannel(direct.name, args);
	const first = resolveInvocation(registry, direct, ctx).target;
	const second = resolveInvocation(registry, channel, ctx).target;
	assert.notEqual(first.tool, second.tool);
	assert.equal(first.id, second.id);
	assert.equal(first.version, second.version);
	for (const call of [direct, channel]) assert.equal((await executor.execute(call, ctx)).isError, false);
	assert.equal((await executor.execute(viaChannel(direct.name, []), ctx)).isError, true);
	const extra = { ...args, nested: { intent: '原样保留' } };
	for (const call of [{ ...direct, input: extra }, viaChannel(direct.name, extra)]) {
		assert.deepEqual(resolveInvocation(registry, call, ctx).input, { title: '改名', nested: extra.nested });
		assert.equal((await executor.execute(call, ctx)).isError, true);
	}
	assert.deepEqual(inputs, Array(2).fill({ title: '改名' }));
	assert.equal(executor.concurrentCall!({ ...direct, name: 'ListConversations' }, ctx), true);
	assert.equal(executor.concurrentCall!(viaChannel('ListConversations', {}), ctx), false);
});

void test('按需审批、审计首尾、风险和返回上限绑定真实工具，调用编号与审批编号保持配对', async () => {
	const audits: ConversationAudit[] = [];
	const records: ApprovalRecord[] = [];
	const name = 'DeleteConversation';
	const target: ToolDefinition = { ...read, name, isReadOnly: false, destructive: true, maxResultSizeChars: 100,
		prepare(input: unknown, ctx: ToolContext) {
			assert.equal(ctx.toolName, name);
			assert.equal(ctx.toolCallId, 'c');
			assert.deepEqual(input, { conversation_ids: ['old'] });
			return { approval: { title: '删除', target: 'old', humanRequired: true }, run: () => 'x'.repeat(500) };
		} };
	const registry = createToolRegistry([() => [target], deferredTools(() => registry.all())]);
	const ctx = context({
		conversationTools: { allows: () => true, prepare: () => assert.fail() },
		recordApproval: async row => { records.push(row); }, recordAudit: async row => { audits.push(row); },
		approve: async approval => approval.humanRequired === true,
	});
	const call = viaChannel(name, { conversation_ids: ['old'], i: '删除' });
	const result = await createToolExecutor(registry).execute(call, ctx);
	assert.equal(result.isError, false, result.content);
	assert.ok(result.approvalId && result.execution?.destructive && result.execution.truncated && result.content.length <= 100);
	assert.deepEqual(records.map(row => row.input), [call.input, call.input]);
	assert.deepEqual(records.map(row => [row.phase, row.toolName, row.approvalId]), [
		['request', name, result.approvalId], ['decision', name, result.approvalId],
	]);
	assert.deepEqual(audits.map(row => row.kind === 'tool' && [row.phase, row.tool, row.callId, row.approvalId, row.destructive, row.input]), [
		['start', name, 'c', result.approvalId, true, { conversation_ids: ['old'] }], ['end', name, 'c', result.approvalId, true, undefined],
	]);
});

void test('等待审批、写入审计或检查工作区时撤销任意一层权限都不能执行', async () => {
	const registry = createToolRegistry([conversationTools, deferredTools(() => registry.all())]);
	const executor = createToolExecutor(registry);
	for (const denied of ['call_tool', 'DeleteConversation']) {
		for (const phase of ['approval', 'audit', 'workspace']) {
			let revoked = false, checks = 0, executions = 0;
			const ctx = context({
				conversationTools: { allows: () => true, prepare: () => ({
					approval: { title: '删除', target: 'old' }, run: () => { executions++; return '已删除'; },
				}) },
				approve: async () => { revoked = phase === 'approval'; return true; },
				recordAudit: async row => { if (row.kind === 'tool' && row.phase === 'start' && phase === 'audit') revoked = true; },
				checkWorkspace: async () => { if (++checks === 2 && phase === 'workspace') revoked = true; },
			});
			ctx.permissions.canCallTool = tool => !(revoked && tool.name === denied);
			const result = await executor.execute(viaChannel('DeleteConversation', { conversation_ids: ['old'] }), ctx);
			assert.equal(result.isError, true, denied + phase);
			assert.equal(executions, 0);
		}
	}
});

void test('同名同参数的动态工具在审批后变更配置或在并发启动前更换定义，旧准备结果失效', async () => {
	let revision = 1, executions = 0;
	const run = () => { executions++; return '已执行'; };
	const dynamic = registerModule('media', () => [
		{ ...read, prepare: () => ({ run }) },
		{ ...read, name: 'Publish', isReadOnly: false, prepare: () => ({ approval: { title: '发布', target: '草稿' }, run }) },
	], { configuration: () => revision });
	const registry = createToolRegistry([dynamic]);
	const executor = createToolExecutor(registry);
	const ctx = context({ approve: async () => { revision++; return true; } });
	const result = await executor.execute({ ...query, name: 'Publish' }, ctx);
	assert.match(result.content, /configuration or chat permissions have changed/u);
	const group = await executor.prepareConcurrentGroup!([query, { ...query, id: 'q2' }], ctx);
	assert.ok(group);
	revision++;
	for (const start of group) assert.equal((await start()).isError, true);
	assert.equal(executions, 0);
	assert.equal((await executor.execute(query, ctx)).isError, false);
	assert.equal(executions, 1);
});

void test('并发分类只可收紧，分类失败仍可串行，审批、外发和缺少资源标识都阻止并发', async () => {
	const ctx = context();
	const classify = () => ({ parallel: true });
	const cases: Partial<ToolDefinition>[] = [
		{ concurrentSafe: undefined }, { isReadOnly: false }, { destructive: true },
		{ mcp: { kind: 'tool', binding: 'fixture', label: 'remote' } }, { classify: () => undefined },
		{ classify: () => ({ parallel: false }) }, { classify: () => { throw new Error('分类失败'); } },
	];
	for (const fields of cases) {
		const tool = { ...read, classify, ...fields };
		assert.equal(classifyTool(tool, {}, ctx).parallel, false);
		const result = await createToolExecutor(createToolRegistry([() => [tool]])).execute(query, ctx);
		if (!tool.isReadOnly || tool.destructive) assert.match(result.content, /did not provide an operation preview/u);
		else if (tool.mcp) assert.match(result.content, /MCP tool is not loaded/u);
		else assert.equal(result.content, '完成');
	}
	const initial = classifyTool({ ...read, classify: () => ({ parallel: true, requireResourceKey: true }) }, {}, ctx);
	const operation = { run: () => '完成', resourceKeys: ['file:a'] };
	assert.equal(finalizeBehavior(read, initial, operation).parallel, true);
	for (const prepared of [
		{ ...operation, approval: { title: '批准', target: '文件' } }, { ...operation, parallel: false },
		{ ...operation, effects: ['network'] as const }, { ...operation, resourceKeys: [] }, { ...operation, resourceKeys: ['file:a', ' '] },
	]) assert.equal(finalizeBehavior(read, initial, prepared).parallel, false);
});

void test('不同工具的任一资源冲突都退回串行，并发执行复用一次准备结果且保留取消信号', async () => {
	const ctx = context();
	let preparations = 0, runs = 0;
	const tool = (name: string, keys: string[]): ToolDefinition => ({ ...read, name,
		prepare: () => assert.fail('不能重复准备'),
		prepareConcurrent: (input, scoped) => {
			assert.equal(scoped.toolName, name);
			assert.deepEqual(input, {});
			preparations++;
			return { resourceKeys: keys, run: () => { runs++; return scoped.toolCallId!; } };
		},
	});
	const executor = createToolExecutor(createToolRegistry([() => [
		tool('A', ['file:a', 'file:b']), tool('B', ['file:b']), tool('C', ['file:c']),
	]]));
	const calls = (names: string[]) => names.map(name => ({ name, id: name + '1', input: { intent: '核对' } }));
	const prepare = (names: string[]) => executor.prepareConcurrentGroup!(calls(names), ctx);
	assert.equal(await prepare(['A', 'B']), undefined);
	assert.equal(runs, 0);
	preparations = 0;
	const group = await prepare(['A', 'C']);
	assert.ok(group);
	assert.deepEqual((await Promise.all(group.map(start => start()))).map(result => result.content), ['A1', 'C1']);
	assert.equal(preparations, 2);
	assert.equal(runs, 2);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(executor.prepareConcurrentGroup!(calls(['A', 'C']), { ...ctx, signal: controller.signal }), { name: 'AbortError' });
});

void test('文件读取按本次参数区分远程图片、批注、历史来源与本地文件，只有本地候选可探测并发', () => {
	const ctx = context();
	const classify = (file: string, annotations = false) =>
		classifyTool(readTool, { file_path: file, annotations_only: annotations }, ctx);
	assert.deepEqual(classify('https://example.com/image.jpg').effects, ['network']);
	assert.deepEqual(classify('note-source:list').effects, ['history-read']);
	assert.equal(classify('note.md', true).parallel, false);
	assert.equal(classify('image.png').parallel, false);
	assert.equal(classify('note.md').parallel, true);
	assert.equal(classify('note.md').requireResourceKey, true);
	assert.equal(classify('').parallel, false);
});

void test('网络图片在准备时和用户批准后都要核对外发许可', async () => {
	const ctx = context();
	ctx.permissions.executionMode = 'ask';
	let allowed = false;
	ctx.permissions.canSendOutbound = () => allowed;
	const input = { file_path: 'https://images.example.com/example.png' };
	await assert.rejects(async () => readTool.prepare(input, ctx), /cannot download remote images/u);
	allowed = true;
	const operation = await readTool.prepare(input, ctx);
	assert.equal(operation.approval?.kind, 'web-image');
	allowed = false;
	await assert.rejects(async () => operation.run(), /cannot download remote images/u);
});

void test('动态分类与准备仅解析一次，组内按资源互斥，不跨调用复用权限或参数', async () => {
	const events: string[] = [];
	let enabled = true;
	const tool = defineTool({
		effects: [],
		name: 'Inspect', description: 'Inspect a resource.', isReadOnly: true, concurrentSafe: true,
		inputSchema: objectSchema({ path: { type: 'string' } }, ['path']),
		...textOutput,
		beforeValidate() {
			events.push('access');
			if (!enabled) throw new Error('权限已变更');
		},
		adaptLegacyInput(input) {
			events.push('parse');
			return { path: input.path ?? input.oldPath };
		},
		classify(input) {
			const path: string = input.path;
			events.push('classify:' + path);
			return { parallel: true, requireResourceKey: true };
		},
		prepare({ path }) {
			events.push('serial:' + path);
			return { run: () => path };
		},
		prepareConcurrent({ path }) {
			events.push('probe:' + path);
			return { resourceKeys: ['file:' + path], run: () => path };
		},
	});
	const ctx = context();
	const executor = createToolExecutor(createToolRegistry([() => [{ ...tool }]]));
	const call = (path: string) => ({ id: path, name: tool.name, input: { oldPath: path } });
	const first = call('A');
	assert.equal((await executor.execute(first, ctx)).content, 'A');
	assert.deepEqual(events.splice(0), ['access', 'parse', 'classify:A', 'serial:A']);
	const group = await executor.prepareConcurrentGroup!([first, call('B')], ctx);
	assert.ok(group);
	assert.deepEqual((await Promise.all(group.map(start => start()))).map(r => r.content), ['A', 'B']);
	assert.deepEqual(events.splice(0), ['access', 'parse', 'classify:A', 'probe:A', 'access', 'parse', 'classify:B', 'probe:B']);
	assert.equal(await executor.prepareConcurrentGroup!([first, call('A')], ctx), undefined);
	events.length = 0;
	enabled = false;
	assert.match((await executor.execute(first, ctx)).content, /权限已变更/u);
	assert.deepEqual(events.splice(0), ['access']);
	enabled = true;
	first.input.oldPath = 'C';
	assert.equal((await executor.execute(first, ctx)).content, 'C');
	assert.deepEqual(events.splice(0), ['access', 'parse', 'classify:C', 'serial:C']);
	const restricted = createToolExecutor(createToolRegistry([() => [{ ...tool, classify: () => ({ parallel: false }) }]]));
	assert.equal(await restricted.prepareConcurrentGroup!([first, call('D')], ctx), undefined);
	assert.deepEqual(events, []);
	const copy = createToolExecutor(createToolRegistry([() => [{ ...tool, prepare: () => ({ run: () => 'replacement' }) }]]));
	assert.equal((await copy.execute(call('X'), ctx)).content, 'replacement');
});

void test('统一元数据保留远端只读范围和双层返回上限，旧键不能授予并发', () => {
	const remote: ToolDefinition = { ...read, isReadOnly: false, mcp: { kind: 'tool', binding: 'connection', label: 'Remote', dialogReadOnly: true } };
	assert.deepEqual(toolMetadata(remote), { localRead: false, dialogReadOnly: true, parallel: false, destructive: false,
		effects: ['subprocess', 'network'], maxResultSizeChars: 300_000 });
	assert.equal(resultLimit({ ...read, maxResultSizeChars: 1200 }, read), 1200);
	assert.equal(resultLimit(read, { ...read, maxResultSizeChars: 900 }), 900);
	const initial = classifyTool(read, {}, context());
	const legacy = { parallelReadKey: 'key', run: () => '' };
	assert.deepEqual(finalizeBehavior(read, initial, legacy).resourceKeys, []);
	assert.equal(finalizeBehavior(read, { ...initial, requireResourceKey: true }, legacy).parallel, false);
	assert.deepEqual(finalizeBehavior(read, initial, { ...legacy, resourceKeys: ['new'] }).resourceKeys, ['new']);
});

void test('参数、业务和回执失败在审计中可区分，成功操作后的异步渲染错误不会再次执行或暴露结果', async () => {
	const errors: { code: string; message: string; retryable: boolean }[] = [];
	const ctx = context({ recordAudit: async row => {
		if (row.kind === 'error') errors.push(row);
	} });
	let executions = 0;
	const spec = {
		name: 'Inspect', description: 'Inspect a resource.', isReadOnly: true,
		inputSchema: objectSchema({ path: { type: 'string' } }, ['path']),
		outputSchema: { type: 'string' },
	} as const;
	const tool = defineTool({
		effects: [],
		...spec, resultError: 'state',
		prepare({ path }) {
			return { run: () => {
				executions++;
				if (path === 'business') throw Object.assign(new Error('业务失败'), { code: 'EACCES' });
				if (path === 'unknown') throw Object.create(null);
				return 'private result';
			} };
		},
		async render(result) { throw new Error(result); },
	});
	const invalid = defineTool({
		effects: [],
		...spec, name: 'Malformed', outputSchema: { type: 'string', maxLength: 2 },
		prepare: () => ({ run: () => 'private' }),
		render: text => text,
	});
	const executor = createToolExecutor(createToolRegistry([() => [tool, invalid]]));
	for (const [name, path, code] of [
		[tool.name, { private: true }, 'tool-input-invalid'],
		[tool.name, 'business', 'EACCES'],
		[tool.name, 'unknown', 'UnknownError'],
		[tool.name, 'render', 'state-result-processing-failed'],
		[invalid.name, 'output', 'tool-output-invalid'],
	] as const) {
		const result = await executor.execute({ name, input: { path }, id: code }, ctx);
		assert.equal(result.isError, true);
		assert.equal(errors.at(-1)?.code, code);
		assert.equal(errors.at(-1)?.retryable, false);
		assert.doesNotMatch(result.content, /private/u);
		assert.equal(result.content, errors.at(-1)?.message);
		if (path === 'render') assert.match(result.content, /do not repeat/u);
		if (path === 'business') assert.equal(result.content, '业务失败');
	}
	assert.equal(errors.length, 5);
	assert.equal(executions, 3);
	const kinds: ReceiptKind[] = ['state', 'task', 'memory', 'command', 'media', 'mcp', 'file', 'browser'];
	for (const kind of kinds) {
		const failure = receiptError(kind);
		assert.equal(failure.code, kind + '-result-processing-failed');
		assert.match(failure.message, kind === 'media' ? /do not resubmit/u : /do not repeat/u);
	}
});

void test('审批服务抛出无法转换为文本的异常也须记录拒绝并阻止执行', async () => {
	const records: ApprovalRecord[] = [];
	let executed = false;
	const tool: ToolDefinition = {
		...read, isReadOnly: false, concurrentSafe: undefined,
		prepare: () => ({
			approval: { title: '保存', target: 'A.md' },
			run: () => { executed = true; return 'ok'; },
		}),
	};
	const executor = createToolExecutor(createToolRegistry([() => [tool]]));
	const result = await executor.execute(query, context({
		approve: async () => { throw Object.create(null); },
		recordApproval: async row => { records.push(row); },
	}));
	assert.equal(result.isError, true);
	assert.equal(result.content, 'Tool execution failed.');
	assert.equal(executed, false);
	assert.ok(result.approvalId);
	assert.deepEqual(records.map(row => [row.phase, row.approvalId]), [
		['request', result.approvalId], ['decision', result.approvalId],
	]);
	assert.equal(records[1]?.outcome, 'aborted');
});

void test('独立执行声明和伪造的例外字段不能绕过两档受限模式，显式审批始终生效', async () => {
	let ran = 0;
	for (const executionMode of ['ask', 'auto-review'] as const) {
		const ctx = context({ approve: async () => false });
		ctx.permissions.executionMode = executionMode;
		for (const name of ['Write', 'Bash', 'ShellJobStop', 'BrowserExtract', 'install_skill', 'web_search', 'TaskCreate']) {
			const tool = { ...read, name, isReadOnly: false, exemption: 'job-stop',
				prepare: () => ({ independent: true as const, effects: [], run: () => { ran++; return 'ran'; } }) };
			const executor = createToolExecutor(createToolRegistry([() => [tool]]));
			const result = await executor.execute({ ...query, name, input: { expand: [1] } }, ctx);
			assert.match(result.content, /did not provide an operation preview/u);
		}
		const contradictory: ToolDefinition = { ...read, effects: ['file-write'],
			prepare: () => ({ independent: true, effects: [], run: () => { ran++; return 'ran'; } }) };
		const executor = createToolExecutor(createToolRegistry([() => [contradictory]]));
		assert.equal((await executor.execute(query, ctx)).isError, true);
	}
	const ctx = context({ approve: async () => false });
	ctx.permissions.executionMode = 'full-access';
	ctx.permissions.isPreApproved = () => true;
	const dangerous: ToolDefinition = { ...read, isReadOnly: false, prepare: () => ({
		independent: true, approval: { title: 'Confirm', target: 'notes', humanRequired: true },
		run: () => { ran++; return 'ran'; },
	}) };
	const denied = await createToolExecutor(createToolRegistry([() => [dangerous]])).execute(query, ctx);
	assert.equal(denied.isError, true);
	assert.equal(ran, 0);
});

void test('写入审计期间从完全访问降级时，原来免审批的操作不能启动', async () => {
	let ran = false;
	const ctx = context();
	ctx.permissions.executionMode = 'full-access';
	const tool: ToolDefinition = { ...read, isReadOnly: false, prepare: () => ({
		independent: true, run: () => { ran = true; return 'ran'; },
	}) };
	ctx.recordAudit = async row => {
		if (row.kind === 'tool' && row.phase === 'start') ctx.permissions.executionMode = 'ask';
	};
	const result = await createToolExecutor(createToolRegistry([() => [tool]])).execute(query, ctx);
	assert.equal(result.isError, true);
	assert.equal(ran, false);
});

void test('并发探测在第一次等待前固定整组调用，准备、审计与实际读取看到同一份参数', async () => {
	const calls = ['first', 'second'].map(id => ({ ...query, id, input: { detail: { id }, intent: 'read' } }));
	const observed: unknown[] = [];
	const tool: ToolDefinition = { ...read, async prepare(input) {
		calls[1]!.input.detail.id = 'changed';
		await Promise.resolve();
		return { run: () => JSON.stringify(input) };
	} };
	const ctx = context({ recordAudit: async event => {
		if (event.kind === 'tool' && event.phase === 'start') observed.push(event.input);
	} });
	const executor = createToolExecutor(createToolRegistry([() => [tool]]));
	const batch = await executor.prepareConcurrentGroup!(calls, ctx);
	assert.ok(batch);
	calls[0]!.name = 'changed';
	calls[0]!.id = 'changed';
	const results = await Promise.all(batch.map(run => run()));
	assert.deepEqual(results.map(result => result.callId), ['first', 'second']);
	assert.deepEqual(observed, ['first', 'second'].map(id => ({ detail: { id } })));
	assert.deepEqual(results.map(result => result.content), observed.map(item => JSON.stringify(item)));
	assert.ok(observed.every(Object.isFrozen));
});

void test('开始审计不可写时阻止执行，结束审计拒绝时保留实际结果且不补发结束记录', async () => {
	let runs = 0;
	const tool = { ...read, description: 'Look up a value.', prepare: () => ({ run() { runs++; return '{"ok":true}'; } }) };
	const executor = createToolExecutor(createToolRegistry([() => [tool]]));
	const events: ConversationAudit[] = [];
	const ctx = context({ recordAudit: event => {
		events.push(event);
		throw new Error('PRIVATE_LOG');
	} });
	const stopped = await executor.execute(query, ctx);
	assert.equal(runs, 0);
	assert.ok(stopped.isError);
	assert.match(stopped.content, /not executed/u);
	assert.deepEqual(stopped.execution?.completionIssues, ['error-audit']);
	assert.deepEqual(events.map(row => row.kind === 'tool' ? row.phase : row.kind), ['start', 'error']);
	events.length = 0;
	ctx.recordAudit = async event => {
		events.push(event);
		if (event.kind !== 'tool' || event.phase === 'end') throw new Error('PRIVATE_LOG');
	};
	const ok = await executor.execute(query, ctx);
	assert.equal(ok.isError, false);
	assert.equal(ok.content, '{"ok":true}');
	assert.equal(runs, 1);
	assert.deepEqual(ok.execution?.completionIssues, ['tool-audit-end', 'error-audit']);
	assert.deepEqual(events.map(row => row.kind === 'tool' ? [row.phase, row.ok] : row.kind),
		[['start', undefined], ['end', true], 'error']);
	events.length = 0;
	const failing = createToolExecutor(createToolRegistry([() => [{ ...tool, prepare: () => ({
		run() { throw new Error('原始业务失败'); },
	}) }]]));
	const failure = await failing.execute(query, ctx);
	assert.ok(failure.isError);
	assert.equal(failure.content, '原始业务失败');
	assert.equal(failure.execution?.readOnly, true);
	assert.deepEqual(failure.execution?.completionIssues, ok.execution?.completionIssues);
	assert.deepEqual(events.map(row => row.kind === 'tool' ? [row.phase, row.ok] : row.kind === 'error' && row.message),
		[['start', undefined], ['end', false], '原始业务失败']);
	assert.doesNotMatch(JSON.stringify({ stopped, ok, failure, events }), /PRIVATE_LOG/u);
});

void test('执行结果中的保护标记由公共策略核定，工具返回的冲突字段不能篡改审计事实', async () => {
	const tool: ToolDefinition = { ...read, description: 'Return a test result with conflicting flags.',
		prepare: () => ({ run: async () => ({ content: 'ok', execution: { readOnly: false, destructive: true } }) }),
	};
	const executor = createToolExecutor(createToolRegistry([() => [tool]]));
	const events: Array<[boolean, boolean]> = [];
	const ctx = context({ recordAudit: async row => { if (row.kind === 'tool') events.push([row.readOnly, row.destructive]); } });
	const result = await executor.execute(query, ctx);
	assert.equal(result.isError, false, result.content);
	assert.deepEqual(events, [[true, false], [true, false]]);
	assert.deepEqual([result.execution?.readOnly, result.execution?.destructive], events[1]);
});

void test('内置工具兼容单个短意图字段，不放宽当前协议的其余输入约束', async () => {
	const tool = defineTool({
		name: 'Inspect', description: 'Inspect a path.', isReadOnly: true, effects: [],
		inputSchema: objectSchema({ path: { type: 'string' } }, ['path']),
		...textOutput,
		prepare(input) { return { run: () => JSON.stringify(input) }; },
	});
	const executor = createToolExecutor(createToolRegistry([() => [tool]]));
	const ctx = context({ callOrigin: 'model' });
	const call = (extra: object) => executor.execute({ id: 'c', name: tool.name, input: { path: 'a', ...extra } }, ctx);
	for (const fields of [{ i: '核对' }, { intent: '核对' }]) assert.equal((await call(fields)).content, '{"path":"a"}');
	for (const fields of [{ i: 2 }, { i: '核对', intent: '同时提交' }, { i: '核对', callOrigin: 'history' }]) {
		assert.equal((await call(fields)).isError, true);
	}
});

void test('当前协议拒绝被丢弃的外层字段，旧通道与历史计划仍能解析', async () => {
	const registry = createToolRegistry([conversationTools, deferredTools(() => registry.all())]);
	const executor = createToolExecutor(registry);
	const seen: unknown[] = [];
	const ctx = context({ conversationTools: { allows: () => true, prepare: (...[, input]) => {
		seen.push(input);
		return { run: () => 'done' };
	} } });
	const list = 'ListConversations';
	const extra = [
		{ ...viaChannel(list, {}), input: { name: list, arguments: {}, extra: true } },
		{ ...viaChannel(list, {}), input: { name: list } },
		{ id: 'query', name: 'search_tools', input: { query: list, extra: true } },
		{ id: 'offset', name: 'search_tools', input: { query: list, offset: -1 } },
	];
	for (const call of extra) {
		for (const callOrigin of ['model', 'internal'] as const) {
			assert.equal((await executor.execute(call, { ...ctx, callOrigin })).isError, true);
		}
	}
	assert.equal(seen.length, 0);
	for (const call of extra) assert.equal((await executor.execute(call, { ...ctx, callOrigin: 'history' })).isError, false);
	assert.deepEqual(seen, [{}, {}]);
	const plan = planTools().find(tool => tool.name === 'SubmitPlan')!;
	ctx.task.request.intent = 'plan';
	ctx.plan = { path: 'draft.md', canEnter: () => false, enter: async () => '', submit: async text => text, read: async () => '' };
	const remove = registry.find('DeleteConversation')!;
	const draft = { markdown: '# Plan\n\n## Acceptance criteria\n- Complete' };
	const model = { ...ctx, callOrigin: 'model' as const };
	assert.ok(await plan.prepare(draft, model));
	await assert.rejects(async () => plan.prepare({ ...draft, title: 'mixed' }, model), /Invalid tool arguments/u);
	const input = { conversation_id: 'one' };
	await assert.rejects(async () => remove.prepare(input, model), /Invalid tool arguments/u);
	assert.ok(await remove.prepare(input, { ...ctx, callOrigin: 'history' }));
});

void test('直接和按需调用都只在四个必要的权限边界核对目标，展示许可不能代替调用许可', async () => {
	const registry = createToolRegistry([conversationTools, deferredTools(() => registry.all())]);
	const executor = createToolExecutor(registry);
	const name = 'ListConversations';
	const ctx = context({ callOrigin: 'model', conversationTools: { allows: () => true, prepare: () => ({ run: () => 'done' }) } });
	const steps: string[] = [];
	ctx.permissions.canCallTool = tool => { if (tool.name === name) steps.push('check'); return true; };
	ctx.checkWorkspace = async () => { steps.push('workspace'); };
	ctx.recordAudit = async row => { if (row.kind === 'tool') steps.push(row.phase); };
	for (const call of [{ id: 'd', name, input: {} }, viaChannel(name, {})]) {
		steps.length = 0;
		assert.equal((await executor.execute(call, ctx)).isError, false);
		assert.deepEqual(steps, ['workspace', 'check', 'check', 'start', 'check', 'workspace', 'check', 'end']);
	}
	ctx.permissions.canCallTool = tool => tool.name !== name;
	const visible = { ...ctx, canDescribeTool: () => true };
	assert.equal((await executor.execute(viaChannel(name, {}), visible)).isError, true);
	ctx.permissions.canCallTool = () => true;
	const hidden = { ...ctx, canDescribeTool: () => false };
	assert.equal((await executor.execute(viaChannel(name, {}), hidden)).isError, true);
});

void test('未声明、越界或错误的并发信息不能把不确定的操作变为本机并发读取', async () => {
	const ctx = context();
	const missing = { ...read, effects: undefined };
	assert.equal(toolMetadata(missing).parallel, false);
	assert.equal((await createToolExecutor(createToolRegistry([() => [missing]])).execute(query, ctx)).isError, true);
	const network: ToolDefinition = { ...read, effects: ['network'], classify: () => ({ parallel: true, effects: [] }) };
	assert.equal(classifyTool(network, {}, ctx).parallel, false);
	const initial = classifyTool(read, {}, ctx);
	const bad = finalizeBehavior(read, initial, { effects: ['network'], run: () => '' });
	assert.equal(bad.parallel, false);
	assert.ok(bad.effects.includes('unknown'));
	const malformed = { parallel: 'true' as unknown as boolean, run: () => '' };
	assert.equal(finalizeBehavior(read, initial, malformed).parallel, false);
	const approved = finalizeBehavior(read, initial, { effects: [], approval: {
		title: 'Approve', target: 'file', effects: ['vault-write'],
	}, run: () => '' });
	assert.equal(approved.parallel, false);
	assert.deepEqual(approved.effects, ['vault-write']);
});

void test('浏览器和本地工具发现区分无写入预览、批量访问与保存，注册目录覆盖按需目标', () => {
	const ctx = context();
	const browser = browserTools();
	const tools = browser();
	const extract = tools.find(tool => tool.name === 'BrowserExtract')!;
	const effects = (args: object) => classifyTool(extract, { tab: 't', selector: 'p', ...args }, ctx).effects;
	assert.deepEqual(effects({}), ['browser-control']);
	assert.ok(effects({ saveTo: 'p.json' }).includes('file-write'));
	assert.deepEqual(effects({ batch: { catalogId: 'a', count: 2 } }), ['browser-control', 'network']);
	assert.ok(effects({ batch: { prefix: 'page-' } }).includes('file-write'));
	const discovery = deferredTools(() => [])().find(tool => tool.name === 'search_tools')!;
	assert.equal(classifyTool(discovery, { query: '' }, ctx).parallel, true);
	const remote = { ...ctx, mcpRun: { hasServers: () => true } as ToolContext['mcpRun'] };
	assert.equal(classifyTool(discovery, { query: '' }, remote).parallel, false);
	assert.deepEqual(new Set([...conversationToolNames, 'list_skills', ...tools.map(t => t.name)]), deferredToolNames);
	for (const name of ['__proto__', 'constructor', 'mcp__example']) assert.equal(catalogEntry(name), undefined);
	browser.dispose();
});

void test('普通结果即使携带同名字段，也不能签发读取、修改、命令和完成凭据', async () => {
	const tool: ToolDefinition = { ...read, prepare: () => ({ run: async () => ({
		content: 'ordinary text', shellStatus: 'success' as const,
		execution: { fileCommitted: true as const, exitCode: 0, spillPath: '/tmp/other', completionIssues: ['rollback' as const] },
		fileRead: { path: 'a.md', fingerprint: 'a'.repeat(64), start: 0, end: 1, lineCount: 1 },
		noteChange: { path: 'a.md', after: 'changed' }, changedPaths: ['a.md'],
	}) }) };
	const result = await createToolExecutor(createToolRegistry([() => [tool]])).execute(query, context());
	assert.equal(result.content, 'ordinary text');
	assert.deepEqual(result.execution, { readOnly: true });
	assert.equal(result.fileRead, undefined);
	assert.equal(result.noteChange, undefined);
	assert.equal(result.shellStatus, undefined);
	assert.equal(result.changedPaths, undefined);
});

void test('普通工具只能提出预览，准备阶段拿不到宿主的批准、记账和模式切换入口', async () => {
	const events: string[] = [];
	const tool: ToolDefinition = { ...read, isReadOnly: false, prepare(_input, ctx) {
		assert.ok(!ctx.approve && !ctx.recordApproval && !ctx.saveApprovalMode && !ctx.retryApproval);
		return { approval: { title: '确认', target: '测试' }, run: () => 'ok' };
	} };
	const result = await createToolExecutor(createToolRegistry([() => [tool]])).execute(query, context({
		approve: async () => { events.push('approve'); return true; },
		recordApproval: async record => { events.push(record.phase); },
		saveApprovalMode: async () => assert.fail('不应切换模式'),
	}));
	assert.equal(result.content, 'ok');
	assert.deepEqual(events, ['request', 'approve', 'decision']);
});
