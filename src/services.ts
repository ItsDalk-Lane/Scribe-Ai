import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadPdfJs, type App, type FileSystemAdapter, type PluginManifest } from 'obsidian';
import { observeOutbound } from './communication/outboundLog';
import { nodeRequire } from './communication/nodeRequire';
import { diagnostics } from './communication/diagnostics';
import { EmbeddingService } from './orchestration/semantic/backend';
import { Retrieval, trackConversationChanges } from './orchestration/semantic/service';
import { createConversationLogStore } from './orchestration/storage/conversationLog';
import { SCRIBE_DATA_DIRECTORY, scribeDataPaths } from './orchestration/storage/paths';
import { createKnowledgeHost } from './orchestration/knowledgeHost';
import { createPdfJsLoader } from './orchestration/knowledge';
import { createCredentialStore } from './communication/credentials';
import { createModelService } from './communication/providers';
import { createCatalogFiles } from './orchestration/storage/catalogFiles';
import { createPublicCatalogCache } from './communication/publicCatalogCache';
import { createTransport } from './communication/transport';
import { createNodeFetch } from './communication/nodeFetch';
import { createContextBuilder } from './orchestration/context/contextBuilder';
import type { SkillReviewActions } from './orchestration/context/skills';
import { createSkillRegistry } from './orchestration/context/skills';
import { createSessionController } from './orchestration/sessionController';
import { pluginBuildId } from './buildInfo';
import { isModelAvailable, isTextModel, reconcileDefaultModel } from './orchestration/settings/modelAvailability';
import { createRuntimeModelCatalog } from './orchestration/settings/runtimeModelCatalog';
import { AGENT_PLAN_PROVIDER_ID, selectedMedia } from './orchestration/settings/mediaSettings';
import { createMediaVideoJobs } from './orchestration/mediaVideoJobs';
import { createAnnotations } from './orchestration/annotations/service';
import { createLocalMemoryEmbedder } from './orchestration/semantic/localMemoryEmbedder';
import { builtinIdentity } from './orchestration/semantic/builtin';
import { createMemorySkillPort } from './orchestration/memory/skillPort';
import { createMemoryV2Service, type MemoryV2Service } from './orchestration/memoryV2/service';
import { withBackgroundCommitObserver } from './orchestration/memoryV2/backgroundOps';
import { createMemoryLifetime, type MemoryRuntimeLifecycle } from './orchestration/memoryV2/runtime';
import { memoryLifecycle } from './orchestration/memoryV2/lifecycle';
import { recipientFromDestination } from './orchestration/memoryV2/capture';
import { normalizeRecipientBinding, recipientMatches } from './orchestration/memoryV2/grants';
import { checkWorkspace, hasWorkspaceSignature } from './orchestration/workspace';
import { memoryRoots } from './orchestration/memory/settings';
import { queuedModelDestination } from './orchestration/settings/modelConnection';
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
	onConversationDeleted: (id: string, memoryUpdateFailed?: boolean) => Promise<void>, automationDraft?: import('./types').ToolModule): ScribeServices & { memoryRuntime: MemoryRuntimeLifecycle } {
	const cwd = (app.vault.adapter as FileSystemAdapter).getBasePath();
	const paths = scribeDataPaths(cwd);
	const embeddings = new EmbeddingService(cwd, () => ({ settings, models: modelService }), localState.memoryScope);
	const retrieval = new Retrieval(app, conversations, cwd, localState, embeddings, settings, saveSettings);
	// 实际插件已由「本地知识库」取代旧笔记来源；旧开关不触发后台索引或隐式注入。
	retrieval.retireNotes();
	retrieval.retireChats();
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
	const lifetime = createMemoryLifetime(settings, localState.memoryScope);
	const tools = createToolLayer(conversations.shellJobHistory, mcp, cacheDirectory, webSearch.tools, app, media, settings.shellPreference, automationDraft, () => settings.browserMode,
		() => lifetime.active('v2') ? 'v2' : 'disabled');

	// 第五层：通信层（仅负责模型服务接入）
	const credentials = createCredentialStore(app, settings.communication);
	const transport = createTransport(settings.communication, app.secretStorage);
	const publicCatalogCache = createPublicCatalogCache({ files: createCatalogFiles(cwd) });
	const runtimeCatalog = createRuntimeModelCatalog(settings, () => modelService,
		(provider, model, base) => modelCatalog.details(provider, model, base));
	// 用量账本独立于对话保存；连接测试等服务实例之外创建的模型服务不经过这里，不计入。
	const usageLedger = openUsageLedger(paths.usage);
	const standaloneTraces = openStandaloneTraces(join(paths.usage, 'traces'), () => settings.standaloneTraceRetentionDays);
	const baseModels = createModelService(credentials, transport, {
		baseUrls: () => settings.communication.baseUrls,
		protocols: () => settings.communication.protocols,
		modelOverrides: () => settings.modelOverrides,
		promptCache: () => settings.promptCache,
		buildId: pluginBuildId(manifest),
		isModelRouteUsable: (providerId, model) => isModelAvailable(settings, { providerId, model }, baseModels.modelType),
		routeAuthDigest: (providerId, model) => {
			// 仅用于内存比对凭据与代理是否变化，绝不落盘任何密钥或原文；无法读取密钥存储时抛错让保温侧禁用而不阻断主请求。
			const secretDigest = (id: string | undefined) => {
				if (!id) return '';
				const secret = app.secretStorage.getSecret(id);
				return secret ? createHash('sha256').update(secret).digest('hex') : '';
			};
			const credentialId = settings.communication.credentialIds[providerId];
			const proxyId = settings.communication.proxyCredentialId;
			return createHash('sha256').update(JSON.stringify([
				'warm-auth-v1', providerId, model,
				settings.communication.baseUrls[providerId] ?? '',
				settings.communication.protocols[providerId] ?? '',
				credentialId ?? '', secretDigest(credentialId),
				settings.communication.proxyUrl ?? '', proxyId ?? '', secretDigest(proxyId),
				settings.modelOverrides[providerId]?.[model]?.baseUrl ?? '',
				settings.modelOverrides[providerId]?.[model]?.protocol ?? '',
			])).digest('hex');
		},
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
	const memoryRuntimeMode = lifetime.initial;
	const resolveMemoryReceiver = (choice?: { providerId: string; model: string } | null) => {
		try {
			if (!choice || !isModelAvailable(settings, choice, modelService.modelType)) return undefined;
			const route = queuedModelDestination(choice, modelService.modelConnection);
			return route ? normalizeRecipientBinding(recipientFromDestination(choice, route)) : undefined;
		} catch { return undefined; }
	};
	const destinations = () => ({
		deep: resolveMemoryReceiver(settings.memoryV2?.deep?.model),
		extract: resolveMemoryReceiver(settings.memoryV2?.background?.extractModel),
		consolidate: resolveMemoryReceiver(settings.memoryV2?.background?.consolidateModel),
	});
	let memoryV2: MemoryV2Service | undefined;
	// 技能建议必须经既有人工审核；技能库在记忆服务之后装配，这里延迟解析。
	let memorySkillPort: import('./orchestration/memory/skillPort').MemorySkillPort | undefined;
	if (memoryRuntimeMode === 'v2') {
		const sendExtract = lifetime.sender('extract', modelService);
		const sendConsolidate = lifetime.sender('consolidate', modelService);
		const localEmbedder = createLocalMemoryEmbedder(embeddings);
		// 前台和后台只复用已安装的本地 BGE 工作线程，退出本次管线不会关停聊天检索。
		const embedder: import('./orchestration/memoryV2/quickTypes').MemoryV2QuickEmbedder = {
			identity: () => localEmbedder.identity() || builtinIdentity,
			dimensions: () => 512,
			isolated: true,
			available: async () => {
				if (!lifetime.active('v2')) return false;
				if (embeddings.builtin.installed !== undefined) return embeddings.builtin.installed;
				try { return await embeddings.builtin.inspect() && lifetime.active('v2'); } catch { return false; }
			},
			embed: (texts, query, signal) => lifetime.runScoped('vector', signal, live => localEmbedder.embed(texts, query, live)),
		};
		memoryV2 = createMemoryV2Service({
			lifetime: lifetime.scope, destinations,
			vaultRoot: cwd,
			ownerContext: localState.memoryScope,
			historyPolicy: () => retrieval.historyPolicy(),
			filterHistoryParts: (snapshot, parts) => retrieval.chats.filterHistoryParts(snapshot, parts),
			deviceBinding: localState.memoryScope,
			conversations,
			authorization: () => ({
				originalTextAuthorized: lifetime.available('original') && settings.memoryV2?.originalTextAuthorized === true,
				deepOriginalAuthorized: lifetime.available('deep') && settings.memoryV2?.deep?.originalTextAuthorized === true,
			}),
			authorizeSource: async (ref, snapshot, context) => {
				if (!lifetime.active('v2')) return { allowed: false, reason: 'retired' };
				// 面向模型外发原文必须逐次取当前许可与当前接收方的交集；仅本地读取不授予外发。
				if (context?.purpose === 'source-excerpt') {
					if (!lifetime.available('original') || settings.memoryV2?.originalTextAuthorized !== true || !normalizeRecipientBinding(context.recipient)) {
						return { allowed: false, reason: 'original-text-not-authorized' };
					}
				}
				if (context?.purpose === 'deep-evidence') {
					if (settings.memoryV2?.deep?.originalTextAuthorized !== true) return { allowed: false, reason: 'original-text-not-authorized' };
					const expected = lifetime.available('deep') ? resolveMemoryReceiver(settings.memoryV2?.deep?.model) : undefined;
					const actual = normalizeRecipientBinding(context.recipient);
					if (!expected || !actual || !recipientMatches(expected, actual)) return { allowed: false, reason: 'recipient-mismatch' };
				}
				return retrieval.authorizeMemorySource(ref, snapshot);
			},
			verifyWorkspace: async (workspace) => {
				if (workspace.mode !== 'directory') return true;
				try { await checkWorkspace(workspace, localState.memoryScope); } catch { return false; }
				// 目录工作区必须携带本机签名；缺失签名字段不能靠路径重建绕过信任检查。
				return Boolean(workspace.version) && hasWorkspaceSignature(workspace, localState.signWorkspace);
			},
			deep: {
				resolveReceiver: () => lifetime.available('deep') ? resolveMemoryReceiver(settings.memoryV2?.deep?.model) : undefined,
				send: lifetime.sender('deep', modelService),
				modelPrice: receiver => modelService.modelPrice?.({ providerId: receiver.providerId, model: receiver.model }),
				paused: () => !lifetime.available('deep') || settings.memoryV2?.deep?.paused === true,
				parallel: () => settings.memoryV2?.deep?.parallel === true,
				resolveLimits: () => settings.memoryV2?.deep,
			},
			background: {
				resolveExtractReceiver: () => lifetime.available('extract') ? resolveMemoryReceiver(settings.memoryV2?.background?.extractModel) : undefined,
				resolveConsolidateReceiver: () => lifetime.available('consolidate') ? resolveMemoryReceiver(settings.memoryV2?.background?.consolidateModel) : undefined,
				send: (request, onUsage) => {
					const dispatch = request.usageKind === 'memory-extract' || request.usageKind === 'memory-reconcile'
						? sendExtract : sendConsolidate;
					return dispatch(request, onUsage);
				},
				modelPrice: receiver => modelService.modelPrice?.({ providerId: receiver.providerId, model: receiver.model }),
				paused: () => !lifetime.active('v2') || settings.memoryV2?.background?.paused === true,
				skillsEnabled: () => lifetime.available('consolidate') && settings.memoryV2?.background?.skillsEnabled === true,
				resolveSkillPort: () => memorySkillPort,
				// 限额每次派发前重读当前配置，服务装配后修改立即生效。
				resolveLimits: () => ({
					...(settings.memoryV2?.background?.dailyLimit !== undefined ? { dailyLimit: settings.memoryV2.background.dailyLimit } : {}),
					...(settings.memoryV2?.background?.monthlyLimit !== undefined ? { monthlyLimit: settings.memoryV2.background.monthlyLimit } : {}),
					...(settings.memoryV2?.background?.maxInputBytes !== undefined ? { maxInputBytes: settings.memoryV2.background.maxInputBytes } : {}),
					...(settings.memoryV2?.background?.maxOutputTokens !== undefined ? { maxOutputTokens: settings.memoryV2.background.maxOutputTokens } : {}),
					...(settings.memoryV2?.background?.timeoutMs !== undefined ? { timeoutMs: settings.memoryV2.background.timeoutMs } : {}),
				}),
				embedder,
				limits: {
					...(settings.memoryV2?.background?.dailyLimit !== undefined ? { dailyLimit: settings.memoryV2.background.dailyLimit } : {}),
					...(settings.memoryV2?.background?.monthlyLimit !== undefined ? { monthlyLimit: settings.memoryV2.background.monthlyLimit } : {}),
					...(settings.memoryV2?.background?.maxInputBytes !== undefined ? { maxInputBytes: settings.memoryV2.background.maxInputBytes } : {}),
					...(settings.memoryV2?.background?.maxOutputTokens !== undefined ? { maxOutputTokens: settings.memoryV2.background.maxOutputTokens } : {}),
					...(settings.memoryV2?.background?.timeoutMs !== undefined ? { timeoutMs: settings.memoryV2.background.timeoutMs } : {}),
				},
			},
			quick: { embedder },
		});
		const activeV2 = memoryV2;
		conversations = withBackgroundCommitObserver(conversations, {
			notifyCommitted: (id, entries) => { if (lifetime.active('v2')) activeV2.backgroundNotifyCommitted(id, entries); },
			notifyConversationDeleted: id => { if (lifetime.active('v2')) activeV2.backgroundNotifyConversationDeleted(id); },
			flush: () => lifetime.active('v2') ? activeV2.backgroundFlush() : Promise.resolve(),
			persistIntent: (id, entries) => lifetime.active('v2') ? activeV2.backgroundPersistIntent(id, entries) : Promise.resolve(),
		});
		void activeV2.backgroundRecover().catch(() => undefined);
		retrieval.onSourceAccessChanged = async () => {
			if (!lifetime.active('v2')) return;
			try { await activeV2.handleSourcePreferencesChanged(); }
			catch (error) { console.error('Scribe Ai 记忆 V2 来源排除同步失败。', error); }
		};
	}
	const knowledge = createKnowledgeHost({
		vaultRoot: cwd,
		vault: app.vault,
		settings,
		models: modelService,
		embeddings,
		configDir: app.vault.configDir,
		deviceId: localState.memoryScope,
		pluginDataDir: SCRIBE_DATA_DIRECTORY,
		memoryRoots: () => memoryRoots(settings.memory),
		readLegacyPreferences: () => localState.retrievalPreferences?.(),
		loadPdfJs: createPdfJsLoader(() => loadPdfJs()),
	});
	const reconcileCatalogModel = () => {
		if (!isTextModel(settings, settings, modelService.modelType)) reconcileDefaultModel(settings, modelService.modelType);
	};
	reconcileCatalogModel();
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
	if (memoryV2) {
		memorySkillPort = createMemorySkillPort({
			library: skills.library,
			review: skillReview,
			sharedDirectories: () => skills.options().sharedDirectories ?? [],
			vaultRoot: cwd,
			configDir: app.vault.configDir,
			onChanged: () => skills.notify(),
		});
	}
	const memoryRuntime = memoryLifecycle({
		settings, memoryV2,
		lifetime, destinations, persistRevocations:saveSettings, vaultRoot: cwd, ownerContext: localState.memoryScope,
		cancelWarming: () => communication.models.cancelCacheWarming?.('permission-invalid'),
		detach: unload => {
			if (unload) unsubscribeProtocols();
			if (memoryV2) retrieval.onSourceAccessChanged = undefined;
		},
	});
	if (memoryV2) void memoryRuntime.connectionsChanged().catch(() => console.error('记忆接收方授权复核失败，未匹配的接收方保持禁用。'));
	const unsubscribeProtocols = modelCatalog.subscribeProtocols(() => {
		reconcileCatalogModel();
		retrieval.modelsChanged();
		knowledge.modelsChanged();
		void memoryRuntime.connectionsChanged().catch(() => console.error('Scribe Ai 记忆接收方变更后撤权失败，已暂停受影响的发送。'));
	});
	const interactiveViews = createInteractiveViewHost(cwd, skills);
	const annotations = createAnnotations(app, settings, paths.annotations);
	// 会话控制器在其生命周期内安装和移除入队授权处理。对外入口必须读取当前方法，不能提前复制旧函数。
	const mergedConversations: ConversationStore = {
		...conversations,
		enqueue: (id, message) => conversations.enqueue(id, message),
		modelTraces: mergeModelTraces(conversations.modelTraces, standaloneTraces.traces),
	};
	const orchestration: OrchestrationLayer = {
		sessions: createSessionController(
			app, settings, runtime, conversations, communication.models.thinkingOptions, communication.models, tools.shellJobs, skills, onConversationDeleted, localState, mediaVideos,
			annotations, uiLanguage, undefined, knowledge, mcp, memoryV2, memoryRuntime,
		),
		context,
		skills,
		conversations: mergedConversations,
	};

	return { app, settings, memoryRuntime, embeddings, knowledge, localSearch: retrieval.notes, memory: retrieval.chats, retrieval, memoryV2, paths: { data: paths.root, logs: paths.logs, cache: paths.conversations }, logs,
		localState, communication, tools, webSearch, completion, interactiveViews, mediaVideos, orchestration, runtime, usageLedger, standaloneTraces, annotations };
}
