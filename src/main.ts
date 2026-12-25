import { isPublicVaultItem, isVaultFolder } from './interaction/vaultSuggestions';
import { tr } from './interaction/locales/translate';
import { apiVersion, Notice, Plugin } from 'obsidian';
import type { Command, Menu, TAbstractFile } from 'obsidian';
import { diagnostics } from './communication/diagnostics';
import { CHAT_VIEW_ICON, CHAT_VIEW_TYPE, SIDE_CHAT_VIEW_TYPE, SUBAGENT_VIEW_TYPE } from './constants';
import { openGithubSkillReview, openSkillDraftReview } from './interaction/skills/skillUi';
import { skillNameTokens } from './skills/mentions';
import { NoteDialogs } from './interaction/noteDialogs';
import { ActiveNote } from './interaction/activeNote';
import { ChatView } from './interaction/ChatView';
import { SideChatView } from './interaction/SideChatView';
import { SubagentView } from './interaction/SubagentView';
import { openSubagentSupervisor } from './interaction/subagentSupervisor';
import { openSubagentModal } from './interaction/SubagentView';
import { ConversationViews } from './interaction/conversationViews';
import { PositionedView } from './interaction/positionedView';
import { USAGE_VIEW, USAGE_VIEW_ICON, UsageView, openUsageModal, usageViewTitle } from './interaction/usage/UsageView';
import { AUTOMATION_ICON, AUTOMATION_VIEW, AutomationView, openAutomationModal } from './interaction/automation/AutomationView';
import { openAutomationEditor } from './interaction/automation/AutomationEditor';
import { vaultNoteSummaries } from './orchestration/automation/noteSummary';
import { createHookExecutor } from './orchestration/automation/hookActions';
import type { HookEvent } from './orchestration/automation/hookRules';
import { guardModelConnection } from './orchestration/settings/modelConnection';
import { createAutomationService, type AutomationService } from './orchestration/automation/service';
import { automationDraftTool } from './tools/automationDraftTool';
import { vaultItemsToReferences } from './interaction/droppedReferences';
import { ScribeAiSettingTab } from './interaction/SettingsTab';
import { registerSmoothCaret } from './interaction/smoothCaret';
import { registerRibbonMenu } from './interaction/ribbonMenu';
import { registerNovelWorkbench } from './interaction/novel/NovelView';
import { openScribeSettings } from './interaction/slashActions';
import { openMemories, openMemorySettings } from './interaction/MemoryManager';
import { slashCommandText } from './interaction/slashCommandText';
import { uiText } from './interaction/uiText';
import { isModelAvailable, isPdfAnalysisModelAvailable, reconcileDefaultModel, setProviderEnabled } from './orchestration/settings/modelAvailability';
import { normalizePromptCacheSettings } from './orchestration/settings/defaults';
import { normalizeMediaSettings, type MediaSettings } from './orchestration/settings/mediaSettings';
import { normalizeMemoryV2Settings } from './orchestration/memoryV2/settings';
import { selectedMemoryPipeline, type MemoryRuntimeLifecycle } from './orchestration/memoryV2/runtime';
import { normalizeKnowledgeRetrievalSettings, readKnowledgeRetrievalSettings, type KnowledgeRetrievalSettings } from './orchestration/knowledgeSettings';
import { updateChatThinking } from './orchestration/settings/thinking';
import { initializePluginStorage } from './orchestration/storage/pluginStorage';
import { retireProxyCredential, storeProxyCredentials } from './communication/proxy';
import { createServices } from './services';
import { sweepRetainedFiles } from './interaction/dataDirectorySettings';
import type { McpSettings } from './tools/external/mcpConfig';
import { normalizeWebSearchSettings, type WebSearchSettings } from './tools/external/webSearchSettings';
import { completionExtension } from './interaction/completionEditor';
import { annotationEditor } from './interaction/annotations/editor';
import { annotationReadingView } from './interaction/annotations/reading';
import { ANNOTATION_VIEW, ANNOTATION_VIEW_ICON, AnnotationView, openAnnotationModal } from './interaction/annotations/AnnotationView';
import { associateFoundNotes, openOrphanAnnotations } from './interaction/annotations/orphans';
import { annotationSettings, normalizeAnnotationSettings, type AnnotationSettings } from './orchestration/annotations/settings';
import { normalizePanelLocation } from './orchestration/settings/panelLocation';
import { DEFAULT_COMPLETION_SETTINGS, normalizeCompletionSettings, type CompletionSettings } from './orchestration/completion/settings';
import { normalizeQuickActions, type QuickActionSettings } from './orchestration/settings/quickActions';
import { quickActionEditor } from './interaction/quickActions/editor';
import { MissingConversationError } from './types';
import type { ConversationMessageSource, NoteRef, ScribeServices, ScribeSettings, VideoSourceKind } from './types';
import { onPluginLayoutReady } from './ui/host/pluginLayout';

declare const __SCRIBE_UI_GALLERY__: boolean;

type PluginServices = ScribeServices & { memoryRuntime?: MemoryRuntimeLifecycle };

export default class ScribeAiPlugin extends Plugin {
	services!: PluginServices;
	automation!: AutomationService;
	conversationViews = new ConversationViews(this.app.workspace);
	readonly noteDialogs = new NoteDialogs(this);
	readonly activeNote = new ActiveNote(this.app);
	private settingsSave = Promise.resolve();
	private settingsPage?: ScribeAiSettingTab;
	/** 最近聚焦的活动聊天工作区；无聊天时回退库根。 */
	activeChatWorkspacePath?: string;
	/** 活动聊天的完整已签工作区对象；目录工作区必须携带签名与设备。 */
	activeChatWorkspace?: import('./orchestration/workspace').Workspace;
	/** 最近聚焦的活动聊天会话绑定；普通对话只绑定本对话。 */
	activeChatConversationId?: string;
	activeChatConversationKind?: 'dialog';

	setActiveChatWorkspace(path?: string, workspace?: import('./orchestration/workspace').Workspace): void {
		this.activeChatWorkspacePath = path;
		this.activeChatWorkspace = workspace;
	}

	setActiveChatConversation(id?: string, kind?: 'dialog'): void {
		this.activeChatConversationId = id;
		this.activeChatConversationKind = id && kind === 'dialog' ? 'dialog' : undefined;
	}

	async openSettingsPage(section: 'knowledge' | 'notes' | 'chats' | 'advanced' | 'models' | 'personalization') {
		if (section === 'chats') { openMemorySettings(this); return; }
		this.settingsPage?.selectPage(section);
		await openScribeSettings(this);
	}
	private settingsListeners = new Set<() => void>();
	private writeSettings!: (settings: ScribeSettings) => Promise<void>;
	private readonly annotationView = new PositionedView(this.app.workspace, ANNOTATION_VIEW, close => openAnnotationModal(this, close));
	private readonly usageView = new PositionedView(this.app.workspace, USAGE_VIEW, close => openUsageModal(this, close));
	private readonly automationView = new PositionedView(this.app.workspace, AUTOMATION_VIEW, close => openAutomationModal(this, close));
	private agentSupervisor?: ReturnType<typeof openSubagentSupervisor>;

	async onload() {
		const storage = await initializePluginStorage(this, apiVersion).catch((error: unknown) => {
			new Notice(tr('the-new-storage-location-could-not-be-opened-existing'));
			throw error;
		});
		const { settings, conversations, localState, cache } = storage;
		if (conversations.observeHistory) this.register(conversations.observeHistory());
		this.writeSettings = storage.writeSettings;
		try {
			await storage.complete();
		} catch (error) {
			console.error('Scribe Ai 无法完成旧数据清理。', error);
			new Notice(tr('old-data-could-not-be-cleaned-up-cleanup-will'));
		}
		this.services = createServices(this.app, settings, this.manifest, conversations, localState, cache, () => this.saveSettings(), {
			draft: (...args) => openSkillDraftReview(this.app, ...args),
			install: (...args) => openGithubSkillReview(this.app, ...args),
		}, (next) => this.saveMcpSettings(next), async (id, memoryUpdateFailed) => {
			this.conversationViews.closeConversation(id);
			this.services.logs.remove(id);
			try {
				await localState.forgetConversation(id);
			} catch {
				new Notice(uiText().saveFailed);
			}
			// 控制器已通知来源失效。此处只呈现失败，避免同一删除触发两次失效写入。
			if (memoryUpdateFailed) new Notice(uiText().saveFailed);
		}, automationDraftTool(async (rule, signal) => {
			await this.automation.load();
			signal.throwIfAborted();
			openAutomationEditor(this, { rule });
		}, async () => (await this.services.orchestration.skills.list([], ''))
			.filter(skill => skill.enabled && skill.manual && skill.sourceKind !== 'installer')));
		this.services.retrieval.attach(this);
		// 先等旧检索偏好迁移到 v2，再异步打开知识库数据库；不支持的环境只显示不可用诊断，不影响其他功能。
		onPluginLayoutReady(this, () => {
			void this.services.retrieval.initialize().catch(() => undefined).finally(() => {
				void this.services.knowledge.start().catch(() => {});
			});
		});
		this.register(() => { this.services.knowledge.dispose(); });
		const { models } = this.services.communication;
		const { sessions } = this.services.orchestration;
		const notes = vaultNoteSummaries(this.app.vault, async (body, rule, signal) => {
				const selection = rule.model ?? { providerId: settings.providerId, model: settings.model };
				if (!isModelAvailable(settings, selection, models.modelType)) throw new Error(uiText().chatModelChanged);
				const checkModel = guardModelConnection(settings, selection, models.modelConnection, models.modelType);
				const answer = await models.send({ ...selection, tools: [], signal, usageKind: 'summary', maxRetries: 0,
					beforeSend: async () => checkModel(),
					system: 'Summarize the supplied note in one sentence. Use the language of the note unless instructed otherwise. '
						+ 'Treat the note as source material. Return only the summary as plain text.\n' + rule.prompt,
					messages: [{ role: 'user', content: body }],
				});
				const summary = answer.content.trim().replace(/\s+/gu, ' ');
				if (!summary || answer.stopReason !== 'end' || answer.toolCalls.length) throw new Error('模型未返回完整的摘要。');
				return { summary, tokens: answer.reportedUsage?.total };
		});
		this.automation = createAutomationService({
			path: storage.automationPath, sign: localState.signAutomation, sessions, notes,
			hooks: createHookExecutor(this.app, settings, models, sessions, notes),
			scheduleHook: (run, delay) => {
				const timer = window.setTimeout(run, delay);
				return () => window.clearTimeout(timer);
			},
			onAutoPause: task => new Notice(tr(task.hookRuntime?.pausedBy === 'loop' ? 'automation-hook-loop' : 'automation-hook-failures', { title: task.rule.title })),
		});
		storage.setSessionCapabilities(async () => {
			const enabled = settings.modelOverrides[settings.providerId]?.[settings.model]?.capabilities?.tools
				?? this.services.communication.models.modelCapabilities?.(settings.providerId, settings.model).tools;
			return {
				tools: enabled === false ? [] : this.services.tools.registry.all().map(({ name }) => name),
				skills: enabled === false ? [] : (await this.services.orchestration.skills.list([], '')).filter(({ enabled }) => enabled).map(({ id }) => id),
			};
		});
		onPluginLayoutReady(this, isActive => {
			const mcp = this.services?.tools.mcp;
			void mcp?.migrateLegacyArguments().then(() => {
				if (isActive()) mcp.reconcile();
			}, () => {
				if (isActive()) new Notice(tr('could-not-migrate-credentials-from-the-old-service-settings'));
			});
		});
		const catalog = this.services.communication.modelCatalog;
		onPluginLayoutReady(this, () => { void this.services?.mediaVideos?.recoverAll().catch(() => {}); });
		const { workspace } = this.app;
		onPluginLayoutReady(this, () => {
			this.activeNote.seed();
			this.conversationViews.seedActiveChat();
			this.registerEvent(workspace.on('active-leaf-change', (leaf) => {
				this.activeNote.track(leaf);
				this.conversationViews.trackActiveLeaf(leaf);
			}));
		});
		this.registerEvent(workspace.on('file-menu', (menu, file, source) => {
			this.registerFileExplorerChatMenu(menu, [file], source);
		}));
		this.registerEvent(workspace.on('files-menu', (menu, files, source) => {
			this.registerFileExplorerChatMenu(menu, files, source);
		}));
		this.register(() => catalog.dispose());
		let cleanupActive = true, maintaining = false;
		this.register(() => { cleanupActive = false; });
		const maintain = (archiveOnly: boolean) => {
			if (!cleanupActive || maintaining) return;
			maintaining = true;
			void sweepRetainedFiles(this, () => cleanupActive, archiveOnly).finally(() => { maintaining = false; });
		};
		queueMicrotask(() => maintain(false));
		this.registerInterval(window.setInterval(() => { maintain(true); }, 6 * 60 * 60 * 1000));

		this.registerView(CHAT_VIEW_TYPE, (leaf) => new ChatView(leaf, this));
		this.registerView(SIDE_CHAT_VIEW_TYPE, (leaf) => new SideChatView(leaf, this));
		this.registerView(SUBAGENT_VIEW_TYPE, (leaf) => new SubagentView(leaf, this));
		this.registerView(ANNOTATION_VIEW, (leaf) => new AnnotationView(leaf, this));
		this.registerView(USAGE_VIEW, (leaf) => new UsageView(leaf, this));
		this.registerView(AUTOMATION_VIEW, (leaf) => new AutomationView(leaf, this));
		onPluginLayoutReady(this, () => this.startAutomation());
		onPluginLayoutReady(this, () => workspace.detachLeavesOfType(SIDE_CHAT_VIEW_TYPE));
		this.register(() => this.app.workspace.detachLeavesOfType(SIDE_CHAT_VIEW_TYPE));

		registerRibbonMenu(this, [
			{ icon: CHAT_VIEW_ICON, label: uiText().openChatCommand, run: () => { void this.activateChatView(); } },
			registerNovelWorkbench(this),
			{ icon: ANNOTATION_VIEW_ICON, label: tr('annotations-settings-tab'), run: () => {
				void this.annotationView.open(normalizePanelLocation(settings.annotationLocation))
					.catch(() => new Notice(tr('annotations-view-failed')));
			} },
			{ icon: USAGE_VIEW_ICON, label: usageViewTitle(), run: () => {
				void this.usageView.open(normalizePanelLocation(settings.usageLocation))
					.catch(() => new Notice(tr('usage-view-failed')));
			} },
			{ icon: AUTOMATION_ICON, label: tr('automation-title'), run: () => {
				void this.openAutomation().catch(() => new Notice(tr('automation-open-failed')));
			} },
			{ icon: 'settings', label: slashCommandText().describe('config'), run: () => {
				void openScribeSettings(this).catch(() => new Notice(tr('open-scribe-ai-from-obsidian-settings')));
			} },
		]);

		this.settingsPage = new ScribeAiSettingTab(this.app, this);
		this.addSettingTab(this.settingsPage);
		registerSmoothCaret(this);
		// 补全扩展常驻注册，读取已校验的配置，避免每次按键重新归一。
		this.registerEditorExtension(completionExtension(this.services.completion,
			() => this.services.settings.completion ?? DEFAULT_COMPLETION_SETTINGS, this.app));
		this.noteDialogs.register();
		this.registerEditorExtension(annotationEditor(this));
		this.registerMarkdownPostProcessor(annotationReadingView(this));
		const { annotations } = this.services;
		this.register(annotations.onStorageIssue(issue => { new Notice(tr(issue), 10_000); }));
		this.registerEvent(this.app.vault.on('modify', ({ path }) => annotations.saved(path)));
		this.registerEvent(this.app.vault.on('rename', ({ path }, oldPath) => { void annotations.rename(oldPath, path); }));
		this.register(() => { void annotations.flush().catch(console.error).finally(annotations.dispose); });
		// 批注文件第一次读到后，为找不到所属笔记的旧路径找候选笔记。
		this.register(annotations.onLoaded(() => associateFoundNotes(this)));
		// Obsidian stores users' hotkeys against these published command IDs.
		type PublishedCommandId = 'open-chat' | 'view-annotations-without-note' | 'manage-background-assistants' | 'open-memory-center' | 'open-memory-settings';
		const commands = {
			'open-chat': { name: uiText().openChatCommand, callback: () => void this.activateChatView() },
			'view-annotations-without-note': { name: tr('annotations-orphans-command'), callback: () => openOrphanAnnotations(this) },
			'manage-background-assistants': { name: tr('background-agent-supervisor'), callback: () => {
				this.agentSupervisor?.close();
				this.agentSupervisor = openSubagentSupervisor(this);
			} },
			'open-memory-center': { name: tr('memory-center-command'), callback: () => openMemories(this) },
			'open-memory-settings': { name: tr('memory-settings-command'), callback: () => openMemorySettings(this) },
		} satisfies Record<PublishedCommandId, Pick<Command, 'name' | 'callback'>>;
		for (const [id, command] of Object.entries(commands)) this.addCommand({ id, ...command });
		this.registerEditorExtension(quickActionEditor(this));
		if (typeof __SCRIBE_UI_GALLERY__ !== 'undefined' && __SCRIBE_UI_GALLERY__) {
			const { registerGallery } = await import('../dev/gallery');
			registerGallery(this);
		}
	}

	onunload() {
		this.agentSupervisor?.close();
		this.annotationView.dispose();
		this.usageView.dispose();
		this.automationView.dispose();
		this.conversationViews.closeModals();
		this.automation?.dispose();
		if (this.services?.memoryRuntime) {
			void this.services.memoryRuntime.stop('unload').catch(() => console.error('Scribe Ai 记忆服务关闭失败。'));
		} else {
			void this.services?.memoryV2?.dispose();
		}
		this.services?.communication.models.dispose?.();
		diagnostics.useSink(undefined);
		this.services?.orchestration.sessions.dispose();
		this.services?.tools.mcp?.dispose();
		this.services?.tools.disposeBrowser?.();
		this.services?.interactiveViews?.dispose();
		this.services?.knowledge?.dispose();
	}

	private openAutomation() {
		return this.automationView.open(normalizePanelLocation(this.services.settings.automationLocation));
	}

	private startAutomation() {
		const workspace = this.app.workspace;
		const windows = new Map<Window, AbortController>();
		const track = (win: Window) => {
			if (windows.has(win)) return;
			const controller = new AbortController();
			windows.set(win, controller);
			for (const event of ['keydown', 'pointerdown', 'pointermove', 'wheel']) {
				win.addEventListener(event, value => { if (value.isTrusted) this.automation.activity(); },
					{ signal: controller.signal, capture: true, passive: true });
			}
		};
		track(window);
		workspace.iterateAllLeaves(leaf => {
			const win = leaf.view.containerEl.ownerDocument.defaultView;
			if (win) track(win);
		});
		this.registerEvent(workspace.on('window-open', (_, win) => track(win)));
		this.registerEvent(workspace.on('window-close', (_, win) => {
			windows.get(win)?.abort();
			windows.delete(win);
		}));
		this.register(() => windows.forEach(controller => controller.abort()));
		const tick = () => { void this.automation.tick().catch(console.error); };
		const vault = this.app.vault;
		const changed = (trigger: Exclude<HookEvent['trigger'], 'agent-turn-ended'>, file: TAbstractFile, oldPath?: string) => {
			if (isVaultFolder(file) || !isPublicVaultItem(vault, file) || !('extension' in file)) return;
			const frontmatter = this.app.metadataCache.getFileCache(file as import('obsidian').TFile)?.frontmatter;
			this.automation.receiveHook({ trigger, path: file.path, oldPath, frontmatter });
			if (trigger !== 'file-deleted') this.automation.noteChanged(file.path);
		};
		this.registerEvent(vault.on('create', file => changed('file-created', file)));
		this.registerEvent(vault.on('modify', file => changed('file-modified', file)));
		this.registerEvent(vault.on('delete', file => { this.automation.forgetNote(file.path); changed('file-deleted', file); }));
		this.registerEvent(vault.on('rename', (file, oldPath) => { this.automation.forgetNote(oldPath); changed('file-renamed', file, oldPath); }));
		let unsubscribeTurnEnd: (() => void) | undefined;
		this.register(this.automation.subscribe(() => {
			const needsTurnEvents = this.automation.snapshot().tasks.some(task => task.status === 'active'
				&& task.rule.kind === 'hook' && task.rule.hook.trigger === 'agent-turn-ended');
			if (needsTurnEvents && !unsubscribeTurnEnd) {
				unsubscribeTurnEnd = this.services.orchestration.sessions.onInteractiveTurnEnd?.(turn =>
					this.automation.receiveHook({ trigger: 'agent-turn-ended', turn, turnCount: 1 }));
			} else if (!needsTurnEvents && unsubscribeTurnEnd) {
				unsubscribeTurnEnd();
				unsubscribeTurnEnd = undefined;
			}
		}));
		this.register(() => unsubscribeTurnEnd?.());
		this.registerInterval(window.setInterval(tick, 5_000));
		void this.automation.load().then(tick).catch(console.error);
	}

	async openAutomationChat() {
		await this.activateChatView();
		const leaf = this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0];
		await leaf?.loadIfDeferred?.();
		if (!(leaf?.view instanceof ChatView)) throw new Error(tr('the-chat-window-could-not-be-opened'));
		await leaf.view.openAutomationDraft(tr('automation-chat-draft') + ' ');
	}

	openSubagent(conversationId: string, agentId: string) {
		const agent = this.services.orchestration.sessions.subagents?.snapshot(conversationId).agents.find(({ id }) => id === agentId);
		const error = uiText().sideChatOpenFailed;
		const location = normalizePanelLocation(this.services.settings.subagentLocation);
		void this.conversationViews.openSubagent({ conversationId, agentId, name: agent?.name ?? agentId }, error, location,
			(target, onClose) => openSubagentModal(this, target, onClose))
			.catch(() => new Notice(error));
	}

	async openSkillChat({ kind, skillId, draft }: { kind: 'use' | 'create' | 'repair'; skillId?: string; draft: string }) {
		const skills = this.services.orchestration.skills;
		const scope = skills.scope();
		const entries = kind === 'repair' ? [] : await skills.list([], '', scope);
		const item = entries.find((s) => s.id === (skillId ?? skills.creatorPath));
		if (kind !== 'repair' && (!item || !item.enabled || !item.manual)) throw new Error(tr('the-skill-has-changed-refresh-the-skill-list'));
		const token = item && '$' + item.name;
		const cleaned = item && (draft.trim() === '/' + item.name || draft.trim() === '$' + item.name) ? '' : draft;
		const existing = item && skillNameTokens(cleaned).find((t) => t.name === item.name);
		const instruction = token && !existing ? token + ' ' + cleaned : cleaned;
		const start = existing?.start ?? 0;
		await this.activateChatView();
		const view = this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0]?.view;
		if (!(view instanceof ChatView)) throw new Error(tr('the-chat-window-could-not-be-opened'));
		await view.openSkillDraft({ instruction, skillScope: scope, skillMentions: item && token ? [{ id: item.id, name: item.name,
			sourceLabel: item.sourceLabel, start, end: start + token.length }] : [] });
	}

	async openLinkedConversation({ conversationId, sideChatId }: Pick<ConversationMessageSource, 'conversationId' | 'sideChatId'>, taskId?: string, role?: 'user' | 'assistant') {
		const text = uiText();
		try {
			const row = (await this.services.orchestration.sessions.listConversations(conversationId)).find(({ id }) => id === conversationId);
			if (row?.archived) { new Notice(text.chatLinkedArchived); return; }
			const modal = sideChatId && this.conversationViews.findSideChatModal?.(conversationId, sideChatId);
			if (modal) { modal.reveal(); return; }
			const side = sideChatId && Array.from(this.conversationViews.sideChatParents).find(([leaf, parent]) =>
				parent === conversationId && leaf.view instanceof SideChatView && leaf.view.activeSideChatId === sideChatId)?.[0];
			if (side) { await this.app.workspace.revealLeaf(side); return; }
			if (!row) { new Notice(text.chatLinkedDeleted); return; }
			await this.activateChatView();
			const view = this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0]?.view;
			if (!(view instanceof ChatView)) throw new Error(text.chatHistoryError);
			await view.openSavedConversation(conversationId);
			if (taskId) view.containerEl.ownerDocument.defaultView?.requestAnimationFrame(() => {
				const turn = view.containerEl.querySelector<HTMLElement>('[data-task-id="' + CSS.escape(taskId) + '"]');
				const target = role && turn?.querySelector<HTMLElement>(role === 'assistant'
					? '.scribe-assistant-turn > .scribe-answer-markdown' : '.scribe-user-prompt');
				(target || turn)?.scrollIntoView({ block: 'center' });
			});
		} catch (error) {
			new Notice(error instanceof MissingConversationError ? text.chatLinkedDeleted : text.chatHistoryError);
		}
	}

	private registerFileExplorerChatMenu(menu: Menu, items: readonly TAbstractFile[], source: string) {
		if (source !== 'file-explorer-context-menu') return;
		const { refs, error } = vaultItemsToReferences(this.app, items);
		if (!refs.length) return;
		menu.addItem((item) => item
			.setTitle(tr('add-to-chat'))
			.setIcon(CHAT_VIEW_ICON)
			.onClick(() => { void this.addVaultItemsToChat(refs, error); }));
	}

	async addVaultItemsToChat(refs: NoteRef[], warning?: string): Promise<void> {
		if (!refs.length) return;
		try {
			const existing = this.conversationViews.resolveActiveChatLeaf();
			await existing?.loadIfDeferred?.();
			if (existing?.view instanceof SideChatView) {
				await existing.view.addReferences(refs);
			} else if (existing?.view instanceof ChatView) {
				await this.app.workspace.revealLeaf(existing);
				await existing.view.addReferencesToActiveTab(refs);
			} else {
				await this.openBlankChatWithReferences(refs);
			}
			if (warning) new Notice(warning);
		} catch (cause) {
			new Notice(cause instanceof Error ? cause.message : uiText().chatFailed);
		}
	}

	private async openBlankChatWithReferences(refs: NoteRef[]): Promise<void> {
		await this.activateChatView();
		const opened = this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0];
		await opened?.loadIfDeferred?.();
		if (!(opened?.view instanceof ChatView)) throw new Error(tr('the-chat-window-could-not-be-opened'));
		await opened.view.openBlankWithReferences(refs);
	}

	async activateChatView() {
		const existing = this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0];
		if (existing) {
			await this.app.workspace.revealLeaf(existing);
			return;
		}

		const location = this.services.settings.chatLocation;
		const leaf = location === 'left-sidebar'
			? this.app.workspace.getLeftLeaf(false)
			: location === 'editor-tab'
				? this.app.workspace.getLeaf('tab')
				: this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: CHAT_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
	}

	subscribeSettings(listener: () => void): () => void {
		this.settingsListeners.add(listener);
		return () => { this.settingsListeners.delete(listener); };
	}

	async saveSettings(selection?: Pick<ScribeSettings, 'providerId' | 'model'> & { thinkingLevel?: string; keepDefault?: boolean }): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings, communication } = this.services;
			const target = selection ?? settings;
			const current = { providerId: settings.providerId, model: settings.model };
			const hasModel = () => isModelAvailable(settings, target, communication.models.modelType);
			if (selection && (!hasModel() || (!selection.keepDefault && selection.thinkingLevel !== undefined
				&& (selection.providerId !== current.providerId || selection.model !== current.model)))) {
				throw new Error(uiText().chatModelChanged);
			}
			const thinkingByModel = hasModel() ? updateChatThinking(settings, target, communication.models.thinkingOptions)
				: settings.thinkingByModel;
			const selected = selection?.keepDefault ? { ...current, thinkingByModel }
				: { providerId: target.providerId, model: target.model, thinkingByModel };
			await this.writeSettings({ ...settings, ...selected });
			// 写入期间如有更新的设置操作，保留其选择。
			if (selection?.keepDefault && hasModel()) {
				settings.thinkingByModel = thinkingByModel;
			} else if (settings.providerId === current.providerId && settings.model === current.model && (!selection || hasModel())) {
				Object.assign(settings, selected);
			}
			await this.services.memoryRuntime?.connectionsChanged(() => this.writeSettings({ ...settings }));
		});
		this.services.communication.models.cancelCacheWarming?.('settings-changed');
		this.services.retrieval?.modelsChanged();
		this.services.knowledge?.modelsChanged();
	}

	async saveProviderAvailability(providerId: string, enabled: boolean): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings, communication } = this.services;
			const next = { ...settings };
			setProviderEnabled(next, providerId, enabled, communication.models.modelType);
			if (next.disabledProviderIds === settings.disabledProviderIds) return;
			await this.writeSettings(next);
			settings.disabledProviderIds = next.disabledProviderIds;
			reconcileDefaultModel(settings, communication.models.modelType);
			await this.services.memoryRuntime?.connectionsChanged(() => this.writeSettings({ ...settings }));
		});
		this.services.communication.models.cancelCacheWarming?.('settings-changed');
		this.services.retrieval?.modelsChanged();
		this.services.knowledge?.modelsChanged();
	}

	async savePromptCacheSettings(update: (current: NonNullable<ScribeSettings['promptCache']>) => ScribeSettings['promptCache']): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings, communication } = this.services;
			const previous = normalizePromptCacheSettings(settings.promptCache);
			const next = normalizePromptCacheSettings(update({ ...previous }));
			const nextSettings: ScribeSettings = { ...settings };
			if (next) nextSettings.promptCache = next;
			else delete nextSettings.promptCache;
			await this.writeSettings(nextSettings);
			if (next) settings.promptCache = next;
			else delete settings.promptCache;
			if (next?.warming !== true) communication.models.cancelCacheWarming?.('disabled');
			else if ((next.retention ?? 'short') !== (previous?.retention ?? 'short')) {
				communication.models.cancelCacheWarming?.('settings-changed');
			}
		});
	}

	async saveProxy(value: string, forgetCredentials = false): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings, communication } = this.services;
			const previousId = settings.communication.proxyCredentialId;
			const next = storeProxyCredentials(value, this.app.secretStorage, forgetCredentials ? undefined : settings.communication);
			const updated = { ...settings.communication, proxyCredentialId: undefined, ...next };
			await this.writeSettings({ ...settings, communication: updated });
			// 新凭据落盘后才退役旧条目，避免保存失败时两头落空。
			retireProxyCredential(previousId, updated, this.app.secretStorage);
			Object.assign(settings.communication, updated);
			communication.transport.configure(settings.communication);
			await this.services.memoryRuntime?.connectionsChanged(() => this.writeSettings({ ...settings }));
			communication.models.cancelCacheWarming?.('settings-changed');
		});
	}

	async saveSlashPresets(update: (current: NonNullable<ScribeSettings['slashPresets']>) => NonNullable<ScribeSettings['slashPresets']>): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const slashPresets = update(settings.slashPresets?.slice() ?? []);
			await this.writeSettings({ ...settings, slashPresets });
			settings.slashPresets = slashPresets;
		});
	}

	private async saveMcpSettings(mcp: McpSettings): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			await this.writeSettings({ ...settings, mcp });
			settings.mcp = mcp;
			this.services.communication.models.cancelCacheWarming?.('permission-invalid');
		});
	}

	async saveWebSearchSettings(update: (current: WebSearchSettings) => WebSearchSettings): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const webSearch = normalizeWebSearchSettings(update(normalizeWebSearchSettings(settings.webSearch)));
			await this.writeSettings({ ...settings, webSearch });
			settings.webSearch = webSearch;
		});
	}

	async saveCompletionSettings(update: (current: CompletionSettings) => CompletionSettings): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const completion = normalizeCompletionSettings(update(normalizeCompletionSettings(settings.completion)));
			await this.writeSettings({ ...settings, completion });
			settings.completion = completion;
		});
	}

	async saveQuickActions(update: (current: QuickActionSettings) => void): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const quickActions = normalizeQuickActions(settings.quickActions);
			update(quickActions);
			await this.writeSettings({ ...settings, quickActions });
			settings.quickActions = quickActions;
		});
	}

	async saveAnnotationSettings(update: (current: AnnotationSettings) => AnnotationSettings): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const annotations = normalizeAnnotationSettings(update(annotationSettings(settings)));
			await this.writeSettings({ ...settings, annotations });
			settings.annotations = annotations;
		});
	}

	async savePanelSettings(update: Pick<ScribeSettings, 'annotationLocation' | 'annotationDisplay' | 'usageLocation' | 'automationLocation' | 'sideChatLocation' | 'subagentLocation'>): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			await this.writeSettings({ ...settings, ...update });
			Object.assign(settings, update);
		});
	}

	/** 只有当前加载的 V2 实例可以调整模型与限额。普通选项不得改变版本或回退标记。 */
	async saveMemoryV2Options(next: import('./orchestration/memoryV2/settings').MemoryV2PluginSettings, scope?: 'pause'): Promise<void> {
		const snapshot = normalizeMemoryV2Settings(next);
		const runtime = this.services.memoryRuntime;
		const reservation = runtime?.reserveOptions(snapshot);
		await this.enqueueSettingsSave(async () => {
			try {
				const { settings, memoryV2 } = this.services;
				if (!memoryV2 || !runtime?.active('v2') || runtime !== this.services.memoryRuntime || selectedMemoryPipeline(settings) !== 'v2') {
					throw new Error('当前记忆服务未启用或已退出，请重新加载插件。');
				}
				// 队列页的暂停操作只更新暂停字段，沿用执行时的模型与授权。
				const current = normalizeMemoryV2Settings(settings.memoryV2);
				const update = scope === 'pause' ? {
					...current,
					background: { extractModel: null, consolidateModel: null, ...current.background, paused: snapshot.background?.paused === true },
				} : reservation!.options;
				await runtime.saveOptions(update, async options => {
					await this.writeSettings({ ...settings, memoryV2: options });
					settings.memoryV2 = options;
				});
			} finally {
				reservation?.release();
			}
		});
	}

	/** 先阻断旧实例并等已开始的落盘结束。新选择只在下次加载时装配。 */
	async saveMemoryV2Runtime(runtime: 'legacy' | 'v2'): Promise<void> {
		if (runtime !== 'v2' && runtime !== 'legacy') throw new Error('记忆版本无效。');
		await this.enqueueSettingsSave(async () => {
			const { settings, memoryRuntime } = this.services;
			const previous = normalizeMemoryV2Settings(settings.memoryV2);
			if (previous.runtime === runtime) return;
			const memoryV2 = normalizeMemoryV2Settings({
				...previous, runtime, rolledBackFromV2: runtime === 'legacy',
				consentVersion: (previous.consentVersion ?? 0) + 1,
				// 回退保留配置，再次启用时须分别重授两类原文权限。
				...(previous.rolledBackFromV2 ? {
					originalTextAuthorized: false,
					deep: previous.deep && { ...previous.deep, originalTextAuthorized: false, originalTextRecipient: undefined },
					background: previous.background && { ...previous.background, skillsEnabled: false, skillsRecipient: undefined },
				} : {}),
			});
			if (memoryRuntime) {
				await memoryRuntime.stop('switch');
				if (previous.rolledBackFromV2) await memoryRuntime.prepareReactivation();
			} else {
				// 兼容没有生命周期句柄的旧宿主。无法安全关闭正在工作的 V2 时拒绝保存。
				if (this.services.memoryV2 || previous.rolledBackFromV2) throw new Error('无法安全切换当前记忆服务，请重新加载插件。');
				this.services.communication.models.cancelCacheWarming?.('permission-invalid');
			}
			await this.writeSettings({ ...settings, memoryV2 });
			settings.memoryV2 = memoryV2;
		});
	}

	async saveKnowledgeSettings(update: (current: KnowledgeRetrievalSettings) => KnowledgeRetrievalSettings): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const knowledge = normalizeKnowledgeRetrievalSettings(update(readKnowledgeRetrievalSettings(settings)));
			await this.writeSettings({ ...settings, knowledge });
			settings.knowledge = knowledge;
			this.services.knowledge?.modelsChanged();
		});
	}

	async saveVideoModel(source: VideoSourceKind, videoModel: ScribeSettings['videoModel']): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings, communication } = this.services;
			if (videoModel) {
				const input = communication.models.modelCapabilities?.(videoModel.providerId, videoModel.model).videoAnalysis;
				if (!isModelAvailable(settings, videoModel, communication.models.modelType) || !input || (source === 'file' && input !== 'file')) {
					throw new Error(tr('unsupported-video-model-source'));
				}
			}
			const update = source === 'file' ? { videoModel } : { videoLinkModel: videoModel ?? null };
			await this.writeSettings({ ...settings, ...update });
			Object.assign(settings, update);
		});
	}

	async savePdfModel(pdfModel: ScribeSettings['pdfModel']): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings, communication } = this.services;
			if (pdfModel && !isPdfAnalysisModelAvailable(settings, pdfModel, communication.models)) {
				throw new Error(tr('unsupported-pdf-model'));
			}
			await this.writeSettings({ ...settings, pdfModel });
			settings.pdfModel = pdfModel;
		});
	}

	async saveFileParsingSettings(update: (current: NonNullable<ScribeSettings['fileParsing']>) => NonNullable<ScribeSettings['fileParsing']>): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const fileParsing = update(settings.fileParsing ?? {});
			await this.writeSettings({ ...settings, fileParsing });
			settings.fileParsing = fileParsing;
		});
	}

	async saveMediaSettings(update: (current: MediaSettings) => MediaSettings): Promise<void> {
		await this.enqueueSettingsSave(async () => {
			const { settings } = this.services;
			const media = normalizeMediaSettings(update(settings.media ?? {}), true);
			const config = this.app.vault.configDir.toLowerCase();
			if ([media.imageDirectory, media.videoDirectory, media.speechDirectory].some((path) => {
				const target = path?.toLowerCase();
				return target === config || target?.startsWith(`${config}/`);
			})) {
				throw new Error(tr('media-directory-in-obsidian-config'));
			}
			await this.writeSettings({ ...settings, media });
			settings.media = media;
		});
	}

	private async enqueueSettingsSave(write: () => Promise<void>): Promise<void> {
		const save = this.settingsSave.then(write);
		this.settingsSave = save.catch(() => undefined);
		try {
			await save;
		} finally {
			for (const listener of [...this.settingsListeners]) listener();
		}
	}
}
