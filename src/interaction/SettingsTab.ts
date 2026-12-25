import { tr } from './locales/translate';
import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type { SettingDefinitionItem, SettingDefinitionRender } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { ChatLocation } from '../types';
import { normalizePanelLocation } from '../orchestration/settings/panelLocation';
import { renderDataDirectorySettings } from './dataDirectorySettings';
import { renderModelSettings } from './ModelSettings';
import { renderMcpSettings } from './McpSettings';
import { renderBuiltinModel } from './retrievalUi';
import { renderServiceSettings, selectServiceTab } from './ServiceSettings';
import { renderMediaDirectorySettings } from './mediaSettingsUi';
import { renderSubagentSettings } from './SubagentSettings';
import { CustomInstructionsEditor, renderWritingRulesSettings } from './WritingRulesSettings';
import { renderContextPreferences } from './ContextPreferences';
import { subagentSettingsText } from './subagentSettingsText';
import { uiText } from './uiText';
import { renderSkillSettings } from './skills/skillUi';
import type { SkillPageHandle } from './skills/skillUi';
import { watchSettingDescriptions } from './settingsHelp';
import { mountSettingsTabs, type SettingsSection } from './settingsTabs';

/** 设置界面：通用、模型配置与高级网络/诊断分开，避免主配置页过载 */
export class ScribeAiSettingTab extends PluginSettingTab {
	private activeSection: SettingsSection = 'general';
	private skillPage?: SkillPageHandle;
	private instructionsEditor?: CustomInstructionsEditor;
	private mcpDispose?: () => void;
	private modelsController?: AbortController;
	private servicesDispose?: () => void;
	private builtinDispose?: () => void;
	private cacheWarmingDispose?: () => void;
	private navigatePage?: (section: SettingsSection) => void;
	selectPage(page: 'knowledge' | 'notes' | 'chats' | 'advanced' | 'models' | 'personalization') {
		// 旧 notes 入口保留兼容，实际落到新的「本地知识库」页。
		const target = page === 'notes' ? 'knowledge' : page === 'chats' ? 'personalization' : page;
		const source = target === 'knowledge';
		if (source) {
			selectServiceTab(target);
			if (this.activeSection === 'services') {
				const tab = this.settingsContainer?.querySelector<HTMLElement>('#scribe-ai-service-tab-' + target);
				tab?.click();
				tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			}
		}
		const section = source ? 'services' : target;
		if (this.navigatePage) this.navigatePage(section);
		else this.activeSection = section;
	}
	private settingsContainer?: HTMLElement;
	private settingDescriptionsDispose?: () => void;
	private settingsTabs?: ReturnType<typeof mountSettingsTabs>;

	constructor(
		app: App,
		private plugin: ScribeAiPlugin,
	) {
		super(app, plugin);
		plugin.register(() => {
			this.disposeSettings();
			this.instructionsEditor?.dispose();
		});
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		const text = uiText();
		const subagents = subagentSettingsText();
		const settingsPage: SettingDefinitionRender = {
			name: this.plugin.manifest.name,
			aliases: [
				text.generalTab, text.chatLocation, tr('annotations-view-location'), tr('usage-view-location'), tr('automation-location'), tr('browser-mode'), text.confirmChatRemoval, tr('chat-delete-ask'),
				tr('smooth-caret'),
				text.personalizationTab, text.customInstructions,
				tr('long-term-memory'), tr('memory-center-title'), tr('memory-settings-title'),
				tr('service-knowledge'), tr('source-model'), tr('builtin-group'),
				text.modelsTab, text.models, tr('model-providers'),
				tr('services'), tr('media-settings'), tr('document-analysis'), tr('file-analysis'),
				tr('video-analysis'), tr('pdf-analysis'), tr('web-search'), tr('context-compression'),
				tr('media-generation-and-speech'), tr('media-output-folders'),
				tr('skills'), subagents.tab, subagents.roles, 'MCP',
				text.advancedTab, text.proxyUrl, tr('prompt-cache-section'), tr('prompt-cache-retention'), tr('prompt-cache-warming'), text.dataDirectory, text.clearCache,
				tr('trace-retention'), tr('trace-clear'), tr('current-plugin-version'),
			],
			render: ({ settingEl, controlEl }) => {
				settingEl.addClass('scribe-settings-host');
				const content = controlEl.createDiv();
				this.renderSettings(content);
				return () => {
					if (this.settingsContainer === content) this.disposeSettings();
					content.remove();
				};
			},
		};
		return [{ type: 'group', cls: 'scribe-settings-native', items: [settingsPage] }];
	}

	override display(): void {
		this.renderSettings(this.containerEl);
	}

	private renderSettings(containerEl: HTMLElement): void {
		this.disposeSettings();
		this.settingsContainer = containerEl;
		containerEl.empty();
		this.settingDescriptionsDispose = watchSettingDescriptions(containerEl);

		const settings = this.plugin.services.settings;
		const text = uiText();
		const rendered = new Set<SettingsSection>();
		const openModelProviders = new Set<string>();
		const tabs = mountSettingsTabs(containerEl, this.activeSection, (section) => navigate(section));
		this.settingsTabs = tabs;
		const { panels } = tabs;
		const isCurrent = () => this.settingsTabs === tabs && containerEl.isConnected;

		const renderGeneral = () => {
			const generalGroup = panels.general.createDiv({ cls: 'scribe-settings-group' });
			generalGroup.createDiv({ cls: 'scribe-settings-group-title', text: text.generalTab });
			new Setting(generalGroup)
				.setName(text.chatLocation)
				.setDesc(text.chatLocationDescription)
				.addDropdown((dropdown) =>
					dropdown
						.addOption('right-sidebar', text.rightSidebar)
						.addOption('left-sidebar', text.leftSidebar)
						.addOption('editor-tab', text.editorTab)
						.setValue(settings.chatLocation)
						.onChange(async (value) => {
							settings.chatLocation = value as ChatLocation;
							await this.plugin.saveSettings();
						}),
				);
			const addPanelLocation = (field: 'annotationLocation' | 'usageLocation' | 'automationLocation' | 'sideChatLocation' | 'subagentLocation', name: string, description: string) => new Setting(generalGroup)
				.setName(name)
				.setDesc(description)
				.addDropdown((dropdown) => dropdown
					.addOption('right-sidebar', text.rightSidebar)
					.addOption('left-sidebar', text.leftSidebar)
					.addOption('editor-tab', text.editorTab)
					.addOption('modal', tr('annotations-view-modal'))
					.setValue(normalizePanelLocation(settings[field]))
					.onChange(async value => {
						try { await this.plugin.savePanelSettings({ [field]: normalizePanelLocation(value) }); }
						catch { dropdown.setValue(normalizePanelLocation(settings[field])); new Notice(text.saveFailed); }
					}));
			addPanelLocation('annotationLocation', tr('annotations-view-location'), tr('annotations-view-location-description'));
			addPanelLocation('usageLocation', tr('usage-view-location'), tr('usage-view-location-description'));
			addPanelLocation('automationLocation', tr('automation-location'), tr('automation-location-help'));
			addPanelLocation('sideChatLocation', tr('side-chat-location'), tr('side-chat-location-description'));
			addPanelLocation('subagentLocation', tr('subagent-location'), tr('subagent-location-description'));

			new Setting(generalGroup)
				.setName(tr('browser-mode'))
				.setDesc(tr('browser-mode-description'))
				.addDropdown((dropdown) =>
					dropdown
						.addOption('headless', tr('browser-mode-headless'))
						.addOption('split-pane', tr('browser-mode-split-pane'))
						.setValue(settings.browserMode)
						.onChange(async (value) => {
							settings.browserMode = value === 'split-pane' ? 'split-pane' : 'headless';
							await this.plugin.saveSettings();
						}),
				);

			if (process.platform === 'win32') {
				new Setting(generalGroup)
					.setName(text.shellPreference)
					.setDesc(text.shellPreferenceDescription)
					.addDropdown((dropdown) =>
						dropdown
							.addOption('', text.shellAuto)
							.addOption('powershell', 'PowerShell')
							.addOption('bash', 'Bash')
							.setValue(settings.shellPreference ?? '')
							.onChange(async (value) => {
								if (value === 'bash' || value === 'powershell') settings.shellPreference = value;
								else delete settings.shellPreference;
								await this.plugin.saveSettings();
							}),
					);
			}

			for (const [field, name, description] of [
				['confirmChatRemoval', text.confirmChatRemoval, text.confirmChatRemovalDescription],
				['confirmChatDeletion', tr('chat-delete-ask'), tr('chat-delete-ask-help')],
			] as const) {
				new Setting(generalGroup).setName(name).setDesc(description)
					.addToggle(toggle => toggle.setValue(settings[field]).onChange(async value => {
						const previous = settings[field];
						settings[field] = value;
						try { await this.plugin.saveSettings(); }
						catch {
							settings[field] = previous;
							toggle.setValue(previous);
							new Notice(text.saveFailed);
						}
					}));
			}
			new Setting(generalGroup)
				.setName(tr('smooth-caret'))
				.setDesc(tr('smooth-caret-description'))
				.addToggle((toggle) =>
						toggle.setValue(settings.smoothCaret).onChange(async (value) => {
							settings.smoothCaret = value;
							await this.plugin.saveSettings();
						}),
				);
			renderMediaDirectorySettings(panels.general, this.plugin);
		};

		const renderModels = () => {
			this.modelsController = new AbortController();
			renderModelSettings(this.app, panels.models, this.plugin, text, openModelProviders, this.modelsController.signal);
		};
		const editInstructions = () => {
			if (this.instructionsEditor) return;
			this.instructionsEditor = new CustomInstructionsEditor(this.app, text, () => { this.instructionsEditor = undefined; });
			this.instructionsEditor.open();
		};

		const renderAdvanced = () => {
			const panel = panels.advanced;
			this.builtinDispose = renderBuiltinModel(panel, this.plugin);
			const network = panel.createDiv({ cls: 'scribe-settings-group' });
			network.createDiv({ cls: 'scribe-settings-group-title', text: tr('network') });
			let proxyInput: HTMLInputElement;
			const saveProxy = async (forget = false) => {
				try {
					await this.plugin.saveProxy(forget ? settings.communication.proxyUrl : proxyInput.value, forget);
					proxyInput.value = settings.communication.proxyUrl;
					new Notice(tr('proxy-settings-saved'));
				} catch {
					new Notice(tr('could-not-save-the-proxy-check-the-address-or'));
				}
			};
			new Setting(network)
				.setName(text.proxyUrl)
				.setDesc(text.proxyDescription)
				.addText((input) => { proxyInput = input.setValue(settings.communication.proxyUrl).inputEl; })
				.addButton((button) => button.setButtonText(tr('save-proxy')).onClick(() => saveProxy()))
				.addButton((button) => button.setButtonText(tr('unlink-proxy-credentials')).onClick(() => saveProxy(true)));

			const promptCache = panel.createDiv({ cls: 'scribe-settings-group' });
			promptCache.createDiv({ cls: 'scribe-settings-group-title', text: tr('prompt-cache-section') });
			const warmingReasonText = (reason?: string) => {
				switch (reason) {
					case 'disabled': return tr('prompt-cache-warming-reason-disabled');
					case 'unreplayable': return tr('prompt-cache-warming-reason-unreplayable');
					case 'no-ttl': return tr('prompt-cache-warming-reason-no-ttl');
					case 'uneconomical': return tr('prompt-cache-warming-reason-uneconomical');
					case 'ineligible': return tr('prompt-cache-warming-reason-ineligible');
					case 'idle-limit': return tr('prompt-cache-warming-reason-idle-limit');
					case 'new-request': return tr('prompt-cache-warming-reason-new-request');
					case 'session-switched': return tr('prompt-cache-warming-reason-session-switched');
					case 'settings-changed': return tr('prompt-cache-warming-reason-settings-changed');
					case 'route-changed': return tr('prompt-cache-warming-reason-route-changed');
					case 'permission-invalid': return tr('prompt-cache-warming-reason-permission-invalid');
					case 'unload': return tr('prompt-cache-warming-reason-unload');
					default: return tr('prompt-cache-warming-reason-request-failed');
				}
			};
			const formatWarmingStatus = () => {
				const state = this.plugin.services.communication.models.cacheWarmingStatus?.();
				if (!state) {
					return settings.promptCache?.warming === true
						? tr('prompt-cache-warming-status-idle') : tr('prompt-cache-warming-status-off');
				}
				if (state.phase === 'scheduled' && state.dueAt !== undefined) {
					const time = new Date(state.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
					return tr('prompt-cache-warming-status-scheduled', { model: state.model ?? '—', time });
				}
				if (state.phase === 'warming') {
					return tr('prompt-cache-warming-status-warming', { model: state.model ?? '—' });
				}
				if (!state.enabled) {
					return state.lastEvent?.state === 'stopped'
						? tr('prompt-cache-warming-status-stopped') : tr('prompt-cache-warming-status-off');
				}
				const last = state.lastEvent;
				if (!last || last.state === 'disabled') return tr('prompt-cache-warming-status-idle');
				if (last.state === 'warmed') return tr('prompt-cache-warming-status-warmed', { model: last.model ?? '—' });
				if (last.state === 'skipped') return tr('prompt-cache-warming-status-skipped', { reason: warmingReasonText(last.reason) });
				if (last.state === 'cancelled') return tr('prompt-cache-warming-status-cancelled', { reason: warmingReasonText(last.reason) });
				if (last.state === 'stopped') return tr('prompt-cache-warming-status-stopped');
				if (last.state === 'failed') return tr('prompt-cache-warming-status-failed');
				return tr('prompt-cache-warming-status-idle');
			};
			const savePromptCache = async (update: (current: NonNullable<typeof settings.promptCache>) => typeof settings.promptCache) => {
				if (typeof this.plugin.savePromptCacheSettings === 'function') {
					await this.plugin.savePromptCacheSettings(update);
					return;
				}
				const next = update({ ...settings.promptCache });
				if (next && (next.retention || next.warming)) settings.promptCache = next;
				else delete settings.promptCache;
				await this.plugin.saveSettings();
			};
			let statusSetting: Setting | undefined;
			const refreshWarmingStatus = () => { statusSetting?.setDesc(formatWarmingStatus()); };
			new Setting(promptCache)
				.setName(tr('prompt-cache-retention'))
				.setDesc(tr('prompt-cache-retention-description'))
				.addDropdown((dropdown) => dropdown
					.addOption('short', tr('prompt-cache-retention-short'))
					.addOption('long', tr('prompt-cache-retention-long'))
					.addOption('none', tr('prompt-cache-retention-none'))
					.setValue(settings.promptCache?.retention ?? 'short')
					.onChange(async (value) => {
						const retention = value === 'long' || value === 'none' ? value : undefined;
						try {
							await savePromptCache((current) => ({ ...current, retention }));
						} catch {
							dropdown.setValue(settings.promptCache?.retention ?? 'short');
							new Notice(text.saveFailed);
						}
						refreshWarmingStatus();
					}));
			new Setting(promptCache)
				.setName(tr('prompt-cache-warming'))
				.setDesc(tr('prompt-cache-warming-description'))
				.addToggle((toggle) => toggle
					.setValue(settings.promptCache?.warming === true)
					.onChange(async (enabled) => {
						toggle.setDisabled(true);
						try {
							await savePromptCache((current) => ({ ...current, warming: enabled || undefined }));
						} catch {
							new Notice(text.saveFailed);
						} finally {
							toggle.setValue(settings.promptCache?.warming === true).setDisabled(false);
							refreshWarmingStatus();
						}
					}));
			statusSetting = new Setting(promptCache)
				.setName(tr('prompt-cache-warming-status'))
				.setDesc(formatWarmingStatus());
			this.cacheWarmingDispose = this.plugin.services.communication.models.subscribeCacheWarming?.(() => {
				if (isCurrent()) refreshWarmingStatus();
			});

			const permissions = panel.createDiv({ cls: 'scribe-settings-group' });
			permissions.createDiv({ cls: 'scribe-settings-group-title', text: tr('command-permissions') });
			const approvedRows = permissions.createDiv();
			const localState = this.plugin.services.localState;
			const renderApprovedCommands = () => {
				approvedRows.empty();
				const approved = localState?.approvedCommands?.() ?? [];
				if (!approved.length) {
					new Setting(approvedRows)
						.setName(tr('no-allowed-commands'))
						.setDesc(tr('choose-always-allow-this-command-on-an-approval-card'));
					return;
				}
				new Setting(approvedRows)
					.setName(tr('allowed-commands'))
					.setDesc(tr('these-full-commands-are-auto-approved-only-in-the'))
					.addButton((button) => button.setButtonText(tr('clear-all')).onClick(async () => {
						await localState?.clearApprovedCommands();
						renderApprovedCommands();
					}));
				for (const entry of approved) {
					const scope = entry.scope;
					const details = scope ? [scope.shell, scope.binary,
						tr(scope.sandbox === 'vault-write' ? 'command-vault-write' : 'command-unrestricted'),
						tr(scope.background ? 'command-background' : 'command-foreground'), !scope.background && scope.timeout + ' ms']
						: [tr('command-needs-approval')];
					new Setting(approvedRows)
						.setName(entry.command)
						.setDesc([entry.workspace, entry.cwd, ...details].filter(Boolean).join(' · '))
						.addButton((button) => button.setButtonText(tr('remove')).onClick(async () => {
							await localState?.removeApprovedCommand(entry.cwd, entry.command, entry.workspace, entry.scope);
							renderApprovedCommands();
						}));
				}
			};
			renderApprovedCommands();

			const data = panel.createDiv({ cls: 'scribe-settings-group' });
			renderDataDirectorySettings(data, this.plugin);
			new Setting(data)
				.setName(tr('current-plugin-version'))
				.controlEl.createSpan({ text: this.plugin.manifest.version });
		};

		const updateSkillWarning = (count: number) => { if (isCurrent()) tabs.updateSkillWarning(count); };
		void this.plugin.services.orchestration.skills.library.list().then((skills) => updateSkillWarning(skills.filter((s) => s.error).length)).catch(() => {});
		const activate = (section: SettingsSection, focus = false) => {
			if (this.activeSection === 'models' && section !== 'models') {
				this.disposeModels();
				panels.models.empty();
				rendered.delete('models');
			}
			if (this.activeSection === 'services' && section !== 'services') {
				this.servicesDispose?.();
				this.servicesDispose = undefined;
				panels.services.empty();
				rendered.delete('services');
			}
			this.activeSection = section;
			if (!rendered.has(section)) {
				if (section === 'general') renderGeneral();
				else if (section === 'personalization') {
					renderWritingRulesSettings(panels.personalization, text, editInstructions);
					renderContextPreferences(panels.personalization, this.plugin);
				}
				else if (section === 'models') renderModels();
				else if (section === 'services') this.servicesDispose = renderServiceSettings(panels.services, this.plugin);
				else if (section === 'skills') this.skillPage = renderSkillSettings(this.plugin, panels.skills, updateSkillWarning);
				else if (section === 'subagents') renderSubagentSettings(panels.subagents, this.plugin, text);
				else if (section === 'mcp') this.mcpDispose = renderMcpSettings(panels.mcp, this.plugin);
				else renderAdvanced();
				rendered.add(section);
			}
			tabs.select(section, focus);
		};

		const navigate = (section: SettingsSection) => {
			if (this.activeSection !== 'skills' || section === 'skills' || !this.skillPage) { activate(section, true); return; }
			// Let Base UI finish moving its roving focus before restoring the pending tab.
			queueMicrotask(() => { if (isCurrent() && this.activeSection === 'skills') tabs.focus('skills'); });
			void this.skillPage.beforeLeave().then(() => {
				if (isCurrent()) activate(section, true);
			}).catch(() => {});
		};

		this.navigatePage = navigate;
		activate(this.activeSection);
	}

	private disposeSettings(): void {
		this.navigatePage = undefined;
		this.builtinDispose?.();
		this.builtinDispose = undefined;
		this.cacheWarmingDispose?.();
		this.cacheWarmingDispose = undefined;
		this.settingsContainer = undefined;
		this.skillPage?.dispose();
		this.skillPage = undefined;
		this.mcpDispose?.();
		this.mcpDispose = undefined;
		this.disposeModels();
		this.servicesDispose?.();
		this.servicesDispose = undefined;
		this.settingDescriptionsDispose?.();
		this.settingDescriptionsDispose = undefined;
		this.settingsTabs?.unmount();
		this.settingsTabs = undefined;
	}

	private disposeModels(): void {
		if (!this.modelsController) return;
		this.modelsController.abort();
		this.modelsController = undefined;
		this.plugin.services.communication.modelCatalog.clearSettings();
	}

	override hide(): void {
		this.disposeSettings();
		super.hide();
	}
}
