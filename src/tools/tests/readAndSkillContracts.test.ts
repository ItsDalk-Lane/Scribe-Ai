import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { App } from 'obsidian';
import { createRunContext } from '../../orchestration/runContext';
import { createTask } from '../../orchestration/taskManager';
import type { SkillRun, ToolContext } from '../../types';
import { createToolLayer, createToolRegistry } from '..';
import { programmaticReadName, programmaticReadTools } from '../programmaticRead';
import { skillTools } from '../skillTools';
import { parallelAllowed } from '../toolBehavior';
import { obsidianSearchToolName, workspaceTools } from '../workspaceTools';
import { assertEnglishTool } from './toolLanguage';

async function workspaceFixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-read-skill-contracts-')));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
	const cwd = join(root, 'vault');
	const configDir = 'fixture-vault-config';
	await mkdir(join(cwd, 'Notes'), { recursive: true });
	await mkdir(join(cwd, configDir), { recursive: true });
	await writeFile(join(cwd, 'Notes/Alpha.md'), '---\nowner: Alice\nscore: .nan\nlimit: .inf\ntag: a\ntag: b\ntag: c\ntag: d\n---\n# Summary\nAlpha body mentions owner here.\n');
	await writeFile(join(cwd, 'Notes/Beta.md'), '---\nowner: Bob\n---\n# Summary\nBeta line.\n');
	const observed: Record<string, unknown>[] = [];
	const handler = async (flags: Record<string, unknown>) => {
		observed.push(flags);
		return JSON.stringify(['Notes/Alpha.md', 'Notes/Beta.md']);
	};
	const handlers = new Map([['search', { handler }]]);
	const app = { vault: { configDir, getFileByPath: () => null }, cli: { handlers } } as unknown as App;
	const layer = createToolLayer(undefined, undefined, undefined, undefined, app);
	const createCtx = async (overrides: Partial<ToolContext> = {}): Promise<ToolContext> => {
		const task = createTask({ conversationId: 'chat-contracts', instruction: '核对', refs: [] });
		const run = await createRunContext(task, { cwd, signal: new AbortController().signal,
			model: { providerId: 'test', model: 'test' }, observer: {} }, configDir, () => true, false, 'ask');
		return { ...run, app, ...overrides };
	};
	return { app, cwd, handlers, layer, observed, createCtx };
}

const prepareRef = (tool: object): unknown => Reflect.get(tool, 'prepare');

void test('run_code、ObsidianSearch 与 5 个技能工具保持英文声明、字段顺序、required、读写并发标记且不重复编译校验器', async t => {
	const { app, handlers, layer } = await workspaceFixture(t);
	const expected = [
		{ name: programmaticReadName, fields: ['code', 'source', 'deliver', 'verify'], required: undefined, readOnly: true, parallel: false },
		{ name: obsidianSearchToolName, fields: ['query', 'path', 'properties', 'sections', 'offset'], required: ['query'], readOnly: true, parallel: true },
		{ name: 'list_skills', fields: ['offset', 'id'], required: [], readOnly: true, parallel: false },
		{ name: 'read_skill', fields: ['id', 'source', 'file', 'offset'], required: ['id'], readOnly: true, parallel: true },
		{ name: 'propose_skill', fields: ['content'], required: ['content'], readOnly: false, parallel: false },
		{ name: 'install_skill', fields: ['source'], required: ['source'], readOnly: false, parallel: false },
		{ name: 'list_curated_skills', fields: [], required: [], readOnly: true, parallel: false },
	] as const;

	for (const spec of expected) {
		const first = layer.registry.find(spec.name);
		const second = layer.registry.find(spec.name);
		assert.ok(first && second, spec.name);
		assertEnglishTool(first);
		for (const key of ['outputSchema', 'modelInputSchema', 'beforeValidate', 'resultError', 'adaptLegacyInput', 'fieldError', 'reportUnknownFields']) {
			assert.ok(!(key in first), `${spec.name}.${key}`);
		}
		assert.equal(first.isReadOnly, spec.readOnly, spec.name);
		assert.equal(parallelAllowed(first), spec.parallel, spec.name);
		assert.deepEqual(Object.keys(first.inputSchema.properties as object), [...spec.fields], spec.name);
		assert.equal(first.inputSchema.additionalProperties, false, spec.name);
		if (spec.required === undefined) assert.equal('required' in first.inputSchema, false, spec.name);
		else assert.deepEqual(first.inputSchema.required, [...spec.required], spec.name);
		// 每次注册查找复用同一 prepare 闭包，不重复编译 JSON Schema 校验器。
		assert.equal(prepareRef(first), prepareRef(second), spec.name);
	}

	// 模块工厂直接调用也复用编译好的校验器。
	const ws1 = workspaceTools(app)[0]!;
	const ws2 = workspaceTools(app)[0]!;
	assert.equal(prepareRef(ws1), prepareRef(ws2));
	assert.equal(ws1.isAvailable?.(), true);
	handlers.delete('search');
	assert.equal(ws1.isAvailable?.(), false);

	const prModule = programmaticReadTools(name => layer.registry.find(name), () => layer.executor);
	assert.equal(prepareRef(prModule()[0]!), prepareRef(prModule()[0]!));

	const st1 = skillTools();
	const st2 = skillTools();
	assert.deepEqual(st1.map(prepareRef), st2.map(prepareRef));
});

void test('run_code 保留可见性前置门禁、旧可选 undefined、沙箱返回格式与动态复核权限重检', async t => {
	const { layer, createCtx } = await workspaceFixture(t);
	const tool = layer.registry.find(programmaticReadName)!;
	const ctx = await createCtx();

	// 可见性门禁先于参数校验，即便传入非对象也先报场景受限。
	for (const blocked of [
		{ ...ctx, sideChat: true },
		{ ...ctx, subagents: { canSpawn: false, receiptAudit: true as const, execute: async () => '' } },
		{ ...ctx, task: { ...ctx.task, request: { ...ctx.task.request, intent: 'plan' as const } } },
		{ ...ctx, task: { ...ctx.task, request: { ...ctx.task.request, conversationKind: 'dialog' as const } } },
	]) {
		assert.equal(tool.isVisible?.(blocked), false);
		assert.throws(() => tool.prepare(null, blocked), /Programmatic evidence collection unavailable/u);
	}

	// 参数边界与未知字段拦截。
	for (const bad of [null, [], {}, { code: '   ' }, { verify: '  ' }, { code: 123 }, { code: 'return 1;', extra: undefined },
		{ code: 'a'.repeat(18_001) }]) {
		assert.throws(() => tool.prepare(bad, ctx));
	}

	// 兼容旧可选 undefined，且准备阶段不执行沙箱。
	const script = 'const row = await tools.Read({file_path:"Notes/Beta.md"}); return {result:row.ok, citations:[{source:row.source,line:1}]};';
	const op = await tool.prepare({ code: script, verify: undefined }, ctx);
	const output = await op.run();
	assert.equal(typeof output, 'string');
	const parsed = JSON.parse(output as string) as { result: boolean; citations: { path: string; line: number; quote: string }[];
		toolCalls: number; evidence: string; incomplete?: unknown };
	assert.deepEqual(Object.keys(parsed), ['result', 'citations', 'toolCalls', 'evidence']);
	assert.equal(parsed.result, true);
	assert.equal(parsed.toolCalls, 1);
	assert.equal(parsed.evidence, 'PTC-1');
	assert.deepEqual(parsed.citations, [{ path: 'Notes/Beta.md', line: 1, quote: '---' }]);

	// verify 省略 code 或显式传入 code: undefined 时均不输出 codeIgnored。
	const verifiedRaw = await (await tool.prepare({ verify: parsed.evidence, code: undefined }, ctx)).run();
	const verified = JSON.parse(verifiedRaw as string) as Record<string, unknown>;
	assert.deepEqual(Object.keys(verified), ['evidence', 'verified', 'count', 'guidance']);
	assert.equal(verified.verified, true);
	assert.equal(verified.count, 1);
	const ignored = await (await tool.prepare({ verify: parsed.evidence, code: null }, ctx)).run();
	assert.ok(typeof ignored === 'string');
	assert.deepEqual(JSON.parse(ignored), { ...verified, codeIgnored: true });

	// 复核执行时动态重检 Read 权限。
	let allowRead = true;
	const canCall = ctx.permissions.canCallTool.bind(ctx.permissions);
	const dynamicCtx: ToolContext = { ...ctx, permissions: { ...ctx.permissions,
		canCallTool: candidate => canCall(candidate) && (allowRead || candidate.name !== 'Read') } };
	const pendingVerify = await tool.prepare({ verify: parsed.evidence }, dynamicCtx);
	allowRead = false;
	await assert.rejects(async () => pendingVerify.run(), /Cannot access source to verify the receipt/u);
});

void test('ObsidianSearch 保留旧可选 undefined、错误文案、执行时机与非有限 YAML 数值输出校验', async t => {
	const { layer, observed, createCtx } = await workspaceFixture(t);
	const tool = layer.registry.find(obsidianSearchToolName)!;
	const ctx = await createCtx();

	for (const [bad, pattern] of [
		[null, /Supply an object/u],
		[{ query: 'tag:#AI', extra: undefined }, /Unsupported: extra/u],
		[{ query: '   ' }, /query must be nonempty text/u],
		[{ query: 'file:Alpha' }, /Specify a tag/u],
		[{ query: 'tag:#AI', properties: Array.from({ length: 9 }, (_, i) => 'k' + i) }, /up to eight/u],
		[{ query: 'tag:#AI', offset: -1 }, /nonnegative integer/u],
		[{ query: 'tag:#AI', offset: Number.MAX_SAFE_INTEGER + 1 }, /nonnegative integer/u],
		[{ query: 'tag:#AI', path: '../outside' }, /folder path/u],
	] as const) {
		assert.throws(() => tool.prepare(bad, ctx), pattern);
	}
	assert.equal(observed.length, 0);

	// 准备阶段不触发原生搜索；兼容所有可选字段传 undefined。
	const summaryOp = await tool.prepare({ query: 'tag:#AI', path: undefined, properties: undefined, sections: undefined, offset: undefined }, ctx);
	assert.equal(observed.length, 0);
	const summary = JSON.parse(await summaryOp.run() as string) as Record<string, unknown>;
	assert.equal(observed.length, 1);
	assert.deepEqual(Object.keys(summary), ['query', 'total', 'paths']);
	assert.deepEqual(summary.paths, ['Notes/Alpha.md', 'Notes/Beta.md']);

	// 取证模式：覆盖非有限 YAML 数值（.nan/.inf）、重复属性（totalMatches>=4）、正文提及和小节 bodyFirstLine。
	const evidenceOp = await tool.prepare({
		query: 'tag:#AI', path: 'Notes/', properties: ['owner', 'score', 'limit', 'tag'], sections: ['Summary'], offset: 0,
	}, ctx);
	const evidence = JSON.parse(await evidenceOp.run() as string) as {
		query: string; folder: string; total: number; paths: string[];
		notes: { path: string; version: string; fields: { name: string; kind: string; state: string; totalMatches?: number;
			matches: { value?: unknown; bodyFirstLine?: number }[]; bodyMentions?: unknown[]; bodyMentionCount?: number }[] }[];
		complete: boolean; coverage: string;
	};
	assert.deepEqual(Object.keys(evidence), ['query', 'folder', 'total', 'paths', 'notes', 'complete', 'coverage']);
	assert.equal(evidence.folder, 'Notes');
	const alpha = evidence.notes[0]!;
	assert.equal(alpha.path, 'Notes/Alpha.md');
	const byName = new Map(alpha.fields.map(field => [field.name, field]));
	assert.equal(byName.get('owner')?.matches[0]?.value, 'Alice');
	assert.equal(byName.get('owner')?.bodyMentionCount, 1);
	assert.equal(byName.get('score')?.matches[0]?.value, null);
	assert.equal(byName.get('limit')?.matches[0]?.value, null);
	assert.equal(byName.get('tag')?.totalMatches, 4);
	assert.equal(byName.get('Summary')?.kind, 'section');
	assert.equal(byName.get('Summary')?.matches[0]?.bodyFirstLine, 11);
});

void test('5 个技能工具保留门禁、旧可选 undefined、执行时机、审批文案、独立执行与写回执保护', async t => {
	const { createCtx } = await workspaceFixture(t);
	const registry = createToolRegistry([skillTools]);
	const calls: unknown[] = [];
	const checked: string[] = [];
	const skillRun = {
		canUse: (name: string) => { checked.push(name); return true; },
		list: async (offset: number) => { calls.push(['list', offset]); return '{"total":0,"items":[]}'; },
		files: async (id: string) => { calls.push(['files', id]); return 'SKILL.md'; },
		read: async (id: string, file: string, offset: number, source?: string) => {
			calls.push(['read', id, file, offset, source]);
			return 'ok';
		},
		propose: async (content: string) => { calls.push(['propose', content]); return 'drafted'; },
		install: async (source: string) => { calls.push(['install', source]); return 'installed'; },
	} as unknown as SkillRun;

	const ctx = await createCtx({ skillRun });
	const noSkillCtx = await createCtx({ skillRun: undefined });
	const deniedSkillCtx = await createCtx({ skillRun: { ...skillRun, canUse: () => false } as unknown as SkillRun });

	// 门禁先于参数校验。
	for (const name of ['list_skills', 'read_skill', 'propose_skill', 'install_skill', 'list_curated_skills']) {
		const tool = registry.find(name)!;
		assert.throws(() => tool.prepare(null, noSkillCtx), /Skill operation disabled/u);
		assert.throws(() => tool.prepare(null, deniedSkillCtx), /Skill operation disabled/u);
	}

	// list_skills 校验、旧可选 undefined 与执行时机。
	const list = registry.find('list_skills')!;
	assert.throws(() => list.prepare({ id: 's_1', offset: 0 }, ctx), /Omit offset/u);
	assert.throws(() => list.prepare({ offset: -1 }, ctx), /Invalid page number/u);
	assert.throws(() => list.prepare({ offset: Number.MAX_SAFE_INTEGER + 1 }, ctx), /Invalid page number/u);
	assert.throws(() => list.prepare({ id: '  ' }, ctx), /id must be nonempty text/u);
	assert.throws(() => list.prepare({ extra: 1 }, ctx), /Unsupported: extra/u);
	checked.length = 0;
	const listOp = await list.prepare({ offset: undefined, id: undefined }, ctx);
	const filesOp = await list.prepare({ id: 's_abc', offset: undefined }, ctx);
	assert.deepEqual(checked, ['list_skills', 'list_skills']);
	assert.equal(listOp.independent, true);
	assert.equal(filesOp.independent, true);
	assert.deepEqual(calls, []);
	assert.equal(await listOp.run(), '{"total":0,"items":[]}');
	assert.equal(await filesOp.run(), 'SKILL.md');

	// read_skill 校验与旧可选 undefined。
	const read = registry.find('read_skill')!;
	assert.throws(() => read.prepare({}, ctx), /id must be nonempty text/u);
	assert.throws(() => read.prepare({ id: 's_abc', file: ' ' }, ctx), /file must be nonempty text/u);
	const readOp = await read.prepare({ id: 's_abc', source: undefined, file: undefined, offset: undefined }, ctx);
	assert.equal(readOp.independent, true);
	assert.equal(await readOp.run(), 'ok');

	// propose_skill & install_skill：审批文案、执行模式开关、独立执行、写回执错误保护。
	const noModeCtx: ToolContext = { ...ctx, permissions: { ...ctx.permissions, executionMode: undefined } };
	const propose = registry.find('propose_skill')!;
	const install = registry.find('install_skill')!;
	assert.throws(() => propose.prepare({ content: '  ' }, noModeCtx), /content must be nonempty text/u);
	assert.throws(() => install.prepare({ source: '  ' }, noModeCtx), /source must be nonempty text/u);

	const proposeNeedApproval = await propose.prepare({ content: 'draft body' }, noModeCtx);
	assert.equal(proposeNeedApproval.independent, true);
	assert.deepEqual(proposeNeedApproval.approval, {
		title: 'Review skill',
		target: 'Let the user inspect, edit and save the complete SKILL.md draft.',
	});
	const installNeedApproval = await install.prepare({ source: 'mcode-stack/ronny' }, noModeCtx);
	assert.equal(installNeedApproval.independent, true);
	assert.deepEqual(installNeedApproval.approval, {
		title: 'Review skill',
		target: 'Preview a package from the official curated list, a public GitHub skill directory or mcode-stack/ronny, mcode-stack/jiachen, mcode-stack/req-tpm or mcode-stack/youfang. Install after the user selects a destination and confirms.',
	});

	// 有 executionMode 时省略审批，仍保持 independent。
	const proposeDirect = await propose.prepare({ content: 'draft body' }, ctx);
	const installDirect = await install.prepare({ source: 'mcode-stack/ronny' }, ctx);
	assert.equal(proposeDirect.approval, undefined);
	assert.equal(installDirect.approval, undefined);
	assert.equal(proposeDirect.independent, true);
	assert.equal(installDirect.independent, true);
	assert.equal(await proposeDirect.run(), 'drafted');
	assert.equal(await installDirect.run(), 'installed');
	assert.deepEqual(calls, [
		['list', 0],
		['files', 's_abc'],
		['read', 's_abc', 'SKILL.md', 0, undefined],
		['propose', 'draft body'],
		['install', 'mcode-stack/ronny'],
	]);

	// 写操作已执行但返回非声明字符串时，报 state-result-processing-failed，避免模型误判重试。
	let brokenRuns = 0;
	const brokenCtx = await createCtx({
		skillRun: { ...skillRun, propose: async () => { brokenRuns++; return 123 as unknown as string; } } as unknown as SkillRun,
	});
	const brokenOp = await propose.prepare({ content: 'draft' }, brokenCtx);
	await assert.rejects(async () => brokenOp.run(), (error: unknown) => {
		assert.ok(error instanceof Error && 'code' in error);
		assert.equal(error.code, 'state-result-processing-failed');
		assert.match(error.message, /do not repeat/u);
		return true;
	});
	assert.equal(brokenRuns, 1);

	// list_curated_skills：拒绝多余字段，准备阶段不触发网络请求。
	const curated = registry.find('list_curated_skills')!;
	assert.throws(() => curated.prepare({ extra: true }, ctx), /No additional fields allowed/u);
	const curatedOp = await curated.prepare({}, ctx);
	assert.equal(curatedOp.independent, true);
});

void test('外发否决在精选技能请求到达 HTTPS 前生效', async t => {
	const { createCtx, layer } = await workspaceFixture(t);
	const ctx = await createCtx({ skillRun: { canUse: () => true } as unknown as SkillRun });
	ctx.permissions.canSendOutbound = () => false;
	const get = t.mock.method(https, 'get', () => assert.fail('不应发送请求'));
	syncBuiltinESMExports();
	try {
		const result = await layer.executor.execute({ id: 'curated', name: 'list_curated_skills', input: {} }, ctx);
		assert.equal(get.mock.callCount(), 0);
		assert.match(result.content, /Outbound requests/u);
	} finally {
		get.mock.restore();
		syncBuiltinESMExports();
	}
});
