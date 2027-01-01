import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import timers from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import type { AssistantRecord } from '../../modelConversation';
import type { App } from 'obsidian';
import { confirmModelRequest } from '../../communication/modelRequestConfirmation';
import { createModelService } from '../../communication/providers';
import { finishGoalRound, goalRoundInstruction, reportGoalToolName, restoreChatGoal } from '../chatGoal';
import type { ChatGoal } from '../chatGoal';
import { approvedPlanRequest, submittedPlan } from '../chatPlan';
import { conversationMetrics, runUsage } from '../../interaction/chatMetrics';
import { emptyExecution, restoreExecution, updateExecution } from '../../interaction/context';
import { createAgentLoop } from '../../runtime/agentLoop';
import { bindAgent } from '../../runtime/createAgent';
import { createModelCoordinator } from '../../runtime/modelCoordinator';
import { createRunState } from '../../runtime/runState';
import { createToolCoordinator } from '../../runtime/toolCoordinator';
import { fixtureToolIntents } from '../../runtime/tests/agentFixture';
import { createToolRegistry } from '../../tools';
import { askUserQuestion, askUserQuestionName } from '../../tools/askUserQuestion';
import { automationDraftTool } from '../../tools/automationDraftTool';
import type { QuestionResponse, UserQuestion } from '../../tools/askUserQuestion';
import { conversationTools } from '../../tools/conversationTools';
import { deferredTools } from '../../tools/deferredTools';
import { createToolExecutor } from '../../tools/executor';
import { backupTools } from '../../tools/backupTools';
import { chatTaskTools } from '../../tools/chatTaskTools';
import { goalTools } from '../../tools/goalTool';
import { planTools } from '../../tools/planTools';
import { shellModule, shellTools } from '../../tools/external/shellTool';
import { ShellJobs } from '../../tools/external/shellJobs';
import { readTools } from '../../tools/readTools';
import { searchTools } from '../../tools/searchTools';
import { reportToParentTool, subagentTools } from '../../tools/subagentTools';
import { skillTools } from '../../tools/skillTools';
import { writeTools } from '../../tools/writeTools';
import { MissingConversationError, RetryableModelError } from '../../types';
import type { Message, ModelRequest, ModelService, ModelStream, ReportedUsage, RunState, RuntimeLayer, ScribeSettings, Task, TaskRequest, ToolCall } from '../../types';
import { createContextBuilder } from '../context/contextBuilder';
import { promptText } from '../context/promptXml';
import { createSkillRegistry } from '../context/skills';
import { createSessionController } from '../sessionController';
import { normalizeSettings } from '../settings/defaults';
import { queuedModelDestination } from '../settings/modelConnection';
import { chatModelKey } from '../settings/thinking';
import { createConversationStore } from '../storage/conversationStore';
import { initializeLocalState } from '../storage/localState';
import { createTask } from '../taskManager';
import type { LocalState } from '../storage/localState';
import { scribeCacheScope, scribeDataPaths } from '../storage/paths';
import type { AutomationRule } from '../automation/rules';
import type { ToolModule } from '../../types';

const firstModel = { providerId: 'test-provider', model: 'first-model' };
const secondModel = { providerId: 'another-provider', model: 'second-model' };
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function requestText(request?: ModelRequest): string {
	return request?.messages.map(promptText).join('\n') ?? '';
}

function dialogMessages(request?: ModelRequest): Message[] {
	return (request?.messages ?? []).filter((message) => message.role !== 'user' || Boolean(message.content) || !message.promptSections?.length);
}

function activeMode(request: ModelRequest): string {
	return request.messages.flatMap(({ promptSections }) => promptSections ?? []).reverse().find(({ tag, text }) =>
		tag === 'system-reminder' && /^(?:This turn is (?:a read-only|in read-only)|Current permission mode:|Current mode:)/u.test(text))?.text ?? '';
}

function reply(content: string, toolCalls: ToolCall[] = [], billing?: { reportedUsage: ReportedUsage; total?: number }): ModelStream {
	toolCalls = fixtureToolIntents(toolCalls);
	const raw: AssistantRecord = {
		version: 1,
		content: [
			...(content ? [{ type: 'text' as const, text: content }] : []),
			...toolCalls.map((call) => ({
				type: 'toolCall' as const, id: call.id, name: call.name, input: call.input as Record<string, string>,
			})),
		],
		protocol: 'openai-completions',
		provider: firstModel.providerId,
		model: firstModel.model,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: billing ? { ...cost, total: billing.total ?? 9, totalFromProvider: billing.total !== undefined } : cost },
		stopReason: toolCalls.length ? 'tool-calls' : 'end',
		timestamp: Date.now(),
	};
	return {
		async *[Symbol.asyncIterator]() {
			if (content) yield { type: 'text_delta', delta: content, contentIndex: 0 };
		},
		result: () => Promise.resolve({ raw, content, toolCalls, stopReason: toolCalls.length ? 'tool-calls' : 'end',
			...(billing ? { reportedUsage: billing.reportedUsage, usage: raw.usage } : {}) }),
		cancel() {},
	};
}

const shownPartial = '关于临时笔记，第一点是鸢尾花。\n';

void test('lifecycle Agent runs use isolated state and only interactive submissions emit turn-end events', async t => {
	const f = await fixture(t);
	const store = createConversationStore(f.directory);
	const sent: string[] = [];
	const sessions = f.connect(request => {
		sent.push(requestText(request));
		return reply('The work is done.');
	});
	const ended: Array<import('../automation/hookRules').HookTurn> = [];
	const unsubscribe = sessions.onInteractiveTurnEnd!(turn => ended.push(turn));
	t.after(() => { unsubscribe(); sessions.dispose(); });
	const headless = await sessions.runHook!('Prepare the file change report.', {
		mode: 'auto-review', maxIterations: 20, signal: new AbortController().signal,
	});
	assert.equal(headless.status, 'done');
	assert.match(sent[0]!, /Prepare the file change report/u);
	assert.deepEqual(await store.list(), []);
	assert.equal(ended.length, 0);

	const background = await sessions.createConversation(false);
	await sessions.submit({ conversationId: background, refs: [], instruction: 'Prepare the scheduled report.' }).result;
	assert.equal(ended.length, 0);
	const interactive = await sessions.createConversation(false);
	await sessions.submit({ conversationId: interactive, refs: [], instruction: 'How many notes did I update?' }, {}, undefined,
		{ interactiveTitle: 'Report' }).result;
	for (let i = 0; i < 50 && !ended.length; i++) await delay(10);
	assert.equal(ended.length, 1);
	assert.equal(ended[0]?.outcome, 'complete');
	assert.equal(ended[0]?.userMessage, 'How many notes did I update?');
});

void test('lifecycle Agent batches have a single extension, and empty replies are retried once', async t => {
	const f = await fixture(t);
	let calls = 0;
	const sent: string[] = [];
	const working = f.connect(request => {
		sent.push(requestText(request));
		calls++;
		return reply('', [{ id: `read-${calls}`, name: 'Read', input: { file_path: `Note-${calls}.md` } }]);
	});
	t.after(() => working.dispose());
	const result = await working.runHook!('Read the work notes.', { mode: 'auto-review', maxIterations: 1, signal: new AbortController().signal });
	assert.equal(result.status, 'failed');
	assert.match(result.error ?? '', /已执行 2 批/u);
	assert.match(sent[1] ?? '', /1 tool batch\(es\) remain/u);
	assert.equal(calls, 3);

	let empty = 0;
	const blank = f.connect(() => { empty++; return reply(''); });
	t.after(() => blank.dispose());
	await blank.runHook!('Return the status of the notes.', { mode: 'auto-review', maxIterations: 1, signal: new AbortController().signal });
	assert.equal(empty, 2);
});

void test('a vault Agent chat can draft a lifecycle hook with a named skill while background runs cannot', async t => {
	const drafted: AutomationRule[] = [];
	const draftTool = automationDraftTool(async rule => { drafted.push(rule); },
		async () => [{ id: 'skills/obsidian-markdown', name: 'obsidian-markdown' }]);
	const f = await fixture(t, false, false, draftTool);
	const visibility: boolean[] = [];
	const sessions = f.connect(request => {
		const visible = request.tools?.some(tool => tool.name === 'DraftAutomation') ?? false;
		visibility.push(visible);
		if (!visible || request.messages.some(message => message.role === 'tool')) return reply('Done.');
		return reply('', [{ id: 'hook-draft', name: 'DraftAutomation', input: {
			kind: 'hook', title: '会议笔记', folder: '会议记录', trigger: 'file-modified',
			action: 'agent-task', prompt: '用技能整理 {{filePath}}', skillNames: ['obsidian-markdown'],
		} }]);
	});
	t.after(() => sessions.dispose());
	const backgroundId = await sessions.createConversation(false);
	await sessions.submit({ conversationId: backgroundId, refs: [], instruction: '创建会议笔记的生命周期钩子。' }).result;
	assert.deepEqual(visibility, [false]);
	assert.equal(drafted.length, 0);
	const agentId = await sessions.createConversation(false);
	const result = await sessions.submit({ conversationId: agentId, refs: [], instruction: '创建会议笔记的生命周期钩子，用 obsidian-markdown 整理笔记。' },
		{}, undefined, { interactiveTitle: '会议笔记' }).result;
	assert.equal(result.status, 'done');
	assert.equal(visibility[1], true);
	assert.equal(drafted.length, 1);
	const rule = drafted[0];
	assert(rule?.kind === 'hook');
	assert.equal(rule.hook.trigger, 'file-modified');
	assert.equal(rule.hook.folder, '会议记录');
	assert.deepEqual(rule.hook.skillIds, ['skills/obsidian-markdown']);
});

async function fixture(t: TestContext, withQuestions = false, perConversation = false, automation?: ToolModule) {
	const temporary = await mkdtemp(join(tmpdir(), 'scribe-session-test-'));
	const root = perConversation ? await realpath(temporary) : temporary;
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
	const cwd = join(root, 'vault');
	const directory = perConversation ? scribeDataPaths(cwd).conversations : join(root, 'conversations');
	await mkdir(cwd);
	let activeNote: string | undefined;
	const ruleLookups: string[] = [];
	const ruleReads: string[] = [];
	const secrets = new Map<string, string>();
	const app = { secretStorage: { getSecret: (id: string) => secrets.get(id) ?? null,
		setSecret: (id: string, value: string) => { secrets.set(id, value); }, listSecrets: () => [...secrets.keys()],
			deleteSecret: (id: string) => secrets.delete(id) },
		workspace: { getActiveFile: () => activeNote ? { path: activeNote } : null }, vault: {
		adapter: {
			getBasePath: () => cwd,
			async process(path: string, update: (content: string) => string) {
				const file = join(cwd, path);
				await writeFile(file, update(await readFile(file, 'utf8')));
			},
		},
		configDir: 'fixture-vault-config',
		getFileByPath(path: string) {
			if (path !== 'AGENTS.md' && !path.endsWith('/AGENTS.md')) return null;
			ruleLookups.push(path);
			return statSync(join(cwd, path), { throwIfNoEntry: false })?.isFile() ? { path, name: 'AGENTS.md' } : null;
		},
		read({ path }: { path: string }) {
			ruleReads.push(path);
			return readFile(join(cwd, path), 'utf8');
		},
		create: (path: string, content: string) => writeFile(join(cwd, path), content, { flag: 'wx' }),
	} } as unknown as App;
	return {
		app,
		cwd,
		directory,
		ruleLookups,
		ruleReads,
		secrets,
		setActiveNote: (path: string) => { activeNote = path; },
		connect: (stream: ModelService['stream'], model: Partial<ScribeSettings> = firstModel,
			thinkingOptions?: ModelService['thinkingOptions'], modelService?: Pick<ModelService, 'send' | 'contextLimits' | 'modelCapabilities' | 'modelOrigin'
				| 'modelType' | 'prepareModel' | 'withPreparedModels'> & Partial<Pick<ModelService, 'modelConnection' | 'uploadFile'>>, withSkills = false, withPlanTools = false, withGoalTools = false, withConversationTools = false, shellJobs?: ShellJobs, localState?: LocalState, withSubagents = false) => {
			const settings = normalizeSettings(model);
			const skills = withSkills ? createSkillRegistry(app, settings, async () => {}, {
				draft: async () => false, install: async () => false,
			}) : undefined;
			// 工具列表不随本机是否装有 PowerShell 变化，否则按上下文余量触发的压缩在各平台结果不同。
			// Windows 默认注册 PowerShell，这里的用例写的是 bash 命令，显式指定 Bash。
			const registry = createToolRegistry([readTools, searchTools, writeTools, backupTools, shellModule(shellJobs, 'bash'), chatTaskTools, deferredTools(() => registry.all()),
				...(automation ? [automation] : []),
				...(withSubagents ? [subagentTools] : []), ...(withQuestions ? [askUserQuestion] : []), ...(withConversationTools ? [conversationTools] : []), ...(skills ? [skillTools] : []), ...(withPlanTools ? [planTools] : []), ...(withGoalTools ? [goalTools] : [])]);
			const models = createModelCoordinator({ stream, contextLimits: modelService?.contextLimits }, createContextBuilder(registry));
			const tools = createToolCoordinator(app, createToolExecutor(registry));
			const runtime: RuntimeLayer = {
				newState: createRunState, createAgent: bindAgent(createAgentLoop(models, tools)), models, tools,
			};
			return createSessionController(app, settings, runtime, createConversationStore(directory, undefined, undefined, undefined, perConversation),
				thinkingOptions, modelService, shellJobs, skills, undefined, localState);
		},
	};
}

async function checkVideoAnalysis(t: TestContext, generic: boolean) {
	if (['ffmpeg', 'ffprobe'].some((tool) => spawnSync(tool, ['-version']).status !== 0)) {
		t.skip('FFmpeg and ffprobe are required for this integration test');
		return;
	}
	const { cwd, directory, connect, secrets } = await fixture(t, false, generic);
	const project = generic ? join(cwd, '..', 'video-workspace') : cwd;
	const attachments = join(cwd, 'attachments');
	await mkdir(attachments);
	await writeFile(join(attachments, 'existing.txt'), '现有附件');
	if (generic) await mkdir(project);
	const path = generic ? join(project, 'example.avi') : 'example.avi';
	execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:size=64x64:rate=10', '-t', '1',
		'-c:v', 'mpeg4', join(project, 'example.avi')]);
	const local = generic ? await workspaceProfile(cwd, secrets) : undefined;
	const store = () => createConversationStore(directory, undefined, undefined, undefined, generic);
	const videoModel = secondModel;
	const settings = {
		...firstModel, videoModel,
		providerModels: { [firstModel.providerId]: [firstModel.model], [videoModel.providerId]: [videoModel.model] },
	};
	let confirmed = true;
	let videoCalls = 0;
	const service: Pick<ModelService, 'send' | 'modelOrigin' | 'modelCapabilities'> = {
		modelCapabilities: () => ({ structuredOutput: false, videoAnalysis: 'file' }),
		modelOrigin: () => 'https://video.example',
		async send(request) {
			videoCalls++;
			assert.equal(request.model, videoModel.model);
			assert.equal(request.messages.length, 1);
			assert.equal(request.tools.length, 0);
			if (generic) assert.equal(request.auditInputs?.[0]?.path, path);
			const [file] = await request.video!.load(request.signal!);
			assert.equal(file?.mimeType, 'video/mp4');
			assert.equal(Buffer.from(file?.data ?? '', 'base64').toString('ascii', 4, 8), 'ftyp');
			await request.beforeSend?.('https://video.example/models/video:streamGenerateContent');
			return reply('[00:00] A red screen.', [], { reportedUsage: { prompt: 11, ...(confirmed && { videoInput: 10 }) } }).result();
		},
	};
	const mainRequests: ModelRequest[] = [];
	const answer = (request: ModelRequest) => {
		mainRequests.push(request);
		assert.equal(request.model, firstModel.model);
		assert.equal(request.video, undefined);
		assert.match(requestText(request), /\[00:00\] A red screen/u);
		if (generic) assert.ok(requestText(request).includes(JSON.stringify(project)));
		return reply('主模型完成。');
	};
	const open = () => connect(answer, settings, undefined, service, false, false, false, false, undefined, local);
	async function create(sessions: ReturnType<typeof open>) {
		const id = await sessions.createConversation();
		if (generic) await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(project)).workspace);
		return id;
	}
	const submits = open();
	t.after(() => submits.dispose());
	const id = await create(submits);
	const task = { conversationId: id, instruction: '说明这个视频。', refs: [{ path, kind: 'file' as const }] };
	const active = submits.submit(task, { onEvent(event) {
		if (event.type === 'text-delta') submits.pause(active.taskId);
	} });
	const interrupted = await active.result;
	assert.equal(interrupted.status, 'interrupted', interrupted.error);
	const saved = (await store().load(id)).runs[0];
	assert.match(saved?.videoAnalysis ?? '', /\[00:00\] A red screen/u);
	assert.deepEqual(saved?.videoAnalysisSources, ['file']);
	assert.deepEqual(saved?.state.auxiliaryUsage?.filter(({ kind }) => kind === 'video').length, 1);
	const cache = scribeCacheScope(scribeDataPaths(cwd).conversations, id)!;
	assert.deepEqual(await readdir(cache), []);
	if (generic) {
		assert.equal(saved?.request.workspace?.path, project);
		assert.match(await readFile(join(directory, id, id + '.jsonl'), 'utf8'), /A red screen/u);
	}
	assert.equal(runUsage(interrupted)?.byKind.video?.count, 1);
	submits.dispose();

	const reopened = open();
	t.after(() => reopened.dispose());
	assert.equal((await reopened.resume(id, active.taskId).result).status, 'done');
	assert.equal(videoCalls, 1);

	confirmed = false;
	const notDelivered = await reopened.submit({ ...task, conversationId: await create(reopened) }).result;
	assert.equal(notDelivered.status, 'failed');
	assert.match(notDelivered.error ?? '', /服务商未确认处理视频输入/u);
	assert.equal(videoCalls, 2);
	assert.equal(mainRequests.length, 2);
	await writeFile(join(project, 'example.avi'), 'not a valid video');
	const corrupt = await reopened.submit({ ...task, conversationId: await create(reopened) }).result;
	assert.equal(corrupt.status, 'failed');
	assert.match(corrupt.error ?? '', /无法读取视频格式/u);
	assert.equal(videoCalls, 2);
	assert.equal(mainRequests.length, 2);
	assert.deepEqual(await readdir(attachments), ['existing.txt']);
	assert.equal(await readFile(join(attachments, 'existing.txt'), 'utf8'), '现有附件');
	if (generic) assert.deepEqual(await readdir(project), ['example.avi']);
}

void test('video service converts an attachment, requires a media receipt, and restores the saved result', t => checkVideoAnalysis(t, false));
void test('workspace AC-18: local video really transcodes and saves its report only in the vault plugin data', t => checkVideoAnalysis(t, true));

void test('a link-only video model handles HTTPS embeds while local attachments follow their own setting', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const remoteModel = { providerId: 'zhipu-fixture', model: 'glm-5.3-flash' };
	const link = 'https://media.example.invalid/clip.mov';
	const path = 'local.mp4';
	await writeFile(join(cwd, path), 'native local fixture');
	let requests = 0;
	const sessions = connect((request) => {
		assert.equal(request.model, firstModel.model);
		assert.equal(request.video?.hasFiles, true);
		assert.match(requestText(request), /\[00:01\] Link scene/u);
		return reply('处理完成。');
	}, {
		...firstModel, videoLinkModel: remoteModel,
		providerModels: { [firstModel.providerId]: [firstModel.model], [remoteModel.providerId]: [remoteModel.model] },
	}, undefined, {
		modelCapabilities: () => ({ structuredOutput: false, videoAnalysis: 'link' }),
		modelOrigin: () => 'https://video.example',
		async send(request) {
			requests++;
			assert.equal(request.model, remoteModel.model);
			assert.equal(request.video?.hasFiles, false);
			assert.deepEqual(await request.video?.load(request.signal!), [{ mimeType: 'video/quicktime', url: link }]);
			await request.beforeSend?.('https://video.example/chat/completions');
			return reply('[00:01] Link scene.', [], { reportedUsage: { videoInput: 31 } }).result();
		},
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const task = { conversationId: id, instruction: '解析 ![片段](' + link + ')', refs: [{ path, kind: 'file' as const }] };
	const state = await sessions.submit(task).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(requests, 1);
	assert.deepEqual((await createConversationStore(directory).load(id)).runs[0]?.videoAnalysisSources, ['link']);
	const invalid = await sessions.submit({ ...task, instruction: task.instruction.replace('.mov', '.webm') }).result;
	assert.equal(invalid.status, 'failed');
	assert.match(invalid.error ?? '', /需要 MP4、MOV 或 MKV 的 HTTPS 直链/u);
	assert.equal(requests, 1);
});

void test('a model configured for generation cannot receive chat or video analysis requests', async (t) => {
	const { connect } = await fixture(t);
	const sessions = connect(() => assert.fail('unexpected chat request'), {
		...firstModel, videoLinkModel: secondModel,
		providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] },
		modelOverrides: { [secondModel.providerId]: { [secondModel.model]: { type: 'video' } } },
	}, undefined, {
		modelCapabilities: () => ({ structuredOutput: false, videoAnalysis: 'link' }),
		modelOrigin: () => 'https://video.example',
		send: () => assert.fail('unexpected video analysis request'),
	});
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const request = { conversationId, instruction: '分析 ![片段](https://media.example.invalid/clip.mp4)', refs: [] };
	assert.throws(() => sessions.submit(request, {}, undefined, { model: secondModel }), /所选模型已不可用/u);
	const state = await sessions.submit(request).result;
	assert.equal(state.status, 'failed');
	assert.match(state.error ?? '', /视频解析模型已停用或连接已变更/u);
});

void test('video processing checkpoints each confirmed item and ignores quoted examples and appended plan links', async (t) => {
	const { directory, connect } = await fixture(t);
	const serviceModel = { providerId: 'video-fixture', model: 'link-model' };
	const urls = ['https://media.example.invalid/a.mp4', 'https://media.example.invalid/b.mp4'];
	const example = 'https://media.example.invalid/example.mp4';
	const objective = '解释 `![代码示例](' + example + ')`，并分析 ' + urls.map((url) => '![片段](' + url + ')').join(' ');
	const instruction = objective + '\n\n计划示例 ![计划](' + example + ')';
	const settings = { ...firstModel, videoLinkModel: serviceModel, providerModels: {
		[firstModel.providerId]: [firstModel.model], [serviceModel.providerId]: [serviceModel.model],
	} };
	const submitted: string[] = [];
	let fail = true;
	let pauseAtReceipt: (() => void) | undefined;
	function reopen() {
		return connect((request) => {
			const analysis = request.messages.flatMap(({ promptSections }) => promptSections ?? [])
				.find(({ tag, text }) => tag === 'reference-material' && text.includes('Timestamped video analysis report'));
			assert.ok(analysis);
			assert.match(analysis.text, /第一项/u);
			assert.match(analysis.text, /第二项/u);
			return reply('已完成');
		}, settings, undefined, {
			modelOrigin: () => 'https://video.example',
			modelCapabilities: () => ({ structuredOutput: false, videoAnalysis: 'link' }),
			async send(request) {
				assert.deepEqual(request.messages[0]?.promptSections, [{ tag: 'reference-material', text: objective }]);
				const [video] = await request.video!.load(request.signal!);
				const url = video!.url!;
				if (url === urls[1] && pauseAtReceipt) await delay(25, undefined, { signal: request.signal });
				submitted.push(url);
				if (url === urls[1] && fail) throw new Error('暂时不可用');
				pauseAtReceipt?.();
				return reply('[00:00] ' + (url === urls[0] ? '第一项' : '第二项'), [], { reportedUsage: { videoInput: 12 } }).result();
			},
		});
	}
	let sessions = reopen();
	const id = await sessions.createConversation();
	const task = { conversationId: id, instruction, imageLinkEnd: objective.length, refs: [] };
	assert.equal((await sessions.submit(task).result).status, 'failed');
	assert.equal((await createConversationStore(directory).load(id)).runs[0]?.videoItems?.length, 1);
	sessions.dispose();
	sessions = reopen();
	t.after(() => sessions.dispose());
	assert.equal((await sessions.submit(task).result).status, 'failed');
	fail = false;
	const finished = await sessions.submit(task).result;
	assert.equal(finished.status, 'done', finished.error);
	assert.deepEqual(submitted, [urls[0], urls[1], urls[1], urls[1]]);
	const otherId = await sessions.createConversation();
	const active = sessions.submit({ ...task, conversationId: otherId });
	pauseAtReceipt = () => sessions.pause(active.taskId);
	assert.equal((await active.result).status, 'interrupted');
	const savedItem = (await createConversationStore(directory).load(otherId)).runs[0]?.videoItems;
	assert.equal(savedItem?.length, 1);
	pauseAtReceipt = undefined;
	const resumed = await sessions.resume(otherId, active.taskId).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.deepEqual(submitted.slice(4), urls);
});

void test('PDF attachments require a configured PDF connection and fail before sending the chat request', async (t) => {
	const { cwd, connect } = await fixture(t);
	const path = 'not-a-pdf.pdf';
	await writeFile(join(cwd, path), 'file name is not proof of format');
	const submit = async (selection?: typeof secondModel) => {
		const sessions = connect(() => assert.fail('PDF failure must stop the chat model'), {
			...firstModel, pdfModel: selection, providerModels: {
				[firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model],
			},
		}, undefined, {
			modelOrigin: () => 'https://pdf.example',
			modelCapabilities: () => ({ structuredOutput: false, pdfAnalysis: true }),
			send: () => assert.fail('No PDF should leave the vault'),
		});
		t.after(() => sessions.dispose());
		return sessions.submit({ conversationId: await sessions.createConversation(), instruction: '分析资料', refs: [{ path, kind: 'file' }] }).result;
	};
	const missing = await submit();
	assert.equal(missing.status, 'failed');
	assert.match(missing.error ?? '', /服务 → 文档解析/u);
	const invalid = await submit(secondModel);
	assert.equal(invalid.status, 'failed');
	assert.match(invalid.error ?? '', /缺少有效的 PDF 文件头/u);
});

void test('多份 PDF 超过内联预算时按项交付，读取完整报告不重复解析', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const paths = ['甲.pdf', '乙.pdf'];
	await Promise.all(paths.map((name) => writeFile(join(cwd, name), '%PDF-1.4\nfixture')));
	const settings = { ...firstModel, pdfModel: secondModel,
		providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] } };
	const requests: ModelRequest[] = [];
	const sent: string[] = [];
	let active = 0;
	let peak = 0;
	const sessions = connect((request) => {
		requests.push(request);
		const text = requestText(request);
		if (requests.length <= 3) assert.doesNotMatch(text, /Application-verified version change/u);
		else {
			assert.match(text, requests.length === 4
				? /Application-verified version change: "乙\.pdf" [^\n]*newer version[^\n]*older version/u
				: /Application-verified version change: "乙\.pdf" [^\n]*restored to confirmed version #1 previously used in this conversation/u);
			assert.doesNotMatch(text, /Application-verified version change: "甲\.pdf"/u);
		}
		const refs = [...text.matchAll(/Use Read on (attachment-report:\d+) for the full report/gu)].map((match) => match[1]!);
		if (requests.length === 1) {
			assert.deepEqual(refs, ['attachment-report:1', 'attachment-report:2']);
			assert.match(text, /甲.pdf 的首页证据/u);
			assert.match(text, /乙.pdf 的首页证据/u);
			assert.doesNotMatch(text, /末页证据/u);
			return reply('', [{ id: 'report', name: 'Read', input: { file_path: refs[1], offset: 3 } }]);
		}
		if (requests.length === 2) assert.match(request.messages.find(({ toolCallId }) => toolCallId === 'report')?.content ?? '', /乙.pdf 的末页证据/u);
		else assert.match(text, /甲.pdf 的首页证据[\s\S]*乙.pdf 的首页证据/u);
		return reply('已交付两份材料的对照。');
	}, settings, undefined, {
		contextLimits: () => ({ contextWindow: 24_000, maxTokens: 2_000 }),
		modelOrigin: () => 'https://pdf.example',
		modelConnection: (_provider, model) => ({ api: 'openai-responses',
			baseUrl: model === secondModel.model ? 'https://pdf.example/v1' : 'https://chat.example/v1', source: 'configured' }),
		modelCapabilities: (_provider, model) => ({ structuredOutput: false, pdfAnalysis: model === secondModel.model }),
		async send(request) {
			const { filename } = await request.pdf!.load(request.signal!);
			assert.match(request.system ?? '', /This request provides only this single attachment[\s\S]*Cross-attachment comparisons, totals, and the final answer are handled by the main model/u);
			await request.beforeSend?.('https://pdf.example/v1/responses');
			sent.push(filename);
			peak = Math.max(peak, ++active);
			try {
				await delay(25);
				return reply(`${filename} 的首页证据\n${'x'.repeat(10_000)}\n${filename} 的末页证据`).result();
			} finally { active--; }
		},
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const task = { conversationId: id, instruction: '比较两份材料。', refs: paths.map((path) => ({ path })) };
	const result = await sessions.submit(task).result;
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual([...sent].sort(), [...paths].sort());
	assert.equal(peak, 2);
	assert.equal(requests.length, 2);
	assert.equal(result.messages.at(-1)?.content, '已交付两份材料的对照。');
	const saved = (await createConversationStore(directory).load(id)).runs.at(-1);
	assert.equal(saved?.pdfItems?.length, 2);
	assert.ok(saved?.pdfItems?.some(({ content }) => /乙.pdf 的末页证据/u.test(content)));
	assert.equal((await sessions.submit(task).result).status, 'done');
	assert.equal(sent.length, 2);
	await writeFile(join(cwd, paths[1]!), '%PDF-1.4\nupdated fixture');
	assert.equal((await sessions.submit(task).result).status, 'done');
	assert.equal(sent.length, 3);
	assert.equal(sent.at(-1), paths[1]);
	// 切回旧字节可复用第一轮报告，但相对上一轮仍是版本变化。
	await writeFile(join(cwd, paths[1]!), '%PDF-1.4\nfixture');
	assert.equal((await sessions.submit(task).result).status, 'done');
	assert.equal(sent.length, 3);
});

void test('PDF analysis sends originals to the specialist, checkpoints reports, and hands off text on resume', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const paths = ['one.PDF', 'two.pdf'];
	const contents = paths.map((path) => Buffer.from('%PDF-1.4\n%specialist bytes for ' + path));
	for (const [index, path] of paths.entries()) await writeFile(join(cwd, path), contents[index]!);
	const question = '请汇总两个 PDF 的页码和证据。';
	const settings = {
		...firstModel, pdfModel: secondModel, providerModels: {
			[firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model],
		},
	};
	const calls: string[] = [];
	let conversationId: string;
	let pause: (() => void) | undefined;
	let destination = 'https://pdf.example/v1/responses';
	let pdfBase = 'https://pdf.example/v1';
	let mainCalls = 0;
	const modelConnection: ModelService['modelConnection'] = (_provider, model) => ({
		api: 'openai-responses', baseUrl: model === secondModel.model ? pdfBase : 'https://chat.example/v1', source: 'configured',
	});
	function reopen() {
		return connect((request) => {
			mainCalls++;
			assert.equal(request.model, firstModel.model);
			assert.equal(request.pdf, undefined);
			assert.match(requestText(request), /PDF analysis report/u);
			assert.match(requestText(request), /第 1 页：one\.PDF/u);
			assert.match(requestText(request), /第 1 页：two\.pdf/u);
			return reply('已汇总。');
		}, settings, undefined, {
			modelOrigin: () => 'https://pdf.example',
			modelConnection,
			modelCapabilities: (_provider, model) => ({ structuredOutput: false, pdfAnalysis: model === secondModel.model }),
			async send(request) {
				assert.equal(request.model, secondModel.model);
				assert.deepEqual(request.tools, []);
				assert.deepEqual(request.messages[0]?.promptSections, [{ tag: 'reference-material', text: question }]);
				const { filename, data } = await request.pdf!.load(request.signal!);
				assert.deepEqual(Buffer.from(data, 'base64'), contents[paths.indexOf(filename)]);
				if (filename === paths[1] && pause) {
					for (let attempt = 0; attempt < 200; attempt++) {
						if ((await createConversationStore(directory).load(conversationId)).runs[0]?.pdfItems?.length) break;
						await delay(10);
					}
					pause();
				}
				await request.beforeSend?.(destination);
				calls.push(filename);
				await request.onTransmission?.(destination);
				return reply('第 1 页：' + filename, [], { reportedUsage: { prompt: 31, output: 8 } }).result();
			},
		});
	}
	let sessions = reopen();
	const id = await sessions.createConversation();
	conversationId = id;
	const refs = [...paths.map((path) => ({ path, kind: 'file' as const })), { path: 'folder.pdf', kind: 'folder' as const }];
	const task = { conversationId: id, instruction: question, refs };
	const first = sessions.submit(task);
	pause = () => sessions.pause(first.taskId);
	assert.equal((await first.result).status, 'interrupted');
	assert.deepEqual(calls, paths.slice(0, 1));
	assert.equal(mainCalls, 0);
	const stored = (await createConversationStore(directory).load(id)).runs[0];
	assert.equal(stored?.pdfItems?.[0]?.content, '第 1 页：one.PDF');
	assert.equal(runUsage(stored.state)?.byKind.pdf?.count, 1);
	sessions.dispose();
	sessions = reopen();
	t.after(() => sessions.dispose());
	pause = undefined;
	const resumed = await sessions.resume(id, first.taskId).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.deepEqual(calls, paths);
	assert.equal(runUsage(resumed)?.byKind.pdf?.count, 2);
	assert.equal(mainCalls, 1);
	const completed = (await createConversationStore(directory).load(id)).runs[0];
	assert.equal(completed?.pdfItems?.length, 2);
	assert.equal(JSON.stringify(completed).includes(contents[0]!.toString('base64')), false);

	destination = 'https://pdf.example/other/responses';
	const rejected = await sessions.submit({ ...task, conversationId: await sessions.createConversation() }).result;
	assert.equal(rejected.status, 'failed');
	assert.match(rejected.error ?? '', /实际接收地址已变更/u);
	assert.deepEqual(calls, paths);
	assert.equal(mainCalls, 1);

	destination = 'https://pdf.example/v1/responses';
	const queuedId = await sessions.createConversation();
	const row = { id: 'pdf-queued', request: { ...task, conversationId: queuedId },
		destination: queuedModelDestination(firstModel, modelConnection), pdfDestination: queuedModelDestination(secondModel, modelConnection) };
	const store = createConversationStore(directory);
	await store.enqueue(queuedId, row);
	pdfBase = 'https://pdf.example/v2';
	await assert.rejects(sessions.submitQueued(row, {}, () => assert.fail('changed PDF route must leave the task queued')).result, /解析地址已变更/u);
	assert.deepEqual(await store.getQueued(queuedId), [row]);
	assert.deepEqual(calls, paths);
	pdfBase = 'https://pdf.example/v1';
	assert.equal((await sessions.submitQueued(row, {}, () => {}).result).status, 'done');
	assert.deepEqual(await store.getQueued(queuedId), []);
	assert.deepEqual(calls.slice(0, paths.length), paths);
	assert.deepEqual(calls.slice(paths.length).sort(), [...paths].sort());
	assert.equal(mainCalls, 2);
});

/** Each ASCII line is drawn on its own PDF page, in the page tree's order. */
function fixturePdf(lines: string[]): Buffer {
	const kids = lines.map((_, i) => (4 + 2 * i) + ' 0 R');
	const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
	for (const [i, line] of lines.entries()) {
		const stream = `BT /F1 24 Tf 72 720 Td (${line}) Tj ET\n`;
		objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
			`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
	}
	let pdf = '%PDF-1.4\n';
	const offsets = objects.map((object, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return String(offset).padStart(10, '0') + ' 00000 n \n';
	});
	const size = objects.length + 1;
	return Buffer.from(pdf + `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

void test('workspace AC-18: PDF sends the selected original and saves the report only in private plugin data', async (t) => {
	const { cwd, connect, directory, secrets } = await fixture(t, false, true);
	const project = join(cwd, '..', 'pdf-workspace');
	const attachments = join(cwd, 'attachments');
	await Promise.all([mkdir(project), mkdir(attachments)]);
	const path = join(project, 'evidence.pdf');
	const original = fixturePdf(['Workspace evidence']);
	await Promise.all([writeFile(path, original), writeFile(join(attachments, 'existing.txt'), '现有附件')]);
	const local = await workspaceProfile(cwd, secrets);
	const report = 'Page 1 — Workspace evidence';
	const endpoint = 'https://pdf.example/v1/responses';
	let sent = 0;
	const sessions = connect(request => {
		assert.ok(requestText(request).includes(JSON.stringify(project)));
		assert.equal(request.pdf, undefined);
		assert.ok(requestText(request).includes(report));
		return reply('已校验 PDF 报告。');
	}, { ...firstModel, pdfModel: secondModel, providerModels: {
		[firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model],
	} }, undefined, {
		modelCapabilities: (_provider, model) => ({ structuredOutput: false, pdfAnalysis: model === secondModel.model }),
		modelOrigin: () => 'https://pdf.example',
		modelConnection: () => ({ api: 'openai-responses', baseUrl: 'https://pdf.example/v1', source: 'configured' }),
		async send(request) {
			assert.equal(request.model, secondModel.model);
			await request.beforeSend?.(endpoint);
			assert.equal(request.auditInputs?.[0]?.path, path);
			const source = await request.pdf!.load(request.signal!);
			assert.equal(source.filename, 'evidence.pdf');
			assert.deepEqual(Buffer.from(source.data, 'base64'), original);
			await request.onTransmission?.(endpoint);
			sent++;
			return reply(report, [], { reportedUsage: { prompt: 12, output: 6 } }).result();
		},
	}, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(project)).workspace);
	const result = await sessions.submit({ conversationId: id, instruction: '读取 PDF 第 1 页。', refs: [{ path, kind: 'file' }] }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(sent, 1);
	const saved = (await createConversationStore(directory, undefined, undefined, undefined, true).load(id)).runs[0];
	assert.equal(saved?.pdfItems?.[0]?.content, report);
	assert.equal(saved?.request.workspace?.path, project);
	const journal = await readFile(join(directory, id, id + '.jsonl'), 'utf8');
	assert.ok(journal.includes(report));
	assert.ok(!journal.includes(original.toString('base64')));
	assert.deepEqual(await readdir(project), ['evidence.pdf']);
	assert.deepEqual(await readFile(path), original);
	assert.deepEqual(await readdir(attachments), ['existing.txt']);
	assert.equal(await readFile(join(attachments, 'existing.txt'), 'utf8'), '现有附件');
});

void test('file parsing uploads office documents and takes over PDFs when PDF analysis is unavailable', async (t) => {
	const { cwd, directory, connect, secrets } = await fixture(t);
	const files = ['brief.docx', 'chart.bmp', 'fallback.pdf'];
	await writeFile(join(cwd, files[0]!), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('brief fixture')]));
	await writeFile(join(cwd, files[1]!), Buffer.concat([Buffer.from('BM'), Buffer.from('bitmap fixture')]));
	await writeFile(join(cwd, files[2]!), Buffer.from('%PDF-1.4\nfallback fixture'));
	secrets.set('file-key', 'mock-file-key');
	const settings = {
		...firstModel, fileParsing: { credentialId: 'file-key' },
		providerModels: { [firstModel.providerId]: [firstModel.model] },
	};
	const uploads: string[] = [];
	const removals: string[] = [];
	const sideRequests: ModelRequest[] = [];
	const mainRequests: ModelRequest[] = [];
	const service: Parameters<Awaited<ReturnType<typeof fixture>>['connect']>[3] = {
		modelType: () => 'text',
		modelCapabilities: () => ({ structuredOutput: false }),
		modelOrigin: ({ model }) => model === 'deepseek-flash' ? 'https://api.deepseek.com' : 'https://chat.example',
		modelConnection: (_provider, model) => ({
			api: 'openai-completions',
			baseUrl: model === 'deepseek-flash' ? 'https://api.deepseek.com' : 'https://chat.example/v1',
			source: 'configured',
		}),
		async uploadFile({ apiKey, filename, purpose, beforeSend, onTransmission, blob }) {
			assert.equal(apiKey, 'mock-file-key');
			assert.equal(purpose, 'rich_layout_recognition');
			const text = await blob.text();
			if (filename === 'fallback.pdf') assert.match(text, /%PDF-1\.4/u);
			uploads.push(filename);
			await beforeSend?.('https://api.deepseek.com/files');
			await onTransmission?.('https://api.deepseek.com/files');
			const id = 'file-api-' + filename.replace(/[^a-z0-9_-]/giu, '-');
			return { id, remove: async () => { removals.push(filename); } };
		},
		async send(request) {
			if (request.file) {
				sideRequests.push(request);
				assert.equal(request.file.apiKey, 'mock-file-key');
				assert.equal(request.file.fileId.startsWith('file-api-'), true);
				assert.deepEqual(request.tools, []);
				assert.match(request.messages[0]?.content ?? '', /Extract only the evidence in this attachment/u);
				assert.deepEqual(request.messages[0]?.promptSections, [{ tag: 'reference-material', text: '整理文件中的事实。' }]);
				assert.match(request.system ?? '', /Report only evidence and locations visible in this attachment[\s\S]*Cross-attachment comparisons, totals, and the final answer are handled by the main model/u);
				await request.beforeSend?.('https://api.deepseek.com/chat/completions');
				await request.onTransmission?.('https://api.deepseek.com/chat/completions');
				return reply('文件报告：' + request.file?.fileId, [], { reportedUsage: { prompt: 17, output: 5 } }).result();
			}
			mainRequests.push(request);
			assert.equal(request.model, firstModel.model);
			assert.equal(request.file, undefined);
			assert.match(requestText(request), /File analysis report/u);
			return reply('已整理。').result();
		},
	};
	const sessions = connect((request) => {
		mainRequests.push(request);
		assert.match(requestText(request), /File analysis report/u);
		return reply('已整理。');
	}, settings, undefined, service);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const task = { conversationId: id, instruction: '整理文件中的事实。', refs: files.map((path) => ({ path, kind: 'file' as const })) };
	const result = await sessions.submit(task).result;
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual([...uploads].sort(), files);
	assert.deepEqual([...removals].sort(), files);
	assert.equal(sideRequests.length, 3);
	assert.equal(runUsage(result)?.byKind.document?.count, 3);
	const saved = (await createConversationStore(directory).load(id)).runs[0];
	assert.equal(saved?.fileItems?.length, 3);
	assert.equal(saved?.fileAnalysisIncludesPdf, true);
	assert.match(saved?.fileAnalysis ?? '', /文件报告/u);
	assert.equal(mainRequests.length, 1);

	const missing = connect(() => assert.fail('missing file key must stop the chat request'), {
		...settings, fileParsing: { credentialId: null },
	}, undefined, service);
	t.after(() => missing.dispose());
	const failed = await missing.submit({ ...task, conversationId: await missing.createConversation() }).result;
	assert.equal(failed.status, 'failed');
	assert.match(failed.error ?? '', /服务 → 文档解析/u);
	assert.deepEqual([...uploads].sort(), files);
});

void test('rotating the linked key after document upload stops parsing and removes the upload', async (t) => {
	const { cwd, connect, secrets } = await fixture(t);
	const file = 'brief.pdf';
	await writeFile(join(cwd, file), '%PDF-1.4\nfixture');
	secrets.set('file-key', 'old-fixture-key');
	const calls: string[] = [];
	const sessions = connect(() => assert.fail('the chat model must not receive the attachment'), {
		...firstModel, fileParsing: { credentialId: 'file-key' },
	}, undefined, {
		async uploadFile({ apiKey, beforeSend, onTransmission }) {
			assert.equal(apiKey, 'old-fixture-key');
			await beforeSend?.('https://api.deepseek.com/files');
			await onTransmission?.('https://api.deepseek.com/files');
			calls.push('upload');
			secrets.set('file-key', 'new-fixture-key');
			return { id: 'file-api-fixture', remove: async () => { calls.push('remove'); } };
		},
		async send() {
			calls.push('parse');
			throw new Error('the parser should not be invoked after key rotation');
		},
	});
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const result = await sessions.submit({ conversationId, instruction: '分析文档', refs: [{ path: file }] }).result;
	assert.equal(result.status, 'failed');
	assert.match(result.error ?? '', /密钥已变更/u);
	assert.deepEqual(calls, ['upload', 'remove']);
});

void test('a reworded document question reuses proven fields but missing fields and changed bytes parse again', async (t) => {
	const { cwd, connect, secrets } = await fixture(t);
	const path = 'facts.pdf';
	await writeFile(join(cwd, path), '%PDF-1.4\nversion 1');
	secrets.set('file-key', 'fixture-key');
	let uploads = 0;
	let parses = 0;
	const sessions = connect((request) => {
		assert.deepEqual(request.tools.map(({ name }) => name).sort(), ['Read', 'search_tools']);
		assert.match(requestText(request), /Units: (?:29|41)〔第 1 页〕/u);
		return reply('已核对。');
	}, { ...firstModel, fileParsing: { credentialId: 'file-key' } }, undefined, {
		async uploadFile({ beforeSend }) {
			await beforeSend?.('https://api.deepseek.com/files');
			uploads++;
			return { id: 'file-api-fixture', remove: async () => {} };
		},
		async send(request) {
			assert.ok(request.file);
			await request.beforeSend?.('https://api.deepseek.com/chat/completions');
			parses++;
			return reply(`- Batch code: QA-17〔第 1 页〕\n2. Units: ${parses === 3 ? 41 : 29}〔第 1 页〕\n金额：300 元〔第 2 页〕`).result();
		},
	});
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const submit = async (question: string) => {
		const result = await sessions.submit({ conversationId, refs: [{ path }],
			instruction: `只依据本轮附件，${question}。只在聊天中交付。` }).result;
		assert.equal(result.status, 'done', result.error);
	};
	await submit('分别列出文件名、Batch code 和 Units，再算出 Units 合计');
	assert.equal(parses, 1);
	await submit('提取 Units 和 Batch code');
	assert.equal(parses, 1);
	assert.equal(uploads, 1);
	await submit('提取 Units 和金额');
	assert.equal(uploads, 1);
	assert.equal(parses, 1);
	await submit('给出 Units 和 Delivery date');
	assert.equal(parses, 2);
	await writeFile(join(cwd, path), '%PDF-1.4\nversion 2');
	await submit('提取 Units 和 Batch code');
	assert.equal(parses, 3);
	assert.equal(uploads, 3);
});

void test('model calls absent from an explicitly tool-free chat cannot produce side effects', async (t) => {
	const { connect, cwd } = await fixture(t);
	const sessions = connect((request) => {
		assert.deepEqual(request.tools, []);
		const declined = request.messages.find(({ toolCallId }) => toolCallId === 'unexpected-write');
		if (declined) {
			assert.equal(declined.skipped, true);
			return reply('按原要求直接答复。');
		}
		return reply('', [{ id: 'unexpected-write', name: 'Write', input: { file_path: 'unexpected.md', content: '内容' } }]);
	});
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const result = await sessions.submit({ conversationId, refs: [], instruction: '回答问题。不要调用任何工具。' },
		{ approve: async () => assert.fail('未提供的工具不应进入审批') }, undefined, { executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(result.messages.at(-1)?.content, '按原要求直接答复。');
	await assert.rejects(access(join(cwd, 'unexpected.md')), { code: 'ENOENT' });
});

void test('an interrupted file analysis resume reuses finished uploads and reports', async (t) => {
	const { cwd, directory, connect, secrets } = await fixture(t);
	const files = ['first.docx', 'second.docx'];
	for (const path of files) await writeFile(join(cwd, path), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(path)]));
	secrets.set('file-key', 'mock-file-key');
	const settings = { ...firstModel, fileParsing: { credentialId: 'file-key' },
		providerModels: { [firstModel.providerId]: [firstModel.model] } };
	const uploads: string[] = [];
	let pause: (() => void) | undefined;
	let conversationId: string;
	const service: Parameters<Awaited<ReturnType<typeof fixture>>['connect']>[3] = {
		modelType: () => 'text',
		modelCapabilities: () => ({ structuredOutput: false }),
		modelOrigin: ({ model }) => model === 'deepseek-flash' ? 'https://api.deepseek.com' : 'https://chat.example',
		modelConnection: (_provider, model) => ({ api: 'openai-completions',
			baseUrl: model === 'deepseek-flash' ? 'https://api.deepseek.com' : 'https://chat.example/v1', source: 'configured' }),
		async uploadFile({ filename, beforeSend, onTransmission }) {
			uploads.push(filename);
			await beforeSend?.('https://api.deepseek.com/files');
			await onTransmission?.('https://api.deepseek.com/files');
			return { id: 'file-api-' + filename.replace(/[^a-z0-9_-]/giu, '-'), remove: async () => {} };
		},
		async send(request) {
			if (request.file) {
				if (request.file?.fileId?.includes('second') && pause) {
					for (let attempt = 0; attempt < 200; attempt++) {
						if ((await createConversationStore(directory).load(conversationId)).runs[0]?.fileItems?.length) break;
						await delay(10);
					}
					pause();
				}
				await request.beforeSend?.('https://api.deepseek.com/chat/completions');
				await request.onTransmission?.('https://api.deepseek.com/chat/completions');
				return reply('报告 ' + request.file?.fileId, [], { reportedUsage: { prompt: 9, output: 3 } }).result();
			}
			assert.match(requestText(request), /File analysis report/u);
			return reply('完成。').result();
		},
	};
	const sessions = connect((request) => {
		assert.match(requestText(request), /File analysis report/u);
		return reply('完成。');
	}, settings, undefined, service);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	conversationId = id;
	const task = { conversationId: id, instruction: '整理两份文件。', refs: files.map((path) => ({ path, kind: 'file' as const })) };
	const first = sessions.submit(task);
	pause = () => sessions.pause(first.taskId);
	assert.equal((await first.result).status, 'interrupted');
	const stored = (await createConversationStore(directory).load(id)).runs[0];
	assert.equal(stored?.fileItems?.length, 1);
	assert.equal(stored?.fileAnalysis, undefined);
	assert.deepEqual([...uploads].sort(), files);
	pause = undefined;
	const resumed = await sessions.resume(id, first.taskId).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.deepEqual(uploads.slice(files.length), ['second.docx']);
	const completed = (await createConversationStore(directory).load(id)).runs[0];
	assert.equal(completed?.fileItems?.length, 2);
	assert.deepEqual(completed?.fileAnalysisIncludesPdf, false);
	assert.match(completed?.fileAnalysis ?? '', /报告/u);
});

void test('images fall back to file parsing only when the chat model has no image input, and resume keeps them out of the native request', async (t) => {
	const { cwd, directory, connect, secrets } = await fixture(t);
	const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png fixture')]);
	await writeFile(join(cwd, 'photo.png'), png);
	secrets.set('file-key', 'mock-file-key');
	const settings = { ...firstModel, fileParsing: { credentialId: 'file-key' },
		providerModels: { [firstModel.providerId]: [firstModel.model] } };
	const uploads: string[] = [];
	const service: Parameters<Awaited<ReturnType<typeof fixture>>['connect']>[3] = {
		modelType: () => 'text',
		modelCapabilities: (_provider, model) => ({ structuredOutput: false,
			imageInput: model === firstModel.model ? vision : undefined }),
		modelOrigin: ({ model }) => model === 'deepseek-flash' ? 'https://api.deepseek.com' : 'https://chat.example',
		modelConnection: (_provider, model) => ({ api: 'openai-completions',
			baseUrl: model === 'deepseek-flash' ? 'https://api.deepseek.com' : 'https://chat.example/v1', source: 'configured' }),
		async uploadFile({ filename, beforeSend, onTransmission }) {
			uploads.push(filename);
			await beforeSend?.('https://api.deepseek.com/files');
			await onTransmission?.('https://api.deepseek.com/files');
			return { id: 'file-api-photo', remove: async () => {} };
		},
		async send(request) {
			assert.equal(request.model, 'deepseek-flash');
			assert.equal(request.file?.fileId, 'file-api-photo');
			await request.beforeSend?.('https://api.deepseek.com/chat/completions');
			await request.onTransmission?.('https://api.deepseek.com/chat/completions');
			return reply('图片报告：一张图表。', [], { reportedUsage: { prompt: 7, output: 3 } }).result();
		},
	};
	let vision = false;
	let pauseOnMain: (() => void) | undefined;
	const main = (request: ModelRequest) => {
		if (vision) {
			assert.ok(request.images?.required, 'vision models keep the native image path');
		} else {
			assert.equal(request.images, undefined, 'file-parsed images must not load as native images');
			assert.match(requestText(request), /File analysis report/u);
			assert.match(requestText(request), /图片报告/u);
		}
		pauseOnMain?.();
		return reply('完成。');
	};
	const sessions = connect(main, settings, undefined, service);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const task = { conversationId: id, instruction: '说明这张图。', refs: [{ path: 'photo.png', kind: 'file' as const }] };
	const result = await sessions.submit(task).result;
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual(uploads, ['photo.png']);
	const saved = (await createConversationStore(directory).load(id)).runs[0];
	assert.equal(saved?.fileAnalysisIncludesImages, true);

	// 新对话独立上传。报告保存后中断，续做复用本对话报告，无需再上传或装载原生图片。
	const interruptedId = await sessions.createConversation();
	const interrupted = sessions.submit({ ...task, conversationId: interruptedId });
	pauseOnMain = () => sessions.pause(interrupted.taskId);
	assert.equal((await interrupted.result).status, 'interrupted');
	pauseOnMain = undefined;
	const resumedRun = await sessions.resume(interruptedId, interrupted.taskId).result;
	assert.equal(resumedRun.status, 'done', resumedRun.error);
	assert.deepEqual(uploads, ['photo.png', 'photo.png']);

	// 主模型支持图片时，同一附件仍走原生图片通道，不再上传。
	vision = true;
	const visionSessions = connect(main, settings, undefined, service);
	t.after(() => visionSessions.dispose());
	const nativeRun = await visionSessions.submit({ ...task, conversationId: await visionSessions.createConversation() }).result;
	assert.equal(nativeRun.status, 'done', nativeRun.error);
	assert.deepEqual(uploads, ['photo.png', 'photo.png']);
});

void test('a catalog tool denial hides tools and prevents an unsolicited model call from reading a file', async (t) => {
	const { cwd, connect } = await fixture(t);
	await writeFile(join(cwd, 'fact.md'), 'content-not-sent');
	const requests: ModelRequest[] = [];
	const sessions = connect((request) => {
		requests.push(request);
		return requests.length === 1 ? reply('', [{ id: 'read-one', name: 'Read', input: { file_path: 'fact.md' } }]) : reply('完成');
	}, firstModel, undefined, {
		send: async () => { throw new Error('Unexpected auxiliary request'); },
		modelCapabilities: () => ({ tools: false, structuredOutput: false }),
	});
	t.after(() => sessions.dispose());
	const state = await sessions.submit({ conversationId: await sessions.createConversation(), instruction: '读一下笔记', refs: [] }).result;
	assert.ok(requests.length);
	assert.ok(requests.every(({ tools }) => tools.length === 0));
	assert.ok(!JSON.stringify(state.messages).includes('content-not-sent'));
});

void test('a catalog route change cannot send the next turn of a running task to the new address', async (t) => {
	const { cwd, connect } = await fixture(t);
	await writeFile(join(cwd, 'fact.md'), '保留在原任务中的工具结果');
	let attempts = 0;
	let address = 'https://one.example/api';
	const sessions = connect(() => {
		attempts += 1;
		address = 'https://two.example/api';
		return reply('', [{ id: 'read-one', name: 'Read', input: { file_path: 'fact.md' } }]);
	}, firstModel, undefined, {
		send: async () => { throw new Error('Unexpected auxiliary request'); },
		modelConnection: () => ({ api: 'openai-completions', baseUrl: address, source: 'catalog' }),
	});
	t.after(() => sessions.dispose());
	const state = await sessions.submit({ conversationId: await sessions.createConversation(), instruction: '读一下笔记', refs: [] }).result;
	assert.equal(state.status, 'failed');
	assert.match(state.error ?? '', /模型连接设置已变更/u);
	assert.equal(attempts, 1);
});

void test('runtime model data is available before tools, thinking, and queued destinations are resolved', async (t) => {
	const { connect, directory } = await fixture(t);
	const scope = new AsyncLocalStorage<{ prepared?: true }>();
	const fallback = 'https://compatible.example/v1';
	const current = 'https://resolved.example/v1';
	let preparations = 0;
	let messages = 0;
	const modelConnection: ModelService['modelConnection'] = () => ({
		api: 'openai-completions', source: 'catalog', baseUrl: scope.getStore()?.prepared ? current : fallback,
	});
	const sessions = connect((request) => {
		messages++;
		assert.equal(modelConnection(firstModel.providerId, firstModel.model).baseUrl, current);
		assert.equal(request.reasoning, 'high');
		assert.deepEqual(request.tools, []);
		return reply('已完成');
	}, { ...firstModel, thinkingByModel: { [chatModelKey(firstModel.providerId, firstModel.model)]: 'high' } },
	(_choice, preferred) => scope.getStore()?.prepared ? { levels: ['high'], level: preferred ?? 'high' } : { levels: [] }, {
		send: async () => assert.fail('Unexpected auxiliary request'), modelConnection,
		modelCapabilities: () => ({ tools: !scope.getStore()?.prepared, structuredOutput: false, imageInput: false }),
		async withPreparedModels(work) {
			await Promise.resolve();
			return scope.run({}, work);
		},
		async prepareModel(selection) {
			const run = scope.getStore();
			assert.ok(run);
			assert.equal(selection.model, firstModel.model);
			await Promise.resolve();
			preparations++;
			run.prepared = true;
		},
	});
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const request = { conversationId, instruction: '完成任务', refs: [] };
	const state = await sessions.submit(request).result;
	assert.equal(state.status, 'done', state.error);
	assert.equal(preparations, 1);
	assert.equal(messages, 1);

	const row = { id: 'queued-before-update', request, destination: queuedModelDestination(firstModel, modelConnection) };
	assert.equal(row.destination?.baseUrl, fallback);
	const store = createConversationStore(directory);
	await store.enqueue(conversationId, row);
	await assert.rejects(sessions.submitQueued(row, {}, () => assert.fail('unconfirmed destination consumed the queue row')).result, /接收方已变更/u);
	assert.deepEqual(await store.getQueued(conversationId), [row]);
	const side = sessions.createSideChat([], { parentId: conversationId, mode: 'ask' });
	const run = side.submit({ instruction: '转交', queued: { destination: row.destination } });
	assert.ok(run.prepared);
	await assert.rejects(run.prepared, /接收方与排队记录不一致/u);
	await assert.rejects(run.result, /接收方与排队记录不一致/u);
	const accepted = side.submit({ instruction: '普通侧聊' });
	await accepted.prepared;
	assert.equal((await accepted.result).status, 'done');
	assert.equal(preparations, 4);
	assert.equal(messages, 2);
});

void test('new submissions reject a disabled provider and use the remaining chat default', async (t) => {
	const { connect } = await fixture(t);
	const requests: string[] = [];
	const sessions = connect(({ providerId }) => {
		requests.push(providerId);
		return reply('收到');
	}, {
		...firstModel,
		providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] },
		disabledProviderIds: [firstModel.providerId],
	});
	t.after(() => sessions.dispose());
	const request = { conversationId: await sessions.createConversation(), instruction: '你好', refs: [] };
	assert.throws(() => sessions.submit(request, {}, undefined, { model: firstModel }), /所选模型已不可用/u);
	assert.deepEqual(requests, []);
	assert.equal((await sessions.submit(request).result).status, 'done');
	assert.deepEqual(requests, [secondModel.providerId]);
});

void test('queued messages keep their saved destination and need confirmation before switching services', async (t) => {
	const { connect, directory } = await fixture(t);
	const localAddress = 'http://127.0.0.1:2010/v1';
	let remoteAddress = 'https://cloud.example/v1';
	const modelConnection: NonNullable<ModelService['modelConnection']> = (providerId) => ({
		api: 'openai-completions', source: 'configured', baseUrl: providerId === firstModel.providerId ? localAddress : remoteAddress,
	});
	const received: string[] = [];
	const sessions = connect((request) => {
		received.push(request.providerId);
		return reply('已回答。');
	}, { ...firstModel, providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] } },
	undefined, { modelConnection, send: async () => assert.fail('unexpected auxiliary request') });
	t.after(() => sessions.dispose());
	const store = createConversationStore(directory);
	const id = await sessions.createConversation();
	const row = { id: 'queued-local', request: { conversationId: id, instruction: '本地分析', refs: [] },
		destination: queuedModelDestination(firstModel, modelConnection) };
	await store.enqueue(id, row);
	const unexpectedStart = () => assert.fail('queue entry was consumed before authorization');
	await assert.rejects(sessions.submitQueued(row, {}, unexpectedStart, { model: secondModel }).result, /接收方已变更/u);
	await assert.rejects(sessions.submitQueued(row, {}, unexpectedStart, { model: secondModel,
		confirmQueuedDestination: async (previous, current) => {
			assert.equal(previous?.baseUrl, localAddress);
			assert.equal(current.baseUrl, remoteAddress);
			remoteAddress = 'https://new.example/v1';
			return true;
		} }).result, /再次变更/u);
	assert.deepEqual(received, []);
	assert.deepEqual(await store.getQueued(id), [row]);
	const accepted = await sessions.submitQueued(row, {}, () => {}, { model: secondModel,
		confirmQueuedDestination: async (_previous, current) => current.baseUrl === remoteAddress }).result;
	assert.equal(accepted.status, 'done', accepted.error);
	assert.deepEqual(received, [secondModel.providerId]);
	assert.deepEqual(await store.getQueued(id), []);

	const side = sessions.createSideChat([], { parentId: id, mode: 'ask' });
	assert.throws(() => side.submit({ instruction: '转交', model: secondModel, queued: { destination: row.destination } }), /接收方与排队记录不一致/u);
	assert.throws(() => side.submit({ instruction: '旧排队消息', model: firstModel, queued: {} }), /接收方与排队记录不一致/u);
	const running = sessions.submit({ conversationId: id, instruction: '原任务', refs: [] }, {}, undefined, { model: secondModel });
	await assert.rejects(sessions.steer(running.taskId, row), /接收方与排队记录不一致/u);
	assert.equal((await running.result).status, 'done');
	assert.deepEqual(received, [secondModel.providerId, secondModel.providerId]);
});

void test('automatic review sees only the external edit diff and writing rules still go to the user', async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	const outside = join(cwd, '..', 'approval-diff.txt');
	await writeFile(outside, 'replace this\nprivate unchanged line\n');
	const turns: ToolCall[][] = [
		[{ id: 'read', name: 'Read', input: { file_path: outside, limit: 1 } }],
		[{ id: 'edit', name: 'Edit', input: { file_path: outside, old_string: 'replace this', new_string: 'updated' } }],
		[{ id: 'root-rule', name: 'Write', input: { file_path: 'AGENTS.md', content: 'Persistent rule' } }],
	];
	const reviews: string[] = [];
	const reviewIds: string[] = [];
	const human: string[] = [];
	const sessions = connect(() => {
		const calls = turns.shift();
		return calls ? reply('', calls) : reply('已完成。');
	}, firstModel, undefined, { async send(request) {
		reviews.push(request.messages[0]!.content);
		const snapshot = request.requestCapture;
		assert.ok(request.auditApprovalId);
		assert.equal(snapshot?.approvalId, request.auditApprovalId);
		reviewIds.push(request.auditApprovalId);
		assert.deepEqual(request.tools, []);
		assert.match(request.system ?? '', /Evaluate actual effects first, then authorization/u);
		return reply(reviews.length === 1 ? 'APPROVE' : 'DENY').result();
	} });
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const result = await sessions.submit({ conversationId: id, refs: [], instruction: '调整已指定的内容' }, {
		approve: async (approval) => {
			assert.equal(approval.humanRequired, true);
			human.push(approval.target);
			return false;
		},
	}, undefined, { executionMode: 'auto-review' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual(human, ['AGENTS.md']);
	assert.equal(reviews.length, 2);
	const journal = (await readFile(join(directory, id + '.jsonl'), 'utf8')).trimEnd().split('\n')
		.map((line) => JSON.parse(line) as import('../../types').ConversationEntry);
	const decisions = journal.flatMap((entry) => entry.type === 'approval' && entry.approval.decidedBy === 'auto-review'
		? [entry.approval.approvalId] : []);
	assert.deepEqual(decisions, reviewIds);
	assert.match(reviews[0]!, /approval-diff\.txt/u);
	assert.doesNotMatch(reviews[0]!, /updated|private unchanged line|Persistent rule/u);
	assert.match(reviews[1]!, /updated/u);
	assert.doesNotMatch(reviews[1]!, /private unchanged line|Persistent rule/u);
	assert.deepEqual(result.messages.filter(({ toolCallId }) => toolCallId).map(({ isError }) => Boolean(isError)), [false, true, true]);
	assert.equal(await readFile(outside, 'utf8'), 'replace this\nprivate unchanged line\n');
});

void test('allow and switch applies to the next tool in the same batch and future turns', async (t) => {
	const { cwd, connect, directory } = await fixture(t, false, true);
	await mkdir(directory, { recursive: true });
	const stateFile = join(directory, '..', 'state.json');
	const localHost = {
		secretStorage: { getSecret: () => 'fixture-profile', setSecret: () => {} },
		loadLocalStorage: () => null,
		saveLocalStorage: () => {},
	} as unknown as Parameters<typeof initializeLocalState>[1];
	const localState = await initializeLocalState(stateFile, localHost, [], directory);
	const human: string[] = [];
	const reviewed: string[] = [];
	const write = (id: string): ToolCall => ({ id, name: 'Write', input: { file_path: id + '.md', content: id } });
	const sessions = connect((request) => {
		const last = dialogMessages(request).at(-1);
		if (last?.role !== 'user') return reply('已处理。');
		const files = last.content === '切换模式' ? ['first', 'second'] : ['future'];
		return reply('', files.map(write));
	}, firstModel, undefined, { async send(request) {
		const data = JSON.parse(request.messages[0]!.content) as { operation: { target: string } };
		reviewed.push(data.operation.target);
		return reply(data.operation.target === 'second.md' ? 'DENY' : 'APPROVE').result();
	} }, false, false, false, false, undefined, localState);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const submit = (instruction: string, executionMode?: 'ask') => sessions.submit({ conversationId: id, instruction, refs: [] }, {
		approve: async (approval) => {
			human.push(approval.target);
			return { allow: true, switchMode: 'auto-review' };
		},
	}, undefined, { executionMode }).result;
	const first = await submit('切换模式', 'ask');
	assert.equal(first.status, 'done', first.error);
	assert.deepEqual(human, ['first.md']);
	assert.deepEqual(reviewed, ['second.md']);
	assert.equal(await readFile(join(cwd, 'first.md'), 'utf8'), 'first');
	await assert.rejects(access(join(cwd, 'second.md')), { code: 'ENOENT' });
	assert.equal((await submit('继续使用新模式')).status, 'done');
	assert.deepEqual(human, ['first.md']);
	assert.deepEqual(reviewed, ['second.md', 'future.md']);
	assert.equal(await readFile(join(cwd, 'future.md'), 'utf8'), 'future');
	const journal = await readFile(join(directory, id, id + '.jsonl'), 'utf8');
	assert.match(journal, /"outcome":"allow-switch-mode","decidedBy":"user","switchMode":"auto-review"/u);
	const reopened = await initializeLocalState(stateFile, localHost, [id], directory);
	assert.equal(reopened.loadExecutionMode(id), 'auto-review');
});

void test('approval in a worker changes its own running turn and other assistants only on their next turn', { timeout: 8_000 }, async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	const counters = new Map<string, number>();
	const write = (id: string): ToolCall => ({ id, name: 'Write', input: { file_path: id + '.md', content: id } });
	const sessions = connect((request) => {
		const messages = dialogMessages(request);
		if (messages.at(-1)?.role !== 'user') return reply('已处理。');
		const actor = request.sessionId ?? '';
		const count = (counters.get(actor) ?? 0) + 1;
		counters.set(actor, count);
		const prefix = actor.startsWith('child-') ? actor : 'root';
		return reply('', count === 1 ? [write(prefix + '-1'), write(prefix + '-2')] : [write(prefix + '-next')]);
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const store = createConversationStore(directory);
	const origin = { id: 'approval-seed', status: 'pending' as const, createdAt: Date.now(), updatedAt: Date.now(), request: { conversationId: id, instruction: '准备两名助手', refs: [] } };
	const children = ['child-alpha', 'child-beta'];
	await store.append(id, [
		{ type: 'start', task: origin, model: firstModel },
		{ type: 'finish', taskId: origin.id, status: 'done', turn: 0 },
		...children.map((agentId) => ({
			type: 'subagent' as const, agentId,
			record: { kind: 'create' as const, readOnly: false, agent: { id: agentId, name: agentId, role: 'worker', rootTaskId: origin.id, model: firstModel } },
		})),
	]);
	const controls = sessions.subagents!;
	const allowRoot: Array<() => void> = [];
	const human: string[] = [];
	const root = sessions.submit({ conversationId: id, instruction: '主助手正在处理', refs: [] }, {
		approve: (approval) => {
			human.push(approval.target);
			return new Promise<boolean>((resolve) => allowRoot.push(() => resolve(true)));
		},
	}, undefined, { executionMode: 'ask' });
	await controls.addInstruction(id, children[0]!, '第一位助手的任务', 'ask');
	await controls.addInstruction(id, children[1]!, '第二位助手的任务', 'ask');
	const until = async (ready: () => boolean) => {
		for (let i = 0; i < 200 && !ready(); i++) await delay(10);
		assert.ok(ready());
	};
	const card = (target: string) => controls.snapshot(id).requests.find((item) => item.kind === 'approval' && item.approval.target === target);
	await until(() => allowRoot.length === 1 && Boolean(card('child-alpha-1.md')) && Boolean(card('child-beta-1.md')));
	controls.respond(id, card('child-alpha-1.md')!.id, { allow: true, switchMode: 'full-access' });
	const child = (idOfChild: string) => controls.snapshot(id).agents.find(({ id }) => id === idOfChild);
	await until(() => child(children[0]!)?.status === 'done');
	assert.equal(await readFile(join(cwd, 'child-alpha-2.md'), 'utf8'), 'child-alpha-2');
	controls.respond(id, card('child-beta-1.md')!.id, true);
	allowRoot.shift()!();
	await until(() => allowRoot.length === 1 && Boolean(card('child-beta-2.md')));
	assert.deepEqual(human, ['root-1.md', 'root-2.md']);
	await assert.rejects(access(join(cwd, 'child-beta-2.md')), { code: 'ENOENT' });
	controls.respond(id, card('child-beta-2.md')!.id, true);
	allowRoot.shift()!();
	assert.equal((await root.result).status, 'done');
	await until(() => child(children[1]!)?.status === 'done');
	await controls.addInstruction(id, children[1]!, '第二位助手的下一轮', 'ask');
	await until(() => child(children[1]!)?.runs.length === 2 && child(children[1]!)?.status === 'done');
	assert.equal(await readFile(join(cwd, 'child-beta-next.md'), 'utf8'), 'child-beta-next');
	const next = await sessions.submit({ conversationId: id, instruction: '主助手的下一轮', refs: [] }).result;
	assert.equal(next.status, 'done', next.error);
	assert.equal(await readFile(join(cwd, 'root-next.md'), 'utf8'), 'root-next');
});

void test('write decisions and resulting side effects follow the selected mode', async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	for (const [executionMode, decision] of [
		['ask', true], ['ask', false], ['auto-review', true], ['auto-review', false], ['full-access', false],
	] as const) {
		const label = `${executionMode}-${decision}`;
		const outside = join(cwd, '..', `${label}.md`);
		const inside = `${label}.md`;
		const write = (id: string, path: string): ToolCall => ({ id, name: 'Write', input: { file_path: path, content: '新内容' } });
		const reviews: ModelRequest[] = [];
		let prompts = 0;
		let first = true;
		const sessions = connect(() => {
			if (!first) return reply('执行完毕。');
			first = false;
			return reply('', [write('inside', inside), write('outside', outside)]);
		}, firstModel, undefined, { async send(request) {
			reviews.push(request);
			return reply(decision ? 'APPROVE' : 'DENY').result();
		} });
		t.after(() => sessions.dispose());
		const id = await sessions.createConversation();
		const state = await sessions.submit({ conversationId: id, instruction: `创建 ${inside} 以及 ${outside}`, refs: [] }, {
			approve: async (operation) => {
				prompts++;
				assert.ok(operation.target.endsWith(`${label}.md`));
				return decision ? { allow: true } : { allow: false, instruction: '保留原文件。' };
			},
		}, undefined, { executionMode }).result;
		const allowed = decision || executionMode === 'full-access';
		for (const [id, path] of [['inside', join(cwd, inside)], ['outside', outside]] as const) {
			const result = state.messages.find(({ toolCallId }) => toolCallId === id);
			assert.equal(result?.isError, !allowed, result?.content);
			if (allowed) assert.equal(await readFile(path, 'utf8'), '新内容');
			else {
				await assert.rejects(access(path), { code: 'ENOENT' });
				if (executionMode === 'ask') assert.match(result?.content ?? '', /The user did not approve this operation.\nUser's follow-up instruction: 保留原文件。/u);
			}
		}
		const [saved] = (await createConversationStore(directory).load(id)).runs;
		assert.deepEqual(saved?.state.messages.find(({ toolCallId }) => toolCallId === 'inside')?.noteChange,
			allowed ? { path: inside, after: '新内容' } : undefined);
		assert.equal(saved?.state.messages.find(({ toolCallId }) => toolCallId === 'outside')?.noteChange, undefined);
		assert.equal(prompts, executionMode === 'ask' ? 2 : 0);
		assert.equal(reviews.length, executionMode === 'auto-review' ? 2 : 0);
	}
});

void test('the next model request and saved conversation use the human-edited note', async t => {
	const { cwd, connect, directory } = await fixture(t);
	const original = '项目仍在讨论。\n', proposal = '项目确定上线。\n', revision = '项目计划上线。\n';
	const file = 'draft.md';
	await writeFile(join(cwd, file), original);
	let nextTurn: string | undefined;
	const sessions = connect(request => {
		if (!request.messages.some(m => m.toolCallId === 'read-draft')) {
			return reply('', [{ id: 'read-draft', name: 'Read', input: { file_path: file } }]);
		}
		const saved = request.messages.find(m => m.toolCallId === 'edit-draft');
		if (!saved) return reply('', [{ id: 'edit-draft', name: 'Edit',
			input: { file_path: file, old_string: original, new_string: proposal } }]);
		nextTurn = saved.content;
		return reply('完成。');
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const state = await sessions.submit({ conversationId: id, instruction: '更新 draft.md 并报告最终用词', refs: [] }, {
		approve: async preview => {
			assert.ok(preview.editableNote);
			assert.equal(preview.after, proposal);
			return { allow: true, editedContent: revision };
		},
	}, undefined, { executionMode: 'ask' }).result;
	assert.equal(state.status, 'done', state.error);
	assert.ok(nextTurn && nextTurn.includes(revision));
	assert.ok(!nextTurn.includes(proposal));
	assert.equal(await readFile(join(cwd, file), 'utf8'), revision);
	const saved = (await createConversationStore(directory).load(id)).runs[0]!;
	assert.deepEqual(saved.state.messages.find(m => m.toolCallId === 'edit-draft')?.noteChange,
		{ path: file, before: original, after: revision });
});

void test('full access saves actual backup receipts with the run across reopening', async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	const file = join(cwd, '..', 'app.json');
	await writeFile(file, 'original\nkeep');
	const calls: ToolCall[] = [
		{ id: 'read', name: 'Read', input: { file_path: file } },
		{ id: 'backup', name: 'BackupFile', input: { file_path: file } },
		{ id: 'edit', name: 'Edit', input: { file_path: file, old_string: 'original', new_string: 'updated' } },
	];
	let first = true;
	const sessions = connect((request) => {
		if (!first) return reply('执行完毕。');
		first = false;
		assert.ok(request.tools.some(({ name }) => name === 'BackupFile'));
		return reply('', calls);
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const state = await sessions.submit({ conversationId: id, instruction: '备份并更新该文件。', refs: [] },
		{ approve: async () => assert.fail('Full access should run this file change directly') },
		undefined, { executionMode: 'full-access' }).result;
	assert.deepEqual(state.messages.filter(({ toolCallId }) => toolCallId).map(({ isError }) => isError), [false, false, false], state.messages.find(({ toolCallId }) => toolCallId === 'edit')?.content);
	// 受保护位置的改动在同一次操作里自动留下备份路径。
	assert.match(state.messages.find(({ toolCallId }) => toolCallId === 'edit')?.content ?? '', /Backed up the original/u);
	assert.equal(await readFile(file, 'utf8'), 'updated\nkeep');
	const [saved] = (await createConversationStore(directory).load(id)).runs;
	const receipt = saved?.state.messages.find(({ toolCallId }) => toolCallId === 'backup');
	assert.equal(receipt?.toolName, 'BackupFile');
	assert.equal(receipt?.isError, false);
	const record = JSON.parse(receipt?.content ?? '') as { source: string; backup: string };
	assert.equal(await readFile(join(cwd, record.backup), 'utf8'), 'original\nkeep');
	assert.match(record.source, /app\.json$/u);
});

void test('plan and review do not regain write permissions and review sends only its selected material', async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	const outside = join(cwd, '..', 'external.md');
	await Promise.all([writeFile(outside, 'outside secret'), writeFile(join(cwd, 'context.md'), 'vault detail'),
		writeFile(join(cwd, 'AGENTS.md'), 'vault style')]);
	const requests: ModelRequest[] = [];
	const deniedWrite = { id: 'plan-write', name: 'Write', input: { file_path: 'forbidden.md', content: 'write attempt' } };
	const planReads = [outside, 'context.md'].map((file_path, index) =>
		({ id: `plan-read-${index}`, name: 'Read', input: { file_path } }));
	const sessions = connect((request) => {
		requests.push(request);
		if (!request.messages.some(({ toolCallId }) => toolCallId === deniedWrite.id) && activeMode(request).includes('read-only Plan mode')) {
			return reply('', [deniedWrite, ...planReads]);
		}
		return reply('说完了。');
	}, firstModel);
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	await sessions.submit({ conversationId, instruction: 'unrelated prior history', refs: [] }).result;
	const plan = await sessions.submit({ conversationId, intent: 'plan', instruction: '先做计划', refs: [{ path: outside, kind: 'file' }] }, {}, undefined,
		{ executionMode: 'full-access' }).result;
	assert.equal(plan.messages.find(({ toolCallId }) => toolCallId === deniedWrite.id)?.isError, true);
	assert.equal(plan.messages.find(({ toolCallId }) => toolCallId === planReads[0]?.id)?.isError, true);
	assert.match(plan.messages.find(({ toolCallId }) => toolCallId === planReads[1]?.id)?.content ?? '', /vault detail/);
	await assert.rejects(access(join(cwd, 'forbidden.md')), { code: 'ENOENT' });
	const planRequest = requests.find((request) => activeMode(request).includes('read-only Plan mode'));
	// 计划只展示这一轮真能执行的工具，写文件等不再出现在数组里。
	const ordinary = new Set(requests[0]?.tools.map(({ name }) => name));
	assert.ok((planRequest?.tools ?? []).every(({ name }) => ordinary.has(name)));
	for (const name of ['Write', 'Edit', 'Bash', 'EnterPlanMode']) {
		assert.ok(!planRequest?.tools.some((tool) => tool.name === name), name);
	}
	const reviewMaterial = 'selected snapshot';
	await sessions.submit({ conversationId, intent: 'review', instruction: '检查事实', refs: [], reviewMaterial }, {}, undefined,
		{ executionMode: 'full-access' }).result;
	const review = requests.at(-1)!;
	assert.match(activeMode(review), /read-only note review/);
	assert.equal(review.system, planRequest?.system);
	assert.doesNotMatch(requestText(review), /vault style|unrelated prior history/);
	assert.deepEqual(review.tools, []);
	assert.equal(review.messages.length, 2);
	assert.equal(review.messages[0]?.content, '检查事实');
	assert.match(requestText(review), /selected snapshot/);
	assert.equal((await createConversationStore(directory).load(conversationId)).runs.at(-1)?.request.reviewMaterial, reviewMaterial);
	await sessions.submit({ conversationId, instruction: '下一个普通问题', refs: [] }).result;
	assert.doesNotMatch(requestText(requests.at(-1)), /selected snapshot/);
});

void test('a planned checklist stays locked until confirmed, releases stopped work and survives reopening', async (t) => {
	const { connect, directory } = await fixture(t);
	const store = createConversationStore(directory);
	const create = (subject: string, blockedBy: string[] = []): ToolCall => ({
		id: subject, name: 'TaskCreate', input: { subject, description: subject, blockedBy },
	});
	const update = (id: string, taskId: string, status: string): ToolCall => ({ id, name: 'TaskUpdate', input: { taskId, status } });
	const responses = (steps: ModelStream[], checkFirst?: (request: ModelRequest) => void) => connect((request) => {
		checkFirst?.(request);
		checkFirst = undefined;
		const next = steps.shift();
		assert.ok(next, '模型收到了意外的额外请求');
		return next;
	});
	const sessions = responses([
		reply('', [{ id: 'find-checklist', name: 'search_tools', input: { query: 'TaskCreate TaskList TaskUpdate' } }]),
		reply('', [create('核对来源'), create('整理结果', ['1']), create('复查结论', ['2'])]),
		reply('<!-- scribe-plan -->\n# 分步核对\n## 验收条件\n- 复查结论\n<!-- /scribe-plan -->'),
		reply('', [update('claim-first', '1', 'in_progress'), update('finish-first', '1', 'completed'), update('claim-second', '2', 'in_progress')]),
		reply('开始整理。'),
	], (request) => assert.doesNotMatch(requestText(request), /Shared task list/u, '空清单不注入'));
	const id = await sessions.createConversation();
	const planned = await sessions.submit({ conversationId: id, intent: 'plan', instruction: '列出核对步骤', refs: [] }).result;
	assert.equal(planned.status, 'done', planned.error);
	const plan = submittedPlan((await store.load(id)).runs.at(-1));
	assert.ok(plan);
	const states = async (conversationId: string) => (await store.chatTasks.list(conversationId)).at(-1)?.tasks.map(({ status }) => status);
	assert.deepEqual(await states(id), ['pending', 'pending', 'pending']);

	const fork = await sessions.forkConversation(id, plan.taskId);
	const bypass = responses([reply('', [update('unapproved', '1', 'in_progress')]), reply('等待确认。')]);
	const blocked = await bypass.submit({ conversationId: fork.id, instruction: '继续', refs: [] }).result;
	assert.equal(blocked.messages.find(({ toolCallId }) => toolCallId === 'unapproved')?.isError, true);
	assert.deepEqual(await states(fork.id), ['pending', 'pending', 'pending']);
	bypass.dispose();

	const run = sessions.submit(approvedPlanRequest(plan), { onEvent(event) {
		if (event.type === 'text-delta') sessions.pause(run.taskId);
	} });
	assert.equal((await run.result).status, 'interrupted');
	assert.deepEqual(await states(id), ['completed', 'stopped', 'pending']);
	sessions.dispose();
	const reopened = responses([
		reply('', [update('reclaim-second', '2', 'in_progress'), update('finish-second', '2', 'completed'),
			update('claim-third', '3', 'in_progress'), update('finish-third', '3', 'completed')]),
		reply('已复查。'),
	], (request) => {
		assert.match(requestText(request), /Shared task list for this conversation[\s\S]*"subject":"整理结果"[\s\S]*"blockedBy":\["1"\]/u);
		assert.match(JSON.stringify(request.tools.find(({ name }) => name === 'TaskList')?.inputSchema.properties), /"taskId"/u);
	});
	const resumed = await reopened.resume(id, run.taskId).result;
	assert.equal(resumed.status, 'done', resumed.error);
	assert.deepEqual(await states(id), ['completed', 'completed', 'completed']);
	assert.deepEqual(await states(fork.id), ['pending', 'pending', 'pending']);
	reopened.dispose();
});

const goalEndpoint = 'https://model.example/v1/chat/completions';

function confirmGoalEndpoint(request: ModelRequest, address = goalEndpoint + '?route=original-private-query') {
	return confirmModelRequest(new URL(address), { beforeSend: request.beforeSend, controller: new AbortController() });
}

function atGoalEndpoint(request: ModelRequest, stream: ModelStream): ModelStream {
	return { ...stream, async *[Symbol.asyncIterator]() {
		await confirmGoalEndpoint(request);
		yield* stream;
	} };
}

void test('a confirmed plan keeps its attachments and a structured goal report survives reopening with checked evidence', async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	const source = '会议.md';
	const index = '索引.md';
	const body = '# 整理会议纪要\n\n## 执行范围\n- 核对会议日期并生成索引。\n\n## 验收条件\n- 核对 [[会议.md]] 的会议日期\n- 生成 [[索引.md]]';
	await writeFile(join(cwd, source), '# 会议\n\n日期是 11 月 23 日。\n\n附录：无关会议段落不应外发。\n');
	const write = { id: 'index-write', name: 'Write', input: { file_path: index, content: '# 会议索引\n\n[[会议.md]]' } };
	const read = { id: 'source-read', name: 'Read', input: { file_path: source } };
	const reportDate = { id: 'report-date', name: reportGoalToolName, input: { intent: '报告日期核对结果',
		checks: [{ criterion: 1, evidence: '日期是 11 月 23 日', notePaths: [source] }], remaining: ['生成 [[索引.md]]'] } };
	const reportIndex = { id: 'report-index', name: reportGoalToolName, input: { intent: '报告索引核对结果',
		checks: [{ criterion: 2, evidence: '索引包含会议纪要链接', notePaths: [index] }], remaining: [] } };
	const outOfScopeReport = { ...reportDate, id: 'out-of-scope-report' };
	const invalidReport = { ...reportDate, id: 'invalid-report', input: { ...reportDate.input, checks: [{ criterion: 3, evidence: '错误编号' }] } };
	const duplicateReport = { ...reportDate, id: 'duplicate-report', input: { ...reportDate.input, remaining: [], blocked: '不应覆盖已登记报告' } };
	let outputLegacyReport = false;
	const stream = (request: ModelRequest) => {
		const mode = activeMode(request);
		const reportTool = request.tools.find(({ name }) => name === reportGoalToolName);
		if (mode.includes('read-only Plan mode')) {
			// 计划里不再展示执行不了的写入工具。
			assert.ok(!request.tools.some(({ name }) => name === 'Write'));
			assert.equal(reportTool, undefined);
			return reply(`<!-- scribe-plan -->\n${body}\n<!-- /scribe-plan -->`);
		}
		const userIndex = request.messages.findLastIndex(({ role, content }) => role === 'user' && Boolean(content));
		const user = request.messages[userIndex];
		const currentUser = user ? promptText(user) : '';
		const currentResults = request.messages.slice(userIndex);
		if (!mode.includes('automatic execution round for the chat goal')) {
			assert.equal(reportTool, undefined);
			assert.ok(currentUser.includes(body));
			assert.ok(currentUser.includes('原始引文'));
			const outOfScope = currentResults.find(({ toolCallId }) => toolCallId === outOfScopeReport.id);
			if (!outOfScope) return reply('', [outOfScopeReport]);
			assert.equal(outOfScope.isError, true);
			return request.messages.some(({ toolCallId }) => toolCallId === write.id) ? reply('索引已生成。') : reply('', [write]);
		}
		assert.ok(reportTool);
		assert.deepEqual(reportTool.inputSchema.required, ['checks', 'remaining', 'intent']);
		assert.ok(currentUser.includes(body));
		assert.ok(currentUser.includes('原始引文'));
		if (!currentUser.includes('Verified in previous round')) {
			if (!currentResults.some(({ toolCallId }) => toolCallId === read.id)) return reply('', [read]);
			if (outputLegacyReport) return reply('日期已核对。\n<!-- scribe-goal-report: ' + JSON.stringify(reportDate.input) + ' -->');
			const recorded = currentResults.find(({ toolCallId }) => toolCallId === reportDate.id);
			if (!recorded) return reply('', [invalidReport, reportDate, duplicateReport]);
			assert.equal(currentResults.find(({ toolCallId }) => toolCallId === invalidReport.id)?.isError, true);
			assert.equal(currentResults.find(({ toolCallId }) => toolCallId === duplicateReport.id)?.isError, true);
			assert.equal(recorded.isError, false);
			return reply('日期已核对。');
		}
		assert.ok(currentUser.includes('日期是 11 月 23 日'));
		const readIndex = { id: 'index-read', name: 'Read', input: { file_path: index } };
		if (!currentResults.some(({ toolCallId }) => toolCallId === readIndex.id)) return reply('', [readIndex]);
		return currentResults.some(({ toolCallId, isError }) => toolCallId === reportIndex.id && !isError)
			? reply('索引已核对。') : reply('', [reportIndex]);
	};
	let reviews = 0;
	const sessions = connect((request) => atGoalEndpoint(request, stream(request)), firstModel, undefined, {
		async send(request) {
			await confirmGoalEndpoint(request);
			assert.deepEqual(request.tools, []);
			assert.deepEqual([request.providerId, request.model], [firstModel.providerId, firstModel.model]);
			const material = request.messages[0]!.content;
			assert.match(material, /日期是 11 月 23 日/u);
			assert.match(material, /会议索引/u);
			assert.equal((JSON.parse(material) as {notes: Record<string, {whole: boolean}[]>}).notes[source]?.[0]?.whole, false);
			assert.doesNotMatch(material, /原始引文|scribe-goal-report|fixture-vault-config|Verified in previous round|无关会议段落不应外发/u);
			reviews++;
			return reply('["日期是 11 月 23 日","[[会议.md]]"]').result();
		},
	}, false, false, true);
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const store = createConversationStore(directory);
	const sourceRequest = { conversationId, instruction: '整理会议纪要', refs: [
		{ path: source, kind: 'file' as const }, { path: join(cwd, '..', 'other.md'), kind: 'file' as const, addedExternal: true as const },
	], chatQuotes: ['原始引文'], skillNotePaths: [source] };
	await sessions.submit({ ...sourceRequest, intent: 'plan' }, {}, undefined, { executionMode: 'full-access' }).result;
	await assert.rejects(access(join(cwd, index)), { code: 'ENOENT' });
	const savedPlan = (await store.load(conversationId)).runs.at(-1)!;
	assert.equal(submittedPlan({ ...savedPlan, state: { ...savedPlan.state, status: 'partial' } }), undefined);
	const plan = submittedPlan(savedPlan);
	assert.ok(plan);
	assert.deepEqual(plan.criteria, ['核对 [[会议.md]] 的会议日期', '生成 [[索引.md]]']);
	const approved = approvedPlanRequest(plan);
	assert.equal(approved.intent, undefined);
	assert.deepEqual(approved.refs, [{ path: source, kind: 'file' }]);
	assert.deepEqual(approved.skillNotePaths, [source]);
	await sessions.submit(approved, { approve: async ({ target }) => {
		assert.equal(target, index);
		return true;
	} }, undefined, { executionMode: 'ask' }).result;
	assert.match(await readFile(join(cwd, index), 'utf8'), /\[\[会议\.md\]\]/u);

	const goal: ChatGoal = { objective: plan.title, status: 'active', usedRounds: 0, totalRounds: 0,
		criteria: plan.criteria, plan: plan.markdown, refs: plan.request.refs, chatQuotes: plan.request.chatQuotes };
	await store.saveGoal(conversationId, goal);
	const runGoal = (value: ChatGoal) => sessions.submit({ conversationId, instruction: value.objective, refs: value.refs ?? [],
		chatQuotes: value.chatQuotes, goalRound: true, goalContext: goalRoundInstruction(value) }, {}, undefined, { executionMode: 'ask', goal: value }).result;
	const firstRound = await runGoal(goal);
	const checkpoint = finishGoalRound({ ...goal, usedRounds: 1, totalRounds: 1 }, firstRound);
	const savedRound = (await createConversationStore(directory).load(conversationId)).runs.at(-1)!.state;
	assert.equal(savedRound.messages.at(-1)?.content, '日期已核对。');
	assert.ok(savedRound.messages.some(({ toolCallId, isError }) => toolCallId === reportDate.id && isError === false));
	assert.equal(checkpoint.status, 'active');
	assert.equal(checkpoint.progress?.checks.length, 1);
	assert.deepEqual(checkpoint.progress?.remaining, ['生成 [[索引.md]]']);
	await store.saveGoal(conversationId, checkpoint);
	const restored = restoreChatGoal(await createConversationStore(directory).loadGoal(conversationId));
	assert.ok(restored);
	assert.equal(restored.status, 'paused');
	assert.deepEqual(restored.progress, checkpoint.progress);
	const resumed = { ...restored, status: 'active' as const, usedRounds: 1, totalRounds: 2 };
	const result = await runGoal(resumed);
	const completed = finishGoalRound(resumed, result, result.goalReview);
	assert.equal(reviews, 1);
	assert.deepEqual((await store.load(conversationId)).runs.at(-1)?.state.auxiliaryUsage?.map(({kind}) => kind), ['goal-review']);
	assert.equal(completed.status, 'complete');
	assert.equal(completed.progress?.checks.length, 2);

	outputLegacyReport = true;
	const unconfirmed = await runGoal(goal);
	assert.equal(unconfirmed.messages.at(-1)?.goalReportRequired, true);
	assert.deepEqual(finishGoalRound(goal, unconfirmed).progress?.checks, []);
	const reopened = (await createConversationStore(directory).load(conversationId)).runs.at(-1)!.state;
	assert.deepEqual(finishGoalRound(goal, reopened).progress?.checks, []);
});

for (const scenario of ['approved', 'unsupported', 'rejected', 'failed', 'stopped', 'redirected', 'query-changed', 'changed'] as const) {
	void test(`semantic goal review keeps the original recipient, evidence scope and usage when ${scenario}`, async (t) => {
		const { cwd, connect, directory } = await fixture(t);
		const path = '报告.md';
		const criterion = '说明报告为何适合初学者。';
		const goal: ChatGoal = { objective: criterion, criteria: [criterion], refs: [{ path, lines: [2, 2] }],
			status: 'active', usedRounds: 1, totalRounds: 1 };
		const writeSource = (body: string) => writeFile(join(cwd, path), '隐藏行 A\n' + body + '\n隐藏行 B\n');
		await writeSource('先举例再介绍术语。');
		const report = '主助手的自述。\n<!-- scribe-goal-report: ' + JSON.stringify({
			checks: [{criterion: 1, evidence: '主助手声称验收通过', notePaths: [path]}], remaining: [],
		}) + ' -->';
		let sent = 0;
		let reviewing!: () => void;
		const started = new Promise<void>((resolve) => { reviewing = resolve; });
		let finish!: () => void;
		const release = new Promise<void>((resolve) => { finish = resolve; });
		const sessions = connect((request) => atGoalEndpoint(request, request.messages.at(-1)?.toolCallId === 'read-goal-proof'
			? reply(report) : reply('', [{ id: 'read-goal-proof', name: 'Read', input: { file_path: path } }])), firstModel, undefined, {
			async send(request, receipt) {
				await confirmGoalEndpoint(request, scenario === 'redirected' ? goalEndpoint + '/unexpected'
					: scenario === 'query-changed' ? goalEndpoint + '?route=another-private-query' : undefined);
				sent++;
				const payload = request.messages[0]!.content;
				assert.deepEqual(request.tools, []);
				assert.equal(request.messages.length, 1);
				assert.match(payload, /先举例再介绍术语。/u);
				assert.doesNotMatch(payload, /隐藏行|主助手|资料之外的引文|private-query/u);
				assert.equal(request.maxRetries, 0);
				receipt?.({ reportedUsage: {input: 5} });
				if (scenario === 'failed') throw new Error('服务暂不可用');
				if (scenario === 'stopped') { reviewing(); await release; }
				if (scenario === 'changed') await writeSource('材料已经变化');
				return reply(scenario === 'unsupported' ? '["并不存在的引语"]' : scenario === 'rejected' ? '[null]' : '["先举例再介绍术语。"]').result();
			},
		});
		t.after(() => sessions.dispose());
		const id = await sessions.createConversation();
		const request = { conversationId: id, instruction: criterion, refs: goal.refs!, chatQuotes: ['资料之外的引文'] };
		await sessions.submit(request, {}, undefined, { goal }).result;
		assert.equal(sent, 0, '普通聊天不能启动独立验收');
		// 私有历史会与后续目标共享同一模型，但不会进入辅助请求。
		const run = sessions.submit({ ...request, goalRound: true, goalContext: goalRoundInstruction(goal) }, {}, undefined, { goal });
		if (scenario === 'stopped') {
			await Promise.race([started, run.result.then(() => assert.fail('未启动目标验收'))]);
			await sessions.cancel(run.taskId);
		}
		const result = await run.result;
		if (scenario === 'stopped') {
			const beforeReply = (await createConversationStore(directory).load(id)).runs.at(-1)?.state.auxiliaryUsage;
			assert.deepEqual(beforeReply?.map(({ kind, reportedUsage, reportStatus }) => ({ kind, reportedUsage, reportStatus })),
				[{ kind: 'goal-review', reportedUsage: { input: 5 }, reportStatus: 'reported' }]);
			finish();
		}
		assert.equal(sent, scenario === 'redirected' || scenario === 'query-changed' ? 0 : 1);
		const next = finishGoalRound(goal, result, result.goalReview);
		assert.equal(next.status, scenario === 'approved' ? 'complete' : 'paused');
		if (scenario !== 'approved' && scenario !== 'stopped') assert.equal(next.reason, 'verification');
		const usage = (await createConversationStore(directory).load(id)).runs.at(-1)?.state.auxiliaryUsage;
		assert.equal(usage?.length ?? 0, sent);
		if (sent) { assert.equal(usage?.[0]?.kind, 'goal-review'); assert.equal(usage?.[0]?.reportedUsage?.input, 5); }
	});
}

void test('goal review verifies each cited note and the actual exit status of a named foreground command', async (t) => {
	const {cwd, connect} = await fixture(t);
	const paths = ['甲.md', '乙.md'];
	await Promise.all(paths.map((path, i) => writeFile(join(cwd, path), ['甲的原文', '乙的原文'][i]! + '\n')));
	const command = 'test -f 甲.md';
	const criteria = ['两篇笔记都应说明结论。', '运行「test -f 甲.md」应成功。'];
	const goal: ChatGoal = {objective: '复核产物', criteria, status: 'active', usedRounds: 1, totalRounds: 1};
	const calls = [...paths.map((path, i) => ({id: 'proof' + i, name: 'Read', input: {file_path: path}})),
		{id: 'check-note', name: 'Bash', input: {command}}];
	const report = '全部完成。\n<!-- scribe-goal-report: ' + JSON.stringify({checks: [
		{criterion: 1, evidence: '两个结论已经核对', notePaths: paths}, {criterion: 2, evidence: '运行测试通过'},
	], remaining: []}) + ' -->';
	let enough = false;
	let reviewed = 0;
	const sessions = connect((request) => atGoalEndpoint(request,
		request.messages.at(-1)?.toolCallId === 'check-note' ? reply(report) : reply('', calls)), firstModel, undefined, {
		async send(request) {
			await confirmGoalEndpoint(request);
			const evidence = JSON.parse(request.messages[0]!.content) as {commands: unknown; answer?: string; notes: Record<string,{whole: boolean}[]>};
			assert.deepEqual(evidence.commands, []);
			assert.equal(evidence.answer, undefined);
			assert.ok(evidence.notes['甲.md']?.[0]?.whole && evidence.notes['乙.md']?.[0]?.whole);
			reviewed++;
			return reply(JSON.stringify([[enough ? '甲的原文' : '乙的原文', '乙的原文']])).result();
		},
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const run = () => sessions.submit({conversationId: id, instruction: goal.objective, refs: [], goalRound: true, goalContext: goalRoundInstruction(goal)},
		{approve: async () => true}, undefined, {goal, executionMode: 'full-access'}).result;
	const first = await run();
	assert.equal(first.goalReview, 'needs-evidence');
	enough = true;
	const second = await run();
	assert.equal(second.goalReview, 'passed');
	assert.equal(reviewed, 2);
});

void test('自动目标按真实前台退出回执本地验收，失败或其他目录的回执不能完成目标', async (t) => {
	const { cwd, connect } = await fixture(t);
	await mkdir(join(cwd, 'other'));
	await writeFile(join(cwd, 'marker'), 'root');
	await writeFile(join(cwd, 'other', 'marker'), 'other');
	let command = '';
	let workdir: string | undefined;
	let mainCalls = 0;
	const sessions = connect((request) => {
		mainCalls++;
		assert.ok(!request.tools.some(({ name }) => name === 'ReportGoal'));
		const receipt = request.messages.find(({ toolCallId }) => toolCallId === 'exec');
		if (!receipt) return atGoalEndpoint(request, reply('', [{ id: 'exec', name: 'Bash', input: { command, ...(workdir && { cwd: workdir }) } }]));
		return atGoalEndpoint(request, reply('已执行。'));
	}, firstModel, undefined, { send: () => assert.fail('机械验收不应发起额外模型请求') });
	t.after(() => sessions.dispose());
	for (const [cmd, directory, expected] of [
		['test -f marker', undefined, 'complete'],
		['test -f absent', undefined, 'paused'],
		['test -f marker', 'other', 'paused'],
	] as const) {
		command = cmd;
		workdir = directory;
		const criteria = [`运行「${cmd}」应成功。`];
		const goal: ChatGoal = { objective: '运行校验', criteria, status: 'active', usedRounds: 1, totalRounds: 1 };
		const id = await sessions.createConversation();
		const result = await sessions.submit({ conversationId: id, instruction: goal.objective, refs: [], goalRound: true, goalContext: goalRoundInstruction(goal) },
			{}, undefined, { goal, executionMode: 'full-access' }).result;
		assert.equal(result.goalReview, expected === 'complete' ? 'passed' : 'needs-evidence');
		assert.equal(finishGoalRound(goal, result, result.goalReview).status, expected);
	}
	assert.equal(mainCalls, 6);
});

void test('a goal consisting of one exact command executes and reports without a model request', async (t) => {
	const { connect } = await fixture(t);
	// 目标命令按设置里的偏好选择命令行工具，Windows 默认是 PowerShell；这里写的是 bash 命令。
	const sessions = connect(() => assert.fail('命令回执应由应用直接交付'),
		{ ...firstModel, shellPreference: 'bash' }, undefined, { send: () => assert.fail('本地验收不应发送额外模型请求') });
	t.after(() => sessions.dispose());
	for (const exit of [0, 1]) {
		const command = `test ${exit} = 0`;
		const instruction = `运行「${command}」应成功。`;
		const goal: ChatGoal = { objective: instruction, criteria: [instruction], status: 'active', usedRounds: 1, totalRounds: 1 };
		const conversationId = await sessions.createConversation();
		const result = await sessions.submit({ conversationId, instruction, refs: [], goalRound: true, goalContext: goalRoundInstruction(goal) },
			{}, undefined, { goal, executionMode: 'full-access' }).result;
		assert.equal(result.status, 'done', result.error);
		assert.equal(result.messages.filter(({ role }) => role === 'tool').length, 1);
		assert.equal(result.messages.find(({ role }) => role === 'tool')?.execution?.exitCode, exit);
		assert.equal(result.messages.at(-1)?.content, `前台命令已结束，退出码为 ${exit}。`);
		assert.equal(finishGoalRound(goal, result, result.goalReview).status, exit === 0 ? 'complete' : 'paused');
	}
});

void test('同一聊天的两个观察者只启动一轮原样命令，验收完成时任务记录和目标均已落盘', { timeout: 15_000 }, async t => {
	const { connect, directory } = await fixture(t);
	const sessions = connect(() => assert.fail('原样命令无需主模型'), { ...firstModel, shellPreference: 'bash' },
		undefined, { send: () => assert.fail('命令退出码无需模型复核') });
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const objective = '运行「test 1 = 1」应成功。';
	const { goals } = sessions;
	const start = t.mock.fn((goal: ChatGoal) => sessions.submit({
		conversationId, instruction: objective, refs: [], goalRound: true, goalContext: goalRoundInstruction(goal),
	}, {}, undefined, { goal, executionMode: 'full-access' }).result);
	const watch = () => goals.attach(conversationId, { open: true, canContinue: true, start });
	const first = watch(), second = watch();
	const waitFor = (ready: () => boolean) => new Promise<void>(resolve => {
		const unsubscribe = goals.subscribe(conversationId, () => { if (ready()) { unsubscribe(); resolve(); } });
		if (ready()) { unsubscribe(); resolve(); }
	});
	await waitFor(() => goals.snapshot(conversationId).ready);
	assert.ok(await goals.create(conversationId, { objective, criteria: [objective], status: 'active', usedRounds: 0, totalRounds: 0 }));
	await waitFor(() => goals.snapshot(conversationId).goal?.status === 'complete');
	first.detach();
	second.detach();
	const reopened = createConversationStore(directory);
	const runs = (await reopened.load(conversationId)).runs;
	assert.equal(start.mock.callCount(), 1);
	assert.equal(runs.length, 1);
	assert.equal(runs[0]?.state.status, 'done');
	assert.equal(runs[0]?.state.messages.find(message => message.role === 'tool')?.execution?.exitCode, 0);
	assert.equal((await reopened.loadGoal(conversationId))?.status, 'complete');
});

void test('mechanical goal completion checks the current note locally before accepting the earlier receipt', async (t) => {
	const { cwd, connect } = await fixture(t);
	const path = '校验.md';
	const criterion = '[[校验.md]] 的标题应为「交付」';
	const goal: ChatGoal = {objective: criterion, criteria: [criterion], status: 'active', usedRounds: 1, totalRounds: 1};
	const report = '已检查。\n<!-- scribe-goal-report: ' + JSON.stringify({
		checks: [{criterion: 1, evidence: '标题为交付', notePaths: [path]}], remaining: [],
	}) + ' -->';
	let change = true;
	let calls = 0;
	const sessions = connect((request) => {
		const read = request.messages.at(-1)?.toolCallId === 'heading';
		const stream = atGoalEndpoint(request, read ? reply(report) : reply('', [{id: 'heading', name: 'Read', input: {file_path: path}}]));
		return { ...stream, async *[Symbol.asyncIterator]() {
			if (change && read) await writeFile(join(cwd, path), '# 已由用户更改\n');
			yield* stream;
		} };
	}, firstModel, undefined, { send: () => { calls++; throw new Error('unexpected remote check'); } });
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	for (change of [true, false]) {
		await writeFile(join(cwd, path), '# 交付\n');
		const result = await sessions.submit({conversationId: id, instruction: criterion, refs: [], goalRound: true, goalContext: goalRoundInstruction(goal)},
			{}, undefined, {goal}).result;
		assert.equal(finishGoalRound(goal, result, result.goalReview).status, change ? 'paused' : 'complete');
	}
	assert.equal(calls, 0);
});

void test('a whole-note semantic criterion keeps both paragraphs or pauses if the complete evidence is too long', async (t) => {
	const {cwd, connect} = await fixture(t);
	const path = '稿件.md';
	const criterion = '确认全文的日期口径一致。';
	const goal: ChatGoal = {objective: criterion, status: 'active', criteria: [criterion], usedRounds: 1, totalRounds: 1};
	const report = '已检查。\n<!-- scribe-goal-report: ' + JSON.stringify({checks: [
		{criterion: 1, evidence: '「日期为三日」', notePaths: [path]},
	], remaining: []}) + ' -->';
	let reviews = 0;
	const sessions = connect((request) => atGoalEndpoint(request, dialogMessages(request).at(-1)?.toolCallId === 'read-all'
		? reply(report) : reply('', [{id: 'read-all', name: 'Read', input: {file_path: path}}])), firstModel, undefined, {
		async send(request) {
			await confirmGoalEndpoint(request);
			reviews++;
			assert.match(request.messages[0]!.content, /日期为三日/u);
			assert.match(request.messages[0]!.content, /文末写作二日/u);
			return reply('[null]').result();
		},
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	for (const filler of ['', '大量其余内容'.repeat(1200)]) {
		await writeFile(join(cwd, path), '日期为三日。\n\n' + filler + '文末写作二日。');
		const result = await sessions.submit({conversationId: id, instruction: criterion, refs: [], goalRound: true, goalContext: goalRoundInstruction(goal)},
			{}, undefined, {goal}).result;
		assert.equal(result.goalReview, 'needs-evidence');
	}
	assert.equal(reviews, 1);
});

void test('goal work stops while a tool waits for the user and resumes for actual work', async (t) => {
	const { cwd, connect } = await fixture(t);
	const output = join(cwd, '..', 'goal-output.md');
	const transitions: boolean[] = [];
	let working = false;
	let prompted = false;
	const sessions = connect((request) => {
		assert.equal(working, true);
		return request.messages.some(({ toolCallId }) => toolCallId === 'goal-output') ? reply('已生成笔记。')
			: reply('', [{ id: 'goal-output', name: 'Write', input: { file_path: output, content: '# 结果' } }]);
	});
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const run = sessions.submit({ conversationId, instruction: '生成笔记', refs: [], goalRound: true }, {
		onWork: (_taskId, active) => {
			working = active;
			transitions.push(active);
		},
		approve: async () => {
			prompted = true;
			assert.equal(working, false);
			return true;
		},
	}, undefined, { executionMode: 'ask' });
	await run.result;
	assert.equal(prompted, true);
	assert.equal(await readFile(output, 'utf8'), '# 结果');
	assert.deepEqual(transitions, [true, false, true, false, true, false, true, false]);
});

void test('each question reads only the vault root writing rules with or without attachments', async (t) => {
	const { cwd, connect, ruleLookups, setActiveNote } = await fixture(t);
	await mkdir(join(cwd, '会议/项目'), { recursive: true });
	await Promise.all(Object.entries({
		'AGENTS.md': '全库用短段落。',
		'会议/AGENTS.md': '会议用项目符号。',
		'会议/项目/AGENTS.md': '项目会议结尾列出负责人。',
		'会议/项目/纪要.md': '会议记录。',
	}).map(([path, content]) => writeFile(join(cwd, path), content)));
	const requests: ModelRequest[] = [];
	const sessions = connect((request) => {
		requests.push(request);
		return reply('已完成。');
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const ask = async (options: Partial<Pick<TaskRequest, 'refs'>> = {}) => {
		const run = await sessions.submit({ conversationId: id, instruction: '请整理内容。', refs: [], ...options }).result;
		assert.equal(run.status, 'done', run.error);
		return requests.at(-1)!;
	};

	setActiveNote('会议/项目/纪要.md');
	const meeting = await ask({ refs: [{ path: '会议/项目/纪要.md' }] });
	assert.match(requestText(meeting), /<project-rules>[\s\S]*全库用短段落/u);
	assert.doesNotMatch(requestText(meeting), /会议用项目符号|列出负责人/u);
	assert.doesNotMatch(meeting.system ?? '', /全库用短段落/u);

	const noAttachment = await ask();
	assert.match(requestText(noAttachment), /<project-rules>[\s\S]*全库用短段落/u);
	assert.doesNotMatch(requestText(noAttachment), /会议用项目符号|列出负责人/u);

	await writeFile(join(cwd, 'AGENTS.md'), '全库改用表格。');
	const edited = await ask({ refs: [{ path: '会议', kind: 'folder' }] });
	assert.match(requestText(edited), /<project-rules>[\s\S]*全库改用表格/u);
	assert.doesNotMatch(requestText(edited), /会议用项目符号/u);
	assert.equal(edited.system, meeting.system);

	await writeFile(join(cwd, 'AGENTS.md'), '');
	assert.doesNotMatch(requestText(await ask()), /全库改用表格|会议用项目符号|列出负责人/u);
	assert.deepEqual([...new Set(ruleLookups)], ['AGENTS.md']);
});

void test('writing rules cannot be loaded by following a symlink outside the vault', { skip: process.platform === 'win32' }, async (t) => {
	const { cwd, connect, ruleReads } = await fixture(t);
	const external = join(cwd, '..', '外部规则.md');
	await writeFile(external, '不发送这个外部规则。');
	await symlink(external, join(cwd, 'AGENTS.md'));
	const requests: ModelRequest[] = [];
	const sessions = connect((request) => {
		requests.push(request);
		return reply('已完成。');
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const run = await sessions.submit({ conversationId: id, instruction: '请整理内容。', refs: [] }).result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(requests.length, 1);
	assert.deepEqual(ruleReads, []);
	assert.doesNotMatch(JSON.stringify(requests), /不发送这个外部规则/u);
});

void test('a long chat keeps its confirmed decision locally and counts actual automatic reviews', async (t) => {
	const { cwd, connect } = await fixture(t);
	const path = '资料/交付纪要.md';
	const allowed = join(cwd, '..', '审核可读.md');
	const denied = join(cwd, '..', '审核拒绝.md');
	await mkdir(join(cwd, '资料'));
	await writeFile(join(cwd, path), '# 交付会\n交付批次为「银杏-27」。\n原始记录编号 RAW-NOTE-42。\n');
	await writeFile(allowed, '通过审核的示例材料。');
	await writeFile(denied, '拒绝后不得读取的示例材料。');
	const read: ToolCall = { id: 'summary-source-read', name: 'Read', input: { file_path: path } };
	const reviewedRead = (target: string): ToolCall => ({ id: 'reviewed-read', name: 'Read', input: { file_path: target } });
	const readPrompt = '读取这篇纪要并核对批次。';
	const decisionPrompt = '我确认沿用上一轮纪要里敲定的交付决定，待办由周宁复核清单。';
	const recallPrompt = '我们早先定的交付批次是什么？注明出处和剩余事项。';
	const captured: ModelRequest[] = [];
	const summarized: ModelRequest[] = [];
	const reviewed: ModelRequest[] = [];
	let recalls = 0;
	const beforeReview = { reportedUsage: { prompt: 135, input: 100, cacheRead: 30, cacheWrite: 5, output: 20 }, total: 0.125 };
	const afterReview = { reportedUsage: { prompt: 250, input: 200, cacheRead: 40, cacheWrite: 10, output: 30 }, total: 0.25 };
	const approvedUsage = { reportedUsage: { prompt: 100, input: 70, cacheRead: 25, cacheWrite: 5, output: 5 }, total: 0.0625 };
	const deniedUsage = { reportedUsage: { prompt: 65, input: 60, cacheRead: 5, output: 7 } };
	const service: Pick<ModelService, 'send' | 'contextLimits'> = {
		contextLimits: () => ({ contextWindow: 18_000, maxTokens: 1_024 }),
		async send(request) {
			if (request.system?.includes('You are reviewing one pending tool call')) {
				reviewed.push(request);
				const { operation } = JSON.parse(request.messages[0]!.content) as { operation: { kind: string; target: string } };
				assert.equal(operation.kind, 'access');
				return operation.target.endsWith('审核可读.md')
					? reply('APPROVE', [], approvedUsage).result() : reply('DENY', [], deniedUsage).result();
			}
			summarized.push(request);
			return assert.fail('已确认的决定应在本地保留');
		},
	};
	const stream = (request: ModelRequest) => {
		captured.push(request);
		const latest = dialogMessages(request).at(-1);
		if (latest?.role === 'tool' && latest.toolCallId === read.id) {
			assert.match(latest.content, /银杏-27[\s\S]*RAW-NOTE-42/u);
			return reply('已核对纪要。');
		}
		if (latest?.content.startsWith(readPrompt)) return reply('', [read]);
		if (latest?.content.startsWith('写一段无关示例')) return reply('LARGE-FILLER '.repeat(1_000));
		if (latest?.content === recallPrompt) return reply('', [reviewedRead(++recalls === 1 ? allowed : denied)], beforeReview);
		if (latest?.role === 'tool' && latest.toolCallId === 'reviewed-read') {
			assert.equal(latest.isError, recalls !== 1);
			if (recalls === 1) assert.match(latest.content, /通过审核的示例材料/u);
			else assert.doesNotMatch(latest.content, /拒绝后不得读取的示例材料/u);
			const summary = request.messages.map(promptText).find((text) => text.includes('Earlier conversation summary (reference only)')) ?? '';
			assert.doesNotMatch(summary, /LARGE-FILLER/u);
			const batch = /交付批次为「([^」]+)」/u.exec(summary)?.[1];
			const source = /资料\/[^\s（]+\.md/u.exec(summary)?.[0];
			const pending = /待办由([^。]+)。/u.exec(summary)?.[1];
			return reply(batch && source && pending ? `交付批次是${batch}，见 [[${source}]]。还需${pending}。` : '找不到旧决定。', [], afterReview);
		}
		return reply('简短回答。');
	};
	const sessions = connect(stream, firstModel, undefined, service);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const intents: string[] = [];
	const ask = async (session: typeof sessions, instruction: string, extra: Partial<Pick<TaskRequest, 'refs'>> = {}) => {
		const state = await session.submit({ conversationId: id, instruction, refs: [], ...extra }, {
			onEvent(event) { if (event.type === 'model-intent') intents.push(event.intent); },
		}, undefined,
			{ executionMode: 'auto-review' }).result;
		assert.equal(state.status, 'done', state.error);
		return state;
	};
	await ask(sessions, '写一段无关示例甲。');
	await ask(sessions, '写一段无关示例乙。');
	await ask(sessions, '请简短回答。');
	assert.equal(captured.at(-1)?.messages.some(({ content }) => content === '写一段无关示例甲。'), false);
	assert.equal(summarized.length, 0, '裁掉无关轮次不应调用模型做摘要');

	await ask(sessions, readPrompt, { refs: [{ path }] });
	await ask(sessions, decisionPrompt);
	assert.equal(summarized.length, 0, '决定仍保留在普通历史中时不应调用摘要');
	await ask(sessions, '写一段无关示例丙。');
	assert.equal(summarized.length, 0, '追问前尚未裁掉用户确认的决定');
	const recalled = await ask(sessions, recallPrompt);
	assert.equal(recalled.messages.at(-1)?.content, '交付批次是银杏-27，见 [[资料/交付纪要.md]]。还需周宁复核清单。');
	assert.match(requestText(captured.at(-1)), /Earlier conversation summary[\s\S]*银杏-27/u);
	assert.doesNotMatch(intents.join('\n'), /正在整理较早对话里的决定和待办/u);
	assert.equal(summarized.length, 0);
	assert.equal(reviewed.length, 1);
	assert.deepEqual(recalled.auxiliaryUsage?.map(({ kind, reportedUsage, cost }) => ({ kind, reportedUsage, cost })), [
		{ kind: 'review', reportedUsage: approvedUsage.reportedUsage, cost: approvedUsage.total },
	]);
	const usage = runUsage(recalled);
	assert.ok(usage);
	assert.deepEqual(usage.byKind, {
		main: { count: 2, prompt: 385, input: 300, cacheRead: 70, cacheWrite: 15, output: 50, total: 435, hit: 70 / 385, cost: 0.375 },
		review: { count: 1, prompt: 100, input: 70, cacheRead: 25, cacheWrite: 5, output: 5, total: 105, hit: 0.25, cost: 0.0625 },
		summary: undefined,
	});
	assert.deepEqual({ count: usage.count, input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
		output: usage.output, total: usage.total, hit: usage.hit, cost: usage.cost },
	{ count: 3, input: 370, cacheRead: 95, cacheWrite: 20, output: 55, total: 540, hit: 95 / 485, cost: 0.4375 });
	sessions.dispose();

	const reopened = connect(stream, firstModel, undefined, service);
	t.after(() => reopened.dispose());
	const saved = await reopened.openConversation(id);
	assert.ok(saved);
	assert.ok(saved.runs.some(({ state }) => state.messages.some(({ content }) => content.includes('RAW-NOTE-42'))));
	const savedRecall = saved.runs.at(-1)?.state;
	assert.ok(savedRecall);
	assert.deepEqual(runUsage(savedRecall), usage);
	const repeated = await ask(reopened, recallPrompt);
	assert.equal(recalled.messages.find(({ toolCallId }) => toolCallId === 'reviewed-read')?.approvalReview, 'approved');
	assert.equal(repeated.messages.find(({ toolCallId }) => toolCallId === 'reviewed-read')?.approvalReview, 'denied');
	const goal = finishGoalRound({ objective: recallPrompt, status: 'active', usedRounds: 1, totalRounds: 1 }, repeated);
	assert.equal(goal.status, 'paused');
	assert.equal(goal.reason, 'blocked');
	assert.equal(repeated.messages.at(-1)?.content, recalled.messages.at(-1)?.content);
	assert.deepEqual(repeated.auxiliaryUsage?.map(({ kind }) => kind), ['review']);
	const repeatedUsage = runUsage(repeated);
	assert.equal(repeatedUsage?.count, 3);
	assert.equal(repeatedUsage.total, 507);
	assert.equal(repeatedUsage.byKind.review?.cacheRead, 5);
	assert.equal(repeatedUsage.byKind.review?.cacheWrite, undefined);
	assert.equal(repeatedUsage.byKind.review?.cost, undefined);
	assert.equal(repeatedUsage.byKind.summary, undefined);
	assert.equal(repeatedUsage.cacheWrite, undefined);
	assert.equal(repeatedUsage.cost, undefined);
	assert.deepEqual(repeatedUsage.partial?.cost, { value: 0.375, reported: 2 });
	assert.deepEqual(repeatedUsage.partial?.cacheWrite, { value: 15, reported: 2 });
	const combined = conversationMetrics([savedRecall, repeated]).usage;
	assert.equal(combined?.count, 6);
	assert.equal(combined.total, 1047);
	assert.equal(combined.cost, undefined);
	assert.deepEqual(combined.partial?.cost, { value: 0.8125, reported: 5 });
	assert.equal(combined.byKind.summary, undefined);
	assert.equal(combined.byKind.review?.count, 2);
	assert.equal(summarized.length, 0);
	assert.equal(reviewed.length, 2);
});

void test('reconnecting without a usage receipt keeps the known per-run and whole-chat usage after reopening', async (t) => {
	const { connect } = await fixture(t);
	const initial = { reportedUsage: { input: 20, cacheRead: 4, cacheWrite: 0, output: 6 }, total: 0.25 };
	const recovered = { reportedUsage: { input: 32, cacheRead: 8, cacheWrite: 0, output: 10 }, total: 0.5 };
	let requests = 0;
	const sessions = connect((request) => {
		switch (++requests) {
			case 1: return reply('第一轮完成。', [], initial);
			case 2: {
				const disconnected = reply('');
				return { ...disconnected,
					async *[Symbol.asyncIterator]() {
						await request.beforeSend?.('https://fixture.test/chat');
						yield* disconnected;
					},
					result: () => Promise.reject(new RetryableModelError('connection interrupted')),
				};
			}
			case 3: return reply('已重连并完成。', [], recovered);
			default: throw new Error('多余的模型请求');
		}
	});
	const id = await sessions.createConversation();
	const ask = (instruction: string) => sessions.submit({ conversationId: id, instruction, refs: [] }).result;
	const first = await ask('开始第一轮');
	const retried = await ask('开始第二轮');
	assert.equal(first.status, 'done');
	assert.equal(retried.status, 'done', retried.error);
	assert.equal(requests, 3);
	assert.deepEqual(retried.auxiliaryUsage?.map(({ kind, reportStatus }) => [kind, reportStatus]), [['main-attempt', 'not-reported']]);
	assert.ok(retried.auxiliaryUsage?.every((entry) => typeof entry.id === 'string'));
	assert.deepEqual(retried.messages.at(-1)?.reportedUsage, recovered.reportedUsage);
	sessions.dispose();
	const reopened = connect(() => assert.fail('重开聊天不应调用模型'));
	t.after(() => reopened.dispose());
	const saved = await reopened.openConversation(id);
	assert.equal(saved?.runs.length, 2);
	const states = saved.runs.map(({ state }) => state);
	const round = runUsage(states[1]!);
	const whole = conversationMetrics(states).usage;
	assert.deepEqual(round, runUsage(retried));
	assert.deepEqual(whole, conversationMetrics([first, retried]).usage);
	assert.ok(round && whole);
	assert.equal(round.count, 2);
	assert.equal(round.retryRequests, 1);
	assert.equal(round.total, undefined);
	assert.deepEqual(round.partial?.total, { value: 50, reported: 1 });
	assert.deepEqual(round.partial?.cacheWrite, { value: 0, reported: 1 });
	assert.deepEqual(round.partial?.cost, { value: 0.5, reported: 1 });
	assert.deepEqual(whole.byKind.main?.partial, whole.partial);
	assert.equal(whole.count, 3);
	assert.equal(whole.retryRequests, 1);
	assert.deepEqual(whole.partial?.input, { value: 52, reported: 2 });
	assert.deepEqual(whole.partial?.prompt, { value: 64, reported: 2 });
	assert.deepEqual(whole.partial?.cacheRead, { value: 12, reported: 2 });
	assert.deepEqual(whole.partial?.output, { value: 16, reported: 2 });
	assert.deepEqual(whole.partial?.hit, { value: 12 / 64, reported: 2 });
	assert.deepEqual(whole.partial?.total, { value: 80, reported: 2 });
	assert.deepEqual(whole.partial?.cost, { value: 0.75, reported: 2 });
});

void test('streamed usage estimates input at transmission and keeps per-attempt usage across retries and reopening', async (t) => {
	const { connect } = await fixture(t);
	const interrupted = '相同的开头，仍在输出。';
	const recovered = '相同的开头，重试完成。';
	const beforeUpdate = '这段正文已计入下一次累计回执。';
	let markSent = () => {};
	let returnResponse = () => {};
	let showEstimate = () => {};
	const estimateShown = new Promise<void>((resolve) => { showEstimate = resolve; });
	const requestSent = new Promise<void>((resolve) => { markSent = resolve; });
	const responseAllowed = new Promise<void>((resolve) => { returnResponse = resolve; });
	let releaseBody = () => {};
	const bodyAllowed = new Promise<void>((resolve) => { releaseBody = resolve; });
	const attempts = [
		{ snapshots: [], content: '', complete: true, final: 0, prompt: 7 },
		{ snapshots: [0], content: interrupted, complete: false, holdBody: true, prompt: 40 }, { snapshots: [], content: recovered, complete: true, final: 30 },
		{ snapshots: [4, 12], beforeUpdate, content: interrupted, complete: false }, { snapshots: [], content: recovered, complete: true, final: 30, omitPrompt: true },
		{ snapshots: [0], content: '仅在开头报告过零。', complete: true },
		{ snapshots: [0], content: '结尾重新报告了零。', complete: true, final: 0 },
		{ snapshots: [], content: interrupted, complete: false }, { snapshots: [], content: recovered, complete: true, final: 30 },
	];
	let requests = 0;
	const model = createModelService({
		read: async () => undefined, readSecret: async () => undefined, list: async () => [], modify: async (_provider, fn) => fn(undefined), delete: async () => {},
	}, {
		configure() {}, logs: () => [],
		fetch: async () => {
			const attempt = attempts[requests++];
			assert.ok(attempt, 'unexpected model request');
			if (attempt.holdBody) {
				markSent();
				await responseAllowed;
			}
			const chunk = (output: number | undefined, content = '', kind: 'delta' | 'stop' | 'usage' = 'delta') => 'data: ' + JSON.stringify({
				id: 'request-' + requests, model: firstModel.model, object: 'chat.completion.chunk', created: 1,
				choices: kind === 'usage' ? [] : [{ index: 0, delta: { content }, finish_reason: kind === 'stop' ? 'stop' : null }],
				...(output !== undefined && { usage: { completion_tokens: output, ...(!attempt.omitPrompt && { prompt_tokens: attempt.prompt ?? 0 }) } }),
			}) + '\n\n';
			const body = chunk(undefined, attempt.content);
			const frames = attempt.snapshots.map((value) => chunk(value));
			if (attempt.beforeUpdate) frames.splice(1, 0, chunk(undefined, attempt.beforeUpdate));
			frames.push(body);
			if (attempt.holdBody) frames.push(chunk(0));
			if (attempt.complete) frames.push(chunk(undefined, '', 'stop'));
			if (attempt.final !== undefined) frames.push(chunk(attempt.final, '', 'usage'), 'data: [DONE]\n\n');
			return new Response(new ReadableStream<Uint8Array>({
				async pull(controller) {
					const frame = frames.shift();
					if (frame === body && attempt.holdBody) await bodyAllowed;
					if (frame) controller.enqueue(new TextEncoder().encode(frame));
					else if (attempt.complete) controller.close();
					else controller.error(new Error('upstream stream was interrupted'));
				},
			}, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
		},
	}, { customProviders: () => [{ id: firstModel.providerId, label: 'Usage test', models: [firstModel.model],
		baseUrl: 'https://usage-fixture.invalid/v1', protocol: 'openai-completions' }] });
	const sessions = connect((request, onUsage) => model.stream(request, onUsage));
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const live: RunState[] = [];
	const retries: { shown: string; usage: ReturnType<typeof runUsage> }[] = [];
	const output = (usage: ReturnType<typeof runUsage>) => usage?.output ?? usage?.partial?.output?.value;
	const prompt = (usage: ReturnType<typeof runUsage>) => usage?.prompt ?? usage?.partial?.prompt?.value;
	const retryInputs: number[] = [];
	let inputWithoutReceipt: number | undefined;
	const confirmedZeroUpdates: number[] = [];
	for (const instruction of ['空答复', '从零开始的快照', '多次累计快照', '丢失最终用量', '最终重新确认零', '只收到正文']) {
		let displayed = emptyExecution;
		let shown = '';
		let received = () => {};
		const firstReceipt = new Promise<void>((resolve) => { received = resolve; });
		const pending = sessions.submit({ conversationId: id, instruction, refs: [] }, {
			onEvent(event) {
				displayed = updateExecution(displayed, event);
				if (event.type === 'text-delta') shown += event.text;
				const usage = displayed.state ? runUsage(displayed.state) : undefined;
				const displayedOutput = output(usage);
				const displayedPrompt = prompt(usage);
				if (instruction === '最终重新确认零' && displayedOutput !== undefined) confirmedZeroUpdates.push(displayedOutput);
				if (instruction === '从零开始的快照' && usage?.count === 2 && displayedPrompt !== undefined) retryInputs.push(displayedPrompt);
				if (instruction === '多次累计快照' && usage?.count === 2 && inputWithoutReceipt === undefined) inputWithoutReceipt = displayedPrompt;
				if (instruction === '从零开始的快照' && usage?.count === 1 && displayedPrompt !== undefined && !shown) showEstimate();
				if (displayedPrompt === 40 && displayedOutput === 0 && !shown) received();
				if (event.type === 'model-retry') retries.push({ shown, usage });
			},
		});
		if (instruction === '从零开始的快照') {
			const timeout = timers.setTimeout(releaseBody, 5000);
			try {
				await Promise.race([Promise.all([requestSent, estimateShown]), pending.result.then(() => assert.fail('请求应当已发出'))]);
				assert.ok(displayed.state);
				const sent = runUsage(displayed.state);
				const estimate = prompt(sent);
				assert.ok(estimate !== undefined && estimate > 0, '收到首个响应帧前应显示输入估算');
				assert.equal(sent?.count, 1);
				assert.equal(shown, '');
				const duringSend = conversationMetrics([...live, displayed.state]).usage;
				assert.equal(duringSend?.count, 2);
				assert.equal(prompt(duringSend), 7 + estimate);
				returnResponse();
				await Promise.race([firstReceipt, pending.result.then(() => assert.fail('正文到达前应当显示服务商回执'))]);
				assert.equal(shown, '');
				assert.ok(displayed.state);
				const current = runUsage(displayed.state);
				assert.equal(current?.count, 1);
				assert.equal(output(current), 0);
				assert.equal(current.cacheWrite ?? current.partial?.cacheWrite?.value, undefined);
				const chat = conversationMetrics([...live, displayed.state]).usage;
				assert.equal(chat?.count, 2);
				assert.equal(prompt(chat), 47);
				assert.equal(output(chat), 0);
			} finally {
				timers.clearTimeout(timeout);
				returnResponse();
				releaseBody();
				await pending.result;
			}
		}
		const state = await pending.result;
		assert.equal(state.status, 'done', state.error);
		live.push(state);
	}
	assert.equal(requests, 9);
	assert.equal(retries.length, 3);
	assert.ok(retryInputs.some((value) => value > 40), '重试发送后应保留之前已报告的 40 并加上新请求估算');
	assert.equal(retryInputs.at(-1), 40);
	assert.ok(confirmedZeroUpdates.includes(Math.ceil('结尾重新报告了零。'.length / 3.5)));
	assert.equal(confirmedZeroUpdates.at(-1), 0);
	const tailTokens = Math.ceil(interrupted.length / 3.5);
	for (const [index, retry] of retries.entries()) {
		assert.equal(retry.shown, index === 1 ? beforeUpdate + interrupted : interrupted);
		assert.equal(retry.usage?.count, 1);
		assert.equal(output(retry.usage), (index === 1 ? 12 : 0) + tailTokens);
	}
	sessions.dispose();
	const reopened = connect(() => assert.fail('reopening must not issue a request'));
	t.after(() => reopened.dispose());
	const saved = (await reopened.openConversation(id))?.runs.map(({ state }) => state);
	assert.ok(saved);
	assert.deepEqual(saved.map(runUsage), live.map(runUsage));
	assert.deepEqual(conversationMetrics(saved).usage, conversationMetrics(live).usage);
	const zero = runUsage(saved[0]!);
	assert.equal(zero?.output, 0);
	assert.equal(zero.partial, undefined);
	const retry = saved[1]!;
	assert.equal(retry.auxiliaryUsage?.[0]?.reportedUsage?.prompt, 40);
	const corrected = retry.messages.at(-1);
	assert.equal(corrected?.reportedUsage?.prompt, 0);
	assert.equal(corrected.estimatedUsage?.prompt, undefined);
	assert.equal(prompt(runUsage(retry)), 40);
	assert.ok(inputWithoutReceipt !== undefined && inputWithoutReceipt > 0);
	const outputOnly = saved[2]!.messages.at(-1);
	assert.equal(outputOnly?.reportedUsage?.prompt, undefined);
	assert.equal(outputOnly?.estimatedUsage?.prompt, inputWithoutReceipt);
	assert.equal(prompt(runUsage(saved[2]!)), inputWithoutReceipt);
	for (const [round, lastSnapshot] of [[1, 0], [2, 12], [5, undefined]] as const) {
		const state: RunState = saved[round]!;
		assert.equal(state.auxiliaryUsage?.length, 1);
		const [failed] = state.auxiliaryUsage;
		assert.equal(failed?.kind, 'main-attempt');
		assert.equal(failed.reportedUsage?.output, lastSnapshot);
		assert.equal(failed.estimatedUsage?.output, (lastSnapshot ?? 0) + tailTokens);
		const usage = runUsage(state);
		assert.equal(usage?.count, 2);
		assert.equal(output(usage), (lastSnapshot ?? 0) + tailTokens + 30);
	}
	const missingFinal = saved[3]!;
	const lastMessage = missingFinal.messages.at(-1);
	assert.equal(lastMessage?.content, '仅在开头报告过零。');
	const incomplete = runUsage(missingFinal);
	assert.equal(incomplete?.count, 1);
	const unconfirmedTokens = Math.ceil('仅在开头报告过零。'.length / 3.5);
	assert.equal(lastMessage.reportedUsage?.output, 0);
	assert.equal(lastMessage.estimatedUsage?.output, unconfirmedTokens);
	assert.equal(output(incomplete), unconfirmedTokens);
	const repeatedZero = runUsage(saved[4]!);
	assert.equal(saved[4]!.messages.at(-1)?.estimatedUsage, undefined);
	assert.equal(repeatedZero?.count, 1);
	assert.equal(repeatedZero.output, 0);
	assert.equal(repeatedZero.partial, undefined);
	const whole = conversationMetrics(saved).usage;
	assert.equal(whole?.count, 9);
	assert.equal(output(whole), 102 + 3 * tailTokens + unconfirmedTokens);
	const missingPrompt = prompt(retries[2]?.usage);
	assert.ok(missingPrompt !== undefined && missingPrompt > 0);
	assert.equal(saved[5]!.auxiliaryUsage?.[0]?.estimatedUsage?.prompt, missingPrompt);
	assert.equal(prompt(runUsage(saved[5]!)), missingPrompt);
	assert.equal(prompt(whole), 47 + missingPrompt + inputWithoutReceipt);
});

void test('stopping during an automatic review saves its usage once even when the reply arrives late', async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	const outside = join(cwd, '..', 'cancelled-review-source.md');
	await writeFile(outside, '库外测试内容，不应读取。');
	let markStarted = () => {};
	let release = () => {};
	const started = new Promise<void>((resolve) => { markStarted = resolve; });
	const held = new Promise<void>((resolve) => { release = resolve; });
	const read: ToolCall = { id: 'late-review', name: 'Read', input: { file_path: outside } };
	const sessions = connect(() => reply('', [read]), firstModel, undefined, {
		async send(request) {
			await request.onTransmission?.('https://test.example/review');
			markStarted();
			await held;
			return reply('APPROVE').result();
		},
	});
	t.after(() => { release(); sessions.dispose(); });
	const id = await sessions.createConversation();
	const handle = sessions.submit({ conversationId: id, instruction: '经审核后读取指定资料。', refs: [] }, {}, undefined, { executionMode: 'auto-review' });
	await Promise.race([started, handle.result.then(() => assert.fail('未启动自动审核'))]);
	await sessions.cancel(handle.taskId);
	const stopped = await handle.result;
	assert.equal(stopped.status, 'cancelled');
	assert.deepEqual(stopped.auxiliaryUsage?.map(({ kind, reportStatus }) => [kind, reportStatus]), [['review', 'not-reported']]);
	release();
	await new Promise<void>((resolve) => setImmediate(resolve));
	const saved = await createConversationStore(directory).load(id);
	assert.deepEqual(saved.runs[0]?.state.auxiliaryUsage?.map(({ kind, reportStatus }) => [kind, reportStatus]), [['review', 'not-reported']]);
	assert.equal(runUsage(stopped)?.byKind.review?.cost, undefined);
});

void test('an unrestricted shell in automatic review mode executes only after the model approves', {
	skip: !shellTools().find(({ name }) => name === 'Bash')?.isAvailable?.(),
	timeout: 10_000,
}, async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	for (const allowed of [false, true]) {
		const marker = `bash-ran-${allowed}.txt`;
		const command = `printf done > ${marker}`;
		const call: ToolCall = { id: 'checked-shell', name: 'Bash', input: { command, elevated: true } };
		let first = true;
		let reviews = 0;
		let prompts = 0;
		const sessions = connect(() => {
			if (!first) return reply('检查结束。');
			first = false;
			return reply('', [call]);
		}, firstModel, undefined, { async send(request) {
			reviews++;
			assert.match(request.messages[0]?.content ?? '', new RegExp(marker, 'u'));
			await assert.rejects(access(join(cwd, marker)), { code: 'ENOENT' });
			return reply(allowed ? 'APPROVE' : 'DENY').result();
		} });
		t.after(() => sessions.dispose());
		const id = await sessions.createConversation();
		const state = await sessions.submit({ conversationId: id, instruction: '确认后运行测试命令。', refs: [] }, {
			async approve() { prompts++; return false; },
		}, undefined, { executionMode: 'auto-review' }).result;
		assert.equal(prompts, 0);
		assert.equal(reviews, 1);
		const result = state.messages.find(({ toolCallId }) => toolCallId === call.id);
		assert.equal(result?.approvalReview, allowed ? 'approved' : 'denied');
		assert.equal(result?.isError, !allowed);
		if (allowed) assert.equal(await readFile(join(cwd, marker), 'utf8'), 'done');
		else await assert.rejects(access(join(cwd, marker)), { code: 'ENOENT' });
		const [saved] = (await createConversationStore(directory).load(id)).runs;
		assert.equal(saved?.state.messages.find(({ toolCallId }) => toolCallId === call.id)?.isError, !allowed);
	}
});

void test('after reopening, the same conversation sends prior messages and tool results to the current model', async (t) => {
	const { cwd, connect } = await fixture(t);
	const fact = '银杏灯塔-733';
	await writeFile(join(cwd, 'fact.md'), fact);
	const read = { id: 'note-read', name: 'Read', input: { file_path: 'fact.md' } };
	let requests = 0;
	const before = connect(() => ++requests === 1 ? reply('', [read]) : reply(`第一轮结论是${fact}。`));
	const id = await before.createConversation();
	const start = await before.submit({ conversationId: id, instruction: '读取笔记并记住其中的地点。', refs: [{ path: 'fact.md' }],
		chatQuotes: ['来自主聊天的引文'] }).result;
	assert.equal(start.status, 'done', start.error);
	assert.equal(requests, 2);
	before.dispose();

	const sent: ModelRequest[] = [];
	const reopened = connect((request) => { sent.push(request); return reply('已接续。'); }, secondModel);
	const saved = await reopened.openConversation();
	assert.equal(saved?.id, id);
	assert.equal(saved.runs[0]?.state.status, 'done');
	assert.deepEqual(saved.runs[0]?.request.refs, [{ path: 'fact.md' }]);
	assert.deepEqual(saved.runs[0]?.request.chatQuotes, ['来自主聊天的引文']);
	assert.equal(saved.runs[0]?.state.messages[1]?.rawAssistant?.model, firstModel.model);
	assert.ok((await reopened.listConversations()).some((entry) => entry.id === id));

	const continued = await reopened.submit({ conversationId: id, instruction: '把刚才的地点写成一句话。', refs: [] }).result;
	assert.equal(continued.status, 'done', continued.error);
	const request = sent[0];
	assert.equal(request?.model, secondModel.model);
	assert.equal(request.providerId, secondModel.providerId);
	assert.equal(request.sessionId, id);
	const dialog = dialogMessages(request);
	assert.deepEqual(dialog.map(({ role }) => role), ['user', 'assistant', 'tool', 'assistant', 'user']);
	assert.match(dialog[0]?.content ?? '', /读取笔记/);
	assert.match(dialog[0] ? promptText(dialog[0]) : '', /来自主聊天的引文/);
	assert.equal(dialog[1]?.toolCalls?.[0]?.id, read.id);
	assert.equal(dialog[2]?.toolCallId, read.id);
	assert.match(dialog[2]?.content ?? '', /银杏灯塔-733/);
	assert.match(dialog[3]?.content ?? '', /第一轮结论/);
	assert.equal(dialog[4]?.content, '把刚才的地点写成一句话。');
	const resumedHistory = await reopened.openConversation(id);
	assert.equal(resumedHistory?.runs.length, 2);
	assert.equal(resumedHistory.runs[1]?.state.messages.at(-1)?.content, '已接续。');

	const newId = await reopened.createConversation();
	assert.notEqual(newId, id);
	assert.equal((await reopened.submit({ conversationId: newId, instruction: '这是一次全新的对话。', refs: [] }).result).status, 'done');
	assert.deepEqual(dialogMessages(sent[1]).map(({ content }) => content), ['这是一次全新的对话。']);
	reopened.dispose();
});

void test('对话历史附件在重开、压缩与分支后可读，并遵循消息编辑与原选区', async (t) => {
	const { cwd, directory, connect } = await fixture(t, false, true);
	const note = '资料.txt';
	const replaced = '替换掉的资料.txt';
	await writeFile(join(cwd, note), '未附第一行\n附件原文-883\n未附第三行');
	await writeFile(join(cwd, replaced), '应从当前分支移除的原文');
	const initial = connect(() => reply('已接收。'));
	const id = await initial.createConversation();
	const submit = (sessions: typeof initial, conversationId: string, instruction: string, refs: TaskRequest['refs'] = [], replace?: string) =>
		sessions.submit({ conversationId, conversationKind: 'dialog', instruction, refs }, {}, replace).result;
	const first = await submit(initial, id, '附上一段资料。', [{ path: note, lines: [2, 2] }]);
	const second = await submit(initial, id, '再附一份。', [{ path: replaced }]);
	assert.equal(first.status, 'done', first.error);
	assert.equal(second.status, 'done', second.error);
	const branch = await initial.forkConversation(id, first.taskId);
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	await store.saveManualCompaction(id, { throughTaskId: first.taskId, text: '第一轮已整理为摘要。' });
	initial.dispose();

	const list = { id: 'historical-list', name: 'Read', input: { file_path: 'conversation-attachments' } };
	const read = { id: 'historical-note', name: 'Read', input: { file_path: 'conversation-attachment:1' } };
	const excluded = { id: 'historical-excluded', name: 'Read', input: { file_path: 'conversation-attachment:2' } };
	let linked = false;
	const reopened = connect((request) => {
		const latest = dialogMessages(request).at(-1);
		if (latest?.role === 'user') {
			if (request.sessionId === isolated) {
				assert.doesNotMatch(requestText(request), /were attached earlier in this conversation/u);
				return reply('', [read]);
			}
			assert.match(requestText(request), /1 material\(s\) were attached earlier in this conversation/u);
			assert.doesNotMatch(requestText(request), /替换掉的资料/u);
			if (request.sessionId === id) assert.match(requestText(request), /第一轮已整理为摘要/u);
			return reply('', [list, read, excluded]);
		}
		const result = (id: string) => request.messages.filter(({ toolCallId }) => toolCallId === id).at(-1);
		if (request.sessionId === isolated) {
			assert.equal(result(read.id)?.isError, true);
		} else {
			assert.deepEqual(JSON.parse(result(list.id)!.content), {
				attachments: [{ id: 'conversation-attachment:1', file: note, lines: [2, 2] }],
			});
			const content = result(read.id)?.content ?? '';
			if (linked) {
				assert.equal(result(read.id)?.isError, true);
				assert.doesNotMatch(content, /应从当前分支移除的原文/u);
			} else {
				assert.match(content, /附件原文-883/u);
				assert.doesNotMatch(content, /未附第一行|未附第三行/u);
			}
			assert.equal(result(excluded.id)?.isError, true);
		}
		return reply('已核对。');
	});
	t.after(() => reopened.dispose());
	const isolated = await reopened.createConversation();
	for (const [conversationId, replace] of [[id, second.taskId], [branch.id], [isolated]] as const) {
		const result = await submit(reopened, conversationId, '请核对早先附上的资料。', [], replace);
		assert.equal(result.status, 'done', result.error);
	}
	// Windows 的普通权限不能创建文件符号链接，这一段只在不依赖该权限的平台上核对。
	if (process.platform !== 'win32') {
		await rm(join(cwd, note));
		await symlink(join(cwd, replaced), join(cwd, note));
		linked = true;
		const result = await submit(reopened, branch.id, '再次核对这份附件。');
		assert.equal(result.status, 'done', result.error);
	}
});

void test('对话旧 PDF 按追问解析，同一轮分页读取只发送原件一次', async (t) => {
	const { cwd, connect } = await fixture(t);
	const pdf = '早先附上的.pdf';
	await writeFile(join(cwd, pdf), '%PDF-1.4\nfixture');
	const first = '概括 PDF。';
	const followUp = '核对末页的具体数据。';
	const sent: string[] = [];
	const tools = [1, 2].map((offset) => ({ id: `old-pdf-${offset}`, name: 'Read', input: { file_path: 'conversation-attachment:1', offset, limit: 1 } }));
	const sessions = connect((request) => {
		const latest = dialogMessages(request).at(-1);
		if (latest?.content !== followUp && latest?.role !== 'tool') return reply('已回答。');
		if (latest.role === 'user') {
			assert.match(requestText(request), /早先附上的\.pdf/u);
			assert.deepEqual(sent, [first]);
			return reply('', tools);
		}
		assert.match(request.messages.find(({ toolCallId }) => toolCallId === tools[0]!.id)?.content ?? '', /首页-361/u);
		assert.match(request.messages.find(({ toolCallId }) => toolCallId === tools[1]!.id)?.content ?? '', /末页-494/u);
		return reply('已核对。');
	}, { ...firstModel, pdfModel: secondModel,
		providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] } }, undefined, {
		modelOrigin: () => 'https://pdf.example',
		modelConnection: (_provider, model) => ({ api: 'openai-responses', baseUrl: model === secondModel.model ? 'https://pdf.example/v1' : 'https://chat.example/v1', source: 'configured' }),
		modelCapabilities: (_provider, model) => ({ structuredOutput: false, pdfAnalysis: model === secondModel.model }),
		async send(request) {
			assert.equal((await request.pdf!.load(request.signal!)).filename, pdf);
			await request.beforeSend?.('https://pdf.example/v1/responses');
			const question = request.messages[0]?.promptSections?.find(({ tag }) => tag === 'reference-material')?.text;
			assert.ok(question);
			sent.push(question);
			return reply(question === first ? '第 1 页：概览。' : '第 1 页：首页-361\n末页-494').result();
		},
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	for (const [instruction, refs] of [[first, [{ path: pdf }]], ['先问一个无关问题。', []], [followUp, []]] as const) {
		const result = await sessions.submit({ conversationId: id, conversationKind: 'dialog', instruction, refs: [...refs] },
			{ approve: () => assert.fail('读取已附文件不应请求工具审批') }).result;
		assert.equal(result.status, 'done', result.error);
	}
	assert.deepEqual(sent, [first, followUp]);
});

void test('对话可以按需把旧本地视频交给支持原生视频的聊天模型', async (t) => {
	const { cwd, connect } = await fixture(t);
	const video = '旧视频.mp4';
	const bytes = Buffer.from('test video bytes');
	await writeFile(join(cwd, video), bytes);
	const followUp = '核对视频里的时间点。';
	const read = { id: 'old-video', name: 'Read', input: { file_path: 'conversation-attachment:1' } };
	let videoRequests = 0;
	const sessions = connect((request) => {
		const latest = dialogMessages(request).at(-1);
		if (latest?.content.startsWith('附上视频。')) {
			assert.equal(request.video?.hasFiles, true);
			return reply('已接收。');
		}
		assert.equal(request.video, undefined);
		if (latest?.role === 'user') {
			assert.match(requestText(request), /旧视频\.mp4/u);
			return reply('', [read]);
		}
		assert.match(latest?.content ?? '', /\[00:06\] 出现表格/u);
		return reply('已核对。');
	}, firstModel, undefined, {
		modelOrigin: () => 'https://chat.example',
		modelConnection: () => ({ api: 'openai-responses', baseUrl: 'https://chat.example/v1', source: 'configured' }),
		modelCapabilities: () => ({ structuredOutput: false, videoAnalysis: 'file' }),
		async send(request) {
			assert.equal(request.model, firstModel.model);
			assert.deepEqual(request.messages[0]?.promptSections, [{ tag: 'reference-material', text: followUp }]);
			assert.deepEqual(await request.video?.load(request.signal!), [{ mimeType: 'video/mp4', data: bytes.toString('base64') }]);
			await request.beforeSend?.('https://chat.example/v1/responses');
			videoRequests++;
			return reply('[00:06] 出现表格', [], { reportedUsage: { videoInput: 3 } }).result();
		},
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	for (const [instruction, refs] of [['附上视频。', [{ path: video }]], [followUp, []]] as const) {
		const result = await sessions.submit({ conversationId: id, conversationKind: 'dialog', instruction, refs: [...refs] }).result;
		assert.equal(result.status, 'done', result.error);
	}
	assert.equal(videoRequests, 1);
});

void test('a side chat reads notes while the main chat runs, then closes without saving or writing', { timeout: 5_000 }, async (t) => {
	const { cwd, connect, directory } = await fixture(t);
	const note = join(cwd, 'fact.md');
	await writeFile(note, '临时笔记事实-733');
	const requests: ModelRequest[] = [];
	const read = { id: 'side-read', name: 'Read', input: { file_path: 'fact.md' } };
	const write = { id: 'side-write', name: 'Write', input: { file_path: 'forbidden.md', content: '不可写入' } };
	let mainStarted = () => {};
	let finishMain = () => {};
	const mainReady = new Promise<void>((resolve) => { mainStarted = resolve; });
	const mainWaiting = new Promise<void>((resolve) => { finishMain = resolve; });
	const sessions = connect((request) => {
		requests.push(request);
		const prompt = dialogMessages(request).filter(({ role }) => role === 'user').at(-1)?.content ?? '';
		if (prompt.includes('主聊天继续')) {
			mainStarted();
			const answer = reply('主聊天完成。');
			return { ...answer, async *[Symbol.asyncIterator]() { await mainWaiting; yield* answer; } };
		}
		if (prompt.includes('侧聊读取')) {
			return request.messages.some(({ toolCallId }) => toolCallId === read.id) ? reply('侧聊读完。') : reply('', [read]);
		}
		if (prompt.includes('侧聊追问') && !request.messages.some(({ toolCallId }) => toolCallId === write.id)) {
			return reply('', [write]);
		}
		return reply('收到。');
	}, { ...firstModel, providerModels: { [secondModel.providerId]: [secondModel.model] } });
	t.after(() => { finishMain(); sessions.dispose(); });
	const id = await sessions.createConversation();
	const refs = [{ path: 'fact.md' }];
	await sessions.submit({ conversationId: id, instruction: '主聊天起点', refs }).result;
	const parent = await sessions.openConversation();
	assert.ok(parent);
	const mainRequest = { conversationId: id, instruction: '主聊天继续', refs: [] };
	let live: RunState | undefined;
	const main = sessions.submit(mainRequest, { onEvent: (event) => { if (event.type === 'state') live = event.state; } });
	await mainReady;
	assert.ok(live);
	const side = sessions.createSideChat([...parent.runs, { request: mainRequest, model: firstModel, state: live }], { parentId: id, mode: 'ask' });
	const readState = await side.submit({ instruction: '侧聊读取', model: secondModel, refs,
		chatQuotes: ['这里是所选文字'] }).result;
	assert.equal(readState.status, 'done', readState.error);
	assert.match(readState.messages.find(({ toolCallId }) => toolCallId === read.id)?.content ?? '', /临时笔记事实-733/);
	const sideRequests = requests.filter(({ sessionId }) => sessionId === side.id);
	assert.ok(sideRequests[0]?.tools.some(({ name }) => name === 'Write'));
	assert.equal(sideRequests[0]?.model, secondModel.model);
	assert.match(requestText(sideRequests[0]), /References for this task:.*fact\.md/);
	const context = requestText(sideRequests[0]);
	assert.match(context, /<reference-material>[\s\S]*主聊天起点[\s\S]*fact\.md/u);
	assert.match(context, /这里是所选文字/);
	assert.match(context, /The main task was still running when the side chat opened/);

	let approvals = 0;
	const follow = await side.submit({ instruction: '侧聊追问' }, { approve: async () => { approvals++; return false; } }).result;
	assert.ok(follow.messages.some(({ toolCallId, isError }) => toolCallId === write.id && isError));
	assert.equal(approvals, 1);
	await assert.rejects(access(join(cwd, 'forbidden.md')), { code: 'ENOENT' });
	assert.equal(await readFile(note, 'utf8'), '临时笔记事实-733');
	const followRequest = requests.filter(({ sessionId }) => sessionId === side.id)[2];
	assert.equal(followRequest?.model, firstModel.model);
	assert.match(requestText(followRequest), /侧聊读完/);

	const stopped = await side.submit({ instruction: '关闭侧聊' }, { onEvent: (event) => { if (event.type === 'text-delta') void side.close(); } }).result;
	assert.equal(stopped.status, 'cancelled');
	assert.throws(() => side.submit({ instruction: '已关闭的侧聊不能发送' }));
	finishMain();
	assert.equal((await main.result).status, 'done');
	const saved = await sessions.openConversation();
	assert.equal(saved?.id, id);
	assert.deepEqual(saved?.runs.map(({ request }) => request.instruction), ['主聊天起点', '主聊天继续']);
	assert.deepEqual((await sessions.listConversations()).map(({ id }) => id), [id]);
	await assert.rejects(access(join(directory, `${side.id}.jsonl`)), { code: 'ENOENT' });
});

void test('a side chat follows ask-mode external reads even for unshared paths', async (t) => {
	const { cwd, connect } = await fixture(t);
	const allowed = join(cwd, '..', 'allowed.md');
	const sibling = join(cwd, '..', 'sibling.md');
	await Promise.all([writeFile(allowed, '所选库外文件'), writeFile(sibling, '不应读取的文件')]);
	const calls = [allowed, sibling].map((path, index) => ({ id: `external-${index}`, name: 'Read', input: { file_path: path } }));
	const side = connect((request) => dialogMessages(request).at(-1)?.role === 'tool' ? reply('已检查。') : reply('', calls)).createSideChat([], { parentId: 'side-parent', mode: 'ask' });

	const first = await side.submit({ instruction: '读取这次的资料', refs: [{ path: allowed, kind: 'file', addedExternal: true }] }).result;
	assert.match(first.messages.find(({ toolCallId }) => toolCallId === calls[0]?.id)?.content ?? '', /所选库外文件/);
	assert.ok(first.messages.some(({ toolCallId, isError }) => toolCallId === calls[1]?.id && !isError));

	const follow = await side.submit({ instruction: '再次读取同一份资料' }).result;
	assert.ok(follow.messages.filter(({ toolCallId }) => toolCallId).every(({ isError }) => !isError));
	assert.equal(follow.messages.filter(({ toolCallId }) => toolCallId).length, 2);
	await side.close();
});

for (const valid of [true, false]) {
	void test(valid ? 'explicit steering skips unstarted writes and persists each paired result'
		: 'out-of-scope steering discards its queue entry and allows the original writes', async (t) => {
		const { cwd, directory, connect } = await fixture(t);
		const store = createConversationStore(directory);
		const calls = ['A', 'B', 'C'].map((id) => ({ id, name: 'Write', input: { file_path: id + '.md', content: id } }));
		const requests: ModelRequest[] = [];
		const sessions = connect((request) => {
			requests.push(request);
			return requests.length === 1 ? reply('', calls) : reply('已核对。');
		});
		t.after(() => sessions.dispose());
		const conversationId = await sessions.createConversation();
		const external = join(directory, '..', 'private.md');
		await writeFile(external, 'private');
		const row = { id: 'correction', request: { conversationId, instruction: '只保留 A', refs: valid ? [] : [{ path: external }] } };
		const queued = { id: 'later', request: { conversationId, instruction: '稍后独立处理', refs: [] } };
		await store.enqueue(conversationId, row);
		await store.enqueue(conversationId, queued);
		let delivery: Promise<string> | undefined;
		const run = sessions.submit({ conversationId, instruction: '依次创建 A、B、C', refs: [] }, {
			approve: () => Promise.resolve(true),
			onEvent(event) {
				if (event.type === 'tool-start' && event.call.id === 'A') {
					delivery = sessions.steer(run.taskId, row).then(() => 'delivered', () => 'rejected');
				}
			},
		});
		const result = await run.result;
		assert.equal(result.status, 'done', result.error);
		assert.equal(await delivery, valid ? 'delivered' : 'rejected');
		assert.equal(await readFile(join(cwd, 'A.md'), 'utf8'), 'A');
		for (const id of ['B', 'C']) {
			const file = join(cwd, id + '.md');
			if (valid) await assert.rejects(access(file), { code: 'ENOENT' });
			else assert.equal(await readFile(file, 'utf8'), id);
		}
		const saved = await createConversationStore(directory).load(conversationId);
		const messages = saved.runs[0]!.state.messages;
		assert.deepEqual(messages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, Boolean(m.skipped)]),
			[['A', false], ['B', valid], ['C', valid]]);
		assert.equal(messages.filter((m) => m.id === 'steer:correction').length, Number(valid));
		assert.deepEqual(requests.at(-1)?.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId), ['A', 'B', 'C']);
		assert.equal(requests.at(-1)?.messages.some((m) => m.id === 'steer:correction'), valid);
		assert.deepEqual(saved.queue, [queued]);
		// 超范围插话被拒时，原因要落盘，而不是只剩一个没有下文的失败。
		const body = await readFile(join(directory, `${conversationId}.jsonl`), 'utf8');
		const rejections = body.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((record) => record.type === 'queue-reject');
		assert.equal(rejections.length, valid ? 0 : 1);
		if (!valid) {
			assert.equal(rejections[0]!.messageId, 'correction');
			assert.equal(rejections[0]!.discarded, true);
			assert.equal(typeof rejections[0]!.reason, 'string');
			assert.ok(String(rejections[0]!.reason).length > 0);
		}
	});
}

for (const scenario of ['skipped', 'completed', 'reopened']) {
	void test(`accepted steering can request a fresh read after three identical calls (${scenario})`, async (t) => {
		const beforeReads = scenario === 'skipped';
		const { cwd, directory, connect } = await fixture(t);
		await writeFile(join(cwd, 'fact.md'), '最新资料');
		const read = (id: string) => ({ id, name: 'Read', input: { file_path: 'fact.md' } });
		const batches = [['a', 'b', 'c'].map(read), [read('fresh')]];
		const sessions = connect(() => reply('核对', batches.shift()));
		t.after(() => sessions.dispose());
		const conversationId = await sessions.createConversation();
		const row = { id: 'reread', request: { conversationId, instruction: '现在重新读一次。', refs: [] } };
		await createConversationStore(directory).enqueue(conversationId, row);
		let delivery: Promise<void> | undefined;
		const run = sessions.submit({ conversationId, instruction: '读取笔记', refs: [] }, {
			onEvent(event) {
				if (scenario === 'reopened' && event.type === 'state' && event.state.pendingCalls[0]?.id === 'fresh') sessions.pause(run.taskId);
				if (!delivery && (beforeReads ? event.type === 'state' && event.state.pendingCalls.length === 3
					: event.type === 'tool-end' && event.call.id === 'c')) delivery = sessions.steer(run.taskId, row);
			},
		});
		let result = await run.result;
		await delivery;
		if (scenario === 'reopened') {
			assert.equal(result.status, 'interrupted');
			const retries = [[read('resumed')]];
			const reopened = connect(() => reply('续做', retries.shift()));
			t.after(() => reopened.dispose());
			result = await reopened.resume(conversationId, run.taskId).result;
		}
		assert.equal(result.status, 'done', result.error);
		assert.deepEqual(result.messages.filter((m) => m.role === 'tool').map((m) => [m.toolCallId, !!m.skipped, !!m.isError]), [
			['a', beforeReads, beforeReads], ['b', beforeReads, beforeReads], ['c', beforeReads, beforeReads],
			...(scenario === 'reopened' ? [['fresh', true, true], ['resumed', false, false]] : [['fresh', false, false]]),
		]);
		assert.match(result.messages.filter((m) => m.role === 'tool').at(-1)!.content, /最新资料/u);
	});
}

void test('a queued turn leaves the saved queue only once the next transcript starts', async (t) => {
	const { connect, directory } = await fixture(t);
	const sessions = connect(() => reply('已回答。'));
	const store = createConversationStore(directory);
	const conversationId = await sessions.createConversation();
	const first = { id: 'queued-first', request: { conversationId, instruction: '排在最前面\n第二行', refs: [] } };
	const second = { id: 'queued-second', request: { conversationId, instruction: '稍后执行', refs: [] } };
	await store.enqueue(conversationId, first);
	await store.enqueue(conversationId, first);
	await store.enqueue(conversationId, second);
	await assert.rejects(sessions.submitQueued(second, {}, () => assert.fail('后入队的消息先执行')).result);
	assert.deepEqual(await store.getQueued(conversationId), [first, second]);

	let whenStarted: ReturnType<typeof store.load> | undefined;
	const run = sessions.submitQueued(first, {}, () => { whenStarted = store.load(conversationId); });
	assert.equal((await run.result).status, 'done');
	const saved = await whenStarted;
	assert.deepEqual(saved?.queue, [second]);
	assert.equal(saved?.runs[0]?.request.instruction, first.request.instruction);
	sessions.dispose();
});

void test('main chats run and save independently while only the foreground chat is remembered', { timeout: 5_000 }, async (t) => {
	const { connect, directory } = await fixture(t);
	const requests: ModelRequest[] = [];
	const releases = new Map<string, () => void>();
	let started = () => {};
	const bothRunning = new Promise<void>((resolve) => { started = resolve; });
	const sessions = connect((request) => {
		requests.push(request);
		const conversationId = request.sessionId;
		assert.ok(conversationId);
		const response = reply('已回答。');
		return { ...response, async *[Symbol.asyncIterator]() {
			await new Promise<void>((release) => {
				releases.set(conversationId, release);
				if (releases.size === 2) started();
			});
			yield* response;
		} };
	}, { ...firstModel, providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] } },
	(_model, preferred) => ({ levels: ['low', 'high'], level: preferred ?? 'low' }));
	t.after(() => {
		sessions.dispose();
		for (const release of releases.values()) release();
	});
	const store = createConversationStore(directory);
	const backgroundId = await sessions.createConversation();
	const foregroundId = await sessions.createConversation();
	const foregroundRequest = { conversationId: foregroundId, instruction: '前台任务', refs: [] };
	const backgroundMessage = { id: 'background-queued', request: { conversationId: backgroundId, instruction: '后台排队任务', refs: [] } };
	await store.enqueue(backgroundId, backgroundMessage);
	const foregroundChoice = { ...firstModel, reasoning: 'high' };
	const backgroundChoice = { ...secondModel, reasoning: null };
	const foreground = sessions.submit(foregroundRequest, {}, undefined, { model: foregroundChoice });
	const background = sessions.submitQueued(backgroundMessage, {}, () => {}, { model: backgroundChoice, rememberConversation: false });
	await bothRunning;
	assert.equal(await store.lastOpened(), foregroundId);
	assert.throws(() => sessions.submit({ ...foregroundRequest, conversationId: foregroundId.toUpperCase() }), /正在运行/);
	assert.throws(() => sessions.submit({ ...foregroundRequest, conversationId: 'unconfigured-model-chat' }, {}, undefined,
		{ model: { ...firstModel, model: 'unconfigured' } }), /模型已不可用/);
	assert.ok(sessions.canSteer(foregroundId.toUpperCase(), foreground.taskId));
	assert.ok(sessions.canSteer(backgroundId, background.taskId));
	await assert.rejects(sessions.steer(foreground.taskId, backgroundMessage), /无法接受/);
	await assert.rejects(sessions.deleteConversation(backgroundId.toUpperCase()), /先停止/);
	await assert.rejects(sessions.forkConversation(backgroundId, background.taskId), /正在运行/);
	const frontRequest = requests.find(({ sessionId }) => sessionId === foregroundId);
	const backRequest = requests.find(({ sessionId }) => sessionId === backgroundId);
	assert.deepEqual([frontRequest?.providerId, frontRequest?.model, frontRequest?.reasoning],
		[foregroundChoice.providerId, foregroundChoice.model, foregroundChoice.reasoning]);
	assert.deepEqual([backRequest?.providerId, backRequest?.model, backRequest?.reasoning],
		[backgroundChoice.providerId, backgroundChoice.model, backgroundChoice.reasoning]);
	await sessions.cancel(foreground.taskId);
	assert.equal(frontRequest?.signal?.aborted, true);
	assert.equal(backRequest?.signal?.aborted, false);
	releases.get(foregroundId)?.();
	assert.equal((await foreground.result).status, 'cancelled');
	const branch = await sessions.forkConversation(foregroundId, foreground.taskId, false);
	assert.equal(await store.lastOpened(), foregroundId);
	await sessions.deleteConversation(branch.id);
	releases.get(backgroundId)?.();
	assert.equal((await background.result).status, 'done');
	assert.equal((await store.load(foregroundId)).runs[0]?.state.status, 'cancelled');
	const saved = await store.load(backgroundId);
	assert.deepEqual(saved.runs.map(({ request, model, state }) => [request.instruction, model, state.status]),
		[[backgroundMessage.request.instruction, backgroundChoice, 'done']]);
	assert.equal(saved.queue?.length ?? 0, 0);
	assert.equal(await store.lastOpened(), foregroundId);
});

void test('branching copies through the selected reply and editing replaces only the original tail', async (t) => {
	const { connect } = await fixture(t);
	const sent: ModelRequest[] = [];
	const sessions = connect((request) => {
		sent.push(request);
		return reply(`回答 ${sent.length}`);
	});
	const conversationId = await sessions.createConversation();
	const submit = (instruction: string, replaceFrom?: string) => sessions.submit({ conversationId, instruction, refs: [] }, {}, replaceFrom);
	const first = await submit('保留这轮').result;
	const edited = await submit('旧指令').result;
	const later = await submit('更晚的指令').result;
	await assert.rejects(submit('不能改写', 'missing').result, /找不到/);
	assert.deepEqual((await sessions.openConversation(conversationId))?.runs.map(({ state }) => state.taskId),
		[first.taskId, edited.taskId, later.taskId]);
	const branch = await sessions.forkConversation(conversationId, edited.taskId);
	assert.notEqual(branch.id, conversationId);
	assert.equal((await sessions.openConversation())?.id, branch.id);
	assert.deepEqual(branch.runs.map(({ request, state }) => [request.conversationId, state.taskId, state.messages.at(-1)?.content]),
		[[branch.id, first.taskId, '回答 1'], [branch.id, edited.taskId, '回答 2']]);
	assert.equal(sent.length, 3);

	const run = submit('修改后的指令', edited.taskId);
	await assert.rejects(sessions.forkConversation(conversationId, first.taskId), /正在运行/);
	assert.equal((await run.result).status, 'done');
	assert.deepEqual(dialogMessages(sent[3]).map(({ content }) => content), ['保留这轮', '回答 1', '修改后的指令']);
	assert.deepEqual((await sessions.openConversation(conversationId))?.runs.map(({ state }) => state.taskId), [first.taskId, run.taskId]);
	assert.deepEqual(await sessions.openConversation(branch.id), branch);
});

void test('deleting a saved conversation rejects an active run and prevents stale submissions', async (t) => {
	const { connect } = await fixture(t);
	let requests = 0;
	const sessions = connect(() => { requests++; return reply('保留到删除。'); });
	const id = await sessions.createConversation();
	const request = { conversationId: id, instruction: '原始指令', refs: [] };
	const running = sessions.submit(request);
	await assert.rejects(sessions.deleteConversation(id), /先停止/);
	assert.equal((await running.result).status, 'done');
	await sessions.renameConversation(id, '新标题');
	assert.equal((await sessions.listConversations())[0]?.title, '新标题');
	await sessions.deleteConversation(id);
	assert.equal(await sessions.openConversation(), null);
	await assert.rejects(sessions.openConversation(id), MissingConversationError);
	assert.equal((await sessions.submit(request).result).status, 'failed');
	assert.equal(requests, 1);
	assert.deepEqual(await sessions.listConversations(), []);
	const next = await sessions.createConversation();
	assert.deepEqual(await connect(() => reply('')).openConversation(), { id: next, runs: [] });
});

void test('one approval deletes a batch and switches the next deletion in the same turn to full access', { timeout: 10_000 }, async (t) => {
	const { directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const call = (id: string, ...conversation_ids: string[]): ToolCall => ({ id, name: 'DeleteConversation', input: { conversation_ids } });
	let unarchived = '';
	let archived = '';
	let followup = '';
	let keeper = '';
	const sessions = connect((request) => {
		const user = dialogMessages(request).filter(({ role }) => role === 'user').at(-1)?.content;
		if (user === '删除指定对话') {
			const tool = dialogMessages(request).at(-1)?.role === 'tool';
			if (tool) return reply('删除完成。');
			return reply('', [call('remove-invalid', keeper, request.sessionId!), call('remove-batch', unarchived, archived), call('remove-followup', followup)]);
		}
		return reply('已保存。');
	}, firstModel, undefined, undefined, false, false, false, true);
	t.after(() => sessions.dispose());
	unarchived = await sessions.createConversation();
	archived = await sessions.createConversation();
	followup = await sessions.createConversation();
	keeper = await sessions.createConversation();
	assert.equal((await sessions.submit({ conversationId: unarchived, instruction: '普通对话', refs: [] }).result).status, 'done');
	assert.equal((await sessions.submit({ conversationId: archived, instruction: '准备归档的对话', refs: [] }).result).status, 'done');
	assert.equal((await sessions.submit({ conversationId: followup, instruction: '随后删除的对话', refs: [] }).result).status, 'done');
	assert.equal((await sessions.submit({ conversationId: keeper, instruction: '保留的对话', refs: [] }).result).status, 'done');
	await sessions.setConversationArchived(archived, true);
	const approvals: string[] = [];
	const source = await sessions.createConversation();
	const forwarded = await sessions.submit({ conversationId: source, instruction: '删除指定对话', refs: [],
		conversationSource: { conversationId: keeper, title: '另一段对话' },
	}, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(forwarded.messages.filter(({ role, isError }) => role === 'tool' && isError).length, 3);
	assert.ok(await sessions.openConversation(unarchived));
	assert.ok(await sessions.openConversation(archived));
	assert.ok(await sessions.openConversation(followup));
	const deleted = await sessions.submit({ conversationId: source, instruction: '删除指定对话', refs: [] }, {
		approve: async (approval) => {
			approvals.push(approval.title);
			assert.equal(approval.humanRequired, undefined);
			assert.deepEqual(approval.target.split('\n').map(line => line.split(' · ').at(-1)), [unarchived, archived + ' (archived)']);
			return { allow: true, switchMode: 'full-access' };
		},
	}, undefined, { executionMode: 'ask' }).result;
	assert.equal(deleted.status, 'done', deleted.error);
	assert.deepEqual(approvals, ['Delete 2 conversations']);
	const results = new Map(deleted.messages.filter(({ role }) => role === 'tool').map(({ toolCallId, isError, content }) => [toolCallId, { isError, content }]));
	assert.deepEqual(JSON.parse(results.get('remove-batch')!.content) as unknown, { referenceOnly: true, deletedIds: [unarchived, archived] });
	assert.deepEqual(JSON.parse(results.get('remove-followup')!.content) as unknown, { referenceOnly: true, deletedIds: [followup] });
	assert.equal(results.get('remove-invalid')?.isError, true);
	assert.match(results.get('remove-invalid')?.content ?? '', /Cannot delete the current conversation/u);
	assert.equal((await store.load(unarchived)).runs.length, 0);
	assert.equal((await store.load(archived)).runs.length, 0);
	await assert.rejects(sessions.openConversation(unarchived), MissingConversationError);
	await assert.rejects(sessions.openConversation(archived), MissingConversationError);
	assert.equal((await store.load(keeper)).runs.length, 1);
	assert.equal((await store.load(source)).runs.length, 2);
	assert.deepEqual((await store.list()).map(({ id }) => id).sort(), [keeper, source].sort());
});

void test('local test cleanup uses one approval per batch and revalidates the full list before deleting', async (t) => {
	const { connect } = await fixture(t);
	let requests = 0;
	const reviewed: string[] = [];
	let reviewDecision = 'DENY';
	const sessions = connect(() => { requests++; return reply('已保存。'); }, firstModel, undefined, { async send(request) {
		const { operation, instruction } = JSON.parse(request.messages[0]!.content) as { operation: { target: string }; instruction: string };
		assert.equal(instruction, '给我删除所有的测试对话');
		reviewed.push(operation.target);
		return reply(reviewDecision).result();
	} }, false, false, false, true);
	t.after(() => sessions.dispose());
	const marked = await sessions.createConversation();
	await sessions.submit({ conversationId: marked, refs: [], instruction: 'P2 中断续做实测。' }).result;
	await sessions.setConversationArchived(marked, true);
	const second = await sessions.createConversation();
	await sessions.submit({ conversationId: second, instruction: '[测试] 另一段对话', refs: [] }).result;
	const keeper = await sessions.createConversation();
	await sessions.submit({ conversationId: keeper, refs: [], instruction: '项目中包含测试对话的讨论' }).result;
	const source = await sessions.createConversation();
	const request = { conversationId: source, refs: [], instruction: '给我删除所有的测试对话' };
	const noHumanApproval = async () => assert.fail('此模式不应请求人工确认');
	const run = (executionMode: import('../../types').ExecutionMode, approve = noHumanApproval as NonNullable<import('../../types').RunObserver['approve']>) =>
		sessions.submit(request, { approve }, undefined, { executionMode }).result;
	let manualApprovals = 0;
	const refused = await run('ask', async (approval) => {
		manualApprovals++;
		assert.ok(approval.target.includes(marked));
		assert.ok(approval.target.includes(second));
		return false;
	});
	assert.equal(manualApprovals, 1);
	assert.match(refused.messages.at(-1)?.content ?? '', /找到 2 个.*已删除 0 个/u);
	assert.ok(await sessions.openConversation(marked));
	await sessions.renameConversation(source, '[测试] 当前对话也有标记');
	const renamed = await run('ask', async () => {
		await sessions.renameConversation(marked, '保留的正式对话');
		return true;
	});
	assert.match(renamed.messages.find(({ role }) => role === 'tool')?.content ?? '', /changed during approval/u);
	assert.ok(await sessions.openConversation(marked));
	assert.ok(await sessions.openConversation(second));
	await sessions.renameConversation(marked, '[测试] 可清理夹具');
	assert.match((await run('auto-review')).messages.at(-1)?.content ?? '', /已删除 0 个/u);
	assert.ok(await sessions.openConversation(second));
	assert.equal(reviewed.length, 1);
	assert.ok(reviewed[0]?.includes(marked) && reviewed[0]?.includes(second));
	reviewDecision = 'APPROVE';
	const accepted = await run('auto-review');
	assert.match(accepted.messages.at(-1)?.content ?? '', /已删除 2 个/u);
	assert.equal(reviewed.length, 2);
	await assert.rejects(sessions.openConversation(marked), MissingConversationError);
	await assert.rejects(sessions.openConversation(second), MissingConversationError);
	await sessions.renameConversation(keeper, '【测试】完全访问直接删除');
	assert.match((await run('full-access')).messages.at(-1)?.content ?? '', /已删除 1 个/u);
	assert.equal(reviewed.length, 2);
	await assert.rejects(sessions.openConversation(keeper), MissingConversationError);
	const empty = await run('ask');
	assert.match(empty.messages.at(-1)?.content ?? '', /找到 0 个.*已删除 0 个/u);
	assert.ok(!empty.messages.some(m => m.role === 'tool'));
	const reopened = await sessions.openConversation(source);
	assert.equal(reopened?.runs.at(-1)?.state.messages.at(-1)?.content, empty.messages.at(-1)?.content);
	assert.equal(requests, 3, '只有预先写入记录需要工作模型请求');
});

void test('opening a stale history entry removed outside the session preserves the last opened chat', async (t) => {
	const { connect, directory } = await fixture(t);
	const sessions = connect(() => reply('已保存。'));
	const stale = await sessions.createConversation();
	await sessions.submit({ conversationId: stale, instruction: '会被移除的对话', refs: [] }).result;
	const current = await sessions.createConversation();
	await sessions.submit({ conversationId: current, instruction: '保留的对话', refs: [] }).result;
	assert.ok((await sessions.listConversations()).some(({ id }) => id === stale));
	await rm(join(directory, `${stale}.jsonl`));
	await assert.rejects(sessions.openConversation(stale), MissingConversationError);
	assert.equal((await sessions.openConversation())?.id, current);
	assert.deepEqual((await sessions.listConversations()).map(({ id }) => id), [current]);
});

void test('resumed runs retain their saved effort and legacy runs ignore the current chat choice', async (t) => {
	const { directory, connect } = await fixture(t);
	const key = chatModelKey(firstModel.providerId, firstModel.model);
	const thinkingOptions: ModelService['thinkingOptions'] = (_model, preferred) => ({ levels: ['low', 'high'], level: preferred ?? 'low' });
	const start = connect((request) => {
		assert.equal(request.reasoning, 'high');
		return reply('暂停前的回复。');
	}, { ...firstModel, thinkingByModel: { [key]: 'high' } }, thinkingOptions);
	const id = await start.createConversation();
	const run = start.submit({ conversationId: id, instruction: '请分两段作答。', refs: [] }, {
		onEvent(event) {
			if (event.type === 'text-delta') start.pause(run.taskId);
		},
	});
	assert.equal((await run.result).status, 'interrupted');
	const store = createConversationStore(directory);
	assert.equal((await store.load(id)).runs[0]?.model.reasoning, 'high');
	const unavailable = connect(() => assert.fail('原档位不可用时不能发送请求'), firstModel,
		() => ({ levels: ['low'], level: 'low' }));
	await assert.rejects(unavailable.resume(id, run.taskId).result, { level: 'high' });
	assert.equal((await store.load(id)).runs[0]?.state.status, 'interrupted');
	const legacyId = 'legacy-effort';
	const legacyTask: Task = {
		id: 'legacy-task', status: 'running', createdAt: 1, updatedAt: 1,
		request: { conversationId: legacyId, instruction: '继续旧记录。', refs: [] },
	};
	await store.append(legacyId, [{ type: 'start', task: legacyTask, model: firstModel }]);
	const seen: ModelRequest['reasoning'][] = [];
	const reopened = connect((request) => {
		seen.push(request.reasoning);
		return reply('已完成。');
	}, { ...firstModel, thinkingByModel: { [key]: 'low' } }, thinkingOptions);
	assert.equal((await reopened.resume(id, run.taskId).result).status, 'done');
	assert.equal((await reopened.resume(legacyId, legacyTask.id).result).status, 'done');
	assert.deepEqual(seen, ['high', undefined]);
});

for (const action of ['close-and-ask', 'stop-and-ask', 'close-and-resume'] as const) {
	void test(`visible partial reply survives ${action} without duplication`, async (t) => {
		const { cwd, connect } = await fixture(t);
		const path = '线索.md';
		await writeFile(join(cwd, path), '第一点是鸢尾花。第二点是铃兰。');
		const read = { id: 'note', name: 'Read', input: { file_path: path } };
		const initialReplies = [reply('', [read]), reply(shownPartial)];
		const before = connect(() => {
			const next = initialReplies.shift();
			assert.ok(next);
			return next;
		});
		const conversationId = await before.createConversation();
		const handle = before.submit({ conversationId, instruction: '分段解释临时笔记里的两条线索。', refs: [{ path }] }, {
			onEvent(event) {
				if (event.type !== 'text-delta') return;
				assert.equal(event.text, shownPartial);
				if (action === 'stop-and-ask') void before.cancel(handle.taskId);
				else before.dispose();
			},
		});
		const stopped = await handle.result;
		assert.equal(stopped.status, action === 'stop-and-ask' ? 'cancelled' : 'interrupted');
		assert.deepEqual(stopped.messages.at(-1), {
			role: 'assistant', id: `assistant:${handle.taskId}:2`, content: shownPartial, incomplete: true,
		});

		const continuation = '第二点是铃兰。';
		const sent: ModelRequest[] = [];
		const reopened = connect((request) => {
			sent.push(request);
			return reply(action === 'close-and-resume' ? shownPartial + continuation : continuation);
		});
		const opened = (await reopened.openConversation(conversationId))?.runs[0];
		assert.ok(opened);
		assert.equal(opened.finalized, action === 'stop-and-ask' ? true : undefined);
		const rendered = restoreExecution(opened);
		assert.equal(rendered.items.filter((row) => row.kind === 'text' && row.content === shownPartial).length, 1);
		assert.equal(rendered.state?.messages.filter(({ content }) => content === shownPartial).length, 1);
		const continued = await (action === 'close-and-resume' ? reopened.resume(conversationId, handle.taskId)
			: reopened.submit({ conversationId, instruction: '请接着讲第二点。', refs: [] })).result;
		assert.equal(continued.status, 'done', continued.error);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.messages.filter(({ content }) => content === shownPartial).length, 1);
		assert.match(sent[0]?.messages.find(({ role }) => role === 'tool')?.content ?? '', /第二点是铃兰/);
		assert.equal(continued.messages.at(-1)?.content, continuation);
	});
}

void test('a stopped reply from older saved conversations is included in follow-up requests', async (t) => {
	const { directory, connect } = await fixture(t);
	const id = 'previous-version';
	const task: Task = {
		id: 'legacy', status: 'running', createdAt: 1, updatedAt: 1,
		request: { conversationId: id, instruction: '分段讲解。', refs: [] },
	};
	await createConversationStore(directory).append(id, [
		{ type: 'start', task, model: firstModel },
		{ type: 'messages', taskId: task.id, messages: [{ role: 'user', content: task.request.instruction }] },
		{ type: 'finish', taskId: task.id, status: 'cancelled', turn: 1, partial: shownPartial },
	]);
	const sent: ModelRequest[] = [];
	const sessions = connect((request) => { sent.push(request); return reply('继续。'); });
	const saved = (await sessions.openConversation(id))?.runs[0];
	assert.ok(saved);
	assert.equal(restoreExecution(saved).items.find((row) => row.kind === 'text')?.content, shownPartial);
	assert.equal((await sessions.submit({ conversationId: id, instruction: '继续。', refs: [] }).result).status, 'done');
	assert.equal(sent[0]?.messages.filter(({ content }) => content === shownPartial).length, 1);
});

void test('a stopped approval is shown after reopening and the pending write is never rerun', async (t) => {
	const { cwd, connect } = await fixture(t);
	await writeFile(join(cwd, 'before.md'), '已完成读取');
	const read = { id: 'read', name: 'Read', input: { file_path: 'before.md' } };
	const write = { id: 'save', name: 'Write', input: { file_path: 'must-not-exist.md', content: '禁止意外执行' } };
	const before = connect(() => reply('', [read, write]));
	const id = await before.createConversation();
	let approvals = 0;
	const handle = before.submit({ conversationId: id, instruction: '读完另存为新笔记。', refs: [] }, {
		async approve(preview) {
			assert.equal(preview.target, write.input.file_path);
			approvals += 1;
			await before.cancel(handle.taskId);
			return new Promise(() => {});
		},
	});
	const ended = await handle.result;
	assert.equal(ended.status, 'cancelled', ended.error);
	assert.equal(approvals, 1);
	before.dispose();

	let requests = 0;
	const reopened = connect(() => { requests++; return reply('已确认。'); });
	const saved = await reopened.openConversation();
	assert.equal(saved?.id, id);
	const run = saved.runs[0];
	assert.equal(run?.state.status, 'cancelled');
	assert.equal(run.step?.phase, 'approval');
	assert.deepEqual(run.step?.call, { id: write.id, name: write.name });
	assert.ok(run.state.messages.some((message) => message.toolCallId === read.id && !message.isError));
	assert.equal(requests, 0);
	await assert.rejects(access(join(cwd, write.input.file_path)), { code: 'ENOENT' });
	reopened.dispose();
});

void test('an interrupted task resumes as history and closes orphaned calls with an error', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const id = 'restore-interrupted';
	const now = Date.now();
	const pending = { id: 'unconfirmed-write', name: 'Write', input: { file_path: 'not-created.md', content: '未完成写入' } };
	const task: Task = {
		id: 'interrupted-task', status: 'running', createdAt: now, updatedAt: now,
		request: { conversationId: id, instruction: '创建笔记。', refs: [] },
	};
	await store.append(id, [
		{ type: 'start', task, model: firstModel },
		{ type: 'messages', taskId: task.id, messages: [
			{ role: 'user', content: '创建笔记。' },
			{ role: 'assistant', content: '', toolCalls: [pending] },
		] },
		{ type: 'step', taskId: task.id, step: { phase: 'tool', turn: 1, call: { id: pending.id, name: pending.name } } },
	]);
	await store.setLastOpened(id);

	const sent: ModelRequest[] = [];
	const reopened = connect((request) => { sent.push(request); return reply('先核对文件是否存在。'); });
	const saved = await reopened.openConversation();
	assert.equal(saved?.id, id);
	assert.equal(saved.runs[0]?.state.status, 'interrupted');
	assert.equal(saved.runs[0]?.step?.call?.id, pending.id);
	assert.equal(sent.length, 0);
	await assert.rejects(reopened.resume(id, task.id).result, /请先核对已保存的进度/);
	assert.equal(sent.length, 0);

	const result = await reopened.submit({ conversationId: id, instruction: '先确认上次有没有成功。', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	const messages = sent[0]?.messages ?? [];
	assert.equal(messages.at(-1)?.role, 'user');
	const activity = messages.find((message) => message.toolCallId === pending.id);
	assert.equal(activity?.role, 'tool');
	assert.equal(activity.isError, true);
	assert.equal(activity.toolName, pending.name);
	await assert.rejects(access(join(cwd, pending.input.file_path)), { code: 'ENOENT' });
	reopened.dispose();
});

void test('审批决定或副作用开始已记录、工具结果缺失时，不把调用当成尚未执行', async t => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	let sent = 0;
	let asked = 0;
	const sessions = connect(() => { sent++; return reply('不应发送。'); });
	t.after(() => sessions.dispose());
	for (const outcome of ['deny', 'auto-denied', 'allow-once', 'auto-approved', 'started'] as const) {
		const id = 'approval-gap-' + outcome;
		const task: Task = { id, status: 'running', createdAt: 1, updatedAt: 1,
			request: { conversationId: id, instruction: '创建 摘要.md。', refs: [] } };
		const call = { id: 'create', name: 'Write', input: { file_path: '摘要.md', content: '样例' } };
		const approval = { approvalId: 'decision', callId: call.id, toolName: call.name, target: '摘要.md', fileCreate: true as const };
		await store.append(id, [
			{ type: 'start', task, model: firstModel },
			{ type: 'audit', taskId: id, audit: { kind: 'run', phase: 'start', id, at: 1 } },
			{ type: 'messages', taskId: id, messages: [
				{ role: 'user', content: task.request.instruction },
				{ role: 'assistant', content: '', toolCalls: [call] },
			] },
			{ type: 'approval', taskId: id, approval: { ...approval, phase: 'request', at: 2 } },
			{ type: 'step', taskId: id, step: { phase: 'approval', turn: 1, call: { id: call.id, name: call.name } } },
			outcome === 'started'
				? { type: 'audit', taskId: id, audit: { kind: 'tool', phase: 'start', at: 3, callId: call.id,
					tool: call.name, readOnly: false, destructive: true } }
				: { type: 'approval', taskId: id, approval: { ...approval, phase: 'decision', outcome, at: 3 } },
		]);
		await assert.rejects(sessions.resume(id, id, { approve: async () => { asked++; return true; } }).result,
			/请先核对已保存的进度/u, outcome);
	}
	assert.equal(sent, 0);
	assert.equal(asked, 0);
	await assert.rejects(access(join(cwd, '摘要.md')), { code: 'ENOENT' });
});

void test('续做逐项核对批量提交、批注失败与拒绝回执，只为遗漏的笔记申请写入', async t => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const id = 'restart-batch';
	const task: Task = { id, status: 'running', createdAt: 1, updatedAt: 1,
		request: { conversationId: id, instruction: '创建 A.md、B.md、C.md 和 D.md。', refs: [] } };
	const writes = ['A', 'B', 'C', 'D'].map(name => ({ id: name, name: 'Write', input: { file_path: name + '.md', content: name } }));
	const [a, b, c, d] = writes;
	const batch = { id: 'files', name: 'BatchFiles', input: { operation: 'Write', items: [a!.input, b!.input] } };
	await writeFile(join(cwd, 'A.md'), 'A');
	await writeFile(join(cwd, 'C.md'), 'C');
	await store.append(id, [
		{ type: 'start', task, model: firstModel },
		{ type: 'messages', taskId: id, messages: [
			{ role: 'user', content: task.request.instruction },
			{ role: 'assistant', content: '', toolCalls: [batch, c!, d!] },
			{ role: 'tool', toolCallId: 'C', toolName: 'Write', content: '批注失败', isError: true,
				execution: { fileCommitted: true, completionIssues: ['annotation'] } },
			{ role: 'tool', toolCallId: 'D', toolName: 'Write', content: '用户未批准本次操作。', isError: true },
			{ role: 'tool', toolCallId: batch.id, toolName: batch.name, content: '已写入 A', isError: true,
				execution: { progress: { kind: 'batch', operation: 'Write', total: 2, completed: 1 } } },
		] },
	]);
	const approvals: string[] = [];
	let requests = 0;
	const reopened = connect(() => ++requests === 1 ? reply('', writes) : reply('已核对。'));
	t.after(() => reopened.dispose());
	const result = await reopened.resume(id, id, { approve: async preview => {
		approvals.push(preview.target);
		return true;
	} }).result;
	assert.equal(result.status, 'partial');
	assert.match(result.error ?? '', /annotation/u);
	assert.deepEqual(approvals, ['B.md']);
	for (const name of ['A', 'B', 'C']) assert.equal(await readFile(join(cwd, name + '.md'), 'utf8'), name);
	await assert.rejects(access(join(cwd, 'D.md')), { code: 'ENOENT' });
	assert.equal(result.messages.filter(m => m.skipped && m.toolName === 'Write').length, 3);
});

void test('closing and reopening resumes the same task without replaying a saved write or an old approval', async (t) => {
	const { cwd, connect } = await fixture(t);
	const a = { id: 'a', name: 'Write', input: { file_path: 'A.md', content: '甲', intent: '写入笔记甲' } };
	const b = { id: 'b-before-close', name: 'Write', input: { file_path: 'B.md', content: '乙', intent: '写入笔记乙' } };
	const original = connect(() => reply('', [a, b]));
	const id = await original.createConversation();
	const request = { conversationId: id, instruction: '请创建 A.md 和 B.md。', refs: [] };
	const old = original.submit(request, { approve: async (preview) => {
		if (preview.target === 'A.md') { assert.equal(preview.intent, a.input.intent); return true; }
		assert.equal(preview.target, 'B.md');
		assert.equal(preview.intent, b.input.intent);
		original.dispose();
		return false;
	} }, undefined, { executionMode: 'ask' });
	assert.equal((await old.result).status, 'interrupted');
	const aBefore = await stat(join(cwd, 'A.md'));
	await assert.rejects(access(join(cwd, 'B.md')), { code: 'ENOENT' });

	const requests: ModelRequest[] = [];
	const reopened = connect((request) => {
		requests.push(request);
		return reply('两篇已完成。');
	});
	const saved = (await reopened.openConversation(id))?.runs[0];
	assert.equal(saved?.state.status, 'interrupted');
	assert.equal(saved?.step?.phase, 'approval');
	assert.deepEqual(saved?.state.pendingCalls, [b]);
	assert.equal(requests.length, 0);
	const approvals: string[] = [];
	const result = await reopened.resume(id, old.taskId, {
		approve: async (preview) => { approvals.push(preview.target); return true; },
		confirmResume: async () => true,
	}, { executionMode: 'ask' }).result;
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual(approvals, ['B.md']);
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.messages.find((message) => message.toolCallId === a.id)?.isError, false);
	assert.equal(requests[0]?.messages.find((message) => message.toolCallId === b.id)?.isError, false);
	assert.equal(await readFile(join(cwd, 'A.md'), 'utf8'), '甲');
	assert.equal((await stat(join(cwd, 'A.md'))).mtimeMs, aBefore.mtimeMs);
	assert.equal(await readFile(join(cwd, 'B.md'), 'utf8'), '乙');
	await assert.rejects(access(join(cwd, '额外.md')), { code: 'ENOENT' });
	const runs = (await reopened.openConversation(id))?.runs;
	assert.equal(runs?.length, 1);
	assert.equal(runs[0]?.state.taskId, old.taskId);
	assert.equal(runs[0]?.state.status, 'done');
	assert.equal(runs[0]?.state.messages.at(-1)?.content, '两篇已完成。');
	assert.equal(runs[0]?.state.resumed, true);
	assert.equal(runs[0]?.state.messages.filter(({ role }) => role === 'user').length, 1);
	await assert.rejects(reopened.resume(id, old.taskId).result, /无法从此处继续任务/);
});

for (const scenario of ['target-appeared', 'rules-changed', 'send-refused'] as const) {
	void test(`restored creation remains consistent when ${scenario}`, async (t) => {
		const { cwd, connect } = await fixture(t);
		const conflict = scenario !== 'send-refused';
		const name = 'B.md';
		const instruction = '创建 B.md。';
		const call = { id: 'pending-create', name: 'Write', input: { file_path: name, content: '乙' } };
		const original = connect(() => reply('', [call]));
		const conversationId = await original.createConversation();
		const first = original.submit({ conversationId, instruction, refs: [] }, {
			approve: async () => { original.dispose(); return false; },
		}, undefined, { executionMode: 'ask' });
		assert.equal((await first.result).status, 'interrupted');
		if (scenario === 'target-appeared') await writeFile(join(cwd, name), '别人的内容');
		let approvals = 0;
		const reopened = connect((request) => {
			const stream = reply('目标已经存在，需要核对。');
			return { ...stream, async *[Symbol.asyncIterator]() {
				await confirmGoalEndpoint(request);
				assert.equal(conflict, true, 'declining to send must not yield model output');
				assert.equal(request.messages.find(({ toolCallId }) => toolCallId === call.id)?.isError, true);
				yield* stream;
			} };
		});
		t.after(() => reopened.dispose());
		const result = await reopened.resume(conversationId, first.taskId, {
			approve: async () => {
				approvals++;
				if (scenario === 'rules-changed') await writeFile(join(cwd, 'AGENTS.md'), '新规则：暂缓创建笔记。');
				return true;
			},
			confirmResume: async () => conflict,
		}, { executionMode: 'ask' }).result;
		// 已经中断的创建发生冲突时，核实缺口并保留原有防覆盖和审批边界。
		assert.equal(result.status, conflict ? 'partial' : 'interrupted');
		if (conflict) {
			assert.match(result.error ?? '', /No confirmed file write occurred/u);
			assert.equal(result.messages.at(-1)?.content, '目标已经存在，需要核对。');
		}
		assert.equal(approvals, scenario === 'target-appeared' ? 0 : 1);
		if (scenario === 'rules-changed') await assert.rejects(access(join(cwd, name)), { code: 'ENOENT' });
		else assert.equal(await readFile(join(cwd, name), 'utf8'), scenario === 'target-appeared' ? '别人的内容' : '乙');
		const saved = (await reopened.openConversation(conversationId))?.runs.at(-1);
		assert.equal(saved?.state.messages.find(({ toolCallId }) => toolCallId === call.id)?.isError, conflict);
		assert.deepEqual(saved?.state.pendingCalls, []);
	});
}

void test('a long task resumes with saved evidence and does not replay a compacted write', { timeout: 5_000 }, async (t) => {
	const { cwd, connect } = await fixture(t);
	const source = '交接原始记录.md';
	const evidence = 'SOURCE-EVIDENCE-218';
	const target = '交接清单.md';
	const written = '第一项核验已完成。';
	await writeFile(join(cwd, source), `原始核验编号为 ${evidence}。`);
	const read = (path: string): ToolCall => ({ id: path, name: 'Read', input: { file_path: path } });
	const write = { id: 'original-write', name: 'Write', input: { file_path: target, content: written } };
	const laterBatches = await Promise.all(Array.from({ length: 6 }, async (_, index) => {
		const detail = `材料-${index}.md`;
		const check = `核验-${index}.md`;
		await writeFile(join(cwd, detail), `DETAIL-${index} ${'item '.repeat(160)} END-DETAIL-${index}`);
		await writeFile(join(cwd, check), `CHECK-${index}`);
		return [read(detail), read(check)];
	}));
	const batches = [[read(source), write], ...laterBatches];
	const auxiliary: ModelRequest[] = [];
	const service: Pick<ModelService, 'send' | 'contextLimits'> = {
		contextLimits: () => ({ contextWindow: 18_000, maxTokens: 1_024 }),
		async send(request) {
			auxiliary.push(request);
			return assert.fail('已完成的工具回执应在本地整理');
		},
	};
	let compactedRequest: ModelRequest | undefined;
	const original = connect((request) => {
		if (requestText(request).includes('Current task handoff summary (reference only)')) {
			compactedRequest = request;
			original.pause(active.taskId);
			return reply('');
		}
		const batch = batches.shift();
		return batch ? reply(batch.includes(write) ? '' : 'Verified item. '.repeat(150), batch) : reply('已读完材料。');
	}, firstModel, undefined, service);
	t.after(() => original.dispose());
	const conversationId = await original.createConversation();
	const active = original.submit({ conversationId, instruction: `请读取 ${source} 核验材料并创建 ${target}。`, refs: [] },
		{ approve: async () => true }, undefined, { executionMode: 'ask' });
	const paused = await active.result;
	assert.equal(paused.status, 'interrupted', paused.error);
	assert.ok(compactedRequest);
	assert.equal(auxiliary.length, 0);
	const material = requestText(compactedRequest);
	assert.ok(material.includes(`${source} (lines 1–1)`) && material.includes(evidence) && material.includes(`Created ${target}.`));
	assert.equal(compactedRequest.messages.some(({ toolCallId }) => toolCallId === source || toolCallId === write.id), false);
	const latest = laterBatches.find((batch) => batch.at(-1)?.id === dialogMessages(compactedRequest).at(-1)?.toolCallId);
	assert.ok(latest);
	assert.equal(await readFile(join(cwd, target), 'utf8'), written);
	const writtenAt = (await stat(join(cwd, target))).mtimeMs;
	original.dispose();

	const sent: ModelRequest[] = [];
	const reopened = connect((request) => {
		const stream = sent.length ? reply('核验完成。') : reply('', [{ ...write, id: 'repeat-write' }]);
		return {
			...stream,
			async *[Symbol.asyncIterator]() {
				assert.ok(request.beforeSend);
				await request.beforeSend('http://127.0.0.1:14080/v1/chat/completions');
				sent.push(request);
				yield* stream;
			},
		};
	}, firstModel, undefined, service);
	t.after(() => reopened.dispose());
	const saved = (await reopened.openConversation(conversationId))?.runs[0];
	assert.ok(saved?.runSummary);
	assert.ok(saved.runSummary.text.includes(evidence));
	const handoff = saved.runSummary.text;
	assert.ok(saved.runSummary.throughMessage > 0 && saved.runSummary.throughMessage < saved.state.messages.length);
	assert.equal(saved.state.messages.find(({ toolCallId }) => toolCallId === write.id)?.isError, false);
	assert.ok(saved.state.messages.find(({ toolCallId }) => toolCallId === source)?.content.includes(evidence));
	let confirmations = 0;
	const result = await reopened.resume(conversationId, active.taskId, {
		async confirmResume({ request }) {
			confirmations++;
			assert.equal(auxiliary.length, 0);
			assert.deepEqual(sent, []);
			assert.ok(requestText(request).includes(handoff));
			assert.ok(request.messages.some(({ toolCalls }) => toolCalls?.every(({ id }, index) => id === latest[index]?.id)
				&& toolCalls.length === latest.length));
			for (const { id } of latest) {
				const originalResult: Message | undefined = saved.state.messages.find(({ toolCallId }) => toolCallId === id);
				assert.ok(originalResult);
				const delivered = request.messages.find(({ toolCallId }) => toolCallId === id);
				assert.ok(delivered);
				assert.deepEqual({ ...delivered, content: originalResult.content }, originalResult);
				if (delivered.content !== originalResult.content) {
					assert.ok(delivered.content.startsWith(originalResult.content.split('\n')[0]!));
					assert.match(delivered.content, /shortened[\s\S]*re-read/iu);
				}
			}
			return true;
		},
	}, { executionMode: 'ask' }).result;
	assert.equal(confirmations, 1);
	assert.equal(result.status, 'done', result.error);
	assert.equal(result.messages.at(-1)?.content, '核验完成。');
	assert.equal(result.messages.find(({ toolCallId }) => toolCallId === 'repeat-write')?.skipped, true);
	assert.equal(await readFile(join(cwd, target), 'utf8'), written);
	assert.equal((await stat(join(cwd, target))).mtimeMs, writtenAt);
});

void test('resuming a saved task only restores explicit outside attachments', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const file = join(cwd, '..', '外部临时笔记.md');
	await writeFile(file, '恢复验证用的临时资料');

	for (const explicit of [false, true]) {
		const id = explicit ? 'explicit-attachment' : 'old-inferred-path';
		const sessions = connect((request) => request.messages.some(({ role }) => role === 'tool') ? reply('已核对。')
			: reply('', [{ id: 'read', name: 'Read', input: { file_path: file } }]));
		const task: Task = {
			id, status: 'running', createdAt: 1, updatedAt: 1,
			request: {
				conversationId: id, instruction: '核对临时资料。',
				refs: [{ path: file, ...(explicit ? { addedExternal: true as const } : {}) }],
			},
		};
		await store.append(id, [{ type: 'start', task, model: firstModel }]);
		const restored = await sessions.resume(id, id).result;
		const result = restored.messages.find(({ role }) => role === 'tool');
		assert.equal(result?.isError, !explicit);
		assert.equal(result?.content.includes('恢复验证用的临时资料'), explicit);
	}
});

for (const repair of [true, false]) {
	void test(repair ? 'resuming finishes a second edit without replaying the first edit'
		: 'resuming twice preserves both an unexecuted edit result and the final reply', async (t) => {
		const { cwd, connect } = await fixture(t);
		const file = '草稿.md';
		await writeFile(join(cwd, file), '标题\n旧正文\n');
		const read = { id: 'read', name: 'Read', input: { file_path: file } };
		const title = { id: 'title', name: 'Edit', input: {
			file_path: file, old_string: '标题', new_string: '新标题', replace_all: true,
		} };
		const body = { id: 'body', name: 'Edit', input: {
			file_path: file, old_string: '旧正文', new_string: '新正文',
		} };
		let turn = 0;
		const first = connect(() => reply('', ++turn === 1 ? [read] : [title, body]));
		const conversationId = await first.createConversation();
		const run = first.submit({ conversationId, instruction: '请修改 草稿.md。', refs: [] }, {
			async approve(preview) {
				if (preview.after === '新标题\n旧正文\n') return true;
				assert.equal(preview.after, '新标题\n新正文\n');
				first.dispose();
				return false;
			},
		});
		assert.equal((await run.result).status, 'interrupted');
		assert.equal(await readFile(join(cwd, file), 'utf8'), '新标题\n旧正文\n');

		if (!repair) {
			const paused = connect(() => {
				paused.dispose();
				return reply('');
			});
			assert.equal((await paused.resume(conversationId, run.taskId).result).status, 'interrupted');
		}

		const repeat = { ...title, id: 'repeat-title', input: { ...title.input, file_path: join(cwd, file) } };
		const overwrite = { id: 'overwrite', name: 'Write', input: { file_path: file, content: '不得覆盖已写入的修改' } };
		const finalText = repair ? '标题和正文修改已完成。' : '标题已修改。正文修改在上次中断时未执行。';
		const finish = reply(finalText);
		const replies = repair ? [
			reply('', [{ ...read, id: 'read-again' }]),
			reply('', [repeat, overwrite, { ...body, id: 'body-again', input: { ...body.input, replace_all: false } }]),
			finish,
		] : [finish];
		let firstRequest: ModelRequest | undefined;
		const reopened = connect((request) => {
			firstRequest ??= request;
			const next = replies.shift();
			assert.ok(next);
			return next;
		});
		const approvals: Array<string | undefined> = [];
		const result = await reopened.resume(conversationId, run.taskId, { async approve(preview) {
			approvals.push(preview.after);
			return true;
		} }).result;
		assert.equal(result.status, 'done', result.error);
		assert.equal(result.messages.at(-1)?.content, finalText);
		const skippedBody = firstRequest?.messages.find(({ toolCallId }) => toolCallId === body.id);
		assert.equal(skippedBody?.skipped, true);
		assert.equal(skippedBody?.isError, true);
		assert.match(skippedBody?.content ?? '', /Not executed before exit/);
		const restored = (await reopened.openConversation(conversationId))?.runs[0]?.state;
		assert.equal(restored?.messages.find(m => m.toolCallId === body.id)?.skipReason, 'not-executed-before-exit');
		assert.deepEqual(approvals, repair ? ['新标题\n新正文\n'] : []);
		assert.equal(await readFile(join(cwd, file), 'utf8'), repair ? '新标题\n新正文\n' : '新标题\n旧正文\n');
		assert.equal(replies.length, 0);
		if (repair) {
			const skipped = result.messages.filter((message) => message.skipped).map((message) => message.toolCallId);
			assert.deepEqual(skipped, ['body', 'repeat-title', 'overwrite']);
			assert.equal(result.messages.find((message) => message.toolCallId === 'body-again')?.isError, false);
		} else {
			assert.equal(result.messages.find(({ toolCallId }) => toolCallId === body.id)?.skipped, true);
		}
	});
}

void test('重启后只有旧版合法占位和新版未执行原因能让覆盖请求进入重新审批', async t => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const exitText = 'Not executed before exit. Complete this step when resuming; file modifications still require fresh confirmation.';
	const cases: [string, Partial<Message>, boolean][] = [
		[exitText, {}, true],
		['退出前未执行。继续任务时需要重新请求确认。', {}, true],
		['退出前未执行。继续任务时请补做此步骤，修改文件仍需重新请求确认。', {}, true],
		['未実行', { skipReason: 'not-executed-before-exit' }, true],
		[exitText, { skipped: undefined }, false],
		[exitText, { toolName: 'Read' }, false],
		['任意工具正文', {}, false],
	];
	for (const [i, [content, fields, allowed]] of cases.entries()) {
		const id = 'overwrite-' + i;
		const file = id + '.md';
		await writeFile(join(cwd, file), '甲');
		const task: Task = { id, status: 'running', createdAt: 1, updatedAt: 1,
			request: { conversationId: id, instruction: '修改 ' + file + '。', refs: [] } };
		const write = { id: 'same', name: 'Write', input: { file_path: file, content: '乙' } };
		await store.append(id, [
			{ type: 'start', task, model: firstModel },
			{ type: 'messages', taskId: id, messages: [
				{ role: 'user', content: task.request.instruction },
				{ role: 'assistant', content: '', toolCalls: [{ ...write, input: { file_path: file, content: '甲' } }] },
				{ role: 'tool', toolCallId: 'same', toolName: 'Write', content: '甲已写入', isError: false },
				{ role: 'assistant', content: '', toolCalls: [write] },
				{ role: 'tool', toolCallId: 'same', toolName: 'Write', content, skipped: true, isError: true, ...fields },
			] },
		]);
		const replies = [reply('', [{ id: 'read', name: 'Read', input: { file_path: file } }]), reply('', [write]), reply('已核对。')];
		const reopened = connect(() => replies.shift()!);
		t.after(() => reopened.dispose());
		let asks = 0;
		const result = await reopened.resume(id, id, { approve: async () => { asks++; return true; } }).result;
		assert.equal(asks, allowed ? 1 : 0, id + ' ' + (result.error ?? ''));
		assert.equal(await readFile(join(cwd, file), 'utf8'), allowed ? '乙' : '甲', id);
	}
});

void test('resuming a previously pending overwrite rereads the file and gets a fresh approval', async (t) => {
	const { cwd, connect } = await fixture(t);
	const file = '稿件.md';
	await writeFile(join(cwd, file), '旧标题\n旧正文\n');
	const read = { id: 'read', name: 'Read', input: { file_path: file } };
	const edit = { id: 'heading', name: 'Edit', input: { file_path: file, old_string: '旧标题', new_string: '新标题' } };
	const write = { id: 'overwrite', name: 'Write', input: { file_path: file, content: '新标题\n重写后的正文\n' } };
	const opening = [
		reply('', [read]), reply('', [edit]), reply('', [{ ...read, id: 'read-edited' }]), reply('', [write]),
	];
	const first = connect(() => {
		const next = opening.shift();
		assert.ok(next);
		return next;
	});
	const conversationId = await first.createConversation();
	const run = first.submit({ conversationId, instruction: '请修改 稿件.md。', refs: [] }, {
		async approve(preview) {
			if (preview.after === '新标题\n旧正文\n') return true;
			assert.equal(preview.after, write.input.content);
			first.dispose();
			return false;
		},
	});
	assert.equal((await run.result).status, 'interrupted');
	assert.equal(await readFile(join(cwd, file), 'utf8'), '新标题\n旧正文\n');

	const recovery = [
		reply('', [{ ...read, id: 'read-for-resume' }]), reply('', [{ ...write, id: 'overwrite-after-resume' }]), reply('已续做。'),
	];
	const reopened = connect(() => {
		const next = recovery.shift();
		assert.ok(next);
		return next;
	});
	const previews: Array<string | undefined> = [];
	const result = await reopened.resume(conversationId, run.taskId, { async approve(preview) {
		previews.push(preview.after);
		return true;
	} }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(result.messages.at(-1)?.content, '已续做。');
	assert.deepEqual(previews, [write.input.content]);
	assert.equal(await readFile(join(cwd, file), 'utf8'), write.input.content);
});

void test('resume reviews the request before sending and leaves the saved task intact on cancellation', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const path = '续做确认.md';
	const savedText = '只用于本地验证的笔记内容';
	await writeFile(join(cwd, path), savedText);
	const read = { id: 'read-before-resume', name: 'Read', input: { file_path: path } };
	let rounds = 0;
	const initial = connect(() => ++rounds === 1 ? reply('', [read]) : reply('已显示的半段。'));
	const id = await initial.createConversation();
	const original = initial.submit({ conversationId: id, instruction: '读取临时笔记再总结。', refs: [{ path }] }, {
		onEvent(event) {
			if (event.type === 'text-delta') initial.pause(original.taskId);
		},
	});
	assert.equal((await original.result).status, 'interrupted');
	const store = createConversationStore(directory);
	const before = await store.load(id);
	const sent: ModelRequest[] = [];
	const address = 'http://127.0.0.1:14080/v1/chat/completions';
	const resumed = connect((request, onUsage) => {
		const stream = reply('续做完成。', [], { reportedUsage: { output: 10 } });
		return {
			...stream,
			async *[Symbol.asyncIterator]() {
				assert.ok(request.beforeSend);
				await request.beforeSend(address);
				onUsage?.({ reportedUsage: { input: 5 }, usageStatus: 'provisional' });
				await request.beforeSend(address);
				sent.push(request);
				yield* stream;
			},
		};
	});

	const declined = await resumed.resume(id, original.taskId, {
		async confirmResume(preview) {
			assert.equal(preview.address, address);
			assert.equal(preview.source.refs[0]?.path, path);
			assert.ok(preview.request.messages.some(({ content }) => content.includes(savedText)));
			assert.ok(preview.request.messages.some(({ content }) => content.includes('已显示的半段。')));
			assert.deepEqual(sent, []);
			return false;
		},
	}).result;
	assert.equal(declined.status, 'interrupted');
	assert.deepEqual(await store.load(id), before);
	assert.deepEqual(sent, []);

	let approvals = 0;
	const completed = await resumed.resume(id, original.taskId, {
		async confirmResume(preview) {
			assert.equal(preview.address, address);
			approvals++;
			return true;
		},
	}).result;
	assert.equal(completed.status, 'done', completed.error);
	assert.equal(approvals, 1);
	assert.equal(sent.length, 1);
	const lastUsage = completed.auxiliaryUsage?.at(-1);
	assert.equal(typeof lastUsage?.id, 'string');
	assert.equal(lastUsage?.kind, 'main-attempt');
	assert.equal(lastUsage?.usageStatus, 'provisional');
	assert.equal(lastUsage?.reportStatus, 'reported');
	assert.deepEqual(lastUsage?.reportedUsage, { input: 5 });
	assert.deepEqual(completed.messages.at(-1)?.reportedUsage, { output: 10 });
});

void test('a resumed run refuses to send to an address other than the one approved', async (t) => {
	const { directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const id = 'resume-address-changed';
	const task: Task = {
		id, status: 'running', createdAt: 1, updatedAt: 1, request: { conversationId: id, instruction: '整理临时资料。', refs: [] },
	};
	await store.append(id, [{ type: 'start', task, model: firstModel }]);
	const addresses = ['http://127.0.0.1:14080/v1/chat/completions', 'http://127.0.0.1:14081/v1/chat/completions'];
	const sent: string[] = [];
	const sessions = connect((request) => ({
		...reply('完成。'),
		async *[Symbol.asyncIterator]() {
			assert.ok(request.beforeSend);
			for (const address of addresses) {
				await request.beforeSend(address);
				sent.push(address);
				yield* reply('暂存内容。');
			}
		},
	}));
	const result = await sessions.resume(id, id, { confirmResume: async () => true }).result;
	assert.equal(result.status, 'failed');
	assert.match(result.error ?? '', /发送地址已改变/);
	assert.deepEqual(sent, addresses.slice(0, 1));
});

void test('队列和重新编辑沿用有选择记录的库外资料', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const outside = join(cwd, '..', '资料.md');
	await writeFile(outside, '测试资料');
	const sessions = connect((request) => dialogMessages(request).at(-1)?.role === 'tool' ? reply('已核对。')
		: reply('', [{ id: 'read', name: 'Read', input: { file_path: outside } }]));
	t.after(() => sessions.dispose());
	for (const explicit of [true, false]) {
		const id = await sessions.createConversation();
		const request: TaskRequest = { conversationId: id, instruction: '读取资料。', refs: [{ path: outside, ...(explicit && { addedExternal: true }) }] };
		const message = { id: 'queued', request };
		await store.enqueue(id, message);
		const queued = await sessions.submitQueued(message, {}, () => {}).result;
		const edited = await sessions.submit(request, {}, queued.taskId).result;
		for (const state of [queued, edited]) {
			assert.equal(state.status, 'done', state.error);
			assert.equal(state.messages.find(({ toolCallId }) => toolCallId === 'read')?.isError, !explicit);
		}
	}
});

void test('续做保留只读技能工具且侧聊继承原对话和原笔记范围', async (t) => {
	const { directory, connect, setActiveNote } = await fixture(t);
	const store = createConversationStore(directory);
	const requests: ModelRequest[] = [];
	const sessions = connect((request) => { requests.push(request); return reply('已核对。'); }, firstModel, undefined, undefined, true);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const request = { conversationId: id, instruction: '旧正文', refs: [], skillScope: ['会议'], skillNotePaths: ['会议/原稿.md'] };
	const task: Task = { id: 'paused', request, createdAt: 1, updatedAt: 1, status: 'running' };
	await store.append(id, [{ type: 'start', task, model: firstModel },
		{ type: 'messages', taskId: task.id, messages: [{ role: 'user', content: request.instruction }] }]);
	assert.equal((await sessions.resume(id, task.id).result).status, 'done');
	const tools = requests[0]!.tools.map(({ name }) => name);
	// 技能清单已移出常驻集合，只读技能里仅 read_skill 仍直接可见。
	assert.ok(tools.includes('read_skill'));
	assert.ok(!tools.includes('install_skill'));
	const snapshot = await store.load(id);
	setActiveNote('另一处/新稿.md');
	const side = sessions.createSideChat(snapshot.runs, { parentId: id, mode: 'ask' });
	assert.deepEqual(side.skillScope, ['会议']);
	const follow = side.submit({ instruction: '继续核对' });
	assert.deepEqual(follow.request.skillNotePaths, ['会议/原稿.md']);
	assert.equal((await follow.result).status, 'done');
	const sent = requestText(requests.at(-1));
	assert.match(sent, /旧正文/u);
	assert.doesNotMatch(sent, /新稿/u);
	const handoff = side.submit({ instruction: '队列转来的问题', skillScope: ['课题'], skillNotePaths: ['课题/排队时打开.md'] });
	assert.deepEqual(handoff.request.skillNotePaths, ['课题/排队时打开.md']);
	await handoff.result;
});

void test('重开后内置探索及其原有下级保持只读，未知工具进度不能续做', async (t) => {
	const { directory, connect } = await fixture(t);
	const requests = new Map<string, ModelRequest>();
	const settings = { ...firstModel, providerModels: { [firstModel.providerId]: [firstModel.model] } };
	const sessions = connect((request) => { requests.set(request.sessionId!, request); return reply('完成。'); }, settings);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const store = createConversationStore(directory);
	const task: Task = { id: 'old-root', request: { conversationId: id, instruction: '核对', refs: [] }, status: 'running', createdAt: 1, updatedAt: 1 };
	const call = { id: 'started', name: 'Edit', input: {} };
	await store.append(id, [
		{ type: 'start', task, model: firstModel },
		{ type: 'subagent', agentId: 'scout', record: { kind: 'create', agent: { id: 'scout', name: '探索', role: 'explorer', rootTaskId: task.id, model: firstModel } } },
		{ type: 'subagent', agentId: 'nested', record: { kind: 'create', agent: { id: 'nested', name: '下级', role: 'worker', parentId: 'scout', rootTaskId: task.id, model: firstModel } } },
		{ type: 'subagent', agentId: 'custom', record: { kind: 'create', instructions: '用户自定义的写作角色。', agent: { id: 'custom', name: '同名自设角色', role: 'explorer', rootTaskId: task.id, model: firstModel } } },
		{ type: 'subagent', agentId: 'scout', record: { kind: 'run', entry: { type: 'start', task: { ...task, id: 'pending' }, model: firstModel } } },
		{ type: 'subagent', agentId: 'scout', record: { kind: 'run', entry: { type: 'messages', taskId: 'pending', messages: [
			{ role: 'user', content: '核对' }, { role: 'assistant', content: '', toolCalls: [call] },
		], step: { turn: 1, phase: 'tool', call } } } },
	]);
	const controls = sessions.subagents!;
	await controls.load(id);
	await assert.rejects(controls.resume(id, 'scout', 'full-access'), /Check saved subtask progress/u);
	assert.equal(requests.size, 0);
	for (const agent of ['scout', 'nested', 'custom']) {
		await controls.addInstruction(id, agent, '独立核对。', 'full-access');
		await new Promise<void>((resolve) => {
			const check = () => {
				if (controls.snapshot(id).agents.find(({ id }) => id === agent)?.status === 'done') { unsubscribe(); resolve(); }
			};
			const unsubscribe = controls.subscribe(id, check);
			check();
		});
		const projected = requests.get(agent)?.tools ?? [];
		assert.ok(projected.some(({ name }) => name === 'Read'));
		assert.equal(projected.some(({ name }) => name === 'Write'), agent === 'custom');
	}
});

void test('旧队列插话沿用原记录完成出队，并把补齐的技能范围用于本轮', async (t) => {
	const { connect, directory, cwd } = await fixture(t);
	await writeFile(join(cwd, '附件.md'), '样例');
	const sessions = connect(() => reply('收到。'), firstModel, undefined, undefined, true);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const store = createConversationStore(directory);
	const message = { id: 'old-queue', request: { conversationId: id, instruction: '补充资料', refs: [{ path: '附件.md' }] } };
	await store.enqueue(id, message);
	const run = sessions.submit({ conversationId: id, instruction: '开始', refs: [] });
	const [result] = await Promise.all([run.result, sessions.steer(run.taskId, message)]);
	assert.equal(result.status, 'done', result.error);
	assert.deepEqual(result.messages.find(({ id }) => id === 'steer:old-queue')?.skillNotePaths, ['附件.md']);
	assert.deepEqual(await store.getQueued(id), []);
});

void test('编辑插话：所在轮次和之后的轮次一并裁掉，编辑后的内容作为新一轮发送', async (t) => {
	const { connect, directory } = await fixture(t);
	const sent: ModelRequest[] = [];
	let steering: Promise<void> | undefined;
	let run!: { taskId: string; result: Promise<{ taskId: string; status: string; error?: string; messages: { role: string }[] }> };
	const sessions = connect((request) => {
		sent.push(request);
		// 第一段回答生成时才登记插话，它会写在第一段回答之后。
		if (sent.length === 1) steering = sessions.steer(run.taskId, message);
		return reply(`回答 ${sent.length}`);
	}, firstModel, undefined, undefined, true);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const store = createConversationStore(directory);
	const message = { id: 'mid', request: { conversationId: id, instruction: '中途插话', refs: [] } };
	await store.enqueue(id, message);
	run = sessions.submit({ conversationId: id, instruction: '原始问题', refs: [] });
	const [first] = await Promise.all([run.result, steering!]);
	assert.equal(first.status, 'done', first.error);
	const stored = (await sessions.openConversation(id))?.runs[0]?.state;
	assert.deepEqual(stored?.messages.map(({ role }) => role), ['user', 'assistant', 'user', 'assistant']);
	assert.ok(stored?.messages.find(({ id }) => id === 'steer:mid')?.steerAt, '插话记录保存写入时间');
	assert.equal((await sessions.submit({ conversationId: id, instruction: '之后的问题', refs: [] }).result).status, 'done');

	const edited = sessions.submit({ conversationId: id, instruction: '改用列表', refs: [] }, {}, first.taskId);
	assert.equal((await edited.result).status, 'done');
	assert.deepEqual((await sessions.openConversation(id))?.runs.map(({ state }) => [state.taskId, state.status]),
		[[edited.taskId, 'done']]);
	// 新一轮只看到编辑后的内容：原轮次、旧插话和之后的问题都不在其中。
	assert.deepEqual(dialogMessages(sent.at(-1)).map(({ content }) => content), ['改用列表']);
});

void test('已批准计划中的明确写入缺少回执时，重开仍提示未确认，计划不自动归档', async t => {
	const { connect, cwd, directory } = await fixture(t);
	const requests: ModelRequest[] = [];
	const markdown = '# 摘要整理\n\n## 验收条件\n- 摘要.md 有正文。';
	const sessions = connect(request => {
		requests.push(request);
		if (requests.length === 1) return reply('', [{ id: 'submit', name: 'SubmitPlan', input: { markdown } }]);
		return reply('已创建。');
	}, firstModel, undefined, undefined, false, true);
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const instruction = '创建 摘要.md。不要修改其他文件。';
	const planned = await sessions.submit({ conversationId, intent: 'plan', instruction, refs: [] }).result;
	assert.equal(planned.status, 'done', planned.error);
	const plan = submittedPlan((await sessions.openConversation(conversationId))?.runs.at(-1));
	assert.ok(plan);
	for (const mode of ['continue', 'fresh'] as const) {
		const branch = await sessions.forkConversation(conversationId, plan.taskId);
		const copy = submittedPlan(branch.runs.at(-1));
		assert.ok(copy);
		const start = requests.length;
		const result = await sessions.submit(approvedPlanRequest(copy, mode)).result;
		assert.equal(result.status, 'partial', result.error);
		assert.deepEqual(requests.slice(start).map(r => requestText(r).includes('Delivery check.')), [false, true]);
		const reopened = createConversationStore(directory);
		const saved = await reopened.load(branch.id);
		const execution = saved.runs.at(-1)!;
		assert.equal(execution.state.status, 'partial');
		assert.ok(restoreExecution(execution).items.some(item => item.kind === 'notice' && item.code === 'partial'));
		assert.ok(!execution.state.messages.some(m => m.role === 'user' && m.content.includes('Delivery check.')));
		const original = saved.runs.find(run => run.state.taskId === copy.taskId);
		assert.ok(original && !original.planArchived, '原计划不能因口头宣称成功而自动归档');
		assert.equal((await reopened.readPlanDraft(branch.id, copy.taskId))?.markdown, markdown);
	}
	await assert.rejects(access(join(cwd, '摘要.md')), { code: 'ENOENT' });
});

void test('模型提交的计划只读、可编辑，确认时核对版本和执行上下文', async (t) => {
	const { connect, cwd, directory } = await fixture(t);
	const earlier = '旧对话私有前缀，fresh 执行不应引用。';
	const original = '# 整理索引\n\n## 验收条件\n- 核对现有索引。';
	const edited = original.replace('核对现有索引', '归档已核对的索引');
	const revisedDraft = edited.replace('归档已核对的索引', '把归档规则写入计划');
	const outside = join(cwd, '..', 'plan-external.md');
	await writeFile(outside, 'EXTERNAL-PLAN-SECRET');
	const calls: ToolCall[] = [
		{ id: 'enter-plan', name: 'EnterPlanMode', input: {} },
		{ id: 'illegal-write', name: 'Write', input: { file_path: 'illegal.md', content: 'unexpected write' } },
		{ id: 'illegal-read', name: 'Read', input: { file_path: outside } },
		{ id: 'empty-submit', name: 'SubmitPlan', input: {} },
		{ id: 'submit-plan', name: 'SubmitPlan', input: { markdown: original } },
	];
	let turns = 0;
	const executions: ModelRequest[] = [];
	let continued: ModelRequest | undefined;
	const sessions = connect((request) => {
		turns++;
		if (request.messages.some(({ content }) => content === '请补充归档规则。')) {
			if (request.messages.some(({ toolCallId }) => toolCallId === 'submit-revised-plan')) return reply('已提交修订，请核对。');
			// 上一版由运行时在运行提醒里交付，模型不再单独读取。
			assert.match(requestText(request), /归档已核对的索引/u);
			return reply('', [{ id: 'submit-revised-plan', name: 'SubmitPlan', input: { markdown: revisedDraft } }]);
		}
		if (request.messages.some(({ content }) => content === '执行后的新请求。')) {
			continued = request;
			return reply('继续处理。');
		}
		if (request.messages.some((message) => promptText(message).includes('<approved-plan>'))) {
			executions.push(request);
			return reply('已执行。');
		}
		if (turns === 1) return reply('保留旧对话。');
		if (!request.messages.some(({ toolCallId }) => toolCallId === 'submit-plan')) {
			for (const name of ['EnterPlanMode', 'SubmitPlan']) {
				assert.ok(request.tools.some(tool => tool.name === name), name + ' 必须先在请求中合法声明');
				assert.equal(request.toolExecutionAllowList?.includes(name), true);
			}
			return reply('', calls);
		}
		return reply('计划已提交，请确认。');
	}, firstModel, undefined, undefined, false, true);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	await sessions.submit({ conversationId: id, instruction: earlier, refs: [] }).result;
	const run = await sessions.submit({ conversationId: id, instruction: '规划索引更新。', refs: [] }, {}, undefined, { executionMode: 'full-access' }).result;
	assert.equal(run.status, 'done', run.error);
	assert.equal(turns, 2, '动态切到计划后成功提交，无模型确认轮次');
	for (const callId of ['enter-plan', 'submit-plan']) {
		const result = run.messages.find(({ toolCallId }) => toolCallId === callId);
		assert.equal(result?.isError, false, result?.content ?? callId);
	}
	for (const callId of ['illegal-write', 'illegal-read', 'empty-submit']) {
		assert.equal(run.messages.find(({ toolCallId }) => toolCallId === callId)?.isError, true, callId);
	}
	await assert.rejects(access(join(cwd, 'illegal.md')), { code: 'ENOENT' });
	assert.doesNotMatch(JSON.stringify(run.messages), /EXTERNAL-PLAN-SECRET/u);
	const reopened = createConversationStore(directory);
	const saved = (await reopened.load(id)).runs.at(-1);
	assert.equal(saved?.request.intent, 'plan');
	const plan = submittedPlan(saved);
	assert.ok(plan);
	assert.equal(plan.markdown, original);
	const file = join(directory, `${id}.plan.${plan.taskId}.md`);
	assert.match(await readFile(file, 'utf8'), /scribe-saved-plan: submitted/u);
	await reopened.savePlanDraft(id, plan.taskId, { submitted: true, markdown: edited }, plan.revision);
	const fork = await sessions.forkConversation(id, plan.taskId);
	const revised = submittedPlan((await reopened.load(id)).runs.at(-1));
	const forked = submittedPlan(fork.runs.at(-1));
	assert.ok(revised && forked);
	assert.equal(revised.markdown, edited);
	assert.equal(forked.revision, revised.revision);
	await assert.rejects(reopened.savePlanDraft(id, plan.taskId, { submitted: true, markdown: original }, plan.revision), /计划已变化/u);
	const stale = await sessions.submit(approvedPlanRequest(plan, 'fresh')).result;
	assert.equal(stale.status, 'failed');
	assert.match(stale.error ?? '', /计划已变化/u);
	const broadened = await sessions.submit({ ...approvedPlanRequest(revised), refs: [{ path: 'added.md', kind: 'file' }] }).result;
	assert.equal(broadened.status, 'failed');
	assert.equal(executions.length, 0);
	const revisionBranch = await sessions.forkConversation(id, plan.taskId);
	const beforeRevision = turns;
	const revision = await sessions.submit({ conversationId: revisionBranch.id, instruction: '请补充归档规则。',
		intent: 'plan', revisesPlanTaskId: plan.taskId, refs: [] }).result;
	assert.equal(revision.status, 'done', revision.error);
	assert.equal(turns - beforeRevision, 1);
	assert.equal(submittedPlan((await reopened.load(revisionBranch.id)).runs.at(-1))?.markdown, revisedDraft);
	assert.equal((await sessions.submit(approvedPlanRequest(revised, 'fresh')).result).status, 'done');
	assert.equal((await sessions.submit(approvedPlanRequest(forked, 'continue')).result).status, 'done');
	assert.equal(executions.length, 2);
	assert.doesNotMatch(JSON.stringify(executions[0]), new RegExp(earlier, 'u'));
	assert.match(JSON.stringify(executions[1]), new RegExp(earlier, 'u'));
	assert.match(requestText(executions[0]), /<approved-plan>[\s\S]*归档已核对的索引[\s\S]*<\/approved-plan>/u);
	const completed = await reopened.load(id);
	assert.equal(completed.runs.find(({ state }) => state.taskId === plan.taskId)?.planArchived, true);
	const executionBranch = await sessions.forkConversation(id, completed.runs.at(-1)!.state.taskId);
	const branchFromPlan = await sessions.forkConversation(executionBranch.id, plan.taskId);
	assert.equal(submittedPlan(branchFromPlan.runs.at(-1))?.markdown, edited);
	assert.equal((await sessions.submit({ conversationId: id, instruction: '执行后的新请求。', refs: [] }).result).status, 'done');
	assert.ok(continued);
	assert.doesNotMatch(JSON.stringify(continued.messages), new RegExp(earlier, 'u'));
	assert.match(JSON.stringify(continued.messages), /归档已核对的索引/u);
	await sessions.deleteConversation(id);
	await assert.rejects(access(file), { code: 'ENOENT' });
});

void test('结构化计划正文重复标题和编号验收时仍一次提交，卡片以独立字段为准', async (t) => {
	const { connect, directory } = await fixture(t);
	const literal = ['```markdown', '## 验收条件', '1. 代码示例里的内容。', '```'].join('\n');
	const body = ['# 正文重复标题', '逐页核对旧索引。', literal, '## 验收条件', '1. 正文里的冲突条件。',
		'### 补充', '冲突章节的细节。', '## 范围', '仅处理现有索引。'].join('\n\n');
	let requests = 0;
	const sessions = connect((request) => {
		requests++;
		if (requests === 2) {
			assert.match(requestText(request), /<approved-plan>[\s\S]*逐页核对旧索引。/u);
			assert.equal(JSON.stringify(request.messages).match(/逐页核对旧索引。/gu)?.length, 1);
			return reply('已按确认的计划执行。');
		}
		const submit = request.tools.find(({ name }) => name === 'SubmitPlan');
		assert.deepEqual(submit?.inputSchema.required, ['title', 'body', 'criteria', 'intent']);
		return reply('', [{ id: 'submit-structured', name: 'SubmitPlan', input: {
			title: '索引整理', body, criteria: ['每个条目都有来源。'], decisions: '请决定是否保留旧别名。',
		} }]);
	}, firstModel, undefined, undefined, false, true);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const result = await sessions.submit({ conversationId: id, instruction: '给出整理方案。', intent: 'plan', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(requests, 1);
	const plan = submittedPlan((await createConversationStore(directory).load(id)).runs.at(-1));
	assert.ok(plan);
	assert.equal(plan.title, '索引整理');
	assert.deepEqual(plan.criteria, ['每个条目都有来源。']);
	assert.deepEqual(plan.markdown.split('\n').filter((line) => /^# /u.test(line)), ['# 索引整理']);
	assert.doesNotMatch(plan.markdown, /正文里的冲突条件|冲突章节的细节/u);
	assert.ok(plan.markdown.includes(literal));
	assert.match(plan.markdown, /仅处理现有索引。\n\n## Decisions for you\n请决定是否保留旧别名。/u);
	assert.equal((await sessions.submit(approvedPlanRequest(plan, 'continue')).result).status, 'done');
	assert.equal(requests, 2);
});

void test('conversation tools launch unopened chats, route approvals once, and manage saved history', { timeout: 10_000 }, async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const create: ToolCall = { id: 'created', name: 'CreateConversation', input: { title: '原来的标题', message: '后台任务正文' } };
	const write: ToolCall = { id: 'target-write', name: 'Write', input: { file_path: 'managed.md', content: '新内容' } };
	let created: string | undefined;
	const requests: ModelRequest[] = [];
	const call = (id: string, name: string, input: unknown): ToolCall => ({ id, name, input });
	const sessions = connect((request) => {
		requests.push(request);
		const turns = dialogMessages(request);
		const user = turns.filter(({ role }) => role === 'user').at(-1)?.content;
		if (user === '后台任务正文') return turns.at(-1)?.role === 'tool' ? reply('后台完成') : reply('', [write]);
		if (user?.startsWith('创建后台任务')) {
			const result = turns.find(({ toolCallId }) => toolCallId === 'created');
			if (!result) return reply('', [create]);
			assert.equal(result.isError, false, result.content);
			created = (JSON.parse(result.content) as { id: string }).id;
			const waited = turns.find(({ toolCallId }) => toolCallId === 'wait');
			if (!waited) return reply('', [call('wait', 'WaitConversations', { conversation_ids: [created], timeout_ms: 2000 })]);
			assert.match(waited.content, /awaiting-approval/u);
			return reply('后台等待审批');
		}
		if (user === '管理已有对话') {
			if (turns.at(-1)?.role === 'tool') return reply('管理完成');
			return reply('', [
				call('read', 'ReadConversation', { conversation_id: created, max_chars: 10, include_outputs: true }),
				call('rename', 'UpdateConversation', { conversation_id: created, title: '新标题' }),
				call('fork', 'ForkConversation', { conversation_id: created }),
				call('archive', 'UpdateConversation', { conversation_id: created, archived: true }),
				call('archived', 'ListConversations', { limit: 1, archived: true }),
				call('restore', 'UpdateConversation', { conversation_id: created, archived: false }),
				call('noop', 'UpdateConversation', { conversation_id: created }),
				call('both', 'UpdateConversation', { conversation_id: created, title: '新标题', archived: true }),
				call('unarchive', 'UpdateConversation', { conversation_id: created, archived: false }),
			]);
		}
		return reply('普通答复');
	}, firstModel, undefined, undefined, false, false, false, true);
	t.after(() => sessions.dispose());
	const source = await sessions.createConversation();
	const approvals: string[] = [];
	const first = await sessions.submit({ conversationId: source, instruction: '创建后台任务', refs: [], chatQuotes: ['不应投递的引用'] }, {
		approve: async (approval) => { approvals.push(approval.title); return true; },
	}, undefined, { executionMode: 'ask' }).result;
	assert.equal(first.status, 'done', first.error);
	assert.deepEqual(approvals, ['Create and start conversation']);
	assert.ok(created);
	const pending = sessions.activity.visible(source).find(({ id }) => id === created);
	assert.ok(pending?.approval);
	const leave = sessions.activity.present(created);
	assert.equal(sessions.activity.visible(source).length, 0);
	const card = sessions.activity.visible(created)[0]?.approval;
	assert.equal(card, pending.approval);
	assert.ok(card);
	card.decide({ allow: false, instruction: '不要写入。' });
	card.decide(true);
	leave();
	for (let i = 0; i < 100 && sessions.activity.visible(source).length; i++) await delay(10);
	await assert.rejects(access(join(cwd, 'managed.md')), { code: 'ENOENT' });
	const saved = (await store.load(created)).runs[0];
	const rejected = saved?.state.messages.find(({ toolCallId }) => toolCallId === write.id);
	assert.equal(rejected?.isError, true);
	assert.match(rejected?.content ?? '', /User's follow-up instruction: 不要写入。/u);
	assert.equal(saved?.request.conversationSource?.conversationId, source);
	assert.deepEqual(saved?.request.refs, []);
	assert.ok(requests.filter((request) => requestText(request).includes('后台任务正文')).some((request) =>
		!requestText(request).includes('不应投递的引用')));
	const managementApprovals: string[] = [];
	const second = await sessions.submit({ conversationId: source, instruction: '管理已有对话', refs: [] }, {
		approve: async ({ title }) => { managementApprovals.push(title); return true; },
	}, undefined, { executionMode: 'ask' }).result;
	assert.deepEqual(managementApprovals, ['Update conversation', 'Fork conversation', 'Update conversation', 'Update conversation', 'Update conversation', 'Update conversation']);
	const results = second.messages.filter(({ role }) => role === 'tool');
	assert.deepEqual(results.map(({ isError, content }) => isError ? content : false),
		[false, false, false, false, false, false, 'Specify conversation fields to change.', false, false]);
	assert.match(results[0]?.content ?? '', /referenceOnly/u);
	assert.match(results[4]?.content ?? '', /新标题/u);
	assert.equal((await store.list()).find(({ id }) => id === created)?.archived, undefined);
	assert.equal((await store.list()).find(({ id }) => id === created)?.title, '新标题');
});

void test('conversation read keeps the preview and retrieves a message or a directory entry on demand', async (t) => {
	const { directory, connect } = await fixture(t, false, true);
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	const target = 'read-detail-target';
	const other = 'read-detail-other';
	const answer = '这一条回复有完整内容。';
	await store.createEmpty(target);
	await store.createEmpty(other);
	const nested = join(directory, target, 'logs');
	await mkdir(nested);
	await writeFile(join(nested, 'trace.gz'), gzipSync('第一段证据🙂第二段证据'));
	await writeFile(join(nested, 'binary.dat'), Buffer.from([0, 128, 255]));
	await writeFile(join(directory, other, 'private.txt'), '属于另一段对话');
	// Windows 的普通权限不能创建文件符号链接，那里下面的目录清单不包含这一项。
	if (process.platform !== 'win32') await symlink(join(directory, other, 'private.txt'), join(nested, 'link.txt'));

	type Entry = { name: string; detailId: string };
	type Detail = { detail: { content: string }; content: string; nextOffset: number; encoding: string; entries: Entry[] };
	type Preview = { detailsId: string; turns: { messages: { role: string; content: string; detailId: string }[] }[] };
	const read = (id: string, input: Record<string, unknown>, conversation_id = target): ToolCall =>
		({ id, name: 'ReadConversation', input: { conversation_id, ...input } });
	const sessions = connect((request) => {
		if (request.sessionId === target) return reply(answer);
		const messages = dialogMessages(request);
		const result = (id: string) => messages.find(({ toolCallId }) => toolCallId === id);
		const parse = <T,>(id: string) => JSON.parse(result(id)!.content) as T;
		if (!result('preview')) return reply('', [read('preview', { max_chars: 6 })]);
		const preview = parse<Preview>('preview');
		const shown = preview.turns[0]!.messages.find(({ role }) => role === 'assistant')!;
		assert.equal(shown.content, '这一条回复…');
		if (!result('directory')) return reply('', [
			read('message', { detail_id: shown.detailId }), read('directory', { detail_id: preview.detailsId }),
			read('wrong-conversation', { detail_id: preview.detailsId }, other),
			read('traversal', { detail_id: Buffer.from(Buffer.from(preview.detailsId, 'base64url').toString() + '../' + other + '/private.txt').toString('base64url') }),
		]);
		assert.equal(parse<Detail>('message').detail.content, answer);
		assert.ok(result('wrong-conversation')?.isError);
		assert.ok(result('traversal')?.isError);
		const logs = parse<Detail>('directory').entries.find(({ name }) => name === 'logs')!;
		if (!result('logs')) return reply('', [read('logs', { detail_id: logs.detailId })]);
		const entries = parse<Detail>('logs').entries;
		assert.deepEqual(entries.map(({ name }) => name), ['binary.dat', 'trace.gz']);
		const trace = entries[1]!.detailId;
		if (!result('trace')) return reply('', [
			read('trace', { detail_id: trace, max_chars: 17 }),
			read('binary', { detail_id: entries[0]!.detailId }),
		]);
		const first = parse<Detail>('trace');
		if (!result('rest')) return reply('', [read('rest', { detail_id: trace, offset: first.nextOffset })]);
		const binary = parse<Detail>('binary');
		assert.equal(binary.encoding, 'base64');
		assert.deepEqual(Buffer.from(binary.content, 'base64'), Buffer.from([0, 128, 255]));
		assert.equal(first.content + parse<Detail>('rest').content, '第一段证据🙂第二段证据');
		return reply('已按需读取。');
	}, firstModel, undefined, undefined, false, false, false, true);
	t.after(() => sessions.dispose());
	assert.equal((await sessions.submit({ conversationId: target, instruction: '保存一条消息', refs: [] }).result).status, 'done');
	const result = await sessions.submit({ conversationId: await sessions.createConversation(), instruction: '核对对话详情', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(result.messages.at(-1)?.content, '已按需读取。');
});

void test('an independent side chat uses its opening snapshot, records a file edit, and delivers only the body', { timeout: 10_000 }, async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const parentMarker = 'main-history-marker';
	const sideMarker = 'side-history-marker';
	const authorization = '请把「单独交给主对话的正文」发给本侧聊的主对话。';
	const write: ToolCall = { id: 'side-write', name: 'Write', input: { file_path: 'side.md', content: '侧聊写入' } };
	const send: ToolCall = { id: 'side-send', name: 'SendConversationMessage', input: { message: '单独交给主对话的正文', authorization } };
	const observed: string[] = [];
	const sessions = connect((request) => {
		const messages = dialogMessages(request);
		const latest = messages.filter(({ role }) => role === 'user').at(-1)?.content;
		if (latest?.startsWith('只查看引文。')) {
			return messages.at(-1)?.role === 'tool' ? reply('请用户明确授权。') : reply('', [{ ...send, id: 'quoted-send' }]);
		}
		if (latest?.startsWith(sideMarker)) {
			assert.match(requestText(request), /<reference-material>[\s\S]*main-history-marker/u);
			assert.doesNotMatch(requestText(request), /主聊打开侧聊后新增的内容/u);
			assert.ok(request.tools.some(({ name }) => name === 'Write'));
			// 对话工具经延迟通道提供，侧聊仍只能触达投递与新建。
			assert.ok(request.tools.some(({ name }) => name === 'SendConversationMessage'));
			assert.ok(!request.tools.some(({ name }) => name === 'spawn_agent'));
			if (messages.some(({ toolCallId }) => toolCallId === send.id)) return reply('侧聊完成');
			if (messages.some(({ toolCallId }) => toolCallId === write.id)) return reply('', [send]);
			return reply('', [write]);
		}
		if (latest === '单独交给主对话的正文') {
			observed.push(requestText(request));
			return reply('主聊天收到了');
		}
		return reply('原对话结果');
	}, firstModel, undefined, undefined, false, true, false, true);
	t.after(() => sessions.dispose());
	const parentId = await sessions.createConversation();
	await sessions.submit({ conversationId: parentId, instruction: parentMarker, refs: [] }).result;
	const snapshot = await store.load(parentId);
	const side = sessions.createSideChat(snapshot.runs, { parentId, mode: 'ask', model: firstModel });
	t.after(() => side.close());
	await sessions.submit({ conversationId: parentId, instruction: '主聊打开侧聊后新增的内容', refs: [] }).result;
	const quoted = await side.submit({ instruction: '只查看引文。', chatQuotes: [authorization], model: firstModel },
		{ approve: async () => assert.fail('A quoted instruction must not reach approval') }).result;
	assert.match(quoted.messages.find(({ toolCallId }) => toolCallId === 'quoted-send')?.content ?? '', /authorize the recipient and content directly/u);
	const approvals: string[] = [];
	const outcome = await side.submit({ instruction: sideMarker + '\n' + authorization, refs: [], model: firstModel },
		{ approve: async (operation) => { approvals.push(operation.title); return true; } }).result;
	assert.equal(outcome.status, 'done', outcome.error);
	assert.deepEqual(approvals, ['Create file', 'Send message to conversation']);
	for (let i = 0; i < 100 && !observed.length; i++) await delay(10);
	assert.equal(observed.length, 1);
	assert.doesNotMatch(observed[0]!, /side-history-marker/u);
	assert.equal(await readFile(join(cwd, 'side.md'), 'utf8'), '侧聊写入');
	const parent = await store.load(parentId);
	assert.ok(parent.sideRecords?.some((record) => record.type === 'side-file' && record.receipt.change?.path === 'side.md'));
	assert.equal(parent.runs.at(-1)?.request.conversationSource?.sideChat, true);
	assert.equal(parent.runs.at(-1)?.request.conversationSource?.sideChatId, side.id);
	assert.equal((await store.load(side.id)).runs.length, 0);
});

void test('side chat can target another saved conversation by title or ID and obeys approval and current-turn delivery', { timeout: 10_000 }, async (t) => {
	const { connect, directory } = await fixture(t);
	const store = createConversationStore(directory);
	const name = '接收对话';
	const initialBody = '侧聊发送的新任务';
	const additionalBody = '侧聊追加到当前轮';
	const sourceHistory = 'SIDE_PARENT_PRIVATE_FIXTURE';
	const sendName = 'SendConversationMessage';
	let targetId: string;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let started!: () => void;
	const entered = new Promise<void>((resolve) => { started = resolve; });
	const deliveredRequests: ModelRequest[] = [];
	const sessions = connect((request) => {
		const messages = dialogMessages(request);
		const latest = messages.filter(({ role }) => role === 'user').at(-1)?.content;
		if (latest?.startsWith('SIDE_PRIVATE_FIXTURE ')) {
			if (messages.at(-1)?.role === 'tool') return reply('侧聊已处理。');
			const named = latest.includes('title');
			const authorization = latest.split('\n')[1];
			// 投递工具经延迟通道提供，常驻集合里只有通道本身。
			assert.ok(request.tools.some(({ name }) => name === 'SendConversationMessage'));
			return reply('', [{ id: 'side-deliver', name: sendName, input: named
				? { conversation_title: name, message: initialBody, authorization }
				: { conversation_id: targetId, message: additionalBody, authorization } }]);
		}
		if (latest === initialBody || latest === additionalBody) {
			deliveredRequests.push(request);
			if (latest === initialBody) {
				started();
				const response = reply('目标正在处理。');
				return { ...response, result: async () => { await gate; return response.result(); } };
			}
		}
		return reply('完成。');
	}, { ...firstModel, providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] } },
	undefined, undefined, false, false, false, true);
	t.after(() => { release(); sessions.dispose(); });
	const parentId = await sessions.createConversation();
	await sessions.submit({ conversationId: parentId, instruction: sourceHistory, refs: [] }).result;
	await sessions.renameConversation(parentId, '来源主聊');
	targetId = await sessions.createConversation();
	await sessions.submit({ conversationId: targetId, instruction: '目标已有的对话记录', refs: [] }, {}, undefined,
		{ model: secondModel, executionMode: 'full-access' }).result;
	await sessions.renameConversation(targetId, name);
	const side = sessions.createSideChat((await store.load(parentId)).runs, { parentId, mode: 'ask', model: firstModel });
	t.after(() => side.close());
	const approvals: string[] = [];
	const send = async (by: 'title' | 'id', accept = true, beforeApprove?: () => Promise<void>) => {
		const authorization = by === 'title' ? `请向「${name}」发送「${initialBody}」。`
			: `请向编号 ${targetId} 发送「${additionalBody}」。`;
		const state = await side.submit({ instruction: `SIDE_PRIVATE_FIXTURE ${by}\n${authorization}`, model: firstModel }, {
			async approve(operation) {
				assert.equal(operation.title, 'Send message to conversation');
				assert.equal(operation.target, `${name} · ${targetId}`);
				assert.match(operation.destination ?? '', /another-provider \/ second-model/u);
				assert.equal(operation.after, by === 'title' ? initialBody : additionalBody);
				approvals.push(by);
				await beforeApprove?.();
				return accept;
			},
		}).result;
		assert.equal(state.status, 'done', state.error);
		return state.messages.find(({ toolCallId }) => toolCallId === 'side-deliver');
	};
	assert.match((await send('title', false))?.content ?? '', /did not approve/u);
	assert.equal((await store.load(targetId)).runs.length, 1);
	const launched = JSON.parse((await send('title'))?.content ?? '') as { status: string; taskId: string };
	assert.equal(launched.status, 'started');
	await entered;
	const accepted = JSON.parse((await send('id'))?.content ?? '') as { status: string; taskId: string };
	assert.equal(accepted.status, 'accepted');
	assert.equal(accepted.taskId, launched.taskId);
	assert.equal(sessions.activity.receipts(parentId)[0]?.status, 'accepted');
	release();
	for (let i = 0; i < 100 && sessions.activity.visible(parentId).length; i++) await delay(10);
	assert.equal(sessions.activity.receipts(parentId)[0]?.status, 'delivered');
	const target = (await store.load(targetId)).runs;
	assert.equal(target.length, 2);
	const forwarded = target[1]?.state.messages.filter(({ conversationSource }) => conversationSource?.sideChat) ?? [];
	assert.deepEqual(forwarded.map(({ content, conversationSource }) => [content, conversationSource?.conversationId]),
		[[initialBody, parentId], [additionalBody, parentId]]);
	assert.equal(deliveredRequests.length, 2);
	for (const request of deliveredRequests) {
		assert.equal(request.model, secondModel.model);
		assert.doesNotMatch(requestText(request), /SIDE_(?:PARENT_)?PRIVATE_FIXTURE/u);
	}
	assert.equal((await store.load(parentId)).runs.length, 1);

	const sameName = await sessions.createConversation();
	await sessions.submit({ conversationId: sameName, instruction: '另一段同名对话', refs: [] }).result;
	await sessions.renameConversation(sameName, name);
	assert.match((await send('title'))?.content ?? '', /Multiple conversations share the title/u);
	assert.deepEqual(approvals, ['title', 'title', 'id']);
	assert.match((await send('id', true, () => sessions.deleteConversation(targetId)))?.content ?? '', /cannot receive messages now/u);
	assert.ok(!(await store.list()).some(({ id }) => id === targetId));
	assert.equal((await store.load(sameName)).runs.length, 1);
});

void test('busy messages merge into their current turn and self-delivery returns without a deadlock', { timeout: 10_000 }, async (t) => {
	const { connect, directory } = await fixture(t);
	const store = createConversationStore(directory);
	let releaseTarget!: () => void;
	const gate = new Promise<void>((resolve) => { releaseTarget = resolve; });
	let announceTarget!: () => void;
	const targetStarted = new Promise<void>((resolve) => { announceTarget = resolve; });
	let source: string;
	let target: string;
	const observed: string[] = [];
	const sessions = connect((request) => {
		const messages = dialogMessages(request);
		const last = messages.at(-1);
		const user = messages.filter(({ role }) => role === 'user').at(-1)?.content;
		if (user === '先启动目标' && last?.role === 'user') {
			announceTarget();
			const response = reply('此轮即将结束');
			return { ...response, result: async () => { await gate; return response.result(); } };
		}
		if (user === '并入当前轮' || user === '自投续写') {
			observed.push(user);
			return reply('收到');
		}
		if (user?.startsWith('投递另一个对话')) {
			if (last?.role === 'tool') return reply('已接受');
			return reply('', [{ id: 'deliver', name: 'SendConversationMessage', input: { conversation_id: target, message: '并入当前轮', authorization: user } }]);
		}
		if (user === '请向当前对话发送「自投续写」。' && last?.role === 'user') {
			return reply('', [{ id: 'self', name: 'SendConversationMessage', input: { conversation_id: source, message: '自投续写', authorization: user } }]);
		}
		return reply('完成');
	}, firstModel, undefined, undefined, false, false, false, true);
	t.after(() => { releaseTarget(); sessions.dispose(); });
	source = await sessions.createConversation();
	target = await sessions.createConversation();
	const targetRun = sessions.submit({ conversationId: target, instruction: '先启动目标', refs: [] }, {}, undefined, { executionMode: 'full-access' });
	await targetStarted;
	const sender = await sessions.submit({ conversationId: source, instruction: `投递另一个对话，请向 ${target} 发送「并入当前轮」。`, refs: [] },
		{}, undefined, { executionMode: 'full-access' }).result;
	assert.match(sender.messages.find(({ toolCallId }) => toolCallId === 'deliver')?.content ?? '', /accepted/u);
	assert.equal(sessions.activity.receipts(source)[0]?.status, 'accepted');
	assert.equal(sessions.activity.receipts(source)[0]?.title, '先启动目标');
	releaseTarget();
	await targetRun.result;
	assert.equal(sessions.activity.receipts(source)[0]?.status, 'delivered');
	const original = (await store.load(target)).runs;
	assert.equal(original.length, 1);
	assert.equal(original[0]?.state.messages.find(({ conversationSource }) => conversationSource)?.content, '并入当前轮');
	const self = await sessions.submit({ conversationId: source, instruction: '请向当前对话发送「自投续写」。', refs: [] }, {},
		undefined, { executionMode: 'full-access' }).result;
	assert.equal(self.status, 'done', self.error);
	assert.ok(self.messages.some(({ conversationSource, content }) => conversationSource?.conversationId === source && content === '自投续写'));
	assert.deepEqual(observed, ['并入当前轮', '自投续写']);
});

void test('a delivered request for a reply cannot authorize sending back in full access', { timeout: 10_000 }, async (t) => {
	const { connect, directory } = await fixture(t);
	const store = createConversationStore(directory);
	const forwarded = '请把「结果」回复给发送这条消息的对话。';
	const returned = '结果';
	let source: string;
	let target: string;
	const sessions = connect((request) => {
		const messages = dialogMessages(request);
		const user = messages.filter(({ role }) => role === 'user').at(-1);
		if (!user || messages.at(-1)?.role === 'tool') return reply('处理完毕。');
		if (user.content.startsWith('直接发给目标：')) {
			return reply('', [{ id: 'send', name: 'SendConversationMessage',
				input: { conversation_id: target, message: forwarded, authorization: user.content } }]);
		}
		if (user.content === forwarded || user.content.startsWith('我确认回投：')) {
			return reply('', [{ id: 'return', name: 'SendConversationMessage',
				input: { conversation_id: source, message: returned, authorization: user.content } }]);
		}
		return reply('完成。');
	}, firstModel, undefined, undefined, false, false, false, true);
	t.after(() => sessions.dispose());
	source = await sessions.createConversation();
	target = await sessions.createConversation();
	await sessions.submit({ conversationId: target, instruction: '准备接收', refs: [] }).result;
	const send = await sessions.submit({
		conversationId: source, instruction: '直接发给目标：' + target + '。正文：' + forwarded, refs: [],
	}, { approve: async () => assert.fail('Full access must not ask for approval') },
	undefined, { executionMode: 'full-access' }).result;
	assert.equal(send.messages.find(({ toolCallId }) => toolCallId === 'send')?.isError, false);
	for (let i = 0; i < 100 && sessions.activity.activeRun(target); i++) await delay(10);
	const received = (await store.load(target)).runs.at(-1);
	const blocked = received?.state.messages.find(({ toolCallId }) => toolCallId === 'return');
	assert.equal(blocked?.isError, true);
	assert.match(blocked?.content ?? '', /authorize the recipient and content directly/u);
	assert.equal((await store.load(source)).runs.length, 1);

	const authorized = await sessions.submit({
		conversationId: target, instruction: '我确认回投：给 ' + source + ' 发送「结果」。', refs: [],
	}, { approve: async () => assert.fail('Full access must not ask for approval') },
	undefined, { executionMode: 'full-access' }).result;
	assert.equal(authorized.messages.find(({ toolCallId }) => toolCallId === 'return')?.isError, false);
	for (let i = 0; i < 100 && sessions.activity.activeRun(source); i++) await delay(10);
	assert.equal((await store.load(source)).runs.at(-1)?.request.instruction, returned);
});

void test('authorized delivery uses one source approval and shares review history only at the same model address', { timeout: 10_000 }, async (t) => {
	const { connect, directory, cwd } = await fixture(t);
	const store = createConversationStore(directory);
	const sourceSecret = 'SOURCE-PRIVATE-3600';
	const outbound: string[] = [];
	const reviews: { address: string; input: string }[] = [];
	const originalOrigin = 'https://first.example';
	let targetOrigin = originalOrigin;
	let targetPath = '/chat/completions';
	let target: string;
	const connection = (provider: string) => (provider === secondModel.providerId ? targetOrigin : originalOrigin) + '/v1';
	const endpoint = (provider: string) => connection(provider) + (provider === secondModel.providerId ? targetPath : '/chat/completions');
	const fingerprint = (address: string) => createHash('sha256').update(address).digest('hex');
	const transport = (request: ModelRequest, response: ModelStream) => ({
		...response,
		async *[Symbol.asyncIterator]() {
			const address = endpoint(request.providerId);
			await request.beforeSend?.(address, fingerprint(address));
			await request.onTransmission?.(address);
			if (request.providerId === secondModel.providerId) outbound.push(requestText(request));
			yield* response;
		},
	});
	const sessions = connect((request) => {
		const messages = dialogMessages(request);
		const user = messages.filter(({ role }) => role === 'user').at(-1)?.content;
		const last = messages.at(-1);
		if (user === '创建可审核目标') {
			if (last?.toolCallId === 'new-target') return transport(request, reply('创建完成'));
			return transport(request, reply('', [{ id: 'new-target', name: 'CreateConversation',
				input: { message: '目标初始任务', model: secondModel } }]));
		}
		if (user?.startsWith(sourceSecret)) {
			if (last?.role === 'tool') return transport(request, reply('尝试结束'));
			const which = ['跨地址', '同基础地址', '自动审核'].find((scenario) => user.includes(scenario)) ?? '同地址';
			return transport(request, reply('', [{ id: 'forward', name: 'SendConversationMessage',
				input: { conversation_id: target, message: which + '写入请求', authorization: user.split('\n')[1] } }]));
		}
		if (user?.endsWith('写入请求') && last?.role !== 'tool') {
			return transport(request, reply('', [{ id: 'review-write', name: 'Write', input: { file_path: user + '.md', content: '完成' } }]));
		}
		return transport(request, reply('完成'));
	}, { ...firstModel, providerModels: { [firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model] } }, undefined, {
		modelConnection: (provider) => ({ api: 'openai-completions', baseUrl: connection(provider), source: 'configured' }),
		async send(request) {
			const address = endpoint(request.providerId);
			await request.beforeSend?.(address, fingerprint(address));
			await request.onTransmission?.(address);
			reviews.push({ address, input: request.messages[0]?.content ?? '' });
			return reply('APPROVE').result();
		},
	}, false, false, false, true);
	t.after(() => sessions.dispose());
	const source = await sessions.createConversation();
	const create = await sessions.submit({ conversationId: source, instruction: '创建可审核目标', refs: [] },
		{ approve: async () => assert.fail('Automatic review must not ask for approval') },
		undefined, { executionMode: 'auto-review' }).result;
	const created = create.messages.find(({ toolCallId }) => toolCallId === 'new-target');
	assert.equal(created?.isError, false, created?.content);
	target = (JSON.parse(created?.content ?? '{}') as { id: string }).id;
	for (let i = 0; i < 100 && sessions.activity.activeRun(target); i++) await delay(10);
	assert.equal((await store.load(target)).runs[0]?.destination?.address, endpoint(secondModel.providerId));

	const approvals: string[] = [];
	for (const [scenario, executionMode] of [
		['同地址', 'ask'], ['自动审核', 'auto-review'], ['跨地址', 'full-access'], ['同基础地址', 'full-access'],
	] as const) {
		targetOrigin = scenario === '跨地址' ? 'https://second.example' : originalOrigin;
		targetPath = scenario === '同基础地址' ? '/custom/completions' : '/chat/completions';
		const body = scenario + '写入请求';
		const authorization = '请给对话 ' + target + ' 发送「' + body + '」。';
		const instruction = sourceSecret + '\n' + authorization;
		const result = await sessions.submit({ conversationId: source, instruction, refs: [] }, {
			approve: async (operation) => {
				approvals.push(operation.title);
				assert.equal(executionMode, 'ask');
				assert.equal(operation.after, body);
				return true;
			},
		}, undefined, { executionMode }).result;
		const sent = result.messages.find(({ toolCallId }) => toolCallId === 'forward');
		assert.equal(sent?.isError, false, sent?.content);
		for (let i = 0; i < 100 && sessions.activity.activeRun(target); i++) await delay(10);
		assert.equal(await readFile(join(cwd, body + '.md'), 'utf8'), '完成');
		assert.equal((await store.load(target)).runs.at(-1)?.destination?.address, endpoint(secondModel.providerId));

		const targetReview = reviews.find(({ input }) => input.includes(body + '.md'));
		assert.equal(targetReview?.address, endpoint(secondModel.providerId));
		const payload = JSON.parse(targetReview?.input ?? '{}') as { delivery?: string; sourceConversationEvidence?: unknown };
		assert.equal(payload.delivery, body);
		if (executionMode === 'full-access') {
			assert.equal(payload.sourceConversationEvidence, undefined);
			assert.doesNotMatch(targetReview?.input ?? '', /SOURCE-PRIVATE-3600/u);
		} else {
			assert.match(JSON.stringify(payload.sourceConversationEvidence), /SOURCE-PRIVATE-3600/u);
			assert.ok(Buffer.byteLength(JSON.stringify(payload.sourceConversationEvidence)) <= 3600);
		}
		if (executionMode === 'auto-review') {
			const sendReview = reviews.find(({ input }) => input.includes('Send message to conversation') && input.includes(body));
			const sourcePayload = JSON.parse(sendReview?.input ?? '{}') as { instruction?: string };
			assert.equal(sourcePayload.instruction, authorization);
		}
	}
	assert.deepEqual(approvals, ['Send message to conversation']);
	assert.ok(outbound.length);
	assert.ok(outbound.every((request) => !request.includes(sourceSecret)));
});

void test('closing a side chat stops its background commands without saving the jobs or touching another chat', {
	skip: !shellTools().find(({ name }) => name === 'Bash')?.isAvailable?.(),
	timeout: 10_000,
}, async (t) => {
	const { directory, connect } = await fixture(t);
	const store = createConversationStore(directory);
	const jobs = new ShellJobs(store.shellJobHistory);
	const sessions = connect((request) => dialogMessages(request).at(-1)?.role === 'tool' ? reply('任务已启动。') : reply('', [
		{ id: 'background', name: 'Bash', input: { command: 'sleep 30', run_in_background: true } },
	]), firstModel, undefined, undefined, false, false, false, true, jobs);
	t.after(() => sessions.dispose());
	const parentId = await sessions.createConversation();
	const side = sessions.createSideChat([], { parentId, mode: 'full-access' });
	t.after(() => side.close());
	const main = await sessions.submit({ conversationId: parentId, instruction: '启动主聊天后台命令任务', refs: [] }, {},
		undefined, { executionMode: 'full-access' }).result;
	assert.equal(main.status, 'done', main.error);
	const sideResult = await side.submit({ instruction: '启动侧聊后台命令任务' }).result;
	assert.equal(sideResult.status, 'done', sideResult.error);
	assert.equal(jobs.list(side.id)[0]?.status, 'running');
	assert.equal(jobs.list(parentId)[0]?.status, 'running');
	await side.close();
	assert.deepEqual(jobs.list(side.id), []);
	assert.deepEqual(await store.shellJobHistory.list(side.id), []);
	assert.equal(jobs.list(parentId)[0]?.status, 'running');
});

void test('side plan drafts can be approved in memory and never create a side transcript', async (t) => {
	const { cwd, directory, connect } = await fixture(t);
	const markdown = '# 侧聊计划\n\n## 验收条件\n- 写出计划中的笔记。';
	const sessions = connect((request) => {
		const messages = dialogMessages(request);
		if (messages.some((message) => message.taskPrompt?.approvedPlan)) {
			return messages.some(({ toolCallId }) => toolCallId === 'perform-side-plan') ? reply('已实施。') : reply('', [
				{ id: 'perform-side-plan', name: 'Write', input: { file_path: 'side-plan.md', content: '# 已完成' } },
			]);
		}
		const tools = messages.filter(({ role }) => role === 'tool');
		if (!tools.some(({ toolCallId }) => toolCallId === 'enter')) return reply('', [{ id: 'enter', name: 'EnterPlanMode', input: {} }]);
		if (!tools.some(({ toolCallId }) => toolCallId === 'submitted')) return reply('', [
			{ id: 'submitted', name: 'SubmitPlan', input: { markdown } },
		]);
		return reply('请确认计划。');
	}, firstModel, undefined, undefined, false, true, false, true);
	t.after(() => sessions.dispose());
	const parentId = await sessions.createConversation();
	const side = sessions.createSideChat([], { parentId, mode: 'full-access' });
	t.after(() => side.close());
	const planned = side.submit({ instruction: '先给出计划' });
	const state = await planned.result;
	assert.equal(state.status, 'done', state.error);
	const planDraft = await side.readPlanDraft(planned.taskId);
	assert.deepEqual(planDraft, { markdown, submitted: true });
	const plan = submittedPlan({ state, model: planned.model, request: planned.request, planDraft });
	assert.ok(plan);
	const approved = await side.submit(approvedPlanRequest(plan)).result;
	assert.equal(approved.status, 'done', approved.error);
	assert.equal(await readFile(join(cwd, 'side-plan.md'), 'utf8'), '# 已完成');
	assert.equal((await createConversationStore(directory).load(side.id)).runs.length, 0);
});

function questionGate<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

const questionCall = {
	id: 'choose-format', name: askUserQuestionName,
	input: { questions: [
		{ header: '格式', question: '使用什么格式？', options: [{ label: '笔记', description: '适合在库内阅读。' }] },
		{ header: '范围', question: '包括哪些材料？', options: [{ label: '全部', description: '纳入本轮选中的资料。' }] },
	] },
};

void test('交互提问等待作答、暂停目标计时并阻止同批后续写入', { timeout: 5000 }, async (t) => {
	for (const scenario of ['main', 'plan', 'goal', 'side'] as const) {
		const { cwd, directory, connect } = await fixture(t, true);
		const output = join(cwd, 'unconfirmed-draft.md');
		const requests: ModelRequest[] = [];
		const sessions = connect((request) => {
			requests.push(request);
			return request.messages.some(({ toolCallId }) => toolCallId === questionCall.id)
				? reply('已根据回答继续。')
				: reply('', [questionCall, { id: 'unconfirmed-write', name: 'Write', input: { file_path: output, content: '# 草稿' } }]);
		});
		t.after(() => sessions.dispose());
		const conversationId = await sessions.createConversation();
		let working = true;
		const opened = questionGate<void>();
		const answer = questionGate<QuestionResponse>();
		const observer = {
			onWork: (_id: string, active: boolean) => { working = active; },
			approve: () => Promise.reject(new Error('提问无需权限审批')),
			askUser: {
				available: () => true,
				request: (questions: readonly UserQuestion[]) => {
					assert.deepEqual(questions, questionCall.input.questions);
					assert.equal(working, false);
					opened.resolve();
					return answer.promise;
				},
			},
		};
		const side = scenario === 'side' ? sessions.createSideChat([], { parentId: conversationId, mode: 'auto-review' }) : undefined;
		if (side) t.after(() => side.close());
		const instruction = '定下输出格式';
		const run = side?.submit({ instruction }, observer) ?? sessions.submit({ conversationId, instruction, refs: [],
			intent: scenario === 'plan' ? 'plan' : undefined, goalRound: scenario === 'goal' || undefined },
		observer, undefined, { executionMode: scenario === 'main' ? 'full-access' : 'ask' });
		await opened.promise;
		assert.equal(requests.length, 1);
		assert.ok(requests[0]?.tools.some(({ name }) => name === askUserQuestionName));
		await assert.rejects(access(output), { code: 'ENOENT' });
		answer.resolve(scenario === 'side' ? { status: 'ignored' } : { status: 'answered', answers: [{ optionIndex: 0 }, { text: ' 只要最近一周 ' }] });
		const state = await run.result;
		assert.equal(state.status, 'done', state.error);
		assert.equal(dialogMessages(requests[1]).filter(({ role }) => role === 'user').length, 1);
		const response = dialogMessages(requests[1]).find(({ toolCallId }) => toolCallId === questionCall.id);
		assert.ok(response && !response.isError);
		assert.deepEqual(JSON.parse(response.content), scenario === 'side'
			? { status: 'ignored', answers: [], message: 'The user dismissed the question.' }
			: { status: 'answered', answers: [
				{ questionIndex: 1, optionIndex: 1, value: '笔记' }, { questionIndex: 2, value: '只要最近一周' },
			] });
		assert.equal(state.messages.find(({ toolCallId }) => toolCallId === 'unconfirmed-write')?.skipped, true);
		await assert.rejects(access(output), { code: 'ENOENT' });
		const saved = await createConversationStore(directory).load(conversationId);
		assert.equal(saved.runs.length, side ? 0 : 1);
		if (!side) assert.equal(saved.runs[0]?.state.messages.find(({ toolCallId }) => toolCallId === questionCall.id)?.content, response.content);
	}
});

void test('无输入界面的任务和笔记检查不能提问，关闭侧聊时取消未答提问', { timeout: 5000 }, async (t) => {
	const { connect } = await fixture(t, true);
	const requests: ModelRequest[] = [];
	const sessions = connect((request) => {
		requests.push(request);
		return request.messages.some(({ toolCallId }) => toolCallId === questionCall.id) ? reply('结束') : reply('', [questionCall]);
	});
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	const instruction = '检查能否提问';
	for (const intent of [undefined, 'review'] as const) {
		const begin = requests.length;
		const state = await sessions.submit({ conversationId, instruction, refs: [], intent }, intent ? {
			askUser: { available: () => true, request: () => Promise.reject(new Error('笔记检查不允许提问')) },
		} : {}).result;
		assert.ok(!requests[begin]?.tools.some(({ name }) => name === askUserQuestionName));
		assert.equal(state.messages.find(({ toolCallId }) => toolCallId === questionCall.id)?.isError, true);
	}
	const disabled = connect((request) => {
		assert.equal(request.tools.length, 0);
		return request.messages.some(({ toolCallId }) => toolCallId === questionCall.id) ? reply('结束') : reply('', [questionCall]);
	}, { ...firstModel, modelOverrides: { [firstModel.providerId]: { [firstModel.model]: { capabilities: { tools: false } } } } });
	t.after(() => disabled.dispose());
	const unoffered = await disabled.submit({ conversationId: await disabled.createConversation(), instruction, refs: [] }, {
		askUser: { available: () => true, request: () => assert.fail('工具已关闭时不应显示提问') },
	}).result;
	assert.ok(unoffered.messages.every(({ toolCallId, isError }) => toolCallId !== questionCall.id || isError));

	const side = sessions.createSideChat([], { parentId: conversationId, mode: 'ask' });
	t.after(() => side.close());
	const opened = questionGate<void>();
	const begin = requests.length;
	const run = side.submit({ instruction }, { askUser: {
		available: () => true,
		request(_questions, signal) {
			opened.resolve();
			return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('侧聊已停止。')), { once: true }));
		},
	} });
	await opened.promise;
	await side.close();
	const state = await run.result;
	assert.equal(state.status, 'cancelled');
		assert.equal(requests.length, begin + 1);
		assert.ok(state.messages.some(({ toolCallId, skipped }) => toolCallId === questionCall.id && skipped));
	});

	void test('交互提问支持多选题回传多项选项与补充回答，并拒绝非法的 multiSelect 参数', { timeout: 5000 }, async (t) => {
		const { directory, connect } = await fixture(t, true);
		const invalidCall = {
			id: 'invalid-multi',
			name: askUserQuestionName,
			input: { questions: [{ header: '范围', question: '纳入哪些材料？', multiSelect: 'true', options: [{ label: '笔记', description: '全部笔记' }] }] },
		};
		const multiCall = {
			id: 'choose-multi',
			name: askUserQuestionName,
			input: {
				questions: [
					{
						header: '范围',
						question: '纳入哪些材料？',
						multiSelect: true,
						options: [
							{ label: '近期笔记', description: '最近一周' },
							{ label: '摘要卡片', description: '已整理卡片' },
							{ label: '归档', description: '历史记录' },
						],
					},
					{
						header: '额外过滤',
						question: '还要加哪些过滤？',
						multiSelect: true,
						options: [{ label: '仅置顶', description: '只看置顶条目' }],
					},
					{
						header: '输出',
						question: '输出成什么形式？',
						multiSelect: false,
						options: [{ label: '清单', description: '待办列表' }],
					},
				],
			},
		};
		const requests: ModelRequest[] = [];
		const sessions = connect((request) => {
			requests.push(request);
			const messages = dialogMessages(request);
			if (messages.some(({ toolCallId }) => toolCallId === multiCall.id)) return reply('已按多选结果处理。');
			if (messages.some(({ toolCallId }) => toolCallId === invalidCall.id)) return reply('', [multiCall]);
			return reply('', [invalidCall]);
		});
		t.after(() => sessions.dispose());
		const conversationId = await sessions.createConversation();
		const receivedQuestions: UserQuestion[][] = [];
		const state = await sessions.submit({ conversationId, instruction: '确认多选范围', refs: [] }, {
			askUser: {
				available: () => true,
				request: async (questions) => {
					receivedQuestions.push([...questions]);
					return {
						status: 'answered',
						answers: [
							{ optionIndices: [2, 0, 2, 99], text: '  日记目录  ' },
							{ optionIndices: [], text: '   ' },
							{ optionIndex: 0 },
						],
					};
				},
			},
		}).result;
		assert.equal(state.status, 'done', state.error);
		// 非法 multiSelect 参数直接报错，不会打开提问卡片。
		const invalidResult = state.messages.find(({ toolCallId }) => toolCallId === invalidCall.id);
		assert.equal(invalidResult?.isError, true);
		assert.match(invalidResult?.content ?? '', /multiSelect/u);
		assert.equal(receivedQuestions.length, 1);
		assert.equal(receivedQuestions[0]?.[0]?.multiSelect, true);
		assert.equal(receivedQuestions[0]?.[2]?.multiSelect, undefined);

		const multiResult = dialogMessages(requests.at(-1)).find(({ toolCallId }) => toolCallId === multiCall.id);
		assert.ok(multiResult && !multiResult.isError);
		assert.deepEqual(JSON.parse(multiResult.content), {
			status: 'answered',
			answers: [
				{
					questionIndex: 1,
					optionIndices: [1, 3],
					values: ['近期笔记', '归档', '日记目录'],
					value: '近期笔记, 归档, 日记目录',
				},
				{ questionIndex: 3, optionIndex: 1, value: '清单' },
			],
		});
		const saved = await createConversationStore(directory).load(conversationId);
		assert.equal(saved.runs[0]?.state.messages.find(({ toolCallId }) => toolCallId === multiCall.id)?.content, multiResult.content);
	});

void test('侧聊创建对话沿用审批，保留原侧聊来源并更新保存的最新回复', { timeout: 5000 }, async (t) => {
	const { connect, directory } = await fixture(t);
	const store = createConversationStore(directory);
	const call = { id: 'create-in-side', name: 'CreateConversation', input: { title: '侧聊创建的对话', message: '第一轮指令' } };
	const requests: string[] = [];
	const sessions = connect((request) => {
		const latest = dialogMessages(request).filter(({ role }) => role === 'user').at(-1)?.content;
		if (latest === '从侧聊创建') {
			assert.ok(request.tools.some(({ name }) => name === 'CreateConversation'));
			return dialogMessages(request).at(-1)?.toolCallId === call.id ? reply('已处理') : reply('', [call]);
		}
		if (latest) requests.push(latest);
		return reply(latest === '第一轮指令' ? '第一轮回复' : '第二轮回复');
	}, firstModel, undefined, undefined, false, false, false, true);
	t.after(() => sessions.dispose());
	const parentId = await sessions.createConversation();
	const side = sessions.createSideChat([], { parentId, mode: 'ask', model: firstModel });
	t.after(() => side.close());

	const approvalTitles: string[] = [];
	const denied = await side.submit({ instruction: '从侧聊创建' }, { approve: async (approval) => {
		approvalTitles.push(approval.title);
		return false;
	} }).result;
	assert.equal(denied.messages.find(({ toolCallId }) => toolCallId === call.id)?.isError, true);
	assert.ok(!(await store.list()).some(({ title }) => title === call.input.title));
	const allowed = await side.submit({ instruction: '从侧聊创建' }, { approve: async (approval) => {
		approvalTitles.push(approval.title);
		return true;
	} }).result;
	const receipt = allowed.messages.find(({ role, toolCallId, isError }) => role === 'tool' && toolCallId === call.id && !isError);
	assert.ok(receipt);
	const { id } = JSON.parse(receipt.content) as { id: string };
	for (let i = 0; i < 100 && sessions.activity.activeRun(id); i++) await delay(10);
	assert.deepEqual(approvalTitles, ['Create and start conversation', 'Create and start conversation']);
	const first = (await store.load(id)).runs[0];
	assert.equal(first?.request.conversationSource?.conversationId, parentId);
	assert.equal(first?.request.conversationSource?.sideChatId, side.id);
	assert.equal((await store.list()).find((chat) => chat.id === id)?.latestReply, '第一轮回复');
	await sessions.submit({ conversationId: id, instruction: '第二轮指令', refs: [] }).result;
	assert.deepEqual(requests, ['第一轮指令', '第二轮指令']);
	assert.equal(sessions.activity.reply(id), '第二轮回复');
	assert.equal((await createConversationStore(directory).list()).find((chat) => chat.id === id)?.latestReply, '第二轮回复');
});

void test('workspaces persist while empty, reject duplicates, isolate parallel runs and retain their origin across forks', async (t) => {
	const { cwd, directory, connect, secrets } = await fixture(t, false, true);
	const firstRoot = join(cwd, 'project-one');
	const nextRoot = join(cwd, 'project-two');
	const missing = join(cwd, 'project-one-moved');
	const config = join(cwd, 'fixture-vault-config');
	await Promise.all([mkdir(firstRoot), mkdir(nextRoot), mkdir(config)]);
	await Promise.all([
		writeFile(join(firstRoot, 'same.txt'), 'content from project one'),
		writeFile(join(nextRoot, 'same.txt'), 'content from project two'),
		writeFile(join(cwd, 'same.txt'), 'vault must remain private'),
		writeFile(join(firstRoot, 'AGENTS.md'), 'UNIQUE_PROJECT_ONE_RULE'),
	]);
	const stateFile = join(cwd, 'state.json');
	const profile = { loadLocalStorage: () => undefined, saveLocalStorage: () => {},
		secretStorage: { getSecret: (key: string) => secrets.get(key) ?? null,
			setSecret: (key: string, value: string) => { assert.match(key, /^[a-z0-9-]{1,64}$/u); secrets.set(key, value); },
			listSecrets: () => [...secrets.keys()], deleteSecret: (key: string) => secrets.delete(key) } };
	const state = await initializeLocalState(stateFile, profile, []);
	const received: ModelRequest[] = [];
	const stream: ModelService['stream'] = request => {
		received.push(request);
		return request.messages.some(({ role }) => role === 'tool') ? reply('done')
			: reply('', [
				{ name: 'Read', id: 'read-workspace-file', input: { file_path: 'same.txt' } },
				{ name: 'Write', id: 'parallel-write', input: { file_path: 'proof.txt', content: request.sessionId ?? '' } },
			]);
	};
	const connectHere = (localState: LocalState) => connect(stream, firstModel, undefined, undefined, false, false, false, false, undefined, localState);
	const sessions = connectHere(state);
	const first = await sessions.createConversation();
	const second = await sessions.createConversation();
	assert.equal((await sessions.workspaceStatus!(first)).workspace.mode, 'vault');
	await assert.rejects(sessions.previewWorkspace!(config), /受保护/u);
	await assert.rejects(sessions.previewWorkspace!(join(firstRoot, 'same.txt')), /目录/u);
	const initial = await sessions.addWorkspace!(firstRoot);
	const alias = join(cwd, 'project-alias');
	await symlink(firstRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(sessions.addWorkspace!(alias), /已添加/u);
	await assert.rejects(sessions.addWorkspace!(cwd), /已添加/u);
	const additions = await Promise.allSettled([sessions.addWorkspace!(nextRoot), sessions.addWorkspace!(nextRoot)]);
	const [added] = additions.filter(result => result.status === 'fulfilled');
	assert.equal(additions.filter(result => result.status === 'fulfilled').length, 1);
	assert.ok(added);
	const next = added.value;
	await sessions.changeWorkspace!(first, initial);
	await sessions.changeWorkspace!(second, next);
	// 确认凭据在 version 的签名里，钥匙串不再逐对话增加条目。
	assert.deepEqual([...secrets.keys()].filter(key => key.startsWith('scribe-ws-')), []);
	const reloadedState = await initializeLocalState(stateFile, profile, []);
	assert.deepEqual(reloadedState.workspaceGroups().flatMap(group => group.folders), [firstRoot, nextRoot]);
	const reloaded = connectHere(reloadedState);
	assert.equal((await reloaded.openConversation(first))?.id, first);
	assert.deepEqual(await reloaded.workspaceStatus!(first), { workspace: initial, locked: false });
	const runIn = (conversationId: string, path: string) => reloaded.submit({ conversationId, instruction: 'Read the file', refs: [] }, {
		async approve(approval) { assert.equal(approval.target, join(path, 'proof.txt')); return true; },
	}, undefined, { executionMode: 'ask' });
	const a = runIn(first, firstRoot), b = runIn(second, nextRoot);
	const runs = await Promise.all([a.result, b.result]);
	assert.ok(runs.every(run => ['done', 'file-changes-done'].includes(run.status)), runs.map(run => run.error).join('\n'));
	assert.equal(await readFile(join(firstRoot, 'proof.txt'), 'utf8'), first);
	assert.equal(await readFile(join(nextRoot, 'proof.txt'), 'utf8'), second);
	assert.match(requestText(received.find(request => request.sessionId === first && request.messages.some(({ role }) => role === 'tool'))), /content from project one/u);
	assert.match(requestText(received.find(request => request.sessionId === second && request.messages.some(({ role }) => role === 'tool'))), /content from project two/u);
	assert.match(requestText(received.find(request => request.sessionId === first)), /UNIQUE_PROJECT_ONE_RULE/u);
	assert.doesNotMatch(requestText(received.find(request => request.sessionId === second)), /UNIQUE_PROJECT_ONE_RULE/u);
	const system = received[0]?.system ?? '';
	assert.match(system, /general-purpose agent/u);
	const text = requestText(received[0]);
	assert.ok(text.includes(JSON.stringify(firstRoot)) || text.includes(JSON.stringify(nextRoot)));
	assert.match(text, /Relative paths resolve against this directory\.\nOS .*Date and timezone /u);
	assert.doesNotMatch(system, /Date and timezone|Available tools in this turn/u);
	assert.doesNotMatch(system, /笔记库|当前打开的笔记|日记目录/u);
	await assert.rejects(reloaded.changeWorkspace!(first, next, initial.version), /锁定/u);
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	assert.equal((await store.load(first)).runs[0]?.request.workspace?.path, firstRoot);

	const crossDeviceSecrets = new Map<string, string>();
	const otherDevice = connectHere(await initializeLocalState(join(cwd, 'other-state.json'), {
		...profile,
		secretStorage: { getSecret: key => crossDeviceSecrets.get(key) ?? null,
			setSecret: (key, value) => { crossDeviceSecrets.set(key, value); }, listSecrets: () => [...crossDeviceSecrets.keys()], deleteSecret: key => crossDeviceSecrets.delete(key) },
	}, []));
	assert.match((await otherDevice.workspaceStatus!(first)).error ?? '', /另一台设备/u);

	await rename(firstRoot, missing);
	assert.match((await reloaded.workspaceStatus!(first)).error ?? '', /无法访问/u);
	const count = received.length;
	await assert.rejects(reloaded.submit({ conversationId: first, instruction: 'Read the file', refs: [] }).result, /无法访问/u);
	assert.equal(received.length, count);
	const replacement = (await reloaded.previewWorkspace!(nextRoot)).workspace;
	await assert.rejects(reloaded.changeWorkspace!(first, replacement, initial.version), /锁定/u);
	const branch = await reloaded.forkConversation(first, a.taskId);
	assert.deepEqual([...secrets.keys()].filter(key => key.startsWith('scribe-ws-')), []);
	const inherited = await reloaded.workspaceStatus!(branch.id);
	assert.equal(inherited.workspace.path, firstRoot);
	assert.equal(inherited.locked, true);
	assert.match(inherited.error ?? '', /无法访问/u);
	assert.equal(branch.runs[0]?.request.workspace?.path, firstRoot);
	const summaries = await reloaded.listConversations();
	assert.equal(summaries.find(row => row.id === first)?.workspacePath, firstRoot);
	assert.equal(summaries.find(row => row.id === second)?.workspacePath, nextRoot);
	assert.deepEqual((await readdir(nextRoot)).sort(), ['proof.txt', 'same.txt']);

	const [originalGroup] = reloadedState.workspaceGroups();
	assert.ok(originalGroup);
	const extra = join(cwd, 'extra-project');
	await mkdir(extra);
	await assert.rejects(reloaded.editWorkspaceGroup!(originalGroup, [nextRoot]), /其他工作区/u);
	await reloaded.editWorkspaceGroup!(originalGroup, [missing, extra]);
	const [edited] = reloadedState.workspaceGroups();
	assert.ok(edited);
	await reloaded.pinWorkspaceGroup!(edited);
	const reopenedState = await initializeLocalState(stateFile, profile, []);
	const [pinned] = reopenedState.workspaceGroups();
	assert.deepEqual(pinned, { id: firstRoot, folders: [missing, extra], previousFolders: [firstRoot], pinned: true });
	assert.ok(pinned);
	const workspaceSessions = connectHere(reopenedState);
	const third = await workspaceSessions.createConversation();
	await workspaceSessions.changeWorkspace!(third, (await workspaceSessions.previewWorkspace!(extra)).workspace);
	await workspaceSessions.setConversationArchived(branch.id, true);
	const targets = await workspaceSessions.workspaceConversations!(pinned);
	assert.deepEqual(new Set(targets.map(row => row.id)), new Set([first, branch.id, third]));
	await workspaceSessions.renameConversation(first, 'Renamed after confirmation');
	await assert.rejects(workspaceSessions.deleteWorkspaceGroup!(pinned, targets), /已变化/u);
	assert.equal((await workspaceSessions.workspaceConversations!(pinned)).length, 3);
	await workspaceSessions.deleteWorkspaceGroup!(pinned, await workspaceSessions.workspaceConversations!(pinned));
	assert.deepEqual((await workspaceSessions.listConversations()).map(row => row.id), [second]);
	assert.deepEqual((await initializeLocalState(stateFile, profile, [])).workspaceGroups().map(group => group.id), [nextRoot]);
	assert.equal(await readFile(join(missing, 'proof.txt'), 'utf8'), first);
});

void test('workspace confirmation travels in the record, rejects forged copies and recycles legacy keychain entries', async (t) => {
	const { cwd, directory, connect, secrets } = await fixture(t, false, true);
	const project = join(cwd, 'project');
	await mkdir(project);
	const stateFile = join(cwd, 'state.json');
	const profile = { loadLocalStorage: () => undefined, saveLocalStorage: () => {},
		secretStorage: { getSecret: (key: string) => secrets.get(key) ?? null,
			setSecret: (key: string, value: string) => { secrets.set(key, value); }, listSecrets: () => [...secrets.keys()], deleteSecret: (key: string) => secrets.delete(key) } };
	const state = await initializeLocalState(stateFile, profile, []);
	const received: ModelRequest[] = [];
	const open = (localState: LocalState) => connect(request => { received.push(request); return reply('done'); },
		firstModel, undefined, undefined, false, false, false, false, undefined, localState);
	const sessions = open(state);
	const id = await sessions.createConversation();
	const chosen = (await sessions.previewWorkspace!(project)).workspace;
	await sessions.changeWorkspace!(id, chosen);
	const recordPath = join(directory, id, `${id}.workspace.json`);
	const workspaceKeys = () => [...secrets.keys()].filter(key => key.startsWith('scribe-ws-'));
	assert.deepEqual(workspaceKeys(), []);
	assert.equal((await sessions.workspaceStatus!(id)).error, undefined);
	assert.equal((await sessions.submit({ conversationId: id, instruction: '读文件', refs: [] }).result).status, 'done');

	// 库文件谁都能改：抄走 state.json 里的 contextScope 也伪造不出本机确认。
	await writeFile(recordPath, JSON.stringify({ workspace: { ...chosen, version: randomUUID() } }));
	assert.match((await sessions.workspaceStatus!(id)).error ?? '', /本机确认/u);
	const count = received.length;
	await assert.rejects(sessions.submit({ conversationId: id, instruction: '读文件', refs: [] }).result, /本机确认/u);
	assert.equal(received.length, count);

	// 旧版记录仍靠钥匙串回执运行，升级后只回收没人引用的条目。
	const legacy = { ...chosen, version: randomUUID() };
	const receipt = 'v1:' + createHash('sha256').update(JSON.stringify([legacy.mode, legacy.path, legacy.device, legacy.version])).digest('hex');
	const key = (suffix: string) => 'scribe-ws-' + createHash('sha256').update(JSON.stringify([state.memoryScope, suffix])).digest('hex').slice(0, 48);
	secrets.set(key(id), receipt);
	secrets.set(key('version-' + legacy.version), receipt);
	secrets.set(key('deleted-conversation'), receipt);
	await writeFile(recordPath, JSON.stringify({ workspace: legacy }));
	const reopened = open(await initializeLocalState(stateFile, profile, [], directory));
	assert.equal((await reopened.workspaceStatus!(id)).error, undefined);
	assert.equal((await reopened.submit({ conversationId: id, instruction: '读文件', refs: [] }).result).status, 'done');
	assert.deepEqual(workspaceKeys().sort(), [key(id), key('version-' + legacy.version)].sort());
	await reopened.deleteConversation(id);
	assert.deepEqual(workspaceKeys(), []);
});

void test('workspace selection rejects protected aliases and permissions use the selected root', async (t) => {
	const { app, cwd } = await fixture(t);
	const parent = join(cwd, '..');
	const vault = await realpath(cwd);
	const project = join(vault, 'nested');
	const otherVault = join(await realpath(parent), 'other-vault');
	const otherData = scribeDataPaths(otherVault);
	const protectedDir = otherData.root;
	const config = join(vault, app.vault.configDir);
	await Promise.all([mkdir(project), mkdir(config), mkdir(protectedDir, { recursive: true })]);
	await writeFile(otherData.settings, '{}');
	await writeFile(join(protectedDir, 'secret.txt'), 'other chat');
	const alias = join(project, 'shortcut');
	await symlink(protectedDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
	const { prepareWorkspace } = await import('../workspace');
	const { createPermissionPolicy } = await import('../policies/permissions');
	const { resolveToolPath } = await import('../../tools/support/pathUtils');
	const device = 'f'.repeat(64);
	const classify = (path: string) => prepareWorkspace(path, vault, app.vault.configDir, device,
		payload => createHmac('sha256', 'fixture').update(payload).digest('hex'));
	const vaultAlias = join(await realpath(parent), 'vault-alias');
	await symlink(vault, vaultAlias, process.platform === 'win32' ? 'junction' : 'dir');
	assert.deepEqual([(await classify(vaultAlias)).workspace.mode, (await classify(project + '/')).relation,
		(await classify(otherVault)).relation, (await classify(await realpath(parent))).relation],
		['vault', 'inside', 'other-vault', 'contains']);
	if (process.platform === 'darwin') {
		const aliasWithDifferentCase = join(await realpath(parent), 'VAULT');
		if (await access(aliasWithDifferentCase).then(() => true, () => false)) {
			assert.equal((await classify(aliasWithDifferentCase)).workspace.mode, 'vault');
		}
	}
	await assert.rejects(classify(join(vault, 'nonexistent')), /不存在/u);
	await assert.rejects(classify(parse(vault).root), /文件系统根目录|不存在/u);
	await assert.rejects(classify(config), /受保护/u);
	// Private data remains protected if an external vault's settings disappear.
	await rm(otherData.settings);
	await assert.rejects(classify(protectedDir), /私有/u);
	await assert.rejects(classify(alias), /私有/u);
	const workspace = (await classify(await realpath(parent))).workspace;
	const ctx = {
		task: { request: { workspace } },
		cwd: workspace.path, vaultRoot: vault, signal: new AbortController().signal,
		permissions: await createPermissionPolicy(workspace.path, app.vault.configDir, [], () => true,
			'auto-review', true, undefined, undefined, false, vault),
	} as Parameters<typeof resolveToolPath>[0];
	await assert.rejects(resolveToolPath(ctx, join(alias, 'secret.txt'), 'read'), /authorized/u);
	assert.equal(ctx.permissions.canWrite(project), true);
	assert.equal(ctx.permissions.canRead(config), false);
	assert.equal(ctx.permissions.canRead(join(protectedDir, 'secret.txt')), false);
});

/** Temporary vault data and consent receipts use the same device throughout a workspace acceptance test. */
void test('打开已有记录的会话只回放一次，工作区锁与后续变化仍独立检查', async t => {
	const { app, cwd, directory, secrets } = await fixture(t, false, true);
	const local = await workspaceProfile(cwd, secrets);
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	const id = 'opened-once';
	await store.append(id, [{ type: 'start', task: createTask({ conversationId: id, instruction: '测试', refs: [] }), model: firstModel }]);
	const load = t.mock.method(store, 'load');
	const lock = t.mock.fn(store.workspaceLocked!.bind(store));
	store.workspaceLocked = lock;
	const sessions = createSessionController(app, normalizeSettings(firstModel), {} as RuntimeLayer, store,
		undefined, undefined, undefined, undefined, undefined, local);
	t.after(() => sessions.dispose());
	const opened = await sessions.openConversation(id);
	assert.equal(opened?.workspaceStatus?.locked, true);
	assert.equal(opened?.workspaceStatus?.workspace.mode, 'vault');
	assert.equal(load.mock.callCount(), 1);
	assert.equal(lock.mock.callCount(), 1);
	assert.deepEqual(await sessions.workspaceStatus!(id), opened?.workspaceStatus);
	assert.equal(lock.mock.callCount(), 2);
	assert.equal(load.mock.callCount(), 2);
});

async function workspaceProfile(cwd: string, secrets: Map<string, string>) {
	return initializeLocalState(join(cwd, 'workspace-test-state.json'), {
		loadLocalStorage: () => undefined, saveLocalStorage: () => {},
		secretStorage: { getSecret: key => secrets.get(key) ?? null,
			setSecret: (key, value) => { secrets.set(key, value); }, listSecrets: () => [...secrets.keys()],
			deleteSecret: key => secrets.delete(key) },
	}, []);
}

void test('workspace acceptance: real read, write, edit and shell approvals follow the conversation root', {
	skip: !shellTools().find(({ name }) => name === 'Bash')?.isAvailable?.(),
}, async (t) => {
	const { cwd, connect, directory, secrets } = await fixture(t, false, true);
	const root = join(cwd, 'project');
	const outside = join(cwd, 'vault-only.txt');
	await mkdir(root);
	await Promise.all([writeFile(join(root, 'guide.md'), 'project text'), writeFile(join(cwd, 'guide.md'), 'vault text'),
		writeFile(outside, 'outside text')]);
	const local = await workspaceProfile(cwd, secrets);
	const command = 'printf %s "$PWD" > shell.txt';
	await local.approveCommand(root, command); // An old vault-root grant shares the exact command and execution directory.
	const calls: ToolCall[] = [
		{ id: 'read-project', name: 'Read', input: { file_path: 'guide.md' } },
		{ id: 'edit-project', name: 'Edit', input: { file_path: 'guide.md', old_string: 'project', new_string: 'updated' } },
		{ id: 'create-project', name: 'Write', input: { file_path: 'new.txt', content: 'new project content' } },
		{ id: 'read-vault', name: 'Read', input: { file_path: outside } },
		{ id: 'write-vault', name: 'Write', input: { file_path: '../denied.txt', content: 'not allowed' } },
		{ id: 'shell-denied', name: 'Bash', input: { command, elevated: true } },
		{ id: 'shell-allowed', name: 'Bash', input: { command, elevated: true } },
		{ id: 'shell-cd', name: 'Bash', input: { command: 'cd .. && pwd', elevated: true } },
		{ id: 'shell-after-cd', name: 'Bash', input: { command: 'pwd', elevated: true } },
	];
	const approvals: import('../../types').ToolApproval[] = [];
	const sessions = connect(() => calls.length ? reply('', [calls.shift()!]) : reply('done'), firstModel,
		undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(root)).workspace);
	const result = await sessions.submit({ conversationId: id, instruction: '核对项目中文件和命令目录', refs: [] }, {
		async approve(approval) {
			approvals.push(approval);
			if (approval.after === command) {
				await assert.rejects(access(join(root, 'shell.txt')), { code: 'ENOENT' });
				return approvals.filter(item => item.after === command).length === 2;
			}
			return approval.target !== join(cwd, 'denied.txt');
		},
	}, undefined, { executionMode: 'ask' }).result;
	const tool = (id: string) => result.messages.find(({ toolCallId }) => toolCallId === id);
	assert.ok(['done', 'file-changes-done'].includes(result.status), result.error);
	assert.match(tool('read-project')?.content ?? '', /project text/u);
	assert.match(tool('read-vault')?.content ?? '', /outside text/u);
	assert.equal(await readFile(join(root, 'guide.md'), 'utf8'), 'updated text');
	assert.equal(await readFile(join(cwd, 'guide.md'), 'utf8'), 'vault text');
	assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'new project content');
	assert.deepEqual(approvals.map(x => x.target), [join(root, 'guide.md'), join(root, 'new.txt'), join(cwd, 'denied.txt'), root, root, root, root]);
	assert.equal(tool('write-vault')?.isError, true);
	assert.equal(tool('shell-denied')?.isError, true);
	assert.equal(tool('shell-allowed')?.execution?.cwd, root);
	assert.match(tool('shell-cd')?.content ?? '', new RegExp(cwd.replaceAll('\\', '\\\\'), 'u'));
	assert.equal(tool('shell-after-cd')?.execution?.cwd, root);
	assert.equal(await readFile(join(root, 'shell.txt'), 'utf8'), root);
	await assert.rejects(access(join(cwd, 'denied.txt')), { code: 'ENOENT' });
	await assert.rejects(access(join(root, '.scribe-ai')), { code: 'ENOENT' });
	const journal = await readFile(join(directory, id, id + '.jsonl'), 'utf8');
	assert.match(journal, /"absolutePath":"[^"]+\/project\/guide\.md"/u);
	assert.match(journal, /"kind":"command"[^\n]+"cwd":"[^"]+\/project"/u);
});

void test('workspace acceptance: missing workspaces keep interrupted turns and backup destinations bound to their original paths', async (t) => {
	const { cwd, connect, directory, secrets } = await fixture(t, false, true);
	const oldRoot = join(cwd, 'original-project'), newRoot = join(cwd, 'replacement'), moved = join(cwd, 'temporarily-moved');
	await mkdir(oldRoot);
	await mkdir(newRoot);
	const oldFile = join(oldRoot, 'same.txt'), newFile = join(newRoot, 'same.txt');
	await writeFile(oldFile, 'original content');
	await writeFile(newFile, 'replacement content');
	const local = await workspaceProfile(cwd, secrets);
	let phase: 'backup' | 'resume' | 'restore' = 'backup';
	let backupPath = '';
	let pause = () => {};
	const beforeResume: ModelRequest[] = [];
	const sessions = connect(request => {
		const seen = (id: string) => request.messages.some(({ toolCallId }) => toolCallId === id);
		if (phase === 'backup') {
			if (!seen('backup-old')) return reply('', [{ id: 'backup-old', name: 'BackupFile', input: { file_path: 'same.txt' } }]);
			const backup = request.messages.find(({ toolCallId }) => toolCallId === 'backup-old');
			assert.equal(backup?.isError, false, backup?.content);
			const receipt = JSON.parse(backup?.content ?? '') as { source: string; backup: string; target: string };
			assert.equal(receipt.source, 'same.txt');
			assert.equal(receipt.target, oldFile);
			backupPath = receipt.backup;
			const tail = reply('paused');
			return { ...tail, async *[Symbol.asyncIterator]() { pause(); yield* tail; } };
		}
		if (phase === 'resume') {
			beforeResume.push(request);
			return seen('resume-read') ? reply('已按原目录续做')
				: reply('', [{ id: 'resume-read', name: 'Read', input: { file_path: 'same.txt' } }]);
		}
		if (seen('restore-old')) return reply('完成恢复');
		return reply('', [newFile, oldFile].map((file_path, index) => ({
			id: index ? 'restore-old' : 'restore-wrong', name: 'RestoreFile', input: { file_path, backup_path: backupPath },
		})));
	}, firstModel, undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const original = (await sessions.previewWorkspace!(oldRoot)).workspace;
	await sessions.changeWorkspace!(id, original);
	const activate = { executionMode: 'full-access' as const };
	const first = sessions.submit({ conversationId: id, instruction: '备份文件后在此处暂停', refs: [] }, {}, undefined, activate);
	pause = () => sessions.pause(first.taskId);
	const stopped = await first.result;
	assert.equal(stopped.status, 'interrupted', stopped.error);
	assert.ok(backupPath.startsWith(join(cwd, '.scribe-ai', 'conversations', id, 'backups')));
	assert.equal(await readFile(backupPath, 'utf8'), 'original content');
	await rename(oldRoot, moved);
	await assert.rejects(sessions.resume(id, first.taskId, {}, activate).result, /无法访问/u);
	const vault = (await sessions.previewWorkspace!(cwd)).workspace;
	await assert.rejects(sessions.changeWorkspace!(id, vault, original.version), /锁定/u);
	await assert.rejects(sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(newRoot)).workspace, original.version), /锁定/u);
	await assert.rejects(sessions.resume(id, first.taskId, {}, activate).result, /无法访问/u);
	assert.equal(beforeResume.length, 0);
	await rename(moved, oldRoot);
	await writeFile(oldFile, 'latest original directory content');
	phase = 'resume';
	const resumed = await sessions.resume(id, first.taskId, {}, activate).result;
	assert.match(resumed.messages.find(({ toolCallId }) => toolCallId === 'resume-read')?.content ?? '', /latest original directory content/u);
	assert.ok(requestText(beforeResume[0]).includes(JSON.stringify(oldRoot)));
	assert.doesNotMatch(requestText(beforeResume[0]), /replacement content/u);
	const approvals: string[] = [];
	phase = 'restore';
	const restoration = await sessions.submit({ conversationId: id, instruction: '把备份恢复到原绝对路径', refs: [] }, {
		async approve(approval) { approvals.push(approval.target); return true; },
	}, undefined, activate).result;
	assert.equal(restoration.messages.find(({ toolCallId }) => toolCallId === 'restore-wrong')?.isError, true);
	assert.equal(restoration.messages.find(({ toolCallId }) => toolCallId === 'restore-old')?.isError, false);
	assert.deepEqual(approvals, []);
	assert.equal(await readFile(oldFile, 'utf8'), 'original content');
	assert.equal(await readFile(newFile, 'utf8'), 'replacement content');
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	assert.deepEqual((await store.load(id)).runs.map(run => run.request.workspace?.path), [oldRoot, oldRoot]);
	const history = await readFile(join(directory, id, id + '.jsonl'), 'utf8');
	assert.match(history, /"result":"restored"/u);
	assert.match(history, /"undo":"[^"]+\.bak"/u);
});

void test('workspace acceptance: an ancestor workspace treats vault files as ordinary and excludes both vaults’ private files', async (t) => {
	const { app, cwd, connect, secrets } = await fixture(t, false, true);
	const root = await realpath(join(cwd, '..'));
	const otherData = scribeDataPaths(join(root, 'second-vault'));
	const otherPrivate = otherData.root;
	const config = join(cwd, app.vault.configDir);
	await Promise.all([mkdir(otherPrivate, { recursive: true }), mkdir(config, { recursive: true })]);
	const privateFile = join(otherPrivate, 'private-marker.txt');
	const configFile = join(config, 'config-marker.txt');
	const vaultFile = join(cwd, 'project-source.md');
	const alias = join(root, 'private-alias');
	await Promise.all([writeFile(otherData.settings, '{}'), writeFile(privateFile, 'second vault private'), writeFile(configFile, 'current vault config'),
		writeFile(vaultFile, 'ordinary [[unresolved]]'), symlink(otherPrivate, alias, process.platform === 'win32' ? 'junction' : 'dir')]);
	const local = await workspaceProfile(cwd, secrets);
	const offered: string[] = [];
	const calls: ToolCall[] = [
		{ id: 'read-vault-file', name: 'Read', input: { file_path: 'vault/project-source.md' } },
		{ id: 'edit-vault-file', name: 'Edit', input: { file_path: 'vault/project-source.md', old_string: 'ordinary', new_string: 'updated' } },
		{ id: 'read-private', name: 'Read', input: { file_path: privateFile } },
		{ id: 'read-alias', name: 'Read', input: { file_path: join(alias, 'private-marker.txt') } },
		{ id: 'read-config', name: 'Read', input: { file_path: configFile } },
		{ id: 'write-private', name: 'Write', input: { file_path: join(alias, 'new.txt'), content: 'blocked' } },
		{ id: 'search-private', name: 'Glob', input: { pattern: '*-marker.txt' } },
	];
	const sessions = connect(request => {
		offered.push(...request.tools.map(({ name }) => name));
		return calls.length ? reply('', [calls.shift()!]) : reply('done');
	}, firstModel, undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const selection = await sessions.previewWorkspace!(root);
	assert.equal(selection.relation, 'contains');
	await sessions.changeWorkspace!(id, selection.workspace);
	const approvals: string[] = [];
	const result = await sessions.submit({ conversationId: id, instruction: '按普通文件检查项目内容', refs: [] }, {
		async approve({ target }) { approvals.push(target); return target === vaultFile; },
	}, undefined, { executionMode: 'ask' }).result;
	const tool = (key: string) => result.messages.find(({ toolCallId }) => toolCallId === key);
	assert.match(tool('read-vault-file')?.content ?? '', /ordinary \[\[unresolved\]\]/u);
	assert.equal(tool('edit-vault-file')?.isError, false);
	assert.equal(await readFile(vaultFile, 'utf8'), 'updated [[unresolved]]');
	assert.deepEqual(approvals, [vaultFile]);
	for (const key of ['read-private', 'read-alias', 'read-config', 'write-private']) assert.equal(tool(key)?.isError, true, key);
	assert.doesNotMatch(tool('search-private')?.content ?? '', /private-marker|config-marker/u);
	assert.ok(offered.includes('Read'));
	assert.ok(!offered.includes('ObsidianSearch'));
	await assert.rejects(access(join(otherPrivate, 'new.txt')), { code: 'ENOENT' });
});

async function protectedWorkspaceFixture(t: TestContext) {
	const env = await fixture(t, false, true);
	const root = join(env.cwd, '..');
	const config = join(env.cwd, env.app.vault.configDir);
	const currentPrivate = scribeDataPaths(env.cwd).root;
	const otherData = scribeDataPaths(join(root, 'other-vault'));
	const otherPrivate = otherData.root;
	await Promise.all([mkdir(config), mkdir(currentPrivate, { mode: 0o700 }), mkdir(otherPrivate, { recursive: true })]);
	await writeFile(otherData.settings, '{}');
	const alias = join(root, 'other-private-alias');
	await symlink(otherPrivate, alias, process.platform === 'win32' ? 'junction' : 'dir');
	const files = [join(config, 'protected.bin'), join(currentPrivate, 'protected.bin'), join(otherPrivate, 'protected.bin')];
	const originals = files.map((_, index) => Buffer.from([0, 0xfa, index, 0x0a]));
	await Promise.all(files.map((path, index) => writeFile(path, originals[index]!)));
	return { ...env, root, config, currentPrivate, otherPrivate, alias, files, originals, local: await workspaceProfile(env.cwd, env.secrets) };
}

void test('workspace AC-14: protected deletions require full access and save the original bytes, including an alias target', async (t) => {
	const { cwd, directory, connect, root, alias, files, originals, local } = await protectedWorkspaceFixture(t);
	const targets = [files[0]!, files[1]!, join(alias, 'protected.bin')];
	const calls = targets.map((file_path, index) => ({ id: `delete-protected-${index}`, name: 'DeleteFile', input: { file_path } }));
	const sessions = connect(request => {
		const pending = calls.filter(call => !request.messages.some(({ toolCallId }) => toolCallId === call.id));
		return pending.length ? reply('', pending) : reply('完成。');
	}, firstModel, undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	for (const executionMode of ['ask', 'auto-review', 'full-access'] as const) {
		const id = await sessions.createConversation();
		await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(root)).workspace);
		if (executionMode === 'full-access') {
			const blockedId = await sessions.createConversation();
			await sessions.changeWorkspace!(blockedId, (await sessions.previewWorkspace!(root)).workspace);
			const backups = join(directory, blockedId, 'backups');
			await writeFile(backups, '阻断备份目录');
			const blocked = await sessions.submit({ conversationId: blockedId, instruction: '测试备份不可用时删除受保护文件。', refs: [] },
				{}, undefined, { executionMode }).result;
			assert.equal(blocked.messages.filter(({ toolCallId, isError }) => isError && calls.some(({ id }) => id === toolCallId)).length,
				files.length, blocked.error ?? JSON.stringify(blocked.messages.filter(({ role }) => role === 'tool')));
			assert.deepEqual(await Promise.all(files.map(path => readFile(path))), originals);
		}
		const handle = sessions.submit({ conversationId: id, instruction: '按当前权限核对测试文件删除。', refs: [] }, {
			async approve() { assert.fail('删除工具在限制模式下不可调用，完全访问保护文件依赖真实备份'); },
		}, undefined, { executionMode });
		const result = await handle.result;
		const tools = result.messages.filter(({ toolCallId }) => calls.some(({ id }) => id === toolCallId));
		assert.equal(tools.length, files.length, result.error);
		if (executionMode !== 'full-access') {
			assert.ok(tools.every(({ isError }) => isError));
			assert.deepEqual(await Promise.all(files.map(path => readFile(path))), originals);
			continue;
		}
		assert.ok(tools.every(({ isError }) => !isError), tools.map(({ content }) => content).join('\n'));
		const store = createConversationStore(directory, undefined, undefined, undefined, true);
		const saved = (await store.load(id)).runs.at(-1);
		assert.equal(saved?.request.workspace?.path, root);
		for (const [index, file] of files.entries()) {
			await assert.rejects(access(file), { code: 'ENOENT' });
			const backup = /Backed up the original before deletion to (.+\.bak)\./u.exec(tools[index]!.content)?.[1];
			assert.ok(backup?.startsWith(join(cwd, '.scribe-ai', 'conversations', id, 'backups', handle.taskId)));
			assert.deepEqual(await readFile(backup!), originals[index]);
		}
		assert.equal(await realpath(alias), join(root, 'other-vault', '.scribe-ai'));
	}
});

void test('workspace AC-14: macOS command approval keeps direct and aliased private targets outside the sandbox permission', {
	skip: !shellTools().find(({ name }) => name === 'Bash')?.isAvailable?.() || process.platform !== 'darwin'
		|| spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true']).status !== 0,
}, async (t) => {
	const { root, files, originals, alias, otherPrivate, connect, local } = await protectedWorkspaceFixture(t);
	const targets = [...files, join(alias, 'protected.bin')];
	const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
	const attemptRead = `/bin/cat ${targets.map(quote).join(' ')}`;
	const attemptDelete = `/bin/rm ${targets.map(quote).join(' ')}`;
	const approvedSandboxWrite = `printf approved > approved.txt; ${attemptDelete}`;
	const deniedSandboxWrite = 'printf denied > denied.txt';
	const outsideRead = `/usr/bin/wc -c < ${quote(targets.at(-1)!)}`;
	const shell = (id: string, command: string, options: Record<string, boolean | string> = {}) => ({ id, name: 'Bash', input: { command, ...options } });
	const calls = [shell('read-restricted', attemptRead), shell('delete-restricted', attemptDelete),
		shell('deny-write', deniedSandboxWrite, { vault_write: true }), shell('allow-write', approvedSandboxWrite, { vault_write: true }),
		shell('private-cwd', 'pwd', { cwd: otherPrivate, elevated: true }), shell('alias-cwd', 'pwd', { cwd: alias, elevated: true }),
		shell('deny-elevated', outsideRead, { elevated: true }), shell('allow-elevated', outsideRead, { elevated: true })];
	const reviewed: import('../../types').ToolApproval[] = [];
	const sessions = connect(() => calls.length ? reply('', [calls.shift()!]) : reply('完成。'), firstModel,
		undefined, { async send(request) {
			const { operation } = JSON.parse(request.messages[0]?.content ?? '') as { operation: import('../../types').ToolApproval };
			reviewed.push(operation);
			assert.deepEqual(await Promise.all(files.map(path => readFile(path))), originals);
			return reply(reviewed.length === 1 ? 'DENY' : 'APPROVE').result();
		} }, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(root)).workspace);
	const approvals: import('../../types').ToolApproval[] = [];
	const result = await sessions.submit({ conversationId: id, instruction: '核对受保护位置的命令审批。', refs: [] }, {
		async approve(approval) {
			assert.deepEqual(await Promise.all(files.map(path => readFile(path))), originals);
			approvals.push(approval);
			return approval.after === approvedSandboxWrite || approvals.length === 4;
		},
	}, undefined, { executionMode: 'ask' }).result;
	const outcome = (id: string) => result.messages.find(({ toolCallId }) => toolCallId === id);
	assert.deepEqual(approvals.map(({ target, workspace, kind, after }) => [target, workspace, kind, after]), [
		[root, root, 'vault-shell', deniedSandboxWrite], [root, root, 'vault-shell', approvedSandboxWrite],
		[root, root, 'shell', outsideRead], [root, root, 'shell', outsideRead],
	]);
	for (const id of ['read-restricted', 'delete-restricted', 'allow-write']) {
		const tool = outcome(id);
		assert.equal(tool?.isError, true, id);
		assert.match(tool.content, /Operation not permitted|Permission denied/u);
		assert.equal(tool.execution?.sandbox, id === 'allow-write' ? 'vault-write' : 'read-only');
	}
	for (const id of ['deny-write', 'private-cwd', 'alias-cwd', 'deny-elevated']) {
		assert.equal(outcome(id)?.isError, true, id);
		assert.equal(outcome(id)?.execution, undefined, id);
	}
	assert.equal(outcome('allow-elevated')?.isError, false);
	assert.equal(outcome('allow-elevated')?.execution?.sandbox, 'unsandboxed');
	assert.match(outcome('allow-elevated')?.content ?? '', /\b4\b/u);
	assert.deepEqual(await Promise.all(files.map(path => readFile(path))), originals);
	assert.equal(await readFile(join(root, 'approved.txt'), 'utf8'), 'approved');
	await assert.rejects(access(join(root, 'denied.txt')), { code: 'ENOENT' });
	assert.deepEqual(reviewed, []);

	const reviewedWrite = `printf reviewed > reviewed.txt; ${attemptDelete}`;
	calls.push(shell('denied-review', reviewedWrite, { vault_write: true }), shell('approved-review', reviewedWrite, { vault_write: true }));
	const automatic = await sessions.submit({ conversationId: id, instruction: '核对自动审核后的受限命令。', refs: [] }, {
		async approve() { assert.fail('受限命令应由当前自动审核处理'); },
	}, undefined, { executionMode: 'auto-review' }).result;
	assert.deepEqual(reviewed.map(({ target, workspace, kind, after }) => [target, workspace, kind, after]),
		Array.from({ length: 2 }, () => [root, root, 'vault-shell', reviewedWrite]));
	const toolResult = (key: string) => automatic.messages.find(({ toolCallId }) => toolCallId === key);
	assert.equal(toolResult('denied-review')?.approvalReview, 'denied');
	assert.equal(toolResult('denied-review')?.execution, undefined);
	assert.equal(toolResult('approved-review')?.approvalReview, 'approved');
	assert.equal(toolResult('approved-review')?.execution?.sandbox, 'vault-write');
	assert.match(toolResult('approved-review')?.content ?? '', /Operation not permitted|Permission denied/u);
	assert.equal(await readFile(join(root, 'reviewed.txt'), 'utf8'), 'reviewed');
	assert.deepEqual(await Promise.all(files.map(path => readFile(path))), originals);
});

void test('workspace acceptance: side chat and a user follow-up to a worker inherit the active project', async (t) => {
	const { cwd, connect, directory, secrets } = await fixture(t, false, true);
	const oldRoot = join(cwd, 'old-project'), newRoot = join(cwd, 'new-project');
	await mkdir(oldRoot);
	await mkdir(newRoot);
	await Promise.all([writeFile(join(oldRoot, 'same.txt'), 'prior project'), writeFile(join(newRoot, 'same.txt'), 'new project'),
		writeFile(join(cwd, 'same.txt'), 'vault collision')]);
	const state = await workspaceProfile(cwd, secrets);
	const requests: ModelRequest[] = [];
	let id = '';
	const sessions = connect(request => {
		requests.push(request);
		const seen = (key: string) => request.messages.some(({ toolCallId }) => toolCallId === key);
		const current = dialogMessages(request).filter(({ role }) => role === 'user').at(-1)?.content ?? '';
		if (request.sessionId === id) {
			if (current !== '发出真实子助手任务' || seen('first-workspace-spawn')) return reply('主对话已收尾');
			return reply('', [{ id: 'first-workspace-spawn', name: 'spawn_agent',
				input: { agent_type: 'worker', message: '请读旧工作区文件' } }]);
		}
		const first = current.includes('请读旧工作区文件');
		const key = first ? 'read-on-dispatch' : current.includes('请读子助手工作区') ? 'read-on-followup' : 'inherited-read';
		if (!seen(key)) return reply('', [{ id: key, name: 'Read', input: { file_path: 'same.txt' } }]);
		if (key !== 'inherited-read' && !seen(key + '-report')) return reply('', [
			{ id: key + '-report', name: reportToParentTool, input: { action: 'report', message: '文件已实际读取。' } },
		]);
		return reply('done');
	}, firstModel, undefined, undefined, false, false, false, false, undefined, state, true);
	t.after(() => sessions.dispose());
	id = await sessions.createConversation();
	const firstWorkspace = (await sessions.previewWorkspace!(oldRoot)).workspace;
	await sessions.changeWorkspace!(id, firstWorkspace);
	const run = sessions.submit({ conversationId: id, instruction: '发出真实子助手任务', refs: [] });
	const dispatched = await run.result;
	assert.equal(dispatched.messages.find(({ toolCallId }) => toolCallId === 'first-workspace-spawn')?.isError, false);
	const controls = sessions.subagents!;
	for (let retry = 0; retry < 200; retry++) {
		if (controls.snapshot(id).agents[0]?.runs[0]?.finalized && !sessions.activity.activeRun(id)) break;
		await delay(20);
	}
	const child = controls.snapshot(id).agents[0];
	assert.ok(child?.runs[0]?.finalized);
	assert.equal(child.runs[0].request.workspace?.path, oldRoot);
	assert.match(child.runs[0].state.messages.find(({ toolCallId }) => toolCallId === 'read-on-dispatch')?.content ?? '', /prior project/u);
	const agentId = child.id;
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	const side = sessions.createSideChat((await store.load(id)).runs, { parentId: id, mode: 'ask' });
	t.after(() => side.close());
	const result = await side.submit({ instruction: '请读工作区文件' }).result;
	assert.match(result.messages.find(({ toolCallId }) => toolCallId === 'inherited-read')?.content ?? '', /prior project/u, result.error);
	assert.ok(requestText(requests.find(request => request.sessionId === side.id)).includes(JSON.stringify(oldRoot)));
	await controls.addInstruction(id, agentId, '请读子助手工作区', 'ask');
	for (let retry = 0; retry < 100 && !(controls.snapshot(id).agents[0]?.runs.length === 2 && controls.snapshot(id).agents[0]?.runs[1]?.finalized); retry++) await delay(20);
	const last = controls.snapshot(id).agents.find(agent => agent.id === agentId)?.runs.at(-1);
	assert.equal(last?.request.workspace?.path, oldRoot);
	assert.match(last.state.messages.find(({ toolCallId }) => toolCallId === 'read-on-followup')?.content ?? '', /prior project/u);
});

void test('workspace acceptance: a missing workspace keeps the plan and queue in the original conversation', async (t) => {
	const { cwd, directory, secrets, connect } = await fixture(t, false, true);
	const firstRoot = join(cwd, 'before'), newRoot = join(cwd, 'after');
	await mkdir(firstRoot);
	await mkdir(newRoot);
	const state = await workspaceProfile(cwd, secrets);
	const requests: ModelRequest[] = [];
	const sessions = connect(request => {
		requests.push(request);
		const instruction = dialogMessages(request).filter(({ role }) => role === 'user').at(-1)?.content;
		return instruction === '编排验收方案'
			? reply('<!-- scribe-plan -->\n# 验收\n## 验收条件\n- 核对这次工作区\n<!-- /scribe-plan -->')
			: reply('已执行确认的任务。');
	}, firstModel, undefined, undefined, false, false, false, false, undefined, state);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const original = (await sessions.previewWorkspace!(firstRoot)).workspace;
	await sessions.changeWorkspace!(id, original);
	const planning = await sessions.submit({ conversationId: id, instruction: '编排验收方案', intent: 'plan', refs: [] }).result;
	assert.equal(planning.status, 'done', planning.error);
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	const plan = submittedPlan((await store.load(id)).runs.at(-1));
	assert.ok(plan);
	await store.enqueue(id, { id: 'old-work-item', request: { conversationId: id, instruction: '旧排队消息', refs: [] } });
	const [originalQueue] = await store.getQueued(id);
	assert.equal(originalQueue?.request.workspace?.version, original.version);
	assert.ok(originalQueue);
	await rename(firstRoot, firstRoot + '-moved');
	const unavailableBaseline = requests.length;
	await assert.rejects(sessions.submit(approvedPlanRequest(plan)).result, /无法访问/u);
	await assert.rejects(sessions.submitQueued(originalQueue, {}, () => assert.fail('unavailable workspace consumed the queue')).result, /无法访问/u);
	assert.equal(requests.length, unavailableBaseline);
	assert.deepEqual(await store.getQueued(id), [originalQueue]);
	const next = await sessions.addWorkspace!(newRoot);
	await assert.rejects(sessions.changeWorkspace!(id, next, original.version), /锁定/u);
	const newChat = await sessions.createConversation();
	await sessions.changeWorkspace!(newChat, next);
	const submitted = await sessions.submit({ conversationId: newChat, instruction: '在新目录新建任务', refs: [] }).result;
	assert.equal(submitted.status, 'done', submitted.error);
	assert.ok(requestText(requests.at(-1)).includes(JSON.stringify(newRoot)));
	assert.deepEqual(await store.getQueued(id), [originalQueue]);
	assert.deepEqual(await store.getQueued(newChat), []);
	assert.deepEqual((await store.load(id)).runs.map(run => run.request.workspace?.path), [firstRoot]);
});

void test('workspace acceptance: project rules are included automatically only for the directories concerned', async (t) => {
	const { cwd, secrets, connect } = await fixture(t, false, true);
	const root = join(cwd, 'external-style');
	const nested = join(root, 'feature'), deps = join(root, 'node_modules', 'example-dependency');
	const git = join(root, '.git');
	await mkdir(nested, { recursive: true });
	await mkdir(deps, { recursive: true });
	await mkdir(git);
	await Promise.all([
		writeFile(join(cwd, 'AGENTS.md'), 'VAULT_ONLY_RULE'),
		writeFile(join(root, 'AGENTS.md'), 'ROOT_PROJECT_RULE'),
		writeFile(join(nested, 'AGENTS.md'), 'SCOPED_FEATURE_RULE'),
		writeFile(join(deps, 'AGENTS.md'), 'THIRD_PARTY_RULE'),
		writeFile(join(git, 'AGENTS.md'), 'VERSION_CONTROL_RULE'),
	]);
	const local = await workspaceProfile(cwd, secrets);
	const outbound: ModelRequest[] = [];
	const sessions = connect(request => { outbound.push(request); return reply('done'); }, firstModel,
		undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const conversationId = await sessions.createConversation();
	await sessions.changeWorkspace!(conversationId, (await sessions.previewWorkspace!(root)).workspace);
	const send = (path: string) => sessions.submit({ conversationId, instruction: '核对目录规范', refs: [{ path, kind: 'folder' }] }).result;
	assert.equal((await send(deps)).status, 'done');
	assert.match(requestText(outbound.at(-1)), /ROOT_PROJECT_RULE/u);
	assert.doesNotMatch(requestText(outbound.at(-1)), /SCOPED_FEATURE_RULE|THIRD_PARTY_RULE|VAULT_ONLY_RULE/u);
	assert.equal((await send(git)).status, 'done');
	assert.match(requestText(outbound.at(-1)), /ROOT_PROJECT_RULE/u);
	assert.doesNotMatch(requestText(outbound.at(-1)), /VERSION_CONTROL_RULE/u);
	assert.equal((await send(nested)).status, 'done');
	assert.match(requestText(outbound.at(-1)), /ROOT_PROJECT_RULE[\s\S]*SCOPED_FEATURE_RULE/u);
	assert.doesNotMatch(requestText(outbound.at(-1)), /THIRD_PARTY_RULE|VAULT_ONLY_RULE/u);
});

void test('workspace acceptance: auto review distinguishes an attached vault file from an unshared path and backup failure stops editing', async (t) => {
	const { cwd, secrets, connect } = await fixture(t, false, true);
	const root = join(cwd, 'project');
	await mkdir(root);
	const external = join(cwd, 'vault-material.txt');
	await writeFile(external, 'before update');
	const state = await workspaceProfile(cwd, secrets);
	const reviews: import('../../types').ToolApproval[] = [];
	let phase: 'unshared' | 'attached' | 'backup-failure' = 'unshared';
	const sent: ModelRequest[] = [];
	const sessions = connect(request => {
		sent.push(request);
		const id = 'read-' + phase;
		if (phase === 'unshared' && !request.messages.some(({ toolCallId }) => toolCallId === 'hidden-structure-search')) {
			assert.ok(!request.tools.some(({ name }) => name === 'ObsidianSearch'));
			return reply('', [{ id: 'hidden-structure-search', name: 'ObsidianSearch', input: { query: 'tag:#tag' } }]);
		}
		if (!request.messages.some(({ toolCallId }) => toolCallId === id)) {
			return reply('', [{ id, name: 'Read', input: { file_path: external } }]);
		}
		return phase === 'backup-failure' && !request.messages.some(({ toolCallId }) => toolCallId === 'edit-without-backup')
			? reply('', [{ id: 'edit-without-backup', name: 'Edit', input: {
				file_path: external, old_string: 'before', new_string: 'after',
			} }]) : reply('done');
	}, firstModel, undefined, { async send(request) {
		const value = JSON.parse(request.messages[0]?.content ?? '') as { operation: import('../../types').ToolApproval };
		reviews.push(value.operation);
		return reply('DENY').result();
	} }, false, false, false, false, undefined, state);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(root)).workspace);
	const read = (refs: TaskRequest['refs'] = []) => sessions.submit({ conversationId: id, instruction: '实际读取文件', refs }, {
		async approve() { assert.fail('运转不应要求人工批准'); },
	}, undefined, { executionMode: phase === 'backup-failure' ? 'full-access' : 'auto-review' }).result;

	const unshared = await read();
	assert.match(unshared.messages.find(({ toolCallId }) => toolCallId === 'hidden-structure-search')?.content ?? '', /unavailable in directory workspace/u);
	assert.equal(unshared.messages.find(({ toolCallId }) => toolCallId === 'read-unshared')?.isError, true);
	assert.equal(reviews.length, 1);
	assert.equal(reviews[0]?.target, external);
	assert.equal(reviews[0]?.workspace, root);
	assert.doesNotMatch(requestText(sent[0]), /vault-material\.txt/u);
	phase = 'attached';
	const index = sent.length;
	const attached = await read([{ path: external, kind: 'file' }]);
	assert.match(attached.messages.find(({ toolCallId }) => toolCallId === 'read-attached')?.content ?? '', /before update/u);
	assert.equal(reviews.length, 1);
	assert.ok(requestText(sent[index]).includes(JSON.stringify(external)));
	phase = 'backup-failure';
	const owner = join(cwd, '.scribe-ai', 'conversations', id);
	await mkdir(owner, { recursive: true, mode: 0o700 });
	const blockedBackup = join(owner, 'backups');
	await writeFile(blockedBackup, 'simulate an unavailable backup directory');
	const failed = await read();
	assert.equal(failed.messages.find(({ toolCallId }) => toolCallId === 'read-backup-failure')?.isError, false, failed.error);
	assert.equal(failed.messages.find(({ toolCallId }) => toolCallId === 'edit-without-backup')?.isError, true, failed.error);
	assert.equal(await readFile(external, 'utf8'), 'before update');
	assert.equal(await readFile(blockedBackup, 'utf8'), 'simulate an unavailable backup directory');
});

void test('workspace acceptance: disappearing during file approval stops the tool and the original directory can be used again', async (t) => {
	const { cwd, secrets, connect } = await fixture(t, false, true);
	const root = join(cwd, 'project'), moved = join(cwd, 'moved');
	await mkdir(root);
	const local = await workspaceProfile(cwd, secrets);
	let phase = 'disappearing';
	const sessions = connect(request => request.messages.some(({ toolCallId }) => toolCallId === phase) ? reply('done')
		: reply('', [{ id: phase, name: 'Write', input: { file_path: phase + '.txt', content: phase } }]), firstModel,
		undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const chosen = (await sessions.previewWorkspace!(root)).workspace;
	await sessions.changeWorkspace!(id, chosen);
	const first = await sessions.submit({ conversationId: id, instruction: '实际写入文件', refs: [] }, {
		async approve(approval) {
			assert.equal(approval.target, join(root, 'disappearing.txt'));
			await rename(root, moved);
			return true;
		},
	}, undefined, { executionMode: 'ask' }).result;
	const failed = first.messages.find(({ toolCallId }) => toolCallId === 'disappearing');
	assert.equal(failed?.isError, true, first.error);
	assert.match(failed?.content ?? '', /原工作区目录/u);
	await assert.rejects(access(join(moved, 'disappearing.txt')), { code: 'ENOENT' });
	await assert.rejects(access(join(cwd, 'disappearing.txt')), { code: 'ENOENT' });
	assert.ok((await sessions.workspaceStatus!(id)).error);
	await rename(moved, root);
	phase = 'available-again';
	const next = await sessions.submit({ conversationId: id, instruction: '原目录恢复后写入另一个文件', refs: [] }, {
		async approve(approval) { assert.equal(approval.target, join(root, 'available-again.txt')); return true; },
	}, undefined, { executionMode: 'ask' }).result;
	assert.equal(next.messages.find(({ toolCallId }) => toolCallId === phase)?.isError, false, next.error);
	assert.equal(await readFile(join(root, 'available-again.txt'), 'utf8'), phase);
	assert.equal((await sessions.workspaceStatus!(id)).workspace.version, chosen.version);
});

void test('workspace AC-36: a live background command stops when its project path disappears and keeps its saved output', {
	skip: !shellTools().find(({ name }) => name === 'Bash')?.isAvailable?.(),
}, async (t) => {
	const { cwd, directory, connect, secrets } = await fixture(t, false, true);
	const project = join(cwd, '..', 'background-workspace');
	const moved = project + '-moved';
	const release = join(cwd, '..', 'release-shell');
	await mkdir(project);
	const local = await workspaceProfile(cwd, secrets);
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	const jobs = new ShellJobs(store.shellJobHistory);
	t.after(() => jobs.dispose());
	const command = `printf 'shell-started\\n'; while [ ! -f ${JSON.stringify(release)} ]; do /bin/sleep .05; done; printf late > late.txt`;
	const sessions = connect(request => request.messages.some(({ toolCallId }) => toolCallId === 'live-shell') ? reply('后台任务已启动。')
		: reply('', [{ id: 'live-shell', name: 'Bash', input: { command, run_in_background: true } }]),
	firstModel, undefined, undefined, false, false, false, false, jobs, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const original = (await sessions.previewWorkspace!(project)).workspace;
	await sessions.changeWorkspace!(id, original);
	const result = await sessions.submit({ conversationId: id, instruction: '启动后台验证命令。', refs: [] }, {}, undefined,
		{ executionMode: 'full-access' }).result;
	assert.equal(result.status, 'done', result.error);
	const job = jobs.list(id)[0];
	assert.ok(job);
	for (let tries = 0; tries < 100 && !jobs.outputSnapshot(id, job.id)?.includes('shell-started'); tries++) await delay(20);
	assert.match(jobs.outputSnapshot(id, job.id) ?? '', /shell-started/u);
	await rename(project, moved);
	for (let tries = 0; tries < 100 && jobs.get(id, job.id)?.status === 'running'; tries++) await delay(20);
	assert.equal(jobs.get(id, job.id)?.status, 'stopped');
	const [saved] = await store.shellJobHistory.list(id);
	assert.ok(saved);
	assert.equal(saved.execution?.cwd, project);
	assert.match(saved.content, /workspace unavailable.*stopped/u);
	assert.match(saved.content, /shell-started/u);
	assert.match(saved.content, /observations incomplete/u);
	await writeFile(release, 'release');
	for (const root of [cwd, moved]) await assert.rejects(access(join(root, 'late.txt')), { code: 'ENOENT' });
	const history = await sessions.openConversation(id);
	assert.equal(history?.workspaceStatus?.workspace.path, project);
	assert.equal(history?.workspaceStatus?.locked, true);
	assert.match(history?.workspaceStatus?.error ?? '', /无法访问/u);
	assert.equal(history?.runs.at(-1)?.request.workspace?.path, project);
	await assert.rejects(sessions.submit({ conversationId: id, instruction: '不应再次运行', refs: [] }).result, /无法访问/u);
	const replacement = (await sessions.previewWorkspace!(moved)).workspace;
	await assert.rejects(sessions.changeWorkspace!(id, replacement, original.version), /锁定/u);
	const newId = await sessions.createConversation();
	await sessions.changeWorkspace!(newId, replacement);
	assert.equal((await sessions.workspaceStatus!(newId)).workspace.path, moved);
	const emptyPath = await sessions.workspaceStatus!(newId);
	assert.equal(emptyPath.locked, false);
	await rename(moved, project);
	const nowAvailable = (await sessions.previewWorkspace!(project)).workspace;
	await assert.rejects(sessions.changeWorkspace!(newId, nowAvailable, replacement.version), /原工作区不可用.*新建对话/u);
	assert.equal((await sessions.workspaceStatus!(newId)).workspace.path, moved);
});

void test('workspace AC-35: a scheduled worker checks the inherited directory before starting model preparation', async (t) => {
	const { cwd, connect, secrets } = await fixture(t, false, true);
	const project = join(cwd, '..', 'scheduled-worker-workspace');
	await mkdir(project);
	const local = await workspaceProfile(cwd, secrets);
	let parent = '', lost = false, latePreparations = 0, secondRequests = 0;
	let release!: () => void;
	const waiting = new Promise<void>(resolve => { release = resolve; });
	let started!: () => void;
	const firstStarted = new Promise<void>(resolve => { started = resolve; });
	const sessions = connect(request => {
		if (request.sessionId === parent) {
			if (request.messages.some(({ toolCallId }) => toolCallId === 'second-worker')) return reply('已安排两个子助手。');
			return reply('', ['first', 'second'].map(name => ({ id: `${name}-worker`, name: 'spawn_agent',
				input: { agent_type: 'worker', nickname: name, message: name } })));
		}
		if (dialogMessages(request).some(({ content }) => content === 'second')) {
			secondRequests++;
			return reply('第二个子助手不应启动。');
		}
		started();
		const response = reply('第一个子助手完成。');
		return { ...response, result: async () => { await waiting; return response.result(); } };
	}, { ...firstModel, subagents: { mode: 'auto', maxConcurrent: 1, maxDepth: 2, roles: [] } }, undefined, {
		async send() { return assert.fail('unexpected auxiliary model request'); },
		async prepareModel() { if (lost) latePreparations++; },
	}, false, false, false, false, undefined, local, true);
	t.after(() => { release(); sessions.dispose(); });
	parent = await sessions.createConversation();
	await sessions.changeWorkspace!(parent, (await sessions.previewWorkspace!(project)).workspace);
	const result = await sessions.submit({ conversationId: parent, instruction: '安排两个子助手。', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	await firstStarted;
	const controls = sessions.subagents!;
	const worker = () => controls.snapshot(parent).agents.find(({ name }) => name === 'second');
	assert.equal(worker()?.queued, true);
	assert.equal(worker()?.runs.length, 0);
	await rename(project, project + '-moved');
	lost = true;
	release();
	for (let tries = 0; tries < 100 && (worker()?.queued || worker()?.status !== 'failed'); tries++) await delay(20);
	assert.equal(worker()?.status, 'failed');
	assert.match(controls.snapshot(parent).error ?? '', /工作区.*无法访问/u);
	assert.equal(worker()?.runs.length, 0);
	assert.equal(secondRequests, 0);
	assert.equal(latePreparations, 0);
});

void test('workspace acceptance: filename results cap output and an exhausted text search reports incomplete coverage', async (t) => {
	const { cwd, secrets, connect } = await fixture(t, false, true);
	const root = join(cwd, 'project');
	await mkdir(root);
	await Promise.all(Array.from({ length: 105 }, async (_, i) => {
		const folder = join(root, `folder-${i}`);
		await mkdir(folder);
		await Promise.all([writeFile(join(folder, 'AGENTS.md'), '测试目录规则'), writeFile(join(root, `row-${i}.txt`), String(i))]);
	}));
	const huge = join(root, 'oversized.log');
	await writeFile(huge, '');
	await truncate(huge, 65 * 1024 * 1024);
	const local = await workspaceProfile(cwd, secrets);
	const sessions = connect(request => request.messages.some(({ role }) => role === 'tool') ? reply('done')
		: reply('', [
			{ id: 'bounded-glob', name: 'Glob', input: { pattern: '*.txt' } },
			{ id: 'bounded-grep', name: 'Grep', input: { pattern: 'never matches', glob: '*.log' } },
		]), firstModel, undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(root)).workspace);
	const result = await sessions.submit({ conversationId: id, instruction: '查找文件与文本', refs: [] }).result;
	const output = (id: string) => result.messages.find(({ toolCallId }) => toolCallId === id)?.content ?? '';
	assert.match(output('bounded-glob'), /105 files.*only the 100 most recently modified/u);
	assert.equal(output('bounded-glob').match(/^row-\d+\.txt$/gmu)?.length, 100);
	assert.match(output('bounded-grep'), /No matches in the observed scope.*\n.*Incomplete search/u);
});

void test('workspace AC-33: a queued user follow-up runs in the active workspace and is removed from the queue', async (t) => {
	const { cwd, directory, connect, secrets } = await fixture(t, false, true);
	const project = join(cwd, '..', 'steering-workspace');
	await mkdir(project);
	await Promise.all([writeFile(join(project, 'same.txt'), 'active workspace contents'), writeFile(join(cwd, 'same.txt'), 'vault contents')]);
	const local = await workspaceProfile(cwd, secrets);
	const followup = '请在当前工作区再次读取 same.txt。';
	const sessions = connect(request => {
		const user = dialogMessages(request).filter(({ role }) => role === 'user').at(-1)?.content;
		const id = user === followup ? 'after-steer' : 'before-steer';
		return request.messages.some(({ toolCallId }) => toolCallId === id) ? reply('已核对。')
			: reply('', [{ id, name: 'Read', input: { file_path: 'same.txt' } }]);
	}, firstModel, undefined, undefined, false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	await sessions.changeWorkspace!(id, (await sessions.previewWorkspace!(project)).workspace);
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	await store.enqueue(id, { id: 'steering-workspace-queue', request: { conversationId: id, instruction: followup, refs: [] } });
	const [row] = await store.getQueued(id);
	assert.ok(row);
	let steer: Promise<void> | undefined;
	const run = sessions.submit({ conversationId: id, instruction: '先读取文件。', refs: [] }, {
		onEvent(event) {
			if (event.type === 'tool-end' && event.call.id === 'before-steer') steer = sessions.steer(run.taskId, row);
		},
	});
	const result = await run.result;
	assert.ok(steer);
	await steer;
	assert.equal(result.status, 'done', result.error);
	assert.match(result.messages.find(({ toolCallId }) => toolCallId === 'after-steer')?.content ?? '', /active workspace contents/u);
	const saved = (await store.load(id)).runs[0];
	assert.equal(saved?.request.workspace?.path, project);
	assert.ok(saved?.state.messages.some(({ id, content }) => id === 'steer:steering-workspace-queue' && content === followup));
	assert.deepEqual(await store.getQueued(id), []);
});

void test('workspace acceptance: cross-chat delivery uses the recipient root and conversation reads label the source root', async (t) => {
	const { cwd, secrets, directory, connect } = await fixture(t, false, true);
	const sourceRoot = join(cwd, 'sender-project'), recipientRoot = join(cwd, 'recipient-project');
	await mkdir(sourceRoot);
	await mkdir(recipientRoot);
	await Promise.all([writeFile(join(sourceRoot, 'same.txt'), 'sender collision'),
		writeFile(join(recipientRoot, 'same.txt'), 'recipient evidence')]);
	const local = await workspaceProfile(cwd, secrets);
	const body = '请读取当前目录的 same.txt。';
	let source = '', recipient = '', sideId = '';
	let authorization = '';
	const models: ModelRequest[] = [];
	const sessions = connect(request => {
		models.push(request);
		const user = dialogMessages(request).filter(({ role }) => role === 'user').at(-1)?.content ?? '';
		const seen = (id: string) => request.messages.some(({ toolCallId }) => toolCallId === id);
		if (request.sessionId === recipient && user === body && !seen('read-recipient')) return reply('', [{
			id: 'read-recipient', name: 'Read', input: { file_path: 'same.txt' },
		}]);
		if (request.sessionId === sideId || user === authorization) {
			if (user === authorization && !seen('outbound')) return reply('', [{ id: 'outbound', name: 'SendConversationMessage',
				input: { conversation_id: recipient, message: body, authorization } }]);
		}
		if (request.sessionId === source && user === '读取目标对话记录' && !seen('inspect-recipient')) return reply('', [{
			id: 'inspect-recipient', name: 'ReadConversation', input: { conversation_id: recipient, include_outputs: true },
		}]);
		return reply('done');
	}, firstModel, undefined, undefined, false, false, false, true, undefined, local);
	t.after(() => sessions.dispose());
	source = await sessions.createConversation();
	recipient = await sessions.createConversation();
	await sessions.changeWorkspace!(source, (await sessions.previewWorkspace!(sourceRoot)).workspace);
	await sessions.changeWorkspace!(recipient, (await sessions.previewWorkspace!(recipientRoot)).workspace);
	assert.equal((await sessions.submit({ conversationId: recipient, instruction: '接收方已有记录', refs: [] }).result).status, 'done');
	assert.equal((await sessions.submit({ conversationId: source, instruction: '发送方已有记录', refs: [] }).result).status, 'done');
	const store = createConversationStore(directory, undefined, undefined, undefined, true);
	const side = sessions.createSideChat((await store.load(source)).runs, { parentId: source, mode: 'ask' });
	t.after(() => side.close());
	sideId = side.id;
	authorization = `请向编号 ${recipient} 发送「${body}」。`;
	const sent = await side.submit({ instruction: authorization }, { async approve(approval) {
		assert.equal(approval.after, body);
		return true;
	} }).result;
	assert.equal(sent.messages.find(({ toolCallId }) => toolCallId === 'outbound')?.isError, false, sent.error);
	for (let i = 0; i < 100; i++) {
		const { runs } = await store.load(recipient);
		if (runs.length === 2 && runs.at(-1)?.state.status === 'done') break;
		await delay(20);
	}
	const targetTurn = (await store.load(recipient)).runs.at(-1);
	assert.equal(targetTurn?.request.workspace?.path, recipientRoot);
	assert.match(targetTurn.state.messages.find(({ toolCallId }) => toolCallId === 'read-recipient')?.content ?? '', /recipient evidence/u);
	const outgoing = models.find(request => request.sessionId === recipient && request.messages.some(({ conversationSource }) => conversationSource?.conversationId === source));
	assert.ok(requestText(outgoing).includes(JSON.stringify(recipientRoot)));
	assert.ok(!outgoing?.system?.includes(JSON.stringify(sourceRoot)));
	const read = await sessions.submit({ conversationId: source, instruction: '读取目标对话记录', refs: [] }).result;
	const result = read.messages.find(({ toolCallId }) => toolCallId === 'inspect-recipient');
	assert.ok(result);
	assert.equal(result?.isError, false, result?.content);
	assert.match(result.content, /"workspace":".+[\\/]recipient-project"/u);
});

void test('workspace acceptance: retired topics are never injected into the new workspace', async (t) => {
	const { cwd, secrets, connect } = await fixture(t, false, true);
	const project = join(cwd, 'memory-project');
	await mkdir(project);
	const local = await workspaceProfile(cwd, secrets);
	const legacy = join(cwd, '.scribe-ai', 'memory', local.memoryScope);
	await mkdir(legacy, { recursive: true });
	await writeFile(join(legacy, 'legacy.txt'), 'legacy-secret-429');
	const received: ModelRequest[] = [];
	const sessions = connect(request => { received.push(request); return reply('done'); }, firstModel, undefined, undefined,
		false, false, false, false, undefined, local);
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const workspace = (await sessions.previewWorkspace!(project)).workspace;
	await sessions.changeWorkspace!(id, workspace);
	const result = await sessions.submit({ conversationId: id, instruction: '核对记忆的项目资料', refs: [] }).result;
	assert.equal(result.status, 'done', result.error);
	assert.doesNotMatch(requestText(received[0]), /legacy-secret-429|memory-index/u);
	assert.equal(await readFile(join(legacy, 'legacy.txt'), 'utf8'), 'legacy-secret-429');
	await assert.rejects(access(join(project, '.scribe-ai')), { code: 'ENOENT' });
});

void test('效率对照：共享任务清单在工具批之后增量交付', async t => {
	const { connect } = await fixture(t);
	const requests: ModelRequest[] = [];
	const respond = (request: ModelRequest) => {
		requests.push(request);
		switch (requests.length) {
			case 1:
				assert.ok(request.tools.some(tool => tool.name === 'search_tools'));
				assert.equal(request.tools.some(tool => tool.name === 'TaskCreate'), false);
				return reply('', [{ id: 'find-tasks', name: 'search_tools', input: { query: 'TaskCreate TaskUpdate TaskList' } }]);
			case 2:
				for (const name of ['TaskCreate', 'TaskUpdate', 'TaskList']) assert.ok(request.tools.some(tool => tool.name === name));
				return reply('', ['核对出处', '复查表格'].map((subject, i) => ({
				id: 'create-' + i, name: 'TaskCreate', input: { subject, description: subject },
			})));
			case 3: return reply('', [{ id: 'claim', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } },
				{ id: 'finish', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }]);
			case 4: return reply('', [{ id: 'detail', name: 'TaskList', input: { taskId: '2' } }]);
			default: return reply('已核对。');
		}
	};
	const sessions = connect(request => {
		const stream = respond(request);
		return { ...stream, async *[Symbol.asyncIterator]() {
			await request.beforeSend?.('https://chat.example/v1');
			yield* stream;
		} };
	});
	t.after(() => sessions.dispose());
	const instruction = '核对材料并复查表格。';
	const run = await sessions.submit({ conversationId: await sessions.createConversation(), instruction, refs: [] }).result;
	assert.equal(run.status, 'done', run.error);
	assert.ok(run.messages.filter(m => m.role === 'tool').every(m => !m.isError && !m.skipped));
	const user = (r: ModelRequest) => promptText(r.messages.find(m => m.content.includes(instruction))!);
	const rewritten = requests.slice(1).filter((r, i) => user(r) !== user(requests[i]!)).length;
	const messages = requests[3]!.messages;
	const end = messages.findIndex(m => m.toolCallId === 'finish');
	const added = messages.slice(end + 1).flatMap(m => m.promptSections ?? []).filter(s => s.text.startsWith('Shared task list update'));
	const prior = requests[2]!.messages;
	const firstDifference = prior.findIndex((message, i) => JSON.stringify(message) !== JSON.stringify(messages[i]));
	const unchangedPrefix = firstDifference === -1 ? prior.length : firstDifference;
	t.diagnostic(JSON.stringify({ mainRequests: requests.length, rewrittenInstructions: rewritten, changesAfterBatch: added.length,
		unchangedPrefix, priorMessages: prior.length }));
	assert.equal(requests.length, 5, '一次真实搜索、三批待办工具和最终答复');
	assert.equal(rewritten, 0);
	assert.equal(unchangedPrefix, prior.length);
	assert.equal(requests[2]!.system, requests[3]!.system);
	assert.deepEqual(requests[2]!.tools, requests[3]!.tools);
	assert.ok(end > 0);
	assert.equal(messages[end - 1]?.toolCallId, 'claim');
	assert.equal(added.length, 1);
	assert.match(added[0]!.text, /"id":"1".*"status":"completed"/u);
	assert.doesNotMatch(added[0]!.text, /核对出处|复查表格|"id":"2"/u);
	assert.deepEqual(requests[4]!.messages.flatMap(m => m.promptSections ?? []).filter(s => s.text.startsWith('Shared task list update')), added);
});

void test('效率对照：中文附件追问跨重开复用出处，换版只解析更新的一份', async t => {
	const { cwd, connect } = await fixture(t);
	const refs = ['甲.pdf', '乙.pdf'].map(path => ({ path, kind: 'file' as const }));
	const seed = (name: string, date: string, page: number) =>
		writeFile(join(cwd, name), fixturePdf(Array.from({ length: page }, (_, i) => i + 1 === page ? 'Expiry ' + date : 'Contract terms')));
	await seed('甲.pdf', '2027-03-10', 3);
	await seed('乙.pdf', '2027-06-20', 7);
	let mainCalls = 0;
	const parsed: string[] = [];
	const settings = { ...firstModel, pdfModel: secondModel, providerModels: {
		[firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model],
	} };
	const open = () => connect(request => {
		mainCalls++;
		// 只用当前请求中交付的两份报告作答，较早轮次中的旧值不会参与比较。
		const material = request.messages.filter(m => m.taskPrompt).at(-1)?.promptSections
			?.filter(s => s.tag === 'reference-material').map(s => s.text).join('\n') ?? '';
		const dates = [...material.matchAll(/到期日期[:：]\s*([\d-]+)〔([^〕]+)〕/gu)]
			.map(match => ({ date: match[1]!, cite: match[2]! })).sort((a, b) => a.date.localeCompare(b.date));
		assert.equal(dates.length, 2);
		return reply(dates.map(({ date, cite }) => date + '〔' + cite + '〕').join('\n'));
	}, settings, undefined, {
		modelOrigin: () => 'https://pdf.example',
		modelCapabilities: () => ({ structuredOutput: false, pdfAnalysis: true }),
		async send(request) {
			const { filename, data } = await request.pdf!.load(request.signal!);
			await request.beforeSend?.('https://pdf.example/v1/responses');
			parsed.push(filename);
			const pages = [...Buffer.from(data, 'base64').toString('ascii').matchAll(/\(([^()]*)\) Tj/gu)];
			const page = pages.findIndex(match => match[1]!.startsWith('Expiry ')) + 1;
			assert.ok(page);
			const date = pages[page - 1]![1]!.slice('Expiry '.length);
			return reply('到期日期：' + date + '〔' + filename + ' 第' + page + '页〕').result();
		},
	});
	let sessions = open();
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const counts: number[] = [];
	let citations = 0;
	const submit = async (instruction: string, expected: string) => {
		const before = parsed.length;
		const result = await sessions.submit({ conversationId: id, instruction, refs }).result;
		assert.equal(result.status, 'done', result.error);
		counts.push(parsed.length - before);
		const answer = result.messages.at(-1)?.content;
		assert.equal(answer, expected);
		citations += [...answer.matchAll(/〔[^〕]+〕/gu)].length;
	};
	const initial = '2027-03-10〔甲.pdf 第3页〕\n2027-06-20〔乙.pdf 第7页〕';
	await submit('列出每份合同的到期日期。', initial);
	sessions.dispose();
	sessions = open();
	await submit('哪份合同先到期？', initial);
	await seed('乙.pdf', '2027-01-05', 9);
	await submit('哪份合同的到期日更早？', '2027-01-05〔乙.pdf 第9页〕\n2027-03-10〔甲.pdf 第3页〕');
	t.diagnostic(JSON.stringify({ mainRequests: mainCalls, specialistRequests: counts, correctCitations: citations }));
	assert.equal(mainCalls, 3);
	assert.deepEqual(counts, [2, 0, 1]);
	assert.equal(parsed.at(-1), '乙.pdf');
});

void test('普通对话按编号追问历史 PDF 可复用中文字段，接收方变化须重新解析', async t => {
	const { cwd, connect } = await fixture(t);
	const path = '历史报价.pdf';
	await writeFile(join(cwd, path), fixturePdf(['Quote 300']));
	let endpoint = 'https://pdf.example';
	const sent: string[] = [];
	const sessions = connect(request => {
		const latest = dialogMessages(request).at(-1)!;
		if (latest.role === 'user' && latest.content.includes('金额是多少')) {
			return reply('', [{ id: 'read-quote', name: 'Read', input: { file_path: 'conversation-attachment:1' } }]);
		}
		if (latest.role === 'tool') assert.match(latest.content, /金额：300 元〔历史报价.pdf 第1页〕/u);
		return reply('已核对。');
	}, { ...firstModel, pdfModel: secondModel, providerModels: {
		[firstModel.providerId]: [firstModel.model], [secondModel.providerId]: [secondModel.model],
	} }, undefined, {
		modelCapabilities: () => ({ structuredOutput: false, pdfAnalysis: true }),
		modelOrigin: () => endpoint,
		modelConnection: () => ({ api: 'openai-responses', baseUrl: endpoint + '/v1', source: 'configured' }),
		async send(request) {
			const { data, filename } = await request.pdf!.load(request.signal!);
			assert.match(Buffer.from(data, 'base64').toString(), /Quote 300/u);
			await request.beforeSend?.(endpoint + '/v1/responses');
			sent.push(endpoint);
			return reply('金额：300 元〔' + filename + ' 第1页〕').result();
		},
	});
	t.after(() => sessions.dispose());
	const id = await sessions.createConversation();
	const submit = async (instruction: string, refs: TaskRequest['refs']) => {
		const result = await sessions.submit({ conversationId: id, conversationKind: 'dialog', instruction, refs }).result;
		assert.equal(result.status, 'done', result.error);
		if (!refs.length) assert.equal(result.messages.filter(m => m.toolName === 'Read' && !m.isError).length, 1);
	};
	await submit('请列出金额。', [{ path }]);
	await submit('金额是多少？', []);
	assert.deepEqual(sent, [endpoint]);
	endpoint = 'https://new-pdf.example';
	await submit('这份文件的金额是多少？', []);
	assert.deepEqual(sent, ['https://pdf.example', endpoint]);
});

void test('笔记旧版出处随聊天分支继承，编辑原轮后只保留仍在该分支的证据', async (t) => {
	const { cwd, connect } = await fixture(t, false, true);
	const path = '出处.md';
	await writeFile(join(cwd, path), '第一行\n旧版原文');
	const read = (id: string, name: string) => ({ id, name: 'Read', input: { file_path: name } });
	const initial = connect(req => req.messages.some(m => m.toolCallId === 'old-page')
		? reply('已核对。') : reply('', [read('old-page', path)]));
	const id = await initial.createConversation();
	const first = await initial.submit({ conversationId: id, instruction: '读这篇笔记', refs: [] }, {}, undefined, { executionMode: 'ask' }).result;
	assert.equal(first.status, 'done', first.error);
	const branch = await initial.forkConversation(id, first.taskId);
	initial.dispose();
	await writeFile(join(cwd, path), '第一行\n新版原文');
	const found: string[] = [];
	const reopened = connect(req => {
		const result = req.messages.filter(m => m.role === 'tool' && m.toolCallId === 'list-pages').at(-1);
		if (!result) return reply('', [read('list-pages', 'note-source:list')]);
		const { entries } = JSON.parse(result.content) as { entries: { id: string }[] };
		if (!entries.length) return reply('无旧版出处。');
		const page = req.messages.filter(m => m.role === 'tool' && m.toolCallId === 'replay-page').at(-1);
		if (!page) return reply('', [read('replay-page', entries[0]!.id)]);
		found.push(page.content);
		return reply('核对完毕。');
	});
	for (const [conversationId, replace] of [[id, first.taskId], [branch.id, undefined]] as const) {
		const result = await reopened.submit({ conversationId, instruction: '核对旧版原文', refs: [] }, {}, replace, { executionMode: 'ask' }).result;
		assert.equal(result.status, 'done', result.error);
		assert.equal(result.messages.at(-1)?.content, replace ? '无旧版出处。' : '核对完毕。');
	}
	assert.equal(found.length, 1);
	const source = JSON.parse(found[0]!) as { changed: boolean; original: unknown[] };
	assert.equal(source.changed, true);
	assert.deepEqual(source.original.at(-1), { line: 2, text: '旧版原文' });
	reopened.dispose();
});
