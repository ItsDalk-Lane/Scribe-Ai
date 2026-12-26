import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages';
import type { App } from 'obsidian';
import { createModelService } from '../../communication/providers';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createMemoryV2Service } from '../../orchestration/memoryV2/service';
import { createSessionController } from '../../orchestration/sessionController';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { testSecretStorage } from '../../orchestration/tests/testSecretStorage';
import { createToolRegistry } from '../../tools';
import { readTools } from '../../tools/readTools';
import { createToolExecutor } from '../../tools/executor';
import type { CredentialStore, RuntimeLayer, Transport } from '../../types';
import { createAgentLoop } from '../agentLoop';
import { bindAgent } from '../createAgent';
import { createModelCoordinator } from '../modelCoordinator';
import { createRunState } from '../runState';
import { createToolCoordinator } from '../toolCoordinator';
import { pairedSse, pairedStrings } from './pairedRestartFixture';

const credentials: CredentialStore = {
	read: async () => ({ type: 'api_key', key: 'fixture-key' }),
	readSecret: async () => ({ type: 'api_key', key: 'fixture-key' }),
	list: async () => [],
	modify: async () => undefined,
	delete: async () => {},
};

function restartProvider(): Provider {
	const model: Model<Api> = {
		id: 'claude-restart', name: 'Claude Restart Fixture', provider: 'fixture-restart-anthropic',
		api: 'anthropic-messages', baseUrl: 'https://restart.fixture.invalid',
		reasoning: false, input: ['text', 'image'],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000, maxTokens: 8192,
	};
	return createProvider({
		id: 'fixture-restart-anthropic', name: 'Fixture Restart Anthropic', baseUrl: 'https://restart.fixture.invalid',
		auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'sk-ant-restart-fixture-key' } }) } },
		models: [model],
		api: { 'anthropic-messages': anthropicMessages },
	});
}

function workerApp(cwd: string): App {
	return {
		secretStorage: testSecretStorage(),
		vault: {
			adapter: { getBasePath: () => cwd, async process() {} },
			configDir: 'fixture-vault-config',
			getFileByPath: () => null,
			create: async () => undefined,
		},
		workspace: { getActiveFile: () => null },
	} as unknown as App;
}

function canonicalBody(body: Record<string, unknown>): string {
	const strip = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(strip);
		if (value && typeof value === 'object') {
			return Object.fromEntries(Object.entries(value as Record<string, unknown>)
				.filter(([key]) => key !== 'cache_control')
				.map(([key, item]) => [key, strip(item)]));
		}
		return value;
	};
	return JSON.stringify(strip(body));
}

interface WorkerResult {
	conversationId: string;
	turns: { canonical: string; messageCount: number }[];
}

async function runWorker(phase: 'warm' | 'cold', root: string): Promise<WorkerResult> {
	const cwd = join(root, 'vault');
	const transcripts = join(root, phase === 'warm' ? 'transcripts-warm' : 'transcripts-cold');
	await mkdir(cwd, { recursive: true });
	await mkdir(transcripts, { recursive: true });
	const app = workerApp(cwd);
	const store = createConversationStore(transcripts, undefined, undefined, undefined, true);
	const memory = createMemoryV2Service({ vaultRoot: cwd, ownerContext: '', deviceBinding: '', conversations: store });
	const settings = normalizeSettings({
		providerId: 'fixture-restart-anthropic', model: 'claude-restart',
		providerModels: { 'fixture-restart-anthropic': ['claude-restart'] },
	});
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: false };
	const wire: Record<string, unknown>[] = [];
	const transport: Transport = {
		fetch: async (_input, init) => {
			const raw = typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : '{}';
			wire.push(JSON.parse(raw) as Record<string, unknown>);
			return new Response(pairedSse('重启模拟答复'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
		},
		configure() {}, logs: () => [],
	};
	const models = createModelService(credentials, transport, {
		additionalProviders: [restartProvider()], promptCache: () => settings.promptCache, runtimeInstanceId: 's3-restart-' + phase,
	});
	const registry = createToolRegistry([readTools]);
	const coordinator = createModelCoordinator(models, createContextBuilder(registry, app));
	const tools = createToolCoordinator(app, createToolExecutor(registry));
	const runtime: RuntimeLayer = {
		newState: createRunState, tools, models: coordinator,
		createAgent: bindAgent(createAgentLoop(coordinator, tools)),
	};
	const sessions = createSessionController(app, settings, runtime, store, undefined, models, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, memory);
	let conversationId: string;
	if (phase === 'warm') {
		await memory.updateLibrarySettings({ actor: '' }, { masterEnabled: true });
		const ctx = {
			actor: '', entry: 'agent' as const, workspace: { mode: 'vault' as const, path: cwd },
			conversationId: 'setup', taskId: 'setup', targetVersion: 'setup',
			recipient: { providerId: 'fixture-restart-anthropic', model: 'claude-restart', protocol: 'anthropic-messages', baseUrl: 'https://restart.fixture.invalid', fingerprint: 'fp' },
		};
		await memory.createRecord(ctx, { summary: '重启常驻 S3-RESTART-PIN：周报先列风险。', conditions: '周报', scopeType: 'workspace', pinned: true, confirmations: { pin: true }, kind: 'cognition' });
		await memory.createRecord(ctx, { summary: '重启召回 S3-RESTART-RECALL：外发周报只列风险。', conditions: '外发周报', subject: '外发周报', scopeType: 'workspace' });
		conversationId = await sessions.createConversation();
		await writeFile(join(root, 'conversation-id'), conversationId, 'utf8');
		const first = await sessions.submit({ conversationId, instruction: '写外发周报，注意风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
		assert.equal(first.status, 'done', first.error);
		const second = await sessions.submit({ conversationId, instruction: '继续写外发周报，注意风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
		assert.equal(second.status, 'done', second.error);
		// 以同一份两轮快照做对照。第三次发送会改变热度，不能把热进程的第三次使用算入冷进程。
		await cp(join(cwd,'.scribe-ai','memory-v2'),join(root,'before-third'),{recursive:true});
		await mkdir(join(root, 'transcripts-cold'), { recursive: true });
		await cp(join(transcripts, conversationId), join(root, 'transcripts-cold', conversationId), { recursive: true });
	} else {
		conversationId = (await readFile(join(root, 'conversation-id'), 'utf8')).trim();
	}
	const before = phase === 'cold' ? wire.length : 0;
	const third = await sessions.submit({ conversationId, instruction: '第三轮继续写外发周报，注意风险', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(third.status, 'done', third.error);
	const produced = wire.slice(before);
	sessions.dispose();
	await memory.dispose();
	if(phase==='warm') await cp(join(root,'before-third'),join(cwd,'.scribe-ai','memory-v2'),{recursive:true,force:true});
	return {
		conversationId,
		turns: produced.map(body => ({ canonical: canonicalBody(body), messageCount: Array.isArray(body.messages) ? body.messages.length : 0 })),
	};
}

interface WorkerMode { phase: 'warm' | 'cold'; root: string; output: string }

function workerMode(): WorkerMode | undefined {
	const phase = process.env.SCRIBE_S3_PHASE;
	const root = process.env.SCRIBE_S3_ROOT;
	const output = process.env.SCRIBE_S3_OUT;
	const token = process.env.SCRIBE_S3_TOKEN;
	if ((phase !== 'warm' && phase !== 'cold') || !root || !output || !token) return undefined;
	try { if (readFileSync(join(root, 'worker-token'), 'utf8') !== token) return undefined; } catch { return undefined; }
	return { phase, root, output };
}

const activeWorker = workerMode();

if (activeWorker) {
	void test('S3_RESTART_WORKER', async (t) => {
		const result = await runWorker(activeWorker.phase, activeWorker.root);
		await writeFile(activeWorker.output, JSON.stringify(result));
		t.diagnostic('s3 restart worker complete');
	});
} else {
	void test('S3-RESTART 1：同进程与独立进程重启对照，双块与历史前缀保持一致', async (t) => {
		const sandbox = await mkdtemp(join(await realpath(tmpdir()), 'scribe-s3-restart-'));
		t.after(() => rm(sandbox, { recursive: true, force: true, maxRetries: 3 }));
		const token = randomUUID();
		await writeFile(join(sandbox, 'worker-token'), token);
		const readPhase = async (phase: 'warm' | 'cold'): Promise<WorkerResult> => {
			const output = join(sandbox, `${phase}.json`);
			const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', SCRIBE_S3_PHASE: phase, SCRIBE_S3_ROOT: sandbox, SCRIBE_S3_OUT: output, SCRIBE_S3_TOKEN: token };
			for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
			const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-name-pattern=^S3_RESTART_WORKER$', __filename], {
				encoding: 'utf8', timeout: 120_000, maxBuffer: 4_000_000, env,
			});
			assert.equal(result.error, undefined, `${phase} worker error: ${String(result.error)}`);
			assert.equal(result.signal, null, `${phase} worker signal: ${String(result.signal)}`);
			assert.equal(result.status, 0, `${phase} worker failed:\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`);
			return JSON.parse(await readFile(output, 'utf8')) as WorkerResult;
		};
		const warm = await readPhase('warm');
		const cold = await readPhase('cold');
		assert.equal(warm.turns.length, 3, '原进程三轮真实发送');
		assert.equal(cold.turns.length, 1, '重开进程发送第三轮');
		const warmThird = warm.turns[2]!;
		const coldThird = cold.turns[0]!;
		assert.equal(coldThird.canonical, warmThird.canonical, '同进程与重启进程第三轮实际请求逐字节一致');
		const body = JSON.parse(warmThird.canonical) as Record<string, unknown>;
		const messages = body.messages as { role?: string; content?: unknown }[];
		const textOf = (item: unknown) => pairedStrings(item).join('\n');
		const residentAt = messages.findIndex(item => textOf(item).includes('<resident_memory>'));
		const taskAt = messages.findIndex(item => item.role === 'user' && textOf(item).includes('第三轮继续写外发周报'));
		const recallAt = messages.findIndex(item => textOf(item).includes('<recalled_memory>'));
		assert.ok(residentAt >= 0 && taskAt > residentAt, '重启对照请求中常驻在任务之前');
		assert.equal(recallAt, messages.length - 1, '重启对照请求中动态块位于最后');
		const all = textOf(messages);
		assert.equal((all.match(/<resident_memory>/gu) ?? []).length, 1);
		assert.equal((all.match(/<recalled_memory>/gu) ?? []).length, 1);
		assert.ok(all.includes('S3-RESTART-PIN'));
		assert.ok(all.includes('S3-RESTART-RECALL'));
	});
}

void canonicalBody;
