import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type { SettingDefinitionItem, SettingDefinitionRender } from 'obsidian';
import type ScribeAiPlugin from '../main';
import type { ChatLocation } from '../types';
import { renderDataDirectorySettings } from './dataDirectorySettings';
import { renderModelSettings } from './ModelSettings';
import { renderMcpSettings } from './McpSettings';
import { renderServiceSettings } from './ServiceSettings';
import { renderMediaDirectorySettings } from './mediaSettingsUi';
import { renderSubagentSettings } from './SubagentSettings';
import { CustomInstructionsEditor, renderWritingRulesSettings } from './WritingRulesSettings';
import { renderContextPreferences } from './ContextPreferences';
import { subagentSettingsText } from './subagentSettingsText';
import { uiText } from './uiText';
import { tr } from './skills/dialog';
import { renderSkillSettings } from './skills/skillUi';
import type { SkillPageHandle } from './skills/skillUi';
import { watchSettingDescriptions } from './settingsHelp';
import { mountSettingsTabs, type SettingsSection } from './settingsTabs';
import { renderUsageSettings } from './usage/UsageSettings';
import { usageSettingsText } from './usage/usageSettingsText';

/** 设置界面：通用、模型配置与高级网络/诊断分开，避免主配置页过载 */
export class ScribeAiSettingTab extends PluginSettingTab {
	private activeSection: SettingsSection = 'general';
	private skillPage?: SkillPageHandle;
	private instructionsEditor?: CustomInstructionsEditor;
	private mcpDispose?: () => void;
	private usageDispose?: () => void;
	private modelsController?: AbortController;
	private servicesDispose?: () => void;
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
				text.generalTab, text.chatLocation, text.confirmChatRemoval,
				text.personalizationTab, text.customInstructions, tr('长期记忆', 'Long-term memory'),
				text.modelsTab, text.models, tr('模型服务商', 'Model providers'),
				tr('服务', 'Services'), tr('媒体配置', 'Media settings'), tr('文档解析', 'Document analysis'), tr('文件解析', 'File analysis'),
				tr('视频解析', 'Video analysis'), tr('PDF 解析', 'PDF analysis'), tr('网络搜索 / 网页搜索', 'Web search'), tr('上下文压缩', 'Context compression'),
				tr('媒体生成与语音', 'Media generation and speech'), tr('媒体文件保存位置', 'Media output folders'),
				tr('技能', 'Skills'), subagents.tab, subagents.roles, 'MCP', usageSettingsText().tab,
				text.advancedTab, text.proxyUrl, text.dataDirectory, text.clearCache,
				tr('当前插件版本', 'Current plugin version'),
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

			new Setting(generalGroup)
				.setName(text.confirmChatRemoval)
				.setDesc(text.confirmChatRemovalDescription)
				.addToggle((toggle) =>
						toggle.setValue(settings.confirmChatRemoval).onChange(async (value) => {
							settings.confirmChatRemoval = value;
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
			const network = panel.createDiv({ cls: 'scribe-settings-group' });
			network.createDiv({ cls: 'scribe-settings-group-title', text: tr('网络连接', 'Network') });
			let proxyInput: HTMLInputElement;
			const saveProxy = async (forget = false) => {
				try {
					await this.plugin.saveProxy(forget ? settings.communication.proxyUrl : proxyInput.value, forget);
					proxyInput.value = settings.communication.proxyUrl;
					new Notice(tr('代理设置已保存。', 'Proxy settings saved.'));
				} catch {
					new Notice(tr('无法保存代理设置，请检查地址或 Obsidian 密钥库。', 'Could not save the proxy. Check the address or Obsidian Secret Storage.'));
				}
			};
			new Setting(network)
				.setName(text.proxyUrl)
				.setDesc(text.proxyDescription)
				.addText((input) => { proxyInput = input.setValue(settings.communication.proxyUrl).inputEl; })
				.addButton((button) => button.setButtonText(tr('保存代理', 'Save proxy')).onClick(() => saveProxy()))
				.addButton((button) => button.setButtonText(tr('解除代理认证关联', 'Unlink proxy credentials')).onClick(() => saveProxy(true)));

			const permissions = panel.createDiv({ cls: 'scribe-settings-group' });
			permissions.createDiv({ cls: 'scribe-settings-group-title', text: tr('命令授权', 'Command permissions') });
			const approvedRows = permissions.createDiv();
			const localState = this.plugin.services.localState;
			const renderApprovedCommands = () => {
				approvedRows.empty();
				const approved = localState?.approvedCommands?.() ?? [];
				if (!approved.length) {
					new Setting(approvedRows)
						.setName(tr('没有已允许的命令', 'No allowed commands'))
						.setDesc(tr('在审批卡片中选择“始终允许此命令”后，完整命令会出现在这里。', 'Choose “Always allow this command” on an approval card to list the full command here.'));
					return;
				}
				new Setting(approvedRows)
					.setName(tr('已允许的命令', 'Allowed commands'))
					.setDesc(tr('这些完整命令只在记录时的工作目录中自动放行。', 'These full commands are auto-approved only in the working folder recorded with them.'))
					.addButton((button) => button.setButtonText(tr('清除全部', 'Clear all')).onClick(async () => {
						await localState?.clearApprovedCommands();
						renderApprovedCommands();
					}));
				for (const entry of approved) {
					new Setting(approvedRows)
						.setName(entry.command)
						.setDesc(entry.cwd)
						.addButton((button) => button.setButtonText(tr('移除', 'Remove')).onClick(async () => {
							await localState?.removeApprovedCommand(entry.cwd, entry.command);
							renderApprovedCommands();
						}));
				}
			};
			renderApprovedCommands();

			const data = panel.createDiv({ cls: 'scribe-settings-group' });
			renderDataDirectorySettings(data, this.plugin);
			new Setting(data)
				.setName(tr('当前插件版本', 'Current plugin version'))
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
			if (this.activeSection === 'usage' && section !== 'usage') {
				this.usageDispose?.();
				this.usageDispose = undefined;
				panels.usage.empty();
				rendered.delete('usage');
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
				else if (section === 'usage') this.usageDispose = renderUsageSettings(panels.usage, this.plugin);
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

		activate(this.activeSection);
	}

	private disposeSettings(): void {
		this.settingsContainer = undefined;
		this.skillPage?.dispose();
		this.skillPage = undefined;
		this.mcpDispose?.();
		this.mcpDispose = undefined;
		this.usageDispose?.();
		this.usageDispose = undefined;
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
