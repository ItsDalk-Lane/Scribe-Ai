// 40 组成对重启回归：先由原进程完成两轮并复制磁盘会话，再由独立 Node 进程重开并发送相同第三轮。
// 单独运行：node scripts/test-bundle.mjs paired-restart
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { anthropicBlockFingerprint as checkPointHash, extractAnthropicCacheBreakpoints } from '../../communication/prefixCache';
import { prefixRouteKey } from '../../communication/prefixStability';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import type { ConversationEntry, NoteRef } from '../../types';
import { fixture } from './agentFixture';
import {
	createPairedHost, messageList, pairedOpenAiCompletionsSse, pairedOpenAiResponsesSse, pairedReadToolSse,
	pairedMessageDigest, pairedSse, pairedStrings, pairedToolNames, readPairedLog, slimPairedBody, type PairedLogicalSummary,
} from './pairedRestartFixture';

const models = ['claude-sonnet-4-6', 'claude-haiku-4-5', 'gpt-responses', 'gpt-completions'] as const;
type PairedModel = typeof models[number];
const baseScenarios = ['plain', 'long', 'file', 'tools', 'tail', 'active', 'permission', 'edit'] as const;
const extraScenarios = ['read3', 'read10', 'read21', 'level'] as const;
type PairedScenario = typeof baseScenarios[number] | typeof extraScenarios[number];

interface PairedCase { id: string; model: PairedModel; scenario: PairedScenario; claude: boolean; count: number }
const expectedPathCounts: Record<PairedModel, number> = {
	'claude-sonnet-4-6': 12,
	'claude-haiku-4-5': 12,
	'gpt-responses': 8,
	'gpt-completions': 8,
};

function assertResultMatrix(items: readonly PairedCaseResult[], label: string): void {
	assert.equal(items.length, 40, `${label}: 应恰好 40 组`);
	const ids = items.map((item) => item.id);
	assert.equal(new Set(ids).size, ids.length, `${label}: 组合 ID 不得重复`);
	assert.equal(new Set(items.map((item) => `${item.model}/${item.scenario}`)).size, 40, `${label}: 模型与场景组合不得重复`);
	const counts = Object.fromEntries(models.map((model) => [model, items.filter((item) => item.model === model).length]));
	assert.deepEqual(counts, expectedPathCounts, `${label}: 每条路径组合数量`);
}

function matrix(): PairedCase[] {
	return models.flatMap((model) => {
		const claude = model.startsWith('claude');
		const scenarios: readonly PairedScenario[] = claude ? [...baseScenarios, ...extraScenarios] : baseScenarios;
		return scenarios.map((scenario) => ({
			id: `ab-${model}-${scenario}`,
			model,
			scenario,
			claude,
			count: scenario.startsWith('read') ? Number(scenario.slice(4)) : 0,
		}));
	});
}

interface PairedFlags {
	oldSource: boolean;
	changedSource: boolean;
	longInput: boolean;
	anotherNote: boolean;
	outputOnlyReminder: boolean;
	syntheticFiles: number[];
	thinking: unknown;
}

function bodyFlags(body: Record<string, unknown>): PairedFlags {
	const content = pairedStrings(body).join('\n');
	return {
		oldSource: content.includes('SOURCE-UNMODIFIED'),
		changedSource: content.includes('SOURCE-CHANGED'),
		longInput: content.includes('关于目录组织和主题索引之间的关系。'.repeat(50)),
		anotherNote: content.includes('Currently open note: "another.md"'),
		outputOnlyReminder: content.includes('Output only a Markdown table'),
		syntheticFiles: [...new Set([...content.matchAll(/SOURCE-UNMODIFIED synthetic(\d+)\.md/gu)].map((match) => Number(match[1])))].sort((a, b) => a - b),
		thinking: body.thinking ?? null,
	};
}

interface PairedCaseResult {
	id: string;
	model: PairedModel;
	scenario: PairedScenario;
	logical: PairedLogicalSummary;
	latestInstructionDigest?: string;
	previousLogical?: PairedLogicalSummary;
	route?: string;
	options?: string;
	verdict: { kind?: string; reason?: string; category?: string; [key: string]: unknown };
	stable?: number;
	reuse?: string;
	eligible?: number;
	change?: string[];
	transport?: string;
	logicalItems: number;
	wireItems: number;
	wireLogical: PairedLogicalSummary;
	logicalForWire: PairedLogicalSummary;
	wireThreadType?: string;
	wireBreakpointCount: number;
	wireMessageMarkers: number;
	wireMessagePositions: number[];
	wireBlockCount: number;
	logicalBlockCount: number;
	actualMessagePositions: number[];
	inheritedSystemToolsMarkers: number;
	effectiveBreakpointCount: number;
	positions?: number[];
	prefixIntact?: boolean;
	gap?: number | null;
	toolNames: string[];
	previousToolNames?: string[];
	flags: PairedFlags;
	previousFlags?: PairedFlags;
}

function parseRequest(init?: RequestInit): Record<string, unknown> {
	const raw = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '{}';
	return JSON.parse(raw) as Record<string, unknown>;
}

function wireThreadType(body: Record<string, unknown>): string | undefined {
	const type = (body.thread as { type?: unknown } | undefined)?.type;
	return typeof type === 'string' ? type : undefined;
}

function blockCountOf(message: unknown): number {
	const content = (message as { content?: unknown } | undefined)?.content;
	return typeof content === 'string' ? 1 : Array.isArray(content) ? content.length : 0;
}

async function runCase(t: test.TestContext, root: string, cold: boolean, spec: PairedCase): Promise<PairedCaseResult> {
	const { id, model, scenario, claude, count } = spec;
	const dir = join(root, cold ? 'reopen' : 'warm');
	const gold = join(root, 'reopen');
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await mkdir(gold, { recursive: true, mode: 0o700 });
	const { app } = await fixture(t);
	const cwd = join(root, `vault-${id}`);
	if (!cold) {
		await mkdir(cwd, { recursive: true });
		const files = ['test.md', 'another.md', ...Array.from({ length: count }, (_, index) => `synthetic${index}.md`)];
		for (const file of files) await writeFile(join(cwd, file), `SOURCE-UNMODIFIED ${file}`);
	}
	(app.vault.adapter as unknown as { getBasePath: () => string }).getBasePath = () => cwd;
	let turn = cold ? 2 : 0;
	(app as unknown as { workspace: unknown }).workspace = {
		getActiveFile: () => scenario === 'active' ? { path: turn < 2 ? 'test.md' : 'another.md' } : null,
	};
	const route = claude ? 'anthropic' : 'fixture-openai';
	const settings = normalizeSettings({ providerId: route, model, providerModels: { [route]: [model] } });
	const wires: Record<string, unknown>[] = [];
	const logicalInputs: Record<string, unknown>[] = [];
	const host = createPairedHost(app, dir, {
		bootId: cold ? 'after' : 'before',
		settings,
		fetch: async (_input, init) => {
			const request = parseRequest(init);
			wires.push(request);
			if (!claude) return model === 'gpt-responses' ? pairedOpenAiResponsesSse('本地模拟答复') : pairedOpenAiCompletionsSse('本地模拟答复');
			const read = Boolean(count && !cold && wires.length === 2);
			const data = (read ? pairedReadToolSse(count) : pairedSse('本地模拟答复'))
				.replaceAll('msg_fixture', `msg_${scenario}_${turn}_${wires.length}`)
				.replaceAll('"model":"claude"', `"model":"${model}"`);
			return new Response(data, { status: 200, headers: { 'content-type': 'text/event-stream' } });
		},
		onLogicalBody: (body) => logicalInputs.push(body as Record<string, unknown>),
	});
	let finalInstruction = '';
	try {
		if (cold) assert.ok(await host.sessions.openConversation(id), `${id}: cold open failed`);
		for (; turn <= 2; turn++) {
			if (turn === 2 && !cold) {
				await cp(join(dir, id), join(gold, id), { recursive: true, errorOnExist: true, force: false });
				if (scenario === 'edit') await writeFile(join(cwd, 'test.md'), 'SOURCE-CHANGED');
			}
			const instructions = ['整理资料并说明思路', '继续说明理由', '补充一个例子'];
			if (scenario === 'long') instructions[0] += '关于目录组织和主题索引之间的关系。'.repeat(400);
			if (['tools', 'permission', 'level'].includes(scenario)) instructions[0] = '请用 run_code 进行数据分析，计算平均值';
			if (scenario === 'tail') instructions[1] = '只输出表格，不要额外说明';
			if (turn === 2) finalInstruction = instructions[2]!;
			const refs: NoteRef[] = ['file', 'edit'].includes(scenario) && turn === 0 ? [{ kind: 'file', path: 'test.md' }] : [];
			const options: Parameters<typeof host.sessions.submit>[3] = {
				executionMode: scenario === 'permission' && turn === 2 ? 'ask' : 'full-access',
				...(scenario === 'level' && { model: { providerId: route, model, reasoning: turn === 2 ? 'high' : null } }),
			};
			const run = await host.sessions.submit({ conversationId: id, instruction: instructions[turn]!, refs }, {}, undefined, options).result;
			assert.equal(run.status, 'done', `${id} turn ${turn}: ${run.error}`);
		}
		const logs = await readPairedLog(dir, id);
		const diags = logs.filter((entry): entry is Extract<ConversationEntry, { type: 'prefix-diagnostic' }> => entry.type === 'prefix-diagnostic').map((entry) => entry.diagnostic);
		const latest = diags.at(-1);
		const prior = diags.at(-2);
		assert.ok(latest && prior, `${id}: missing prefix diagnostics`);
		assert.equal(latest.outcome, 'confirmed', id);
		assert.equal(latest.restarted, cold, `${id}: restarted`);
		assert.equal(wires.length, cold ? 1 : count ? 4 : 3, `${id}: fetch count`);
		assert.equal(logicalInputs.length, wires.length, `${id}: captured logical request count`);
		const body = logicalInputs.at(-1);
		const wire = wires.at(-1);
		assert.ok(body && wire, `${id}: missing final body`);
		const logical = slimPairedBody(body);
		const instructionIndex = messageList(body).findLastIndex((message) => pairedStrings(message).some((value) => value.includes(finalInstruction)));
		const latestInstructionDigest = instructionIndex >= 0
			? pairedMessageDigest(messageList(body)[instructionIndex]) : undefined;
		const previousBody = cold ? undefined : logicalInputs.at(-2);
		if (!cold) assert.ok(previousBody, `${id}: missing previous logical body`);
		const from = prior.breakpoints?.current?.filter((item) => item.segment === 'messages').at(-1);
		const previous = from?.position;
		const positions = latest.breakpoints?.current?.filter((item) => item.segment === 'messages').map((item) => item.position);
		const wireMarkers = extractAnthropicCacheBreakpoints(wire);
		const wireMessagePositions = wireMarkers.filter((item) => item.segment === 'messages').map((item) => item.position);
		const wireBlockCount = messageList(wire).reduce<number>((total, message) => total + blockCountOf(message), 0);
		const logicalBlockCount = messageList(body).reduce<number>((total, message) => total + blockCountOf(message), 0);
		const wireThread = wireThreadType(wire);
		const wireNonMessageMarkers = wireMarkers.filter((item) => item.segment !== 'messages').length;
		let inheritedSystemToolsMarkers = 0;
		if (wireThread === 'continue') {
			let threadBase = wire;
			for (let index = wires.length - 2; index >= 0; index--) {
				const candidate = wires[index]!;
				if (wireThreadType(candidate) !== 'continue') { threadBase = candidate; break; }
			}
			inheritedSystemToolsMarkers = extractAnthropicCacheBreakpoints(threadBase).filter((item) => item.segment !== 'messages').length;
		}
		const effectiveBreakpointCount = wireMarkers.length
			+ (wireThread === 'continue' ? Math.max(0, inheritedSystemToolsMarkers - wireNonMessageMarkers) : 0);
		const prefixBlocks = wireThread === 'continue' ? logicalBlockCount - wireBlockCount : 0;
		const actualMessagePositions = wireMessagePositions.map((position) => position + prefixBlocks);
		const gap = previous === undefined ? null
			: actualMessagePositions.filter((position) => position >= previous).map((position) => position - previous).sort((a, b) => a - b)[0] ?? null;
		const previousBodyRecord = previousBody ?? body;
		return {
			id,
			model,
			scenario,
			logical,
			...(latestInstructionDigest && { latestInstructionDigest }),
			...(previousBody && { previousLogical: slimPairedBody(previousBody) }),
			route: latest.baseline?.route,
			options: latest.baseline?.optionsHash,
			verdict: latest.verdict,
			stable: latest.estimatedStableTokens,
			reuse: latest.messageReuse,
			eligible: latest.reusableStableTokens,
			change: latest.options?.changed,
			transport: latest.transport,
			logicalItems: messageList(body).length,
			wireItems: messageList(wire).length,
			wireLogical: slimPairedBody(wire),
			logicalForWire: slimPairedBody(body, ['betas']),
			wireThreadType: wireThread,
			wireBreakpointCount: wireMarkers.length,
			wireMessageMarkers: wireMessagePositions.length,
			wireMessagePositions,
			wireBlockCount,
			logicalBlockCount,
			actualMessagePositions,
			inheritedSystemToolsMarkers,
			effectiveBreakpointCount,
			positions,
			prefixIntact: from && previous !== undefined ? from.fingerprint === checkPointHash(body, previous) : undefined,
			gap: gap ?? null,
			toolNames: pairedToolNames(body),
			previousToolNames: pairedToolNames(previousBodyRecord),
			flags: bodyFlags(body),
			previousFlags: bodyFlags(previousBodyRecord),
		};
	} finally {
		host.sessions.dispose();
		host.models.dispose?.();
	}
}

async function runPhase(t: test.TestContext, root: string, cold: boolean): Promise<PairedCaseResult[]> {
	const results: PairedCaseResult[] = [];
	for (const spec of matrix()) results.push(await runCase(t, root, cold, spec));
	return results;
}

function firstDifference(left: readonly string[], right: readonly string[]): number {
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index++) if (left[index] !== right[index]) return index;
	return left.length === right.length ? -1 : length;
}

function isPrefix(prefix: readonly string[], full: readonly string[]): boolean {
	return prefix.length <= full.length && prefix.every((value, index) => value === full[index]);
}

function compareCase(spec: PairedCase, warm: PairedCaseResult, cold: PairedCaseResult): void {
	const id = spec.id;
	const diff = (['system', 'tools', 'history', 'settings', 'key'] as const).filter((key) => !isDeepStrictEqual(warm.logical[key], cold.logical[key]));
	const historyDiff = firstDifference(warm.logical.history, cold.logical.history);
	assert.deepEqual(diff, [], `${id}: 逻辑请求差异 ${diff.join(', ')}${diff.includes('history') ? `（首条不同消息位置 ${historyDiff}）` : ''}`);
	assert.ok(cold.route && cold.route === warm.route, `${id}: 路由不一致`);
	const expectedRoute = prefixRouteKey({
		providerId: spec.claude ? 'anthropic' : 'fixture-openai',
		model: spec.model,
		api: spec.claude ? 'anthropic-messages' : spec.model === 'gpt-responses' ? 'openai-responses' : 'openai-completions',
		baseUrl: spec.claude ? 'https://api.anthropic.com' : 'https://openai.fixture.invalid/v1',
	});
	assert.equal(cold.route, expectedRoute, `${id}: 路由应匹配真实模型协议与地址`);
	assert.equal(cold.options, warm.options, `${id}: 模型选项基准不一致`);
	const evidence = (['verdict', 'stable', 'reuse', 'eligible', 'change'] as const).filter((key) => !isDeepStrictEqual(warm[key], cold[key]));
	assert.deepEqual(evidence, [], `${id}: 前缀诊断证据差异 ${evidence.join(', ')}`);
	const expectWarmContinue = spec.claude && !['tail', 'read3', 'read10', 'permission', 'edit', 'level'].includes(spec.scenario);
	assert.equal(warm.transport === 'thread-continue', expectWarmContinue, `${id}: 原进程续接线程形式`);
	assert.equal(cold.transport, spec.claude ? 'thread-create' : 'full', `${id}: 重开进程发送形式`);
	if (spec.claude) {
		assert.equal(warm.wireThreadType, expectWarmContinue ? 'continue' : 'create', `${id}: 原进程实际线程字段`);
		assert.equal(cold.wireThreadType, 'create', `${id}: 重开进程实际线程字段`);
		if (expectWarmContinue) {
			assert.equal(warm.wireItems, warm.wireLogical.history.length, `${id}: 续接消息条数与历史记录一致`);
			assert.ok(warm.wireItems > 0 && warm.wireItems < warm.logicalItems, `${id}: 线程续接实际只发送合理的增量消息`);
			const offset = warm.logical.history.length - warm.wireLogical.history.length;
			assert.ok(offset >= 0, `${id}: 续接消息不能多于完整逻辑历史`);
			assert.deepEqual(warm.wireLogical.history, warm.logical.history.slice(offset),
				`${id}: 线程续接实际发送必须恰为完整逻辑历史的有序连续后缀`);
			assert.equal(warm.wireLogical.history.at(-1), warm.logical.history.at(-1), `${id}: 线程续接不得漏掉最新逻辑消息`);
			assert.ok(warm.latestInstructionDigest && warm.wireLogical.history.includes(warm.latestInstructionDigest),
				`${id}: 线程续接不得漏掉第三轮新用户消息`);
			assert.ok(warm.inheritedSystemToolsMarkers > 0, `${id}: 续接需继承创建时 system/tools 断点额度`);
		} else {
			assert.deepEqual(warm.wireLogical, warm.logicalForWire, `${id}: 原进程实际发送体与逻辑请求一致`);
		}
		assert.deepEqual(cold.wireLogical, cold.logicalForWire, `${id}: 重开进程实际发送体与逻辑请求一致`);
		for (const [name, result] of [['warm', warm], ['cold', cold]] as const) {
			assert.ok(result.wireBreakpointCount > 0 && result.wireBreakpointCount <= 4, `${id} ${name}: 实际发送断点数 ${result.wireBreakpointCount}`);
			assert.ok(result.effectiveBreakpointCount > 0 && result.effectiveBreakpointCount <= 4,
				`${id} ${name}: 包含创建时 system/tools 断点后的总额度 ${result.effectiveBreakpointCount}`);
			assert.ok(result.wireMessageMarkers + result.inheritedSystemToolsMarkers <= 4,
				`${id} ${name}: 消息断点与继承的 system/tools 断点合计不得超过 4 个`);
			assert.ok(result.wireMessageMarkers > 0, `${id} ${name}: 实际发送包含消息断点`);
			assert.equal(result.positions?.length, result.wireMessageMarkers, `${id} ${name}: 诊断与真实发送消息断点数量一致`);
			assert.equal(result.actualMessagePositions.length, result.wireMessagePositions.length, `${id} ${name}: 实际标记映射数量一致`);
			const diagnosticPositions = [...(result.positions ?? [])].sort((a, b) => a - b);
			const mappedPositions = [...result.actualMessagePositions].sort((a, b) => a - b);
			assert.deepEqual(diagnosticPositions, mappedPositions,
				`${id} ${name}: 诊断消息断点位置必须等于真实发送标记按逻辑块总数与增量块数独立映射的位置`);
			assert.ok(result.actualMessagePositions.every((position) => position >= 1 && position <= result.logicalBlockCount),
				`${id} ${name}: 独立映射后的断点落在完整逻辑块范围内`);
			assert.ok(result.wireMessagePositions.every((position) => position >= 1 && position <= result.wireBlockCount),
				`${id} ${name}: 真实发送断点落在实际发送消息块内`);
			if (result.wireThreadType === 'continue') {
				assert.ok(result.wireBlockCount <= result.logicalBlockCount, `${id} ${name}: 增量块数不超过完整逻辑块总数`);
			} else {
				assert.deepEqual(result.wireMessagePositions, result.positions, `${id} ${name}: 真实发送断点位置与诊断一致`);
			}
		}
	} else {
		assert.equal(warm.wireThreadType, undefined, `${id}: OpenAI 不使用线程续接`);
		assert.equal(cold.wireThreadType, undefined, `${id}: OpenAI 重开不使用线程续接`);
		assert.deepEqual(warm.wireLogical, warm.logicalForWire, `${id}: 原进程全量实际发送体与逻辑请求一致`);
		assert.deepEqual(cold.wireLogical, cold.logicalForWire, `${id}: 重开进程全量实际发送体与逻辑请求一致`);
	}
	const control = ['permission', 'edit', 'level'].includes(spec.scenario);
	const stable = ['plain', 'long', 'file', 'tools', 'active'].includes(spec.scenario);
	if (stable) assert.equal(cold.verdict.kind, 'append', `${id}: 稳定组应纯追加`);
	if (spec.scenario === 'permission') assert.equal(cold.verdict.reason, 'tools', `${id}: 权限切换`);
	if (spec.scenario === 'edit') assert.equal(cold.verdict.category, 'attachments', `${id}: 附件改版`);
	if (spec.scenario === 'level') {
		assert.ok(cold.change?.includes('thinkingBudget'), `${id}: 思考档位变化`);
		assert.equal(cold.reuse, 'uncertain', `${id}: 思考档位复用不确定`);
	}
	if ([...['tail', 'read3', 'read10', 'read21']].includes(spec.scenario)) {
		assert.equal(cold.verdict.category, 'transient-tail', `${id}: 临时尾部撤下`);
	}
	if (spec.claude && !control) {
		for (const [name, result] of [['warm', warm], ['cold', cold]] as const) {
			assert.ok(result.prefixIntact, `${id} ${name}: 旧消息断点前指纹保持`);
			assert.ok(result.gap !== null && result.gap !== undefined && result.gap >= 0 && result.gap <= 19, `${id} ${name}: 新断点可查旧位实际距离 ${result.gap}`);
		}
	}
	// 实际行为断言，避免两条路径一起退化仍通过。
	const warmPrev = warm.previousLogical;
	const warmFlags = warm.flags;
	const prevFlags = warm.previousFlags;
	assert.ok(warmPrev && prevFlags, `${id}: 缺少上一轮逻辑请求`);
	if (stable) {
		assert.ok(isPrefix(warmPrev.history, warm.logical.history), `${id}: 稳定组当前历史应包含上一轮完整历史作为前缀`);
		assert.ok(warm.logical.history.length > warmPrev.history.length, `${id}: 稳定组应追加新消息`);
	}
	if (spec.scenario === 'file') {
		assert.equal(warmFlags.oldSource, true, `${id}: 原进程旧附件保留`);
		assert.equal(prevFlags.oldSource, true, `${id}: 上一轮旧附件存在`);
		assert.equal(cold.flags.oldSource, true, `${id}: 重开进程旧附件保留`);
	}
	if (spec.scenario === 'edit') {
		assert.equal(prevFlags.oldSource, true, `${id}: 改版前旧附件存在`);
		assert.equal(prevFlags.changedSource, false, `${id}: 改版前不含新正文`);
		assert.equal(warmFlags.oldSource, false, `${id}: 原进程旧附件改版后撤下`);
		assert.equal(cold.flags.oldSource, false, `${id}: 重开进程旧附件改版后撤下`);
		assert.equal(warmFlags.changedSource, false, `${id}: 原进程不得把新正文顶替到旧历史`);
		assert.equal(cold.flags.changedSource, false, `${id}: 重开进程不得把新正文顶替到旧历史`);
	}
	if (spec.scenario === 'tools') {
		assert.ok(warm.toolNames.includes('run_code'), `${id}: 工具场景应实际声明 run_code`);
		assert.ok(warm.previousToolNames?.includes('run_code'), `${id}: 上一轮已声明 run_code`);
		assert.ok(cold.toolNames.includes('run_code'), `${id}: 重开进程仍声明 run_code`);
		assert.ok(warm.toolNames.includes('Read') && warm.toolNames.includes('Glob'), `${id}: 基础工具实际声明`);
	}
	if (spec.scenario === 'permission') {
		assert.ok(warmPrevToolInclude(warm, 'run_code'), `${id}: 权限切换前声明 run_code`);
		assert.equal(warm.toolNames.includes('run_code'), false, `${id}: 原进程权限切换后撤下 run_code`);
		assert.equal(cold.toolNames.includes('run_code'), false, `${id}: 重开进程权限模式同样撤下 run_code`);
	}
	if (spec.scenario === 'level') {
		const thinkingType = (value: unknown) => value && typeof value === 'object' ? (value as { type?: unknown }).type : undefined;
		const enabledThinking = new Set(['enabled', 'adaptive']);
		assert.equal(thinkingType(prevFlags.thinking), 'disabled', `${id}: 切换前思考关闭`);
		assert.ok(enabledThinking.has(String(thinkingType(warmFlags.thinking))), `${id}: 原进程思考档位必须明确启用`);
		assert.ok(enabledThinking.has(String(thinkingType(cold.flags.thinking))), `${id}: 重开进程思考档位必须明确启用`);
		assert.notDeepEqual(warmFlags.thinking, prevFlags.thinking, `${id}: 思考档位改变实际请求选项`);
		assert.equal(warm.logical.tools, warmPrev.tools, `${id}: 思考档位变化不得改变工具定义与顺序`);
		assert.deepEqual(warm.toolNames, warm.previousToolNames ?? [], `${id}: 思考档位变化不得改变工具顺序`);
	}
	if (spec.scenario === 'long') {
		assert.equal(prevFlags.longInput, true, `${id}: 上一轮长输入实际发送`);
		assert.equal(warmFlags.longInput, true, `${id}: 原进程长输入实际发送`);
		assert.equal(cold.flags.longInput, true, `${id}: 重开长输入实际发送`);
	}
	if (spec.scenario === 'active') {
		assert.equal(prevFlags.anotherNote, false, `${id}: 切换前仍打开 test.md`);
		assert.equal(warmFlags.anotherNote, true, `${id}: 切换后打开 another.md 的提示实际发送`);
		assert.equal(cold.flags.anotherNote, true, `${id}: 重开请求也包含切换后的活动笔记`);
	}
	if (spec.scenario === 'tail') {
		assert.equal(prevFlags.outputOnlyReminder, true, `${id}: 上一轮有临时输出要求`);
		assert.equal(warmFlags.outputOnlyReminder, false, `${id}: 本轮撤下临时输出要求`);
		assert.equal(cold.flags.outputOnlyReminder, false, `${id}: 重开请求同样不带临时输出要求`);
	}
	if (spec.scenario.startsWith('read')) {
		const expected = Array.from({ length: spec.count }, (_, index) => index);
		assert.deepEqual(prevFlags.syntheticFiles, expected, `${id}: 上一轮逻辑请求已实际包含全部并行读取结果`);
		assert.deepEqual(warmFlags.syntheticFiles, expected, `${id}: 原进程并行读取实际结果完整`);
		assert.deepEqual(cold.flags.syntheticFiles, expected, `${id}: 重开历史包含并行读取结果`);
	}
	if (spec.scenario === 'tail' || spec.scenario.startsWith('read')) {
		const difference = firstDifference(warmPrev.history, warm.logical.history);
		assert.equal(difference, warmPrev.history.length - 1, `${id}: 首个差异应位于撤下的临时尾部位置`);
		const removedTail = warmPrev.history.at(-1);
		assert.ok(removedTail && !warm.logical.history.includes(removedTail), `${id}: 撤下的临时尾部不再出现在当前请求`);
	}
}

function warmPrevToolInclude(result: PairedCaseResult, name: string): boolean {
	return result.previousToolNames?.includes(name) ?? false;
}


interface PairedWorkerMode { cold: boolean; root: string; output: string }

function activeWorkerMode(): PairedWorkerMode | undefined {
	const phase = process.env.SCRIBE_PAIRED_PHASE;
	const root = process.env.SCRIBE_PAIRED_ROOT;
	const output = process.env.SCRIBE_PAIRED_OUT;
	const token = process.env.SCRIBE_PAIRED_TOKEN;
	if ((phase !== 'warm' && phase !== 'cold') || !root || !output || !token) return undefined;
	try {
		if (readFileSync(join(root, 'worker-token'), 'utf8') !== token) return undefined;
	} catch {
		return undefined;
	}
	return { cold: phase === 'cold', root, output };
}

const worker = activeWorkerMode();

const FIXED_CALENDAR_NOW = Date.UTC(2026, 5, 15, 12, 0, 0);

if (worker) {
	void test('SCRIBE_PAIRED_WORKER', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: FIXED_CALENDAR_NOW });
		const results = await runPhase(t, worker.root, worker.cold);
		await writeFile(worker.output, JSON.stringify(results));
	});
} else {
	void test('成对重启前缀缓存回归：40 组逻辑请求、断点、发送形式与语义控制', async (t) => {
		const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'scribe-paired-regression-'));
		t.after(() => rm(sandbox, { recursive: true, force: true, maxRetries: 3 }));
		const token = randomUUID();
		await writeFile(join(sandbox, 'worker-token'), token);
		const readPhase = async (target: 'warm' | 'cold') => {
			const output = join(sandbox, `${target}.json`);
			const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', SCRIBE_PAIRED_PHASE: target,
				SCRIBE_PAIRED_ROOT: sandbox, SCRIBE_PAIRED_OUT: output, SCRIBE_PAIRED_TOKEN: token };
			for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
			const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-name-pattern=^SCRIBE_PAIRED_WORKER$', __filename], {
				encoding: 'utf8', timeout: 180_000, maxBuffer: 4_000_000, env,
			});
			assert.equal(result.error, undefined, `${target} worker error: ${String(result.error)}`);
			assert.equal(result.signal, null, `${target} worker signal: ${String(result.signal)}`);
			assert.equal(result.status, 0, `${target} worker failed:\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`);
			try {
				return JSON.parse(await readFile(output, 'utf8')) as PairedCaseResult[];
			} catch (error) {
				throw new Error(`${target} worker produced no result: ${String(error)}\nSTDOUT:${result.stdout}\nSTDERR:${result.stderr}`);
			}
		};
		const warm = await readPhase('warm');
		const cold = await readPhase('cold');
		const expected = matrix();
		assert.equal(expected.length, 40, '矩阵应包含恰好 40 组');
		assert.equal(new Set(expected.map((item) => item.id)).size, 40, '矩阵组合 ID 不得重复');
		const expectedCounts = Object.fromEntries(models.map((model) => [model, expected.filter((item) => item.model === model).length]));
		assert.deepEqual(expectedCounts, expectedPathCounts, '矩阵每条路径组合数量');
		assertResultMatrix(warm, '原进程');
		assertResultMatrix(cold, '重开进程');
		assert.deepEqual(warm.map((item) => item.id), expected.map((item) => item.id), '原进程组合无遗漏无重复');
		assert.deepEqual(cold.map((item) => item.id), expected.map((item) => item.id), '重开进程组合无遗漏无重复');
		const warmById = new Map(warm.map((item) => [item.id, item]));
		const coldById = new Map(cold.map((item) => [item.id, item]));
		let subtests = 0;
		for (const spec of expected) {
			subtests++;
			await t.test(`${spec.model} / ${spec.scenario}`, () => {
				const first = warmById.get(spec.id);
				const second = coldById.get(spec.id);
				assert.ok(first && second, `${spec.id}: missing result`);
				compareCase(spec, first, second);
			});
		}
		assert.equal(subtests, 40, '应显式覆盖 40 个组合子测试');
	});
}
