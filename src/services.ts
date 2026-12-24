import { join } from 'node:path';
import { observeOutbound } from './communication/outboundLog';
import type { App, FileSystemAdapter, PluginManifest } from 'obsidian';
import { nodeRequire } from './communication/nodeRequire';
import { diagnostics } from './communication/diagnostics';
import { createConversationLogStore } from './orchestration/storage/conversationLog';
import { scribeDataPaths } from './orchestration/storage/paths';
import { createCredentialStore } from './communication/credentials';
import { createModelService } from './communication/providers';
import { createPublicCatalogCache } from './communication/publicCatalogCache';
import { createTransport } from './communication/transport';
import { createNodeFetch } from './communication/nodeFetch';
import { createContextBuilder } from './orchestration/context/contextBuilder';
import type { SkillReviewActions } from './orchestration/context/skills';
import { createSkillRegistry } from './orchestration/context/skills';
import { createSessionController } from './orchestration/sessionController';
import { isTextModel, reconcileDefaultModel } from './orchestration/settings/modelAvailability';
import { createRuntimeModelCatalog } from './orchestration/settings/runtimeModelCatalog';
import { AGENT_PLAN_PROVIDER_ID, selectedMedia } from './orchestration/settings/mediaSettings';
import { createMediaVideoJobs } from './orchestration/mediaVideoJobs';
import { createAnnotations } from './orchestration/annotations/service';
import { mediaConnection } from './orchestration/settings/mediaConnection';
import type { LocalState } from './orchestration/storage/localState';
import { createModelCatalogStore } from './orchestration/storage/modelCatalogStore';
import { openUsageLedger, usageRecord } from './orchestration/storage/usageLedger';
import { mergeModelTraces, openStandaloneTraces } from './orchestration/storage/standaloneTraces';
import { createAgentLoop } from './runtime/agentLoop';
import { bindAgent } from './runtime/createAgent';
import { createModelCoordinator } from './runtime/modelCoordinator';
import { createRunState } from './runtime/runState';
import { createToolCoordinator } from './runtime/toolCoordinator';
import { createToolLayer } from './tools';
import { browserAvailable } from './tools/external/browserHeadless';
import { createMcpManager } from './tools/external/mcp';
import { normalizeMcpSettings } from './tools/external/mcpConfig';
import type { McpSettings } from './tools/external/mcpConfig';
import { createWebSearchService } from './tools/external/webTools';
import { createCompletionService } from './orchestration/completion/pipeline';
import { createInteractiveViewHost } from './interaction/interactiveViewHost';
import { uiLanguage } from './interaction/uiLanguage';
import { arkPlanConnection, createMediaTools } from './tools/external/mediaTools';
import type {
	CommunicationLayer,
	ConversationStore,
	ModelService,
	OrchestrationLayer,
	RuntimeLayer,
	ScribeServices,
	ScribeSettings,
} from './types';

/** 根级依赖组装：只负责按层创建服务并把它们连起来，业务留在各层 */
export function createServices(app: App, settings: ScribeSettings, manifest: PluginManifest,
	conversations: ConversationStore, localState: LocalState, cacheDirectory: string,
	saveSettings: () => Promise<void>, skillReview: SkillReviewActions, saveMcp: (settings: McpSettings) => Promise<void>,
	onConversationDeleted: (id: string) => Promise<void>, automationDraft?: import('./types').ToolModule): ScribeServices {
	const cwd = (app.vault.adapter as FileSystemAdapter).getBasePath();
	const paths = scribeDataPaths(cwd);
	const embeddings = new EmbeddingService(cwd, () => ({ settings, models: modelService }), localState.memoryScope);
	const retrieval = new Retrieval(app, conversations, cwd, localState, embeddings, settings, saveSettings);
	// 实际插件已由「本地知识库」取代旧笔记来源；旧开关不触发后台索引或隐式注入。
	retrieval.retireNotes();
	conversations = trackConversationChanges(conversations, retrieval);
	// 诊断日志写入当前笔记库的数据目录，按对话分文件保存。
	const logs = createConversationLogStore(paths.logs, paths.conversations);
	diagnostics.useSink((scope, entry) => logs.append(scope, entry));
	// 第四层：工具层（模型通信之外的执行能力）
	const mcp = createMcpManager({
		settings: () => settings.mcp ?? normalizeMcpSettings(undefined), commit: saveMcp,
		storage: app.secretStorage, cwd, clientInfo: { name: manifest.id, version: manifest.version },
		openBrowser: (url) => {
			try {
				const { shell } = nodeRequire('electron') as { shell?: { openExternal(url: string): Promise<void> } };
				if (shell) {
					void shell.openExternal(url).catch(() => { activeWindow.open(url, '_blank', 'noopener'); });
					return;
				}
			} catch { /* 使用 Obsidian 窗口的外部链接行为。 */ }
			activeWindow.open(url, '_blank', 'noopener');
		},
	});
	const webSearch = createWebSearchService(settings, app.secretStorage, cwd, { name: manifest.id, version: manifest.version });
	const mediaFetch = createNodeFetch(undefined, { timeouts: { firstByteMs: 150_000 }, observer: observeOutbound });
	const mediaVideos = conversations.mediaVideoHistory && createMediaVideoJobs({
		history: conversations.mediaVideoHistory, fetcher: mediaFetch, cwd, configDir: app.vault.configDir,
		connection: () => arkPlanConnection(settings, app.secretStorage),
		canContinue(job) {
			if (job.callerModel) {
				const { providerId, model } = job.callerModel;
				if ((settings.modelOverrides[providerId]?.[model]?.capabilities?.tools
					?? baseModels.modelCapabilities?.(providerId, model).tools) === false) return false;
			}
			const selected = selectedMedia(settings, job.route?.operation ?? 'video');
			const model = job.route?.model ?? job.auditModel;
			return (job.directory === undefined || job.directory === settings.media?.videoDirectory)
				&& (!model || (selected?.model === model && selected.providerId === (job.route?.providerId ?? AGENT_PLAN_PROVIDER_ID)));
		},
		externalConnection: (route) => mediaConnection(settings, app.secretStorage, route),
		recordAudit: (conversationId, taskId, record) => conversations.append(conversationId, [
			'kind' in record ? { type: 'audit', taskId, audit: record } : { type: 'request', taskId, snapshot: record },
		]),
	});
	const media = createMediaTools({ settings, secrets: app.secretStorage, fetcher: mediaFetch, videos: mediaVideos, conversations,
		refreshRadiusLogin: (signal, check) => baseModels.refreshRadiusMediaLogin(signal, check) });
	const tools = createToolLayer(conversations.shellJobHistory, mcp, cacheDirectory, webSearch.tools, app, media, settings.shellPreference, automationDraft, () => settings.browserMode);

	// 第五层：通信层（仅负责模型服务接入）
	const credentials = createCredentialStore(app, settings.communication);
	const transport = createTransport(settings.communication, app.secretStorage);
	const publicCatalogCache = createPublicCatalogCache({ files: createCatalogFiles(cwd) });
	const runtimeCatalog = createRuntimeModelCatalog(settings, () => modelService,
		(provider, model, base) => modelCatalog.details(provider, model, base));
	// 用量账本独立于对话保存；连接测试等服务实例之外创建的模型服务不经过这里，不计入。
	const usageLedger = openUsageLedger(paths.usage);
	const standaloneTraces = openStandaloneTraces(join(paths.usage, 'traces'));
	const baseModels = createModelService(credentials, transport, {
		baseUrls: () => settings.communication.baseUrls,
		protocols: () => settings.communication.protocols,
		modelOverrides: () => settings.modelOverrides,
		publicCatalogCache,
		catalogProtocol: (providerId, model) => runtimeCatalog.active()
			? runtimeCatalog.protocol(providerId, model) : modelCatalog.protocol(providerId, model),
		catalogDetails: (providerId, model, baseUrl) => runtimeCatalog.active()
			? runtimeCatalog.details(providerId, model, baseUrl) : modelCatalog.details(providerId, model, baseUrl),
		customProviders: () => Object.entries(settings.customProviders).map(([id, entry]) => ({
			id,
			label: entry.label,
			baseUrl: entry.baseUrl,
			protocol: entry.protocol,
			models: settings.providerModels[id] ?? [],
		})),
		recordUsage: (event) => usageLedger.record(usageRecord(event)),
		recordStandaloneTrace: (trace) => standaloneTraces.record(trace),
	});
	const modelCatalog = createModelCatalogStore(settings, baseModels);
	const modelService: ModelService = {
		...baseModels,
		embed: request => baseModels.embed!({ ...request, control: embeddings.budget.control(embeddings.account(request.providerId)) }),
		withPreparedModels: runtimeCatalog.withPreparedModels,
		prepareModel: runtimeCatalog.prepareModel,
		send: (request, onUsage) => runtimeCatalog.withPreparedModels(async () => {
			await runtimeCatalog.prepareModel(request, request.signal);
			return baseModels.send(request, onUsage);
		}),
	};
	const reconcileCatalogModel = () => {
		if (!isTextModel(settings, settings, modelService.modelType)) reconcileDefaultModel(settings, modelService.modelType);
	};
	reconcileCatalogModel();
	modelCatalog.subscribeProtocols(reconcileCatalogModel);
	const communication: CommunicationLayer = {
		models: modelService,
		modelCatalog,
		publicCatalogCache,
		transport,
		credentials,
	};
	const completion = createCompletionService(settings, app.secretStorage, undefined, baseModels);

	// 核心循环接通模型通信和工具执行。
	const context = createContextBuilder(tools.registry, app, () => browserAvailable(app, settings.browserMode));
	const models = createModelCoordinator(communication.models, context);
	const toolCoordinator = createToolCoordinator(app, tools.executor, () => settings.toolConcurrency);
	const runtime: RuntimeLayer = {
		createAgent: bindAgent(createAgentLoop(models, toolCoordinator, mcp)),
		newState: createRunState,
		models,
		tools: toolCoordinator,
	};

	const skills = createSkillRegistry(app, settings, saveSettings, skillReview, mcp.isConnected);
	const interactiveViews = createInteractiveViewHost(cwd, skills);
	const annotations = createAnnotations(app, settings, paths.annotations);
	const mergedConversations = { ...conversations, modelTraces: mergeModelTraces(conversations.modelTraces, standaloneTraces.traces) };
	const orchestration: OrchestrationLayer = {
		sessions: createSessionController(
			app, settings, runtime, conversations, communication.models.thinkingOptions, communication.models, tools.shellJobs, skills, onConversationDeleted, localState, mediaVideos,
			annotations, uiLanguage,
		),
		context,
		skills,
		conversations: mergedConversations,
	};

	return { app, settings, paths: { data: paths.root, logs: paths.logs, cache: paths.conversations }, logs,
		localState, communication, tools, webSearch, completion, interactiveViews, mediaVideos, orchestration, runtime, usageLedger, annotations };
}
