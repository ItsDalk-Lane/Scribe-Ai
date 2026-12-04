import { Setting } from 'obsidian';
import { flushSync } from 'react-dom';
import type ScribeAiPlugin from '../main';
import { isModelAvailable, isPdfAnalysisModelAvailable, videoModelFor } from '../orchestration/settings/modelAvailability';
import { fileParsingCredentialId, isFileParsingConfigured } from '../orchestration/settings/fileParsing';
import { chatModelKey } from '../orchestration/settings/thinking';
import type { VideoSourceKind } from '../types';
import { DEFAULT_SUMMARY_LIMIT, isWebSearchProvider, localizationIp, normalizeWebSearchSettings, WEB_SEARCH_PROVIDERS, type WebSearchSettings } from '../tools/external/webSearchSettings';
import { Tab, TabList, TabPanel, Tabs } from '../ui/Tabs';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';
import { renderCredentialLink } from './credentialLink';
import { renderCompletionSettings } from './completionSettingsUi';
import { renderQuickActionSettings } from './quickActions/settings';
import { renderMediaSettings } from './mediaSettingsUi';
import { mcpSegments } from './mcpSettingsControls';
import { errorText, tr } from './skills/dialog';
import { uiText } from './uiText';

const serviceTabs = ['media', 'documents', 'search', 'completion', 'quick-actions'] as const;
type ServiceTab = typeof serviceTabs[number];
const navigationKeys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
const tabId = (tab: ServiceTab) => 'scribe-ai-service-tab-' + tab;
const panelId = (tab: ServiceTab) => 'scribe-ai-service-' + tab;
// 离开服务页再回来时恢复上次选中的子标签。
let activeTab: ServiceTab = 'media';

export function renderServiceSettings(panel: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const host = panel.createDiv({ cls: 'scribe-service-settings' });
	const root = createHostContentRoot(host);
	let selected = activeTab;
	let navigationKey: KeyboardEvent | undefined;
	const tabLabels: Record<ServiceTab, string> = {
		media: tr('媒体配置', 'Media'),
		documents: tr('文档解析', 'Document analysis'),
		search: tr('网络搜索', 'Web search'),
		completion: tr('自动补全', 'Auto-completion'),
		'quick-actions': tr('快捷操作', 'Quick actions'),
	};
	const render = () => root.render(
		<Tabs value={selected} onValueChange={(value: ServiceTab, details) => {
			// 指针聚焦会先让原生输入框失焦；等它的点击提交后再切换。
			if (details.event.type === 'focusin' && !navigationKey?.defaultPrevented) {
				details.cancel();
				return;
			}
			if (selected === value) return;
			selected = activeTab = value;
			flushSync(render);
		}}>
			<div className="scribe-ui">
				<TabList className="scribe-settings-tabs scribe-settings-subtabs"
					aria-label={serviceTabs.map((tab) => tabLabels[tab]).join(' / ')}
					activateOnFocus
					onKeyDownCapture={(event) => {
						navigationKey = navigationKeys.includes(event.key) ? event.nativeEvent : undefined;
					}}
					onMouseDownCapture={() => { navigationKey = undefined; }}
					onFocus={() => { navigationKey = undefined; }}>
					{serviceTabs.map((tab) => <Tab key={tab} value={tab} id={tabId(tab)} aria-controls={panelId(tab)}
						className="scribe-settings-tab" render={<div />} nativeButton={false}
						tabIndex={selected === tab ? 0 : -1}>
						{tabLabels[tab]}
					</Tab>)}
				</TabList>
			</div>
			{serviceTabs.map((tab) => <TabPanel key={tab} value={tab} id={panelId(tab)} aria-labelledby={tabId(tab)}
				keepMounted hidden={selected !== tab} tabIndex={-1}
				className="scribe-settings-panel" />)}
		</Tabs>,
	);
	flushSync(render);
	const panels = Object.fromEntries(serviceTabs.map((tab) =>
		[tab, host.querySelector<HTMLDivElement>('#' + panelId(tab))!])) as Record<ServiceTab, HTMLDivElement>;

	const { settings, webSearch, communication: { models } } = plugin.services;
	const providerLabels = new Map(models.providers().map(({ id, label }) => [id, label]));

	const mediaGroup = panels.media.createDiv({ cls: 'scribe-settings-group' });
	const mediaStatus = renderMediaSettings(mediaGroup, plugin);
	const videoOptions = Object.entries(settings.providerModels).flatMap(([providerId, ids]) => {
		const provider = settings.communication.providerNames[providerId] ?? providerLabels.get(providerId) ?? providerId;
		return ids.flatMap((model) => {
			if (!isModelAvailable(settings, { providerId, model }, models.modelType)) return [];
			const input = models.modelCapabilities?.(providerId, model).videoAnalysis;
			return input ? [{ choice: { providerId, model }, input, label: provider + ' / ' + model }] : [];
		});
	});
	const renderVideoPicker = (kind: VideoSourceKind, name: string, description: string) => {
		const selection = () => {
			const choice = videoModelFor(settings, kind);
			return choice ? chatModelKey(choice.providerId, choice.model) : '';
		};
		new Setting(mediaGroup).setName(name).setDesc(description).addDropdown((dropdown) => {
			const options = new Map<string, NonNullable<typeof settings.videoModel>>();
			dropdown.addOption('', tr('使用聊天模型', 'Use chat model'));
			for (const { choice, input, label } of videoOptions) {
				if (kind === 'file' && input === 'link') continue;
				const key = chatModelKey(choice.providerId, choice.model);
				options.set(key, choice);
				dropdown.addOption(key, input === 'link' ? label + tr('（仅 HTTPS 直链）', ' (HTTPS link only)') : label);
			}
			const saved = selection();
			if (saved && !options.has(saved)) dropdown.addOption(saved, tr('已选模型不可用', 'Saved model unavailable'));
			dropdown.setValue(saved).onChange(async (key) => {
				if (key && !options.has(key)) return;
				dropdown.setDisabled(true);
				try {
					await plugin.saveVideoModel(kind, options.get(key));
					mediaStatus.empty();
				} catch (error) {
					mediaStatus.setText(errorText(error));
					dropdown.setValue(selection());
				} finally {
					dropdown.setDisabled(false);
				}
			});
		});
	};
	renderVideoPicker('file', tr('本地视频解析模型', 'Local video analysis model'),
		tr('先用 FFmpeg 检查和转码，再发送视频和当前问题。收到视频回执后，把带时间戳的结果交给聊天模型。',
			'Checks and converts local videos with FFmpeg, then sends the video and current question. Hands timestamped results to chat after video confirmation.'));
	renderVideoPicker('link', tr('链接视频解析模型', 'Linked video analysis model'),
		tr('把公开 HTTPS 视频链接交给专用模型。只收直链的连接打开原链接；其他连接会下载并按需转码。收到回执后才交接结果。',
			'Analyzes public HTTPS video links. Link-only connections open the URL directly. Other connections download and convert as needed. Results require video confirmation.'));

	const documentGroup = panels.documents.createDiv({ cls: 'scribe-settings-group' });
	const renderAnalysisPicker = (name: string, description: string, selection: () => string,
		available: (choice: { providerId: string; model: string }) => boolean, save: (choice: { providerId: string; model: string } | undefined) => Promise<void>,
		status: HTMLElement) => {
		new Setting(documentGroup).setName(name)
			.setDesc(description)
			.addDropdown((dropdown) => {
				const options = new Map<string, { providerId: string; model: string }>();
				dropdown.selectEl.setAttribute('aria-label', name);
				dropdown.addOption('', tr('未配置', 'Not configured'));
				for (const [providerId, ids] of Object.entries(settings.providerModels)) {
					const provider = settings.communication.providerNames[providerId] ?? providerLabels.get(providerId) ?? providerId;
					for (const model of ids) {
						const choice = { providerId, model };
						if (!available(choice)) continue;
						const key = chatModelKey(providerId, model);
						options.set(key, choice);
						dropdown.addOption(key, provider + ' / ' + model);
					}
				}
				const saved = selection();
				if (saved && !options.has(saved)) dropdown.addOption(saved, tr('已选模型不可用', 'Saved model unavailable'));
				dropdown.setValue(saved).onChange(async (key) => {
					if (key === selection() || (key && !options.has(key))) return;
					dropdown.setDisabled(true);
					try {
						await save(options.get(key));
						status.empty();
					} catch (error) {
						status.setText(errorText(error));
						dropdown.setValue(selection());
					} finally {
						dropdown.setDisabled(false);
					}
				});
			});
	};
	const pdfStatus = documentGroup.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	renderAnalysisPicker(tr('PDF 解析模型', 'PDF analysis model'),
		tr('发送本轮附加的 PDF 原件和当前问题给选定模型，解析结果交给聊天模型。',
			'Sends the attached PDF and current question to this model, then passes its analysis to the chat model.'),
		() => settings.pdfModel ? chatModelKey(settings.pdfModel.providerId, settings.pdfModel.model) : '',
		(choice) => isPdfAnalysisModelAvailable(settings, choice, models),
		(choice) => plugin.savePdfModel(choice), pdfStatus);
	const fileStatus = documentGroup.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	const fileCredential = new Setting(documentGroup).setName(tr('文件解析密钥', 'File parsing API key'))
		.setDesc(tr('上传 PDF、Word、PowerPoint 或图片到 DeepSeek 文件解析并生成资料报告；PDF 解析不可用时也接管 PDF，主模型不支持图片时接管图片。上传解析可能按页计费。',
			'Uploads PDFs, Word, PowerPoint or images to DeepSeek file parsing and hands the report to chat. Takes over PDFs when PDF analysis is unavailable and images when the chat model has no vision. Upload parsing may be billed per page.'));
	const fileKeyLinked = () => isFileParsingConfigured(settings, plugin.app.secretStorage);
	const describeFileCredential = () => {
		const reuse = settings.fileParsing?.credentialId === undefined && Boolean(settings.communication.credentialIds.deepseek);
		fileCredential.setDesc(tr('上传 PDF、Word、PowerPoint 或图片到 DeepSeek 文件解析并生成资料报告；PDF 解析不可用时也接管 PDF，主模型不支持图片时接管图片。上传解析可能按页计费。',
			'Uploads PDFs, Word, PowerPoint or images to DeepSeek file parsing and hands the report to chat. Takes over PDFs when PDF analysis is unavailable and images when the chat model has no vision. Upload parsing may be billed per page.')
			+ (reuse ? ' ' + tr('正在使用模型设置中关联的 DeepSeek 密钥。', 'Uses the DeepSeek key linked in model settings.') : ''));
	};
	renderCredentialLink(plugin.app, fileCredential.controlEl, fileCredential.nameEl, {
		text: uiText(),
		read: () => fileParsingCredentialId(settings) ?? '',
		isLinked: fileKeyLinked,
		change: async (id) => {
			try {
				await plugin.saveFileParsingSettings((config) => ({ ...config, credentialId: id || null }));
				fileStatus.empty();
			} catch (error) {
				fileStatus.setText(errorText(error));
			}
			if (!disposed) describeFileCredential();
		},
	});
	describeFileCredential();

	const searchGroup = panels.search.createDiv({ cls: 'scribe-settings-group scribe-web-search-settings' });
	const current = () => normalizeWebSearchSettings(settings.webSearch);
	let probe: AbortController | undefined;
	let disposed = false;
	const status = searchGroup.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	const save = async (update: (value: WebSearchSettings) => WebSearchSettings) => {
		try {
			await plugin.saveWebSearchSettings(update);
			return true;
		} catch (error) {
			if (!disposed) status.setText(errorText(error));
			return false;
		}
	};

	new Setting(searchGroup).setName(tr('启用网页搜索', 'Enable web search'))
		.setDesc(tr('允许支持工具调用的 Agent 根据任务自行搜索。搜索沿用聊天的权限模式。',
			'Let agents with tool access search when needed. Searches follow the chat permission mode.'))
		.addToggle((toggle) => toggle.setValue(current().enabled).onChange(async (enabled) => {
			if (!await save((value) => ({ ...value, enabled }))) toggle.setValue(current().enabled);
		}));
	new Setting(searchGroup).setName(tr('搜索服务商', 'Search provider'))
		.addDropdown((dropdown) => {
			for (const [id, { label }] of Object.entries(WEB_SEARCH_PROVIDERS)) dropdown.addOption(id, label);
			dropdown.setValue(current().provider).onChange(async (selected) => {
				if (!isWebSearchProvider(selected)) return;
				dropdown.setDisabled(true);
				try {
					if (await save((value) => ({ ...value, provider: selected }))) {
						if (!disposed) renderProvider();
					} else dropdown.setValue(current().provider);
				} finally {
					dropdown.setDisabled(false);
				}
			});
		});
	const providerDetails = searchGroup.createDiv();

	function renderProvider() {
		probe?.abort();
		probe = undefined;
		status.empty();
		providerDetails.empty();
		const { provider } = current();

		if (provider !== 'exa') {
			const credential = new Setting(providerDetails).setName(tr('搜索 API 密钥', 'Search API key'));
			const describeCredential = () => {
				const reuse = current().credentialIds[provider] === undefined && webSearch.isConfigured(provider);
				credential.setDesc(reuse ? tr('正在使用模型设置中关联的密钥。', 'Uses the key linked in model settings.') : '');
			};
			renderCredentialLink(plugin.app, credential.controlEl, credential.nameEl, {
				text: uiText(),
				read: () => webSearch.credentialId(provider) ?? '',
				isLinked: () => webSearch.isConfigured(provider),
				change: async (id) => {
					probe?.abort();
					status.empty();
					await save((config) => ({ ...config, credentialIds: { ...config.credentialIds, [provider]: id || null } }));
					if (!disposed && current().provider === provider) describeCredential();
				},
			});
			describeCredential();
		}
		if (provider === 'deepseek') {
			new Setting(providerDetails).setName(tr('本地化 IP', 'Localization IP'))
				.setDesc(tr('随每次搜索发送给 DeepSeek，用于优先返回本地化的结果。留空则不发送。',
					'Sent with each search so DeepSeek favors localized results. Leave blank to omit.'))
				.addText((entry) => {
					entry.setValue(current().localization);
					entry.inputEl.addEventListener('change', () => {
						const typed = entry.getValue().trim();
						const value = localizationIp(typed);
						status.empty();
						// 地址不合法时保留输入并提示，不改动已保存的值。
						if (value !== typed) { status.setText(tr('请输入 IPv4 或 IPv6 地址。', 'Enter an IPv4 or IPv6 address.')); return; }
						if (value === current().localization) { entry.setValue(value); return; }
						void save((config) => ({ ...config, localization: value })).then((saved) => {
							if (!disposed) entry.setValue(saved ? current().localization : value);
						});
					});
				});
		}

		new Setting(providerDetails).setName(tr('测试搜索', 'Test search'))
			.setDesc(tr('发送一次关于 Obsidian 开发文档的公开查询，可能消耗额度。', 'Sends one public query about Obsidian developer docs and may use quota.'))
			.addButton((button) => button.setButtonText(tr('测试', 'Test')).onClick(async () => {
				const controller = probe = new AbortController();
				button.setDisabled(true);
				status.setText(tr('正在搜索…', 'Searching…'));
				try {
					const results = await webSearch.test(provider, controller.signal);
					if (!controller.signal.aborted) status.setText(results.length
						? tr(`成功返回 ${results.length} 条结果。`, `Received ${results.length} results.`)
						: tr('服务已响应，未找到结果。', 'The service responded with no results.'));
				} catch (error) {
					if (!controller.signal.aborted) status.setText(errorText(error));
				} finally {
					if (probe === controller) probe = undefined;
					button.setDisabled(false);
				}
			}));
	}

	renderProvider();

	const fields = searchGroup.createDiv({ cls: 'scribe-search-advanced' });
	let limit = current().summaryLimit || DEFAULT_SUMMARY_LIMIT;
	const numberRow = (name: string, max: number, read: () => number, write: (value: number) => void) => {
		const row = new Setting(fields).setName(name);
		row.addText((entry) => {
			entry.inputEl.type = 'number';
			entry.inputEl.min = '1';
			entry.inputEl.max = String(max);
			entry.setValue(String(read()));
			entry.inputEl.addEventListener('change', () => {
				const value = Number(entry.inputEl.value);
				if (!Number.isSafeInteger(value) || value < 1 || value > max) entry.setValue(String(read()));
				else write(value);
			});
		});
		return row;
	};
	numberRow(tr('搜索结果个数', 'Results per search'), 20, () => current().maxResults,
		(value) => void save((config) => ({ ...config, maxResults: value })));
	const method = new Setting(fields).setName(tr('压缩方法', 'Summary method'));
	const limitRow = numberRow(tr('截断长度', 'Truncate length'), 20_000, () => limit, (value) => {
		limit = value;
		void save((config) => ({ ...config, summaryLimit: value }));
	});
	limitRow.setDesc(tr('每条摘要保留的字符数，超出部分会标注已截断。',
		'Characters kept in each summary; longer ones are marked as truncated.'));
	const applyMode = (truncate: boolean) => {
		setMode(truncate ? 'truncate' : 'none');
		limitRow.settingEl.style.display = truncate ? '' : 'none';
	};
	const { setValue: setMode } = mcpSegments(method.controlEl, tr('压缩方法', 'Summary method'),
		[['none', tr('不压缩', 'Keep full')], ['truncate', tr('截断', 'Truncate')]] as const, (value) => {
			const truncate = value === 'truncate';
			void save((config) => ({ ...config, summaryLimit: truncate ? limit : 0 })).then((saved) => {
				if (saved && !disposed) applyMode(truncate);
			});
		});
	applyMode(current().summaryLimit > 0);
	const disposeCompletion = renderCompletionSettings(panels.completion, plugin);
	const disposeQuickActions = renderQuickActionSettings(panels['quick-actions'], plugin);
	return () => {
		disposed = true;
		probe?.abort();
		disposeCompletion();
		disposeQuickActions();
		root.unmount();
		host.remove();
	};
}
