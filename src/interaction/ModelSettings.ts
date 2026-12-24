import { preserveDisclosurePosition } from '../ui/host/disclosurePosition';
import {
	App,
	ButtonComponent,
	Modal,
	Notice,
	ToggleComponent,
} from 'obsidian';
import { drawIcon } from '../ui/host/drawIcon';
import {
	createHostBadge, createHostButton, createHostDialogContainer, createHostDialogLayout, createHostIcon, createHostInput,
	createHostSegmentedRadio, createHostSegmentedRadioGroup,
} from '../ui/host/nativeControls';
import { setTooltip } from '../ui/host/tooltip';
import { dialogClass, emptyStateClass, listItemClass } from '../ui/presentation';
import { tr } from './locales/translate';
import { formField } from './modelConfigFields';
import { normalizeEmbeddingLimits } from '../communication/embeddingLimits';
import { API_PROTOCOLS } from '../communication/providers';
import { providerCategory, type ProviderCategory } from './providerCategories';
import { normalizeSearch, providerSearch } from './modelSearch';
import { groupProviders } from './providerGroups';
import { paintProviderIcon } from './paintProviderIcon';
import type ScribeAiPlugin from '../main';
import type { ModelProviderInfo } from '../types';
import { removalText } from './retrievalUi';
import { confirmAction } from './ConfirmModal';
import { modelCatalogAddress, modelDetailsForConnection, modelTypeForConnection, renderModelCapabilityIcons } from './modelCapabilityIcons';
import { createHelpIcon } from './settingsHelp';
import { ScribeModelConfigModal } from './ModelConfigModal';
import { ConfigureProviderModal } from './ProviderConfigModal';
import { updateOverflowTitle } from './overflowTitle';
import { removeProviderSettings } from './providerSettings';
import { isProviderEnabled, reconcileDefaultModel } from '../orchestration/settings/modelAvailability';
import { AGENT_PLAN_PROVIDER_ID, configuredModelType, isModelOffered } from '../orchestration/settings/mediaSettings';
import type { UiText } from './uiText';

function embeddingBudgetDialog(app: App, plugin: ScribeAiPlugin, signal?: AbortSignal) {
	const modal = new Modal(app).setTitle(tr('embedding-budget'));
	const close = () => modal.close();
	modal.onOpen = () => {
		signal?.addEventListener('abort', close, { once: true });
		modal.contentEl.addClass('scribe-dialog-content', 'scribe-ui-host-fields');
		const { body, actions } = createHostDialogLayout(modal.contentEl);
		const { settings, retrieval } = plugin.services;
		const limits = normalizeEmbeddingLimits(settings.embeddingLimits);
		body.createDiv({ cls: 'scribe-dialog-muted', text: tr('embedding-budget-hint') });
		const field = (name: string, current: number, max: number) => {
			const input = createHostInput(formField(body, name), { type: 'number', value: String(current),
				attr: { 'aria-label': name, min: '1', max: String(max), step: '1', required: 'required' } });
			return input;
		};
		const tokens = field(tr('embedding-month'), limits.monthlyTokens, 1_000_000_000);
		const rate = field(tr('embedding-rpm'), limits.requestsPerMinute, 600);
		body.createDiv({ cls: 'scribe-dialog-muted', text: tr('embedding-estimate') });
		const cancel = createHostButton(actions, '', 'default');
		cancel.setText(tr('cancel'));
		cancel.addEventListener('click', close);
		const save = createHostButton(actions, '', 'primary');
		save.setText(tr('save'));
		save.addEventListener('click', () => {
			if (!tokens.reportValidity() || !rate.reportValidity()) return;
			const old = settings.embeddingLimits;
			save.disabled = cancel.disabled = true;
			settings.embeddingLimits = { monthlyTokens: tokens.valueAsNumber, requestsPerMinute: rate.valueAsNumber };
			void plugin.saveSettings().then(() => { retrieval.limitsChanged(); close(); }, () => {
				settings.embeddingLimits = old;
				save.disabled = cancel.disabled = false;
				new Notice(tr('source-save-error'));
			});
		});
	};
	modal.onClose = () => signal?.removeEventListener('abort', close);
	modal.open();
}

/** 显示名可改，索引始终是 provider.id */
function providerLabel(plugin: ScribeAiPlugin, providerId: string, fallback: string): string {
	return plugin.services.settings.communication.providerNames[providerId] ?? fallback;
}

/** 与参考项目一致：已配置服务商列表、搜索、添加入口、折叠卡片和模型行。 */
export function renderModelSettings(
	app: App,
	panel: HTMLElement,
	plugin: ScribeAiPlugin,
	text: UiText,
	openState = new Set<string>(),
	settingsSignal?: AbortSignal,
): void {
	panel.empty();
	panel.addClass('scribe-models-panel');
	panel.addClass('scribe-ui');
	const settings = plugin.services.settings;
	const modelService = plugin.services.communication.models;
	const providers = modelService.providers();
	const configuredIds = [...new Set([
		...Object.keys(settings.providerModels),
		...(settings.providerId ? [settings.providerId] : []),
		...(settings.communication.credentialIds[AGENT_PLAN_PROVIDER_ID] ? [AGENT_PLAN_PROVIDER_ID] : []),
	])];
	const cards = configuredIds.map((id): ModelProviderInfo => providers.find((entry) => entry.id === id) ?? {
		id,
		label: id,
		models: (settings.providerModels[id] ?? []).map((modelId) => ({
			id: modelId, contextWindow: 0, maxTokens: 0, input: ['text' as const], reasoning: false, baseUrl: '', api: '', thinkingLevels: [],
		})),
		baseUrl: '',
		protocol: '',
		protocols: [],
	});

	const header = panel.createDiv({ cls: 'scribe-models-header' });
	const heading = header.createDiv({ cls: 'scribe-models-heading' });
	const title = heading.createDiv({ cls: 'scribe-models-title' });
	title.createSpan({ text: text.modelsTitle });
	createHelpIcon(title, text.modelsDescription);
	const actions = header.createDiv({ cls: 'scribe-models-header-actions' });
	const limits = createHostButton(actions, '', 'ghost');
	limits.setText(tr('embedding-budget'));
	limits.addEventListener('click', () => embeddingBudgetDialog(app, plugin, settingsSignal));
	const addProv = createHostButton(actions, 'scribe-add-provider-trigger');
	createHostIcon(addProv, 'plus', drawIcon);
	addProv.createSpan({ text: text.addProvider });
	const rerender = () => {
		if (!settingsSignal?.aborted) renderModelSettings(app, panel, plugin, text, openState, settingsSignal);
	};
	addProv.addEventListener('click', () => new AddProviderModal(app, plugin, text, rerender, settingsSignal).open());

	const list = panel.createEl('ul', { cls: 'scribe-provider-list', attr: { role: 'list' } });
	const empty = panel.createEl('p', { cls: emptyStateClass('scribe-models-empty') });

	const removeProvider = (provider: ModelProviderInfo) => {
		confirmAction(app, {
			title: text.removeProvider,
			message: removalText(plugin, text.removeProviderConfirm.replace('{provider}', providerLabel(plugin, provider.id, provider.label)), provider.id),
			confirmText: text.remove,
			cancelText: text.cancel,
			onConfirm: async () => {
				removeProviderSettings(settings, provider.id, modelService.modelType);
				openState.delete(provider.id);
				await plugin.saveSettings();
				rerender();
			},
		});
	};

	const renderCard = (provider: ModelProviderInfo, saved: string[]) => {
		// 未接通的专用模型不能用于任何功能，不出现在服务商的模型列表里。
		const models = saved.filter((model) => isModelOffered(provider.id, model, modelService.modelType?.(provider.id, model)));
		const hasModels = models.some(model => ['text', 'embedding'].includes(
			modelService.modelType?.(provider.id, model) ?? configuredModelType(settings, provider.id, model)));
		const label = providerLabel(plugin, provider.id, provider.label);
		const card = list.createEl('li', { cls: 'scribe-provider-card' });
		const isOpen = openState.has(provider.id);
		const contentId = 'scribe-provider-cards-' + crypto.randomUUID();
		const cardHeader = card.createDiv({ cls: 'scribe-provider-header' });
		const expand = createHostButton(cardHeader, 'scribe-provider-toggle', 'ghost');
		expand.setAttribute('aria-expanded', String(isOpen));
		expand.setAttribute('aria-controls', contentId);
		createHostIcon(expand, 'chevron-right', drawIcon).addClass('scribe-provider-chevron');
		const tile = expand.createSpan({ cls: 'scribe-provider-icon-tile', attr: { 'aria-hidden': 'true' } });
		paintProviderIcon(tile, provider.id, label);
		const title = expand.createSpan({ cls: 'scribe-provider-heading' });
		title.createSpan({ cls: 'scribe-provider-title', text: label });
		const subline = title.createSpan({ cls: 'scribe-provider-subline' });
		subline.createSpan({
			text: models.length ? text.modelsCount.replace('{count}', String(models.length)) : text.noModelsAdded,
		});
		const credentialId = settings.communication.credentialIds[provider.id];
		const hasCredential = Boolean(credentialId && app.secretStorage.getSecret(credentialId));
		subline.createSpan({
			cls: `scribe-provider-status ${hasCredential ? 'is-ready' : 'is-missing'}`,
			text: hasCredential ? text.credentialReady : text.credentialMissing,
		});

		const actions = cardHeader.createDiv({ cls: 'scribe-provider-actions' });
		new ToggleComponent(actions)
			.setValue(hasModels && isProviderEnabled(settings, provider.id))
			.setDisabled(!hasModels)
			.setTooltip(text.includeProviderModels)
			.onChange(async (enabled) => {
				try {
					await plugin.saveProviderAvailability(provider.id, enabled);
				} catch (error) {
					new Notice(`${text.saveFailed}: ${error instanceof Error ? error.message : String(error)}`);
				}
				rerender();
			});
		new ButtonComponent(actions)
			.setIcon('settings-2')
			.setTooltip(text.editCredential)
			.setClass('scribe-icon-button')
			.onClick(() => new ConfigureProviderModal(app, plugin, provider, text, {
				mode: 'edit',
				onSaved: rerender,
				settingsSignal,
			}).open());
		new ButtonComponent(actions)
			.setIcon('trash-2')
			.setTooltip(text.remove)
			.setClass('scribe-icon-button')
			.setClass('scribe-danger-icon')
			.onClick(() => removeProvider(provider));

		const content = card.createEl(models.length ? 'ul' : 'div', {
			cls: 'scribe-provider-content scribe-provider-models',
			attr: { id: contentId, ...(models.length ? { role: 'list' } : {}) },
		});
		content.hidden = !isOpen;
		card.toggleClass('is-open', isOpen);
		const modelSummaries: Array<{ model: string; summary: HTMLDivElement }> = [];
		if (models.length) {
			for (const model of models) {
				const row = content.createEl('li', { cls: listItemClass('scribe-configured-model-row') });
				const summary = row.createDiv({ cls: 'scribe-model-panel-summary' });
				summary.createSpan({ cls: 'scribe-configured-model-name', text: model });
				modelSummaries.push({ model, summary });
				const modelActions = row.createDiv({ cls: 'scribe-model-row-actions' });
				new ButtonComponent(modelActions)
					.setIcon('pencil')
					.setTooltip(text.configureModel)
					.setClass('scribe-icon-button')
					.onClick(() => void ScribeModelConfigModal.openFor(app, plugin, provider, model, text, {
						onSaved: rerender,
						settingsSignal,
					}));
				new ButtonComponent(modelActions)
					.setIcon('x')
					.setTooltip(text.removeModel)
					.setClass('scribe-icon-button')
					.setClass('scribe-danger-icon')
					.onClick(() => confirmAction(app, {
						title: text.removeModel,
						message: removalText(plugin, text.removeModelConfirm.replace('{model}', model), provider.id, model),
						confirmText: text.remove,
						cancelText: text.cancel,
						onConfirm: async () => {
							const remaining = (settings.providerModels[provider.id] ?? []).filter((entry) => entry !== model);
							settings.providerModels[provider.id] = remaining;
							const overrides = settings.modelOverrides[provider.id];
							if (overrides) {
								delete overrides[model];
								if (!Object.keys(overrides).length) delete settings.modelOverrides[provider.id];
							}
							if (settings.providerId === provider.id && settings.model === model) {
								reconcileDefaultModel(settings, modelService.modelType);
							}
							await plugin.saveSettings();
							rerender();
						},
					}));
			}
		} else {
			content.createEl('p', { cls: emptyStateClass('scribe-models-empty'), text: text.noModelsAdded });
		}

		const refreshCapabilities = async () => {
			if (!modelSummaries.length) return;
			const custom = settings.customProviders[provider.id];
			const baseUrl = settings.communication.baseUrls[provider.id] || custom?.baseUrl || provider.baseUrl;
			const protocol = settings.communication.protocols[provider.id] || custom?.protocol || provider.protocol;
			const catalogAddress = modelCatalogAddress(provider, baseUrl, Boolean(custom));
			const catalog = await plugin.services.communication.modelCatalog.read(provider.id, catalogAddress, credentialId,
				custom || protocol !== provider.protocol ? protocol : '').catch(() => undefined);
			if (settingsSignal?.aborted || !panel.contains(card)) return;
			for (const { model, summary } of modelSummaries) {
				summary.querySelector('.scribe-model-panel-capabilities')?.remove();
				const details = modelDetailsForConnection(provider, model, {
					baseUrl, protocol, catalogAddress, catalog, overrides: settings.modelOverrides[provider.id],
				});
				renderModelCapabilityIcons(summary, details, text.modelCapabilityLabels, drawIcon, setTooltip);
				const type = modelTypeForConnection(provider.id, model, details);
				if (type && type !== 'text') createHostBadge(summary, 'neutral', 'scribe-model-context').setText(text.modelTypeLabels[type]);
			}
		};
		if (isOpen) void refreshCapabilities();

		const toggle = () => {
			if (openState.has(provider.id)) openState.delete(provider.id);
			else openState.add(provider.id);
			const nowOpen = openState.has(provider.id);
			content.hidden = !nowOpen;
			card.toggleClass('is-open', nowOpen);
			expand.setAttribute('aria-expanded', String(nowOpen));
			if (nowOpen) void refreshCapabilities();
		};
		expand.addEventListener('click', () => preserveDisclosurePosition(expand, toggle));
		expand.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' && event.repeat) event.preventDefault();
		});
	};

	const renderCards = () => {
		list.empty();
		for (const provider of cards) renderCard(provider, settings.providerModels[provider.id] ?? []);
		empty.setText(text.noProvidersYet);
		empty.hidden = cards.length > 0;
	};

	renderCards();
}

class AddProviderModal extends Modal {
	constructor(
		app: App,
		private plugin: ScribeAiPlugin,
		private text: UiText,
		private onSaved: () => void,
		private settingsSignal?: AbortSignal,
	) {
		super(app);
		this.titleEl.setText(text.addProvider);
	}

	private refresh = (): void => {};
	private unsubscribe?: () => void;
	private readonly closeOnSettingsLeave = () => this.close();

	onOpen(): void {
		this.settingsSignal?.addEventListener('abort', this.closeOnSettingsLeave, { once: true });
		this.modalEl.addClass('scribe-add-provider-modal');
		this.contentEl.addClass('scribe-dialog-content');
		const body = createHostDialogContainer(this.contentEl).createDiv({ cls: dialogClass('body') });
		const groupName = `scribe-provider-category-${crypto.randomUUID()}`;
		const hint = body.createDiv({ cls: 'scribe-dialog-muted', text: this.text.pickProvider, attr: { id: groupName + '-hint' } });
		const search = createHostInput(body, { type: 'search' }, 'scribe-provider-search scribe-ui-input-host');
		search.placeholder = this.text.searchProviders;
		search.setAttribute('aria-label', this.text.searchProviders);
		const categories = createHostSegmentedRadioGroup(body, groupName, hint.id);
		let category: 'all' | ProviderCategory = 'all';
		const tabs = ([
			['all', this.text.allProviders],
			['domestic', this.text.categoryDomestic],
			['global', this.text.categoryGlobal],
			['aggregator', this.text.categoryAggregator],
			['other', this.text.categoryOther],
		] as const).map(([id, label]) => {
			const { input, content } = createHostSegmentedRadio(categories, id, label);
			input.checked = id === category;
			content.id = `${groupName}-${id}-label`;
			input.setAttribute('aria-labelledby', content.id);
			const count = createHostBadge(content, 'neutral');
			// 再次点选当前分类时仍刷新目录。
			input.addEventListener('click', () => {
				if (category === id) render();
			});
			// Chromium 不会在已选单选上按空格时再触发点击。
			input.addEventListener('keydown', (event) => {
				if (event.key !== ' ' || !input.checked) return;
				event.preventDefault();
				if (!event.repeat) render();
			});
			input.addEventListener('change', () => {
				if (!input.checked) return;
				category = id;
				render();
			});
			return { id, count };
		});
		const grid = body.createDiv({ cls: 'scribe-add-provider-grid' });
		const empty = body.createDiv({ cls: emptyStateClass(), text: this.text.noProvidersMatch });
		empty.hidden = true;

		const createCard = (name: string, detail: string, drawTile: (tile: HTMLElement) => void, pick: () => void) => {
			const card = createHostButton(grid, 'scribe-add-provider-card');
			const tile = card.createSpan({ cls: 'scribe-provider-icon-tile', attr: { 'aria-hidden': 'true' } });
			drawTile(tile);
			const label = card.createSpan({ cls: 'scribe-add-provider-label' });
			const nameEl = label.createSpan({ cls: 'scribe-add-provider-name', text: name });
			nameEl.addEventListener('pointerenter', () => updateOverflowTitle(nameEl, nameEl, setTooltip));
			label.createSpan({ cls: 'scribe-add-provider-detail', text: detail });
			createHostIcon(card, 'plus', drawIcon).addClass('scribe-provider-plus');
			card.addEventListener('click', pick);
			card.addEventListener('keydown', (event) => {
				if (event.key !== 'Enter' && event.key !== ' ') return;
				event.preventDefault();
				if (!event.repeat) pick();
			});
			return card;
		};

		const openCustom = (kind: 'custom' | 'local') => {
			// 删除后新建的服务应有独立身份，旧聊天和角色仍引用原服务。
			const id = `${kind}-${crypto.randomUUID()}`;
			const provider: ModelProviderInfo = {
				id,
				label: kind === 'custom' ? this.text.customEndpoint : this.text.localModel,
				models: [],
				baseUrl: kind === 'local' ? 'http://127.0.0.1:11434/v1' : '',
				protocol: 'openai-completions',
				protocols: [...API_PROTOCOLS],
			};
			new ConfigureProviderModal(this.app, this.plugin, provider, this.text, {
				mode: 'new',
				custom: true,
				settingsSignal: this.settingsSignal,
				onSaved: () => {
					this.onSaved();
					this.refresh();
				},
			}).open();
		};

		const { settings, communication } = this.plugin.services;
		const lookup = providerSearch(settings, communication.modelCatalog);
		this.unsubscribe = communication.modelCatalog.subscribeProtocols?.(() => {
			lookup.clear();
			if (search.value) render();
		});
		const render = () => {
			grid.empty();
			const { services } = this.plugin;
			const groups = groupProviders(services.communication.models.providers()
			.filter((provider) => !Object.prototype.hasOwnProperty.call(services.settings.customProviders, provider.id)));
			const query = normalizeSearch(search.value);
			// 自建入口不分类，只在「全部服务商」中出现
			const customEntries = ([
				['custom', this.text.customEndpoint, this.text.customEndpointDescription, 'plug'],
				['local', this.text.localModel, this.text.localModelDescription, 'server'],
			] as const).filter(([, name, detail]) => `${name} ${detail}`.toLowerCase().includes(query));
			for (const [kind, name, detail, icon] of category === 'all' ? customEntries : []) {
				const card = createCard(name, detail, (tile) => { createHostIcon(tile, icon, drawIcon, 'md'); }, () => openCustom(kind));
				card.setAttribute('aria-label', name);
			}
			const matched = groups.flatMap(group => {
				const match = lookup.find(group, query);
				return match ? [{ ...group, ...match }] : [];
			});
			const visible = matched.filter((group) => category === 'all'
				|| providerCategory(group.providers[0]?.id ?? group.id) === category);
			for (const tab of tabs) {
				const total = tab.id === 'all'
					? matched.length + customEntries.length
					: matched.filter((group) => providerCategory(group.providers[0]?.id ?? group.id) === tab.id).length;
				tab.count.setText(String(total));
			}
			empty.hidden = visible.length > 0 || (category === 'all' && customEntries.length > 0);
			for (const group of visible) {
				const { provider, initialModelQuery } = group;
				const detail = group.providers.length > 1
					? this.text.providerEndpoints.replace('{count}', String(group.providers.length))
					: provider.id;
				const pick = () => {
					new ConfigureProviderModal(this.app, this.plugin, provider, this.text, {
						mode: 'new',
						variants: group.providers, initialModelQuery,
						settingsSignal: this.settingsSignal,
						onSaved: () => {
							this.onSaved();
							this.refresh();
						},
					}).open();
				};
				const card = createCard(group.label, detail, (tile) => paintProviderIcon(tile, provider.id, group.label), pick);
				card.setAttribute('aria-label', `${this.text.addProvider}: ${group.label}`);
			}
		};
		search.addEventListener('input', render);
		this.refresh = () => { lookup.clear(); render(); };
		render();
	}

	onClose(): void {
		this.settingsSignal?.removeEventListener('abort', this.closeOnSettingsLeave);
		this.unsubscribe?.();
		this.contentEl.empty();
	}
}
