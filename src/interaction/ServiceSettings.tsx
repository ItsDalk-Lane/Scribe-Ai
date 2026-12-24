import { SourcePanel } from './SourceSettings';
import { KnowledgeSettings } from './KnowledgeSettings';
import { tr } from './locales/translate';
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
import { renderAnnotationSettings } from './annotationSettingsUi';
import { renderQuickActionSettings } from './quickActions/settings';
import { renderMediaSettings } from './mediaSettingsUi';
import { mcpSegments } from './mcpSettingsControls';
import { errorText } from './skills/dialog';
import { uiText } from './uiText';

const serviceTabs = ['media', 'documents', 'search', 'knowledge', 'chats', 'completion', 'quick-actions', 'annotations'] as const;
type ServiceTab = typeof serviceTabs[number];
const navigationKeys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
const tabId = (tab: ServiceTab) => 'scribe-ai-service-tab-' + tab;
const panelId = (tab: ServiceTab) => 'scribe-ai-service-' + tab;
// 离开服务页再回来时恢复上次选中的子标签。
let activeTab: ServiceTab = 'media';
export function selectServiceTab(tab: 'knowledge' | 'notes' | 'chats') { activeTab = tab === 'notes' ? 'knowledge' : tab; }

export function renderServiceSettings(panel: HTMLElement, plugin: ScribeAiPlugin): () => void {
	const host = panel.createDiv({ cls: 'scribe-service-settings' });
	const root = createHostContentRoot(host, { root: host });
	let selected = activeTab;
	let navigationKey: KeyboardEvent | undefined;
	const tabLabels: Record<ServiceTab, string> = {
		media: tr('service-settings-media'),
		documents: tr('document-analysis'),
		search: tr('service-settings-web-search'),
		knowledge: tr('service-knowledge'),
		chats: tr('service-chats'),
		completion: tr('auto-completion'),
		'quick-actions': tr('quick-actions'),
		annotations: tr('annotations-settings-tab'),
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
				className="scribe-settings-panel">
				{tab === 'knowledge' && selected === tab && <KnowledgeSettings plugin={plugin} />}
				{tab === 'chats' && selected === tab && plugin.services.retrieval
					&& <SourcePanel plugin={plugin} source={tab} />}
			</TabPanel>)}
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
			dropdown.addOption('', tr('use-chat-model'));
			for (const { choice, input, label } of videoOptions) {
				if (kind === 'file' && input === 'link') continue;
				const key = chatModelKey(choice.providerId, choice.model);
				options.set(key, choice);
				dropdown.addOption(key, input === 'link' ? label + tr('https-link-only') : label);
			}
			const saved = selection();
			if (saved && !options.has(saved)) dropdown.addOption(saved, tr('saved-model-unavailable'));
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
	renderVideoPicker('file', tr('local-video-analysis-model'),
		tr('checks-and-converts-local-videos-with-ffmpeg-then-sends'));
	renderVideoPicker('link', tr('linked-video-analysis-model'),
		tr('analyzes-public-https-video-links-link-only-connections-open'));

	const documentGroup = panels.documents.createDiv({ cls: 'scribe-settings-group' });
	const renderAnalysisPicker = (name: string, description: string, selection: () => string,
		available: (choice: { providerId: string; model: string }) => boolean, save: (choice: { providerId: string; model: string } | undefined) => Promise<void>,
		status: HTMLElement) => {
		new Setting(documentGroup).setName(name)
			.setDesc(description)
			.addDropdown((dropdown) => {
				const options = new Map<string, { providerId: string; model: string }>();
				dropdown.selectEl.setAttribute('aria-label', name);
				dropdown.addOption('', tr('not-configured'));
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
				if (saved && !options.has(saved)) dropdown.addOption(saved, tr('saved-model-unavailable'));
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
	renderAnalysisPicker(tr('pdf-analysis-model'),
		tr('sends-the-attached-pdf-and-current-question-to-this'),
		() => settings.pdfModel ? chatModelKey(settings.pdfModel.providerId, settings.pdfModel.model) : '',
		(choice) => isPdfAnalysisModelAvailable(settings, choice, models),
		(choice) => plugin.savePdfModel(choice), pdfStatus);
	const fileStatus = documentGroup.createDiv({ cls: 'scribe-settings-description', attr: { role: 'status' } });
	const fileCredential = new Setting(documentGroup).setName(tr('file-parsing-api-key'))
		.setDesc(tr('uploads-pdfs-word-powerpoint-or-images-to-deepseek-file'));
	const fileKeyLinked = () => isFileParsingConfigured(settings, plugin.app.secretStorage);
	const describeFileCredential = () => {
		const reuse = settings.fileParsing?.credentialId === undefined && Boolean(settings.communication.credentialIds.deepseek);
		fileCredential.setDesc(tr('uploads-pdfs-word-powerpoint-or-images-to-deepseek-file')
			+ (reuse ? ' ' + tr('uses-the-deepseek-key-linked-in-model-settings') : ''));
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

	new Setting(searchGroup).setName(tr('enable-web-search'))
		.setDesc(tr('let-agents-with-tool-access-search-when-needed-searches'))
		.addToggle((toggle) => toggle.setValue(current().enabled).onChange(async (enabled) => {
			if (!await save((value) => ({ ...value, enabled }))) toggle.setValue(current().enabled);
		}));
	new Setting(searchGroup).setName(tr('search-provider'))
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
			const credential = new Setting(providerDetails).setName(tr('search-api-key'));
			const describeCredential = () => {
				const reuse = current().credentialIds[provider] === undefined && webSearch.isConfigured(provider);
				credential.setDesc(reuse ? tr('uses-the-key-linked-in-model-settings') : '');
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
			new Setting(providerDetails).setName(tr('localization-ip'))
				.setDesc(tr('sent-with-each-search-so-deepseek-favors-localized-results'))
				.addText((entry) => {
					entry.setValue(current().localization);
					entry.inputEl.addEventListener('change', () => {
						const typed = entry.getValue().trim();
						const value = localizationIp(typed);
						status.empty();
						// 地址不合法时保留输入并提示，不改动已保存的值。
						if (value !== typed) { status.setText(tr('enter-an-ipv4-or-ipv6-address')); return; }
						if (value === current().localization) { entry.setValue(value); return; }
						void save((config) => ({ ...config, localization: value })).then((saved) => {
							if (!disposed) entry.setValue(saved ? current().localization : value);
						});
					});
				});
		}

		new Setting(providerDetails).setName(tr('test-search'))
			.setDesc(tr('sends-one-public-query-about-obsidian-developer-docs-and'))
			.addButton((button) => button.setButtonText(tr('test')).onClick(async () => {
				const controller = probe = new AbortController();
				button.setDisabled(true);
				status.setText(tr('searching'));
				try {
					const results = await webSearch.test(provider, controller.signal);
					if (!controller.signal.aborted) status.setText(results.length
						? tr('received-length-results', { length: results.length })
						: tr('the-service-responded-with-no-results'));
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
	numberRow(tr('results-per-search'), 20, () => current().maxResults,
		(value) => void save((config) => ({ ...config, maxResults: value })));
	const method = new Setting(fields).setName(tr('summary-method'));
	const limitRow = numberRow(tr('truncate-length'), 20_000, () => limit, (value) => {
		limit = value;
		void save((config) => ({ ...config, summaryLimit: value }));
	});
	limitRow.setDesc(tr('characters-kept-in-each-summary-longer-ones-are-marked'));
	const applyMode = (truncate: boolean) => {
		setMode(truncate ? 'truncate' : 'none');
		limitRow.settingEl.style.display = truncate ? '' : 'none';
	};
	const { setValue: setMode } = mcpSegments(method.controlEl, tr('summary-method'),
		[['none', tr('keep-full')], ['truncate', tr('truncate')]] as const, (value) => {
			const truncate = value === 'truncate';
			void save((config) => ({ ...config, summaryLimit: truncate ? limit : 0 })).then((saved) => {
				if (saved && !disposed) applyMode(truncate);
			});
		});
	applyMode(current().summaryLimit > 0);
	const disposeCompletion = renderCompletionSettings(panels.completion, plugin);
	const disposeQuickActions = renderQuickActionSettings(panels['quick-actions'], plugin);
	const disposeAnnotations = renderAnnotationSettings(panels.annotations, plugin);
	return () => {
		disposed = true;
		probe?.abort();
		disposeCompletion();
		disposeQuickActions();
		disposeAnnotations();
		root.unmount();
		host.remove();
	};
}
