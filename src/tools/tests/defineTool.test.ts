import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import type { ToolContext } from '../../types';
import { defineTool, objectSchema } from '../defineTool';
import { readResultSchema, renderRead } from '../support/fileToolResults';
import { commandResult } from '../external/shellResults';
import { extractionResult, renderExtraction } from '../external/browserResults';
import { memoryTools } from '../memoryTools';

const sample = {
	name: 'Sample', description: '检查类型与执行边界', isReadOnly: false, destructive: true, maxResultSizeChars: 4096,
	inputSchema: Object.freeze(objectSchema({
		mode: { type: 'string', enum: ['fast', 'full'] },
		limit: { type: 'integer', minimum: 1, default: 10 },
		cursor: { type: ['string', 'null'] },
	}, ['mode', 'cursor'])),
	outputSchema: objectSchema({ next: { type: ['string', 'null'] }, count: { type: 'integer' } }, ['next', 'count']),
};

async function context(): Promise<ToolContext> {
	const task = createTask({ conversationId: 'chat', instruction: '核对', refs: [] });
	const run = await createRunContext(task, { cwd: process.cwd(), signal: new AbortController().signal,
		model: { providerId: 'p', model: 'm' }, observer: {} }, 'vault-config');
	return { ...run, app: {} as ToolContext['app'] };
}

void test('声明同时约束准备与渲染，默认值不改写输入，审批和编辑内容透传', async () => {
	const ctx = await context();
	let preparedCount = 0;
	const tool = defineTool({
		effects: [],
		...sample,
		prepare(input, access) {
			// @ts-expect-error 工具可以提出预览，不能自行决定是否批准。
			assert.equal(access.approve, undefined);
			preparedCount++;
			const mode: 'fast' | 'full' = input.mode;
			// @ts-expect-error 声明有默认值，但调用方可省略 limit。
			const limit: number = input.limit;
			assert.equal(limit, undefined);
			return {
				approval: { title: '确认', target: mode }, approvalIdentity: 'same', independent: true, resourceKeys: ['file:key'],
				run: edited => ({ next: edited ?? input.cursor, count: input.limit ?? 10 }),
			};
		},
		render(output, received, input) {
			assert.deepEqual(received, ctx.batchEntry
				? { toolName: ctx.toolName, batchEntry: true } : { toolName: ctx.toolName });
			// @ts-expect-error 渲染不依赖运行时权限和服务。
			assert.equal(received.permissions, undefined);
			assert.equal(input.mode, 'fast');
			// @ts-expect-error next 仍可能为 null。
			const next: string = output.next;
			// @ts-expect-error 不能读取声明中不存在的字段。
			assert.equal(output.undeclared, undefined);
			return JSON.stringify({ next, count: output.count });
		},
	});
	assert.equal(tool.destructive, true);
	assert.equal(tool.maxResultSizeChars, 4096);
	assert.equal('outputSchema' in tool, false);
	assert.equal('__absolute_uri__' in tool.inputSchema, false);
	const args = { mode: 'fast', cursor: null };
	for (const bad of [null, [], { mode: 'fast' }, { ...args, mode: 'secret' }, { ...args, limit: 0 },
		{ ...args, limit: 1.5 }, { ...args, limit: undefined }, { ...args, limit: Infinity }, { ...args, '<forged>': 'secret' }]) {
		assert.throws(() => tool.prepare(bad, ctx), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /Invalid tool arguments/u);
			assert.doesNotMatch(error.message, /secret|forged/u);
			return true;
		});
	}
	assert.equal(preparedCount, 0);
	const prepared = await tool.prepare(args, ctx);
	assert.equal(preparedCount, 1);
	assert.deepEqual(prepared.approval, { title: '确认', target: 'fast' });
	assert.equal(prepared.approvalIdentity, 'same');
	assert.equal(prepared.independent, true);
	assert.deepEqual(prepared.resourceKeys, ['file:key']);
	assert.equal(prepared.run(), '{"next":null,"count":10}');
	assert.equal(prepared.run('edited'), '{"next":"edited","count":10}');
	ctx.batchEntry = { textVerified: true };
	assert.equal((await tool.prepare(args, ctx)).run(), '{"next":null,"count":10}');
	assert.deepEqual(args, { mode: 'fast', cursor: null });
});

void test('结果类型错误在编译期和运行时均被拦截，渲染前失败，保留业务异常', async () => {
	const tool = defineTool({
		effects: [],
		...sample,
		// @ts-expect-error count 必须为数字，故意模拟越过类型检查的错误结果。
		async prepare() {
			return { async run(value) {
				if (value === 'stop') throw new Error('业务中止');
				return { next: null, count: 'secret' };
			} };
		},
		render: () => assert.fail('无效结果不能交给渲染器'),
	});
	const prepared = await tool.prepare({ mode: 'full', cursor: 'next' }, await context());
	await assert.rejects(async () => prepared.run(), { message: 'Tool output does not match its schema.' });
	await assert.rejects(async () => prepared.run('stop'), /业务中止/u);
});

void test('历史检索保留可见性、访问限制和查询长度、分页上限', async () => {
	const tool = memoryTools().find(t => t.name === 'SearchChatHistory')!;
	const ctx = await context();
	const ready = { ...ctx, historySearch: () => 'ok' };
	assert.equal(tool.isVisible?.(ctx), false);
	assert.equal(tool.isVisible?.(ready), true);
	for (const input of [{ query: ' ' }, { query: 'a'.repeat(161) }, { query: 'ok', offset: -1 },
		{ query: 'ok', offset: Number.MAX_SAFE_INTEGER + 1 }]) {
		assert.throws(() => tool.prepare(input, ready), /arguments|query/u);
	}
	for (const blocked of [ctx, { ...ready, sideChat: true }, { ...ready, subagentId: 'child' },
		{ ...ready, permissions: { ...ready.permissions, canSendOutbound: () => false } }]) {
		assert.throws(() => tool.prepare({ query: 'ok' }, blocked), /cannot search/u);
	}
});

void test('并发探测入口与普通入口共同推导输入输出，准备前的权限检查先于参数校验', async () => {
	const ctx = await context();
	let allowed = false;
	const calls: string[] = [];
	const tool = defineTool({
		effects: [],
		...sample,
		beforeValidate() {
			if (!allowed) throw new Error('未获权限');
		},
		prepare(input) {
			calls.push('serial');
			return { run: () => ({ next: input.cursor, count: 1 }) };
		},
		prepareConcurrent(input) {
			const mode: 'fast' | 'full' = input.mode;
			calls.push(mode);
			return { resourceKeys: ['file:1'], run: () => ({ next: input.cursor, count: input.limit ?? 0 }) };
		},
		render: value => String(value.count),
	});
	for (const prepare of [tool.prepare.bind(tool), tool.prepareConcurrent!.bind(tool)]) {
		allowed = false;
		assert.throws(() => prepare(null, ctx), /未获权限/u);
		allowed = true;
		assert.throws(() => prepare({ mode: 'invalid' }, ctx), /Invalid tool arguments/u);
		const operation = await prepare({ mode: 'fast', cursor: null, limit: 1 }, ctx);
		assert.equal(await operation.run(), '1');
	}
	assert.deepEqual(calls, ['serial', 'fast']);
	assert.ok(!('beforeValidate' in tool) && !('fieldError' in tool) && !('outputSchema' in tool));
});

void test('结构化文件读取拒绝夹带图片的文字页、无效行范围和意外结果字段', async () => {
	const ctx = await context();
	const range = { path: '/vault/note.md', start: 0, end: 1, lineCount: 1, fingerprint: 'same' };
	const page = { kind: 'page' as const, content: '私密正文', range };
	const tool = defineTool({
		effects: [],
		...sample, isReadOnly: true, destructive: false,
		outputSchema: readResultSchema,
		prepare() {
			return { run(mode) {
				if (mode === 'mixed') return { ...page, image: { type: 'image', data: 'private', mimeType: 'image/png' } };
				if (mode === 'unknown') return { ...page, unsafe: 'private' };
				if (mode === 'range') return { ...page, range: { ...range, end: 2 } };
				return page;
			} };
		},
		render: renderRead,
	});
	const op = await tool.prepare({ mode: 'fast', cursor: null }, ctx);
	for (const mode of ['mixed', 'unknown', 'range']) {
		await assert.rejects(async () => op.run(mode), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /Tool output|Read range/u);
			assert.doesNotMatch(error.message, /private|私密正文/u);
			return true;
		});
	}
	assert.deepEqual(await op.run(), { content: page.content, fileRead: range });
});

void test('命令回执校验失败时只执行一次，不泄漏输出，不将混合结果视为已移交', async () => {
	const ctx = await context();
	let count = 0;
	const command = defineTool({
		effects: [],
		...sample,
		outputSchema: commandResult,
		resultError: 'command',
		asyncPreparation: true,
		prepare: () => ({
			async run() {
				count++;
				return { jobId: 'test', shellStatus: 'success' as const, content: 'private' };
			},
		}),
		render: () => assert.fail('不完整结果不可进入渲染'),
	});
	const operation = await command.prepare({ mode: 'fast', cursor: null }, ctx);
	await assert.rejects(async () => operation.run(), (error: unknown) => {
		assert.ok(error instanceof Error && 'code' in error);
		assert.equal(error.code, 'command-result-processing-failed');
		assert.match(error.message, /do not repeat/u);
		assert.doesNotMatch(error.message, /private/u);
		return true;
	});
	assert.equal(count, 1);
	assert.ok(!('resultError' in command) && !('asyncPreparation' in command));
});

void test('网页提取回执保留批次失败序号，不能把失败对象当作成功页面', async () => {
	const ctx = await context();
	const tool = defineTool({
		effects: [],
		...sample,
		outputSchema: extractionResult,
		prepare: () => ({ run: () => ({ completed: [], failed: 2, error: '目标已变化' }) }),
		render: renderExtraction,
	});
	const operation = await tool.prepare({ mode: 'fast', cursor: null }, ctx);
	assert.deepEqual(await operation.run(), {
		content: '{"completed":[],"failed":2,"error":"目标已变化"}', isError: true,
	});
});
