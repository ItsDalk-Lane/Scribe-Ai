import { preserveDisclosurePosition } from '../ui/host/disclosurePosition';
import { App, ButtonComponent, DropdownComponent, Menu, Modal, Notice } from 'obsidian';
import { tr } from './locales/translate';
import { drawIcon } from '../ui/host/drawIcon';
import {
	createHostBadge, createHostButton, createHostDialogContainer, createHostIcon, createHostIconButton, createHostInput,
	createHostSegmentedRadio, createHostSegmentedRadioGroup,
} from '../ui/host/nativeControls';
import { setTooltip } from '../ui/host/tooltip';
import { makeSortable } from '../ui/host/sortable';
import { dialogClass } from '../ui/presentation';
import { createCredentialStore } from '../communication/credentials';
import { isOpenCodeProvider } from '../communication/openCodeModels';
import { modelReferences, confirmModelChanges } from './retrievalUi';
import { checkEmbeddings, embeddingTestError, renderEmbeddingFields } from './embeddingFields';
import { embeddingOptions, type EmbeddingOptions } from '../communication/embeddingProfiles';
import { embeddingRoute } from '../communication/embeddingConnection';
import { createModelService } from '../communication/providers';
import { supportsResponseSchema } from '../communication/modelFeatures';
import { nativeVideoFormat, videoTakesOnlyUrls } from '../communication/modelVideo';
import { mediaFields, mediaOptions, type MediaAdapter } from '../communication/mediaApi';
import { modelMediaAdapters } from '../communication/mediaRegistry';
import type ScribeAiPlugin from '../main';
import { reconcileDefaultModel } from '../orchestration/settings/modelAvailability';
import { arkMediaModelType, knownMediaModelType, resolveImageOptions, resolveMediaVoice, resolveSpeechRecognitionOptions, resolveSpeechSynthesisOptions,
	resolveVideoOptions } from '../orchestration/settings/mediaSettings';
import { isThinkingLevel, THINKING_LEVEL_PRESETS } from '../orchestration/settings/thinking';
import { queryCatalog } from '../orchestration/storage/modelCatalogStore';
import type { ConfiguredModelType, ModelCatalogResult, ModelInputModality, ModelOverride, ModelProviderInfo, ModelService } from '../types';
import { modelCatalogAddress, modelDetailsForConnection } from './modelCapabilityIcons';
import { ARK_MEDIA_CONNECTIONS, formField, renderMediaModelFields, renderProviderMediaFields, type MediaModelFields } from './modelConfigFields';
import { applyModelDraft, prefillModelConfiguration, type ModelDraftChange } from './modelDraft';
import type { UiText } from './uiText';

const CONTEXT_PRESETS = [128000, 200000, 256000, 400000, 512000, 1000000];
const OUTPUT_PRESETS = [16000, 32000, 64000, 128000, 256000];
const INPUT_CHOICES = [['image', 'eye'], ['video', 'video'], ['pdf', 'file-text']] as const;
const MANUAL_MODEL_TYPES = [['text', 'type'], ['image', 'image'], ['video', 'video'], ['speech-synthesis', 'audio-lines'],
	['speech-recognition', 'mic'], ['embedding', 'boxes'], ['rerank', 'arrow-up-down']] as const;
const MODEL_TYPE_CHOICES = [...MANUAL_MODEL_TYPES, ['audio', 'audio-lines'], ['other', 'box']] as const;
type ModelConfiguration = ReturnType<typeof prefillModelConfiguration>;
type ModelCapability = 'reasoning' | 'tools' | 'structuredOutput';
type ModelConfigOptions = {
	onSaved: () => void;
	settingsSignal?: AbortSignal;
	catalog?: ModelCatalogResult;
	/** 从服务商弹窗打开时，模型修改随服务商一并保存或取消 */
	draft?: {
		models: string[];
		overrides: Record<string, ModelOverride>;
		save: (change: ModelDraftChange) => void;
	};
	providerBaseUrl?: string;
	providerProtocol?: string;
	providerCredentialId?: string;
	customProvider?: { label: string; baseUrl: string; protocol: string };
};

function formatTokens(tokens: number): string {
	if (!tokens) return '—';
	if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
	return `${Math.round(tokens / 1000)}K`;
}

function setPressed(button: HTMLButtonElement, pressed: boolean): void {
	button.setAttribute('aria-pressed', String(pressed));
	button.setAttribute('data-variant', pressed ? 'primary' : 'default');
}

function describeControl(element: HTMLElement, description: string): void {
	setTooltip(element, description);
	element.setAttribute('aria-description', description);
}

export class ScribeModelConfigModal extends Modal {
	private draftModel: string;
	private draftType: ConfiguredModelType;
	private readonly embeddingDrafts = new Map<string, EmbeddingOptions>();

	private embeddingDraft() {
		const key = this.typeRoute();
		let draft = this.embeddingDrafts.get(key);
		if (!draft) {
			draft = embeddingOptions(this.provider.id, this.draftModel, this.draftModel === this.model ? this.savedOverride?.embedding : undefined,
				this.draftBaseUrl || this.catalogSource.baseUrl);
			this.embeddingDrafts.set(key, draft);
		}
		return draft;
	}

	private validDraft() {
		if (this.draftType !== 'embedding') return true;
		const invalid = this.contentEl.querySelector<HTMLInputElement>('input:invalid');
		if (!invalid) return true;
		invalid.reportValidity();
		return false;
	}

	private testLabel() {
		return this.draftType === 'embedding' ? tr('embedding-test') : this.text.testConnection;
	}
	private confirmedType?: ConfiguredModelType;
	private readonly manualTypes = new Map<string, ConfiguredModelType>();
	private readonly fixedMediaType: keyof typeof ARK_MEDIA_CONNECTIONS | undefined;
	private readonly mediaProfiles: readonly MediaAdapter[];
	private readonly draftProviderMedia: NonNullable<ModelOverride['mediaOptions']>;
	private readonly draftMedia: MediaModelFields;
	private draftBaseUrl: string;
	private draftProtocol: string;
	private readonly draftOverride: ModelOverride;
	private configuration: ModelConfiguration;
	private automatic: ModelConfiguration;
	private readonly draftService: ModelService;
	private testController: AbortController | null = null;
	private testCatalog?: ModelCatalogResult;
	private thinkingMenu?: Menu;
	private disposeThinking?: () => void;
	private unsubscribeProtocols?: () => void;
	private readonly closeForSettings = () => this.close();

	static async openFor(
		app: App, plugin: ScribeAiPlugin, provider: ModelProviderInfo, model: string, text: UiText, options: ModelConfigOptions,
	): Promise<void> {
		const { settings, communication } = plugin.services;
		const custom = options.customProvider ?? settings.customProviders[provider.id];
		const baseUrl = options.providerBaseUrl ?? (settings.communication.baseUrls[provider.id] || custom?.baseUrl || provider.baseUrl);
		const protocol = options.providerProtocol ?? (settings.communication.protocols[provider.id] || custom?.protocol || provider.protocol);
		const catalogAddress = modelCatalogAddress(provider, baseUrl, Boolean(custom));
		const credentialId = options.providerCredentialId ?? settings.communication.credentialIds[provider.id];
		const readCatalog = async () => {
			const result = await communication.modelCatalog.read(provider.id, catalogAddress, credentialId,
				custom || protocol !== provider.protocol ? protocol : '');
			return result && result.source !== 'bundled' && !result.stale ? result : options.catalog ?? result;
		};
		const catalog = await readCatalog().catch(() => undefined);
		if (options.settingsSignal?.aborted) return;
		const source = {
			baseUrl, protocol, catalogAddress, catalog,
			overrides: options.draft?.overrides ?? settings.modelOverrides[provider.id], readCatalog,
		};
		new ScribeModelConfigModal(app, plugin, provider, model, text, options, source).open();
	}

	private constructor(
		app: App,
		private plugin: ScribeAiPlugin,
		private provider: ModelProviderInfo,
		private model: string,
		private text: UiText,
		private options: ModelConfigOptions,
		private catalogSource: Parameters<typeof modelDetailsForConnection>[2] & { readCatalog: () => Promise<ModelCatalogResult | undefined> },
	) {
		super(app);
		const { override, bundled, details } = modelDetailsForConnection(provider, model, catalogSource);
		this.savedOverride = override;
		this.draftOverride = { ...override, ...(override?.capabilities && { capabilities: { ...override.capabilities } }) };
		this.fixedMediaType = arkMediaModelType(provider.id, model);
		this.mediaProfiles = modelMediaAdapters(provider.id, model);
		this.draftProviderMedia = Object.fromEntries(Object.entries(override?.mediaOptions ?? {}).map(([kind, values]) => [kind, { ...values }]));
		this.draftMedia = {
			imageDefaults: { ...override?.imageDefaults },
			videoDefaults: { ...override?.videoDefaults },
			voice: override?.voice,
			speechSynthesis: override?.speechSynthesis && { ...override.speechSynthesis },
			speechRecognition: override?.speechRecognition && { ...override.speechRecognition },
		};
		// 能否关闭推理以官方资料为准，与实际发送共用同一判断。
		const off = this.plugin.services.communication.models.thinkingOffSupport?.(provider.id, model);
		this.configuration = prefillModelConfiguration(override, details, bundled, off);
		this.automatic = prefillModelConfiguration(undefined, details, bundled, off);
		this.draftModel = model;
		this.draftBaseUrl = override?.baseUrl ?? '';
		this.draftProtocol = override?.protocol?.trim() ?? '';
		const savedType = override?.type;
		if (savedType && MANUAL_MODEL_TYPES.some(([type]) => type === savedType)) this.manualTypes.set(this.typeRoute(), savedType);
		this.confirmedType = knownMediaModelType(provider.id, model);
		this.draftType = this.confirmedType ?? this.manualTypes.get(this.typeRoute()) ?? 'text';
		this.draftService = this.createDraftService();
	}

	private readonly savedOverride?: ModelOverride;

	private typeRoute(): string {
		return JSON.stringify([this.draftModel, this.draftBaseUrl.trim().replace(/\/+$/u, ''), this.draftProtocol]);
	}

	onOpen(): void {
		this.options.settingsSignal?.addEventListener('abort', this.closeForSettings, { once: true });
		this.modalEl.addClass('scribe-model-config-modal');
		this.contentEl.addClass('scribe-dialog-content', 'scribe-ui-host-fields');
		this.render();
	}

	onClose(): void {
		this.options.settingsSignal?.removeEventListener('abort', this.closeForSettings);
		this.thinkingMenu?.hide();
		this.testController?.abort();
		this.testController = null;
		this.testCatalog = undefined;
		this.catalogSource.catalog = undefined;
		this.options.catalog = undefined;
		this.unsubscribeProtocols?.();
		this.unsubscribeProtocols = undefined;
		this.disposeThinking?.();
		this.disposeThinking = undefined;
		this.contentEl.empty();
	}

	/** 自动连接值只在界面提示，显式填写的协议和地址才保存为覆盖项。 */
	private currentOverride(): ModelOverride {
		const override: ModelOverride = this.draftType === 'embedding' ? {} : { ...(this.draftType === 'text' ? this.draftOverride : this.savedOverride) };
		delete override.embedding;
		if (override.capabilities && Object.keys(override.capabilities).length) override.capabilities = { ...override.capabilities };
		else delete override.capabilities;
		delete override.type;
		const manualType = this.manualTypes.get(this.typeRoute());
		if (!this.confirmedType && manualType) override.type = manualType;
		if (this.draftType === 'embedding') {
			override.type = 'embedding';
			override.embedding = embeddingOptions(this.provider.id, this.draftModel, this.embeddingDraft(), this.draftBaseUrl || this.catalogSource.baseUrl);
		}
		delete override.baseUrl;
		delete override.protocol;
		const baseUrl = this.draftBaseUrl.trim();
		if (baseUrl) override.baseUrl = baseUrl;
		if (this.draftProtocol) override.protocol = this.draftProtocol;
		return override;
	}

	private savedMediaFields(): ModelOverride {
		const type = this.fixedMediaType;
		if (type === 'image') {
			const imageDefaults = resolveImageOptions(this.draftModel, this.draftMedia.imageDefaults);
			return Object.keys(imageDefaults).length ? { imageDefaults } : {};
		}
		if (type === 'video') {
			const videoDefaults = resolveVideoOptions(this.draftModel, this.draftMedia.videoDefaults);
			return Object.keys(videoDefaults).length ? { videoDefaults } : {};
		}
		if (type === 'speech-synthesis') {
			const voice = resolveMediaVoice(this.draftMedia.voice);
			const speechSynthesis = resolveSpeechSynthesisOptions(this.draftMedia.speechSynthesis);
			const customized = JSON.stringify(speechSynthesis) !== JSON.stringify(resolveSpeechSynthesisOptions());
			return { ...(voice && { voice }), ...(customized && { speechSynthesis }) };
		}
		if (type === 'speech-recognition') {
			const speechRecognition = resolveSpeechRecognitionOptions(this.draftMedia.speechRecognition);
			if (JSON.stringify(speechRecognition) !== JSON.stringify(resolveSpeechRecognitionOptions())) return { speechRecognition };
		}
		return {};
	}

	private render(): void {
		this.contentEl.empty();
		const layout = createHostDialogContainer(this.contentEl);
		const header = layout.createDiv({ cls: 'scribe-model-config-header' });
		const heading = header.createDiv({ cls: 'scribe-dialog-heading' });
		const title = heading.createDiv({ cls: 'scribe-dialog-title' });
		title.createEl('h2', { cls: dialogClass('heading'), text: `${this.text.modelConfiguration} · ${this.draftModel}` });
		const status = title.createSpan({ cls: 'scribe-connection-status' });
		const label = this.plugin.services.settings.communication.providerNames[this.provider.id] ?? this.provider.label;
		heading.createDiv({ cls: 'scribe-dialog-muted', text: label });
		const testButton = new ButtonComponent(header).setButtonText(this.testLabel());
		testButton.onClick(() => {
			refreshConnection();
			if (this.validDraft()) void this.testConnection(testButton, status);
		});

		const scroll = layout.createDiv({ cls: dialogClass('body', 'scribe-dialog-scroll scribe-model-config-body') });
		const fields = scroll.createDiv({ cls: 'scribe-dialog-fields' });

		const modelControl = formField(fields, this.text.modelId);
		const modelInput = createHostInput(modelControl, { type: 'text', value: this.draftModel }, 'scribe-full-input');
		modelInput.setAttribute('aria-label', this.text.modelId);
		modelInput.placeholder = this.text.enterModelId;
		modelInput.readOnly = this.fixedMediaType !== undefined || this.mediaProfiles.length > 0;
		modelInput.addEventListener('input', () => {
			this.draftModel = modelInput.value.trim();
			refreshConnection();
		});

		const typeName = `scribe-model-type-${crypto.randomUUID()}`;
		const baseUrlLabelId = typeName + '-address';
		const baseUrlControl = formField(fields, this.text.baseUrl, false, baseUrlLabelId);
		let mediaEndpoint = '';
		if (!this.fixedMediaType && this.mediaProfiles[0]) {
			try { mediaEndpoint = this.mediaProfiles[0].endpoint({ model: this.draftModel, baseUrl: this.draftBaseUrl || this.catalogSource.catalogAddress }); }
			catch { /* 需要账号或部署地址的模型可以在此填写。 */ }
		}
		const baseUrlInput = createHostInput(baseUrlControl, {
			type: 'text',
			value: this.fixedMediaType ? ARK_MEDIA_CONNECTIONS[this.fixedMediaType].address : this.draftBaseUrl,
		}, 'scribe-full-input scribe-model-config-address');
		if (mediaEndpoint) baseUrlInput.placeholder = mediaEndpoint;
		baseUrlInput.setAttribute('aria-label', this.text.baseUrl);
		baseUrlInput.setAttribute('aria-labelledby', baseUrlLabelId);
		baseUrlInput.readOnly = this.fixedMediaType !== undefined;
		baseUrlInput.addEventListener('input', () => {
			this.draftBaseUrl = baseUrlInput.value;
			refreshConnection();
		});

		const protocols = [...this.provider.protocols];
		if (this.draftProtocol && !protocols.includes(this.draftProtocol)) protocols.push(this.draftProtocol);
		const protocolControl = formField(fields, this.text.protocol);
		const protocolDropdown = new DropdownComponent(protocolControl);
		protocolDropdown.selectEl.setAttribute('aria-label', this.text.protocol);
		if (this.fixedMediaType) {
			const { protocol } = ARK_MEDIA_CONNECTIONS[this.fixedMediaType];
			protocolDropdown.addOption(protocol, protocol).setValue(protocol).setDisabled(true);
		} else if (this.mediaProfiles.length) {
			protocolDropdown.addOption('media-api', 'Media API').setValue('media-api').setDisabled(true);
		} else {
			protocolDropdown.addOption('', this.text.modelProtocolUnknown);
			for (const option of protocols) protocolDropdown.addOption(option, option);
			protocolDropdown.setValue(this.draftProtocol).onChange((value) => {
				this.draftProtocol = value;
				refreshConnection();
			});
		}
		const connectionHint = fields.createDiv({ cls: 'scribe-dialog-muted', attr: { role: 'status' } });
		const typeLabelId = typeName + '-label';
		const typeControl = formField(fields, this.text.modelType, true, typeLabelId);
		const typeGroup = createHostSegmentedRadioGroup(typeControl, typeName, typeLabelId);
		typeGroup.setAttribute('aria-label', this.text.modelType);
		const typeHint = typeControl.createDiv({ cls: 'scribe-dialog-muted' });
		const typeFields = fields.createDiv({ cls: 'scribe-dialog-fields' });
		let structuredOutputButton: HTMLButtonElement | undefined;
		let structuredOutputStatus: HTMLElement | undefined;
		let videoHint: HTMLElement | undefined;
		let syncTextFields: (() => void) | undefined;
		let lastConnection = '';
		const refreshConnection = () => {
			const { details, bundled } = modelDetailsForConnection(this.provider, this.draftModel, {
				...this.catalogSource, overrides: { [this.draftModel]: { baseUrl: this.draftBaseUrl.trim(), protocol: this.draftProtocol } },
			});
			this.confirmedType = this.draftService.modelType?.(this.provider.id, this.draftModel);
			this.draftType = this.confirmedType ?? this.manualTypes.get(this.typeRoute()) ?? 'text';
			const sameConnection = !this.options.draft && this.draftModel === this.model
				&& this.draftBaseUrl === (this.savedOverride?.baseUrl ?? '') && this.draftProtocol === (this.savedOverride?.protocol?.trim() ?? '');
			const off = this.draftService.thinkingOffSupport?.(this.provider.id, this.draftModel)
				?? (sameConnection ? this.plugin.services.communication.models.thinkingOffSupport?.(this.provider.id, this.draftModel) : undefined);
			this.automatic = prefillModelConfiguration(undefined, details, bundled, off);
			this.configuration = prefillModelConfiguration(this.draftOverride, details, bundled, off);
			syncModelType();
			syncTypeReset();
			const canTest = this.draftType === 'text' || this.draftType === 'embedding';
			testButton.buttonEl.toggleClass('scribe-hidden', !canTest);
			status.toggleClass('scribe-hidden', !canTest);
			if (this.fixedMediaType) {
				connectionHint.toggleClass('scribe-hidden', true);
				return;
			}
			if (this.mediaProfiles.length) {
				try {
					connectionHint.setText(this.mediaProfiles.map((profile) => profile.endpoint({
						model: this.draftModel, baseUrl: this.draftBaseUrl.trim() || this.catalogSource.catalogAddress,
					})).filter((address, index, addresses) => addresses.indexOf(address) === index).join(' · '));
				} catch (error) {
					connectionHint.setText(error instanceof Error ? error.message : '');
				}
				return;
			}
			syncTextFields?.();
			const connection = this.draftService.modelConnection(this.provider.id, this.draftModel);
			const available = supportsResponseSchema(connection.api, connection.baseUrl, this.draftModel);
			const evidence = details?.evidence?.structuredOutput;
			const labels = this.text.capabilityStatus;
			const manual = this.draftOverride.capabilities?.structuredOutput !== undefined;
			const schemaStatus = manual ? labels.manual : evidence?.conflict ? labels.conflict
				: details?.structuredOutput === true ? labels.supported : details?.structuredOutput === false ? labels.unsupported
					: details?.jsonOutput === true ? labels.jsonOnly : labels.unknown;
			const notice = !manual && details?.structuredOutput === true && !available ? this.text.capabilityConnectionUnsupported : schemaStatus;
			structuredOutputStatus?.setText(notice);
			if (structuredOutputButton) describeControl(structuredOutputButton, [schemaStatus, evidence?.source, evidence?.checkedAt,
				connection.issue || available ? '' : this.text.capabilityConnectionUnsupported].filter(Boolean).join(' · '));
			const videoFormat = nativeVideoFormat(connection, this.draftModel);
			videoHint?.setText(this.configuration.input.includes('video') ? videoTakesOnlyUrls(videoFormat) ? this.text.capabilityStatus.videoUrl
				: videoFormat ? '' : this.text.capabilityConnectionUnsupported : '');
			const key = JSON.stringify([this.draftModel, this.draftType, this.draftProtocol, connection, this.draftType === 'embedding' && this.embeddingDraft()]);
			if (key === lastConnection) return;
			lastConnection = key;
			this.testController?.abort();
			this.testController = null;
			this.testCatalog = undefined;
			status.setText('');
			status.className = canTest ? 'scribe-connection-status' : 'scribe-connection-status scribe-hidden';
			testButton.setButtonText(this.testLabel());
			testButton.setDisabled(!this.draftModel || Boolean(connection.issue));
			const automatic = protocolDropdown.selectEl.options[0];
			const route = this.draftType === 'embedding'
				? embeddingRoute(this.provider.id, this.draftModel, connection, this.embeddingDraft()) : undefined;
			protocolDropdown.setDisabled(!!route && !this.draftProtocol && !this.options.customProvider
				&& !this.plugin.services.settings.customProviders[this.provider.id]);
			if (automatic) automatic.text = this.draftProtocol ? this.text.modelProtocolAuto
				: connection.api ? this.text.modelProtocolAutomatic.replace('{protocol}', () => route?.api ?? connection.api)
					: this.text.modelProtocolUnknown;
			baseUrlInput.placeholder = connection.addressFromAuth
				? this.text.modelAddressFromAuth : connection.baseUrl || this.text.modelAddressUnknown;
			describeControl(baseUrlInput, connection.baseUrl);
			connectionHint.setText(connection.issue ? this.text.modelConnectionIssues[connection.issue] : '');
			connectionHint.toggleClass('scribe-hidden', !connection.issue);
		};
		const resetControl = (container: HTMLElement, label: string, isManual: () => boolean, clear: () => void, focus: () => HTMLElement | undefined) => {
			const button = createHostButton(container, '', 'ghost', 'sm');
			button.setText(this.text.modelRestoreAutomatic);
			button.setAttribute('aria-label', this.text.modelRestoreFieldAutomatic.replace('{field}', () => label));
			button.addEventListener('click', () => {
				clear();
				refreshConnection();
				(focus() ?? modelInput).focus();
			});
			return () => button.toggleClass('scribe-hidden', !isManual());
		};
		const syncTypeReset = resetControl(typeControl, this.text.modelType, () => !this.confirmedType && this.manualTypes.has(this.typeRoute()),
			() => { this.manualTypes.delete(this.typeRoute()); }, () => typeGroup.querySelector<HTMLInputElement>('input:checked:not(:disabled)') ?? undefined);
		const renderTypeFields = () => {
			typeFields.empty();
			structuredOutputButton = undefined;
			structuredOutputStatus = undefined;
			videoHint = undefined;
			syncTextFields = undefined;
			if (this.fixedMediaType) {
				renderMediaModelFields(typeFields, this.draftModel, this.fixedMediaType, this.draftMedia);
			}
			for (const profile of this.mediaProfiles) renderProviderMediaFields(typeFields, profile, this.draftModel, this.draftProviderMedia);
			if (this.fixedMediaType || this.mediaProfiles.length) return;
			if (this.draftType === 'embedding') {
				renderEmbeddingFields(typeFields, this.provider.id, this.draftModel, this.draftBaseUrl || this.catalogSource.baseUrl,
					this.embeddingDraft(), refreshConnection);
				const refs = modelReferences(this.plugin, this.provider.id, this.draftModel);
				if (refs) typeFields.createDiv({ cls: 'scribe-dialog-muted', text: tr('source-model-users', refs) });
				return;
			}
			if (this.draftType !== 'text') {
				typeFields.createDiv({ text: this.text.modelTypeUnavailable, cls: 'scribe-dialog-muted' });
				return;
			}
			const contextControl = formField(typeFields, this.text.contextWindow, true);
			const context = this.numberControl(contextControl, CONTEXT_PRESETS, this.configuration.contextWindow, this.text.contextWindow,
				this.text.contextWindowPlaceholder, this.text.modelLimitUnknownPlaceholder, (value) => {
					this.draftOverride.contextWindow = value;
					refreshConnection();
				});
			const outputControl = formField(typeFields, this.text.maxOutputTokens, true);
			const output = this.numberControl(outputControl, OUTPUT_PRESETS, this.configuration.maxTokens, this.text.maxOutputTokens,
				this.text.maxOutputTokensPlaceholder, this.text.modelLimitUnknownPlaceholder, (value) => {
					this.draftOverride.maxTokens = value;
					refreshConnection();
				});
			const syncContextReset = resetControl(contextControl, this.text.contextWindow, () => this.draftOverride.contextWindow !== undefined,
				() => { delete this.draftOverride.contextWindow; }, () => context.input);
			const syncOutputReset = resetControl(outputControl, this.text.maxOutputTokens, () => this.draftOverride.maxTokens !== undefined,
				() => { delete this.draftOverride.maxTokens; }, () => output.input);

			const modalityLabelId = typeName + '-modalities';
			const inputControl = formField(typeFields, this.text.inputModality, true, modalityLabelId);
			const syncInputButtons = this.renderInputModalities(inputControl, modalityLabelId, refreshConnection);
			videoHint = inputControl.createDiv({ cls: 'scribe-dialog-muted' });
			const syncInputReset = resetControl(inputControl, this.text.inputModality, () => this.draftOverride.input !== undefined,
				() => { delete this.draftOverride.input; }, () => inputControl.querySelector('button') ?? undefined);

			const capabilitiesLabelId = typeName + '-capabilities';
			const capsControl = formField(typeFields, this.text.capabilities, true, capabilitiesLabelId);
			const capsGroup = capsControl.createDiv({
				cls: 'scribe-choice-group', attr: { role: 'group', 'aria-labelledby': capabilitiesLabelId },
			});
			const capItems: Array<{ key: ModelCapability; label: string }> = [
				{ key: 'reasoning', label: this.text.capabilityReasoning },
				{ key: 'tools', label: this.text.capabilityTools },
				{ key: 'structuredOutput', label: this.text.capabilityStructuredOutput },
			];
			const syncCapabilities = capItems.map((item) => {
				const button = createHostButton(capsGroup, '', 'default', 'sm');
				const buttonLabel = button.createSpan({ text: item.label });
				if (item.key === 'structuredOutput') {
					buttonLabel.id = typeName + '-schema';
					button.setAttribute('aria-labelledby', buttonLabel.id);
					structuredOutputButton = button;
					structuredOutputStatus = capsControl.createDiv({ cls: 'scribe-dialog-muted', attr: { 'aria-label': item.label } });
				}
				button.addEventListener('click', () => {
					(this.draftOverride.capabilities ??= {})[item.key] = !this.configuration[item.key];
					refreshConnection();
				});
				const syncReset = resetControl(capsGroup, item.label, () => this.draftOverride.capabilities?.[item.key] !== undefined,
					() => { if (this.draftOverride.capabilities) delete this.draftOverride.capabilities[item.key]; }, () => button.disabled ? undefined : button);
				return () => {
					button.disabled = item.key === 'reasoning' && this.configuration.requiresReasoning;
					setPressed(button, this.configuration[item.key]);
					syncReset();
				};
			});

			const thinkingControl = formField(typeFields, this.text.thinkingLevel, true);
			const thinkingRow = thinkingControl.parentElement;
			const thinking = this.renderThinkingPicker(thinkingControl, refreshConnection);
			const syncThinkingReset = resetControl(thinkingControl, this.text.thinkingLevel,
				() => this.draftOverride.thinkingLevels !== undefined || this.draftOverride.thinkingLevel !== undefined, () => {
					delete this.draftOverride.thinkingLevels;
					delete this.draftOverride.thinkingLevel;
					delete this.draftOverride.literalThinkingLevels;
				}, () => thinking.trigger);
			syncTextFields = () => {
				context.sync(this.configuration.contextWindow);
				output.sync(this.configuration.maxTokens);
				syncContextReset();
				syncOutputReset();
				syncInputButtons();
				syncInputReset();
				syncCapabilities.forEach((sync) => sync());
				thinkingRow?.toggleClass('scribe-hidden', !this.configuration.reasoning);
				thinking.sync();
				syncThinkingReset();
			};
		};
		let renderedType: string | undefined;
		let renderedConfirmedType: ConfiguredModelType | undefined;
		const modelTypeRadios = new Map<ConfiguredModelType, HTMLInputElement>();
		const syncModelType = () => {
			if (!modelTypeRadios.size || this.confirmedType !== renderedConfirmedType) {
				renderedConfirmedType = this.confirmedType;
				typeGroup.empty();
				modelTypeRadios.clear();
				const choices = this.confirmedType
					? MODEL_TYPE_CHOICES.filter(([type]) => type === this.confirmedType)
					: MANUAL_MODEL_TYPES;
				for (const [type, icon] of choices) {
					const { input, content } = createHostSegmentedRadio(typeGroup, type, this.text.modelTypeLabels[type]);
					content.prepend(createHostIcon(content, icon, drawIcon));
					content.id = typeName + '-' + type;
					input.setAttribute('aria-labelledby', content.id);
					input.disabled = Boolean(this.confirmedType);
					const select = () => {
						if (this.confirmedType) return;
						this.manualTypes.set(this.typeRoute(), type);
						refreshConnection();
					};
					input.addEventListener('click', () => {
						if (this.draftType === type) select();
					});
					input.addEventListener('change', () => {
						if (input.checked) select();
					});
					// 显式选中默认的文字类型同样会记住当前连接的人工判断。
					input.addEventListener('keydown', (event) => {
						if (event.key !== ' ' || !input.checked || input.disabled) return;
						event.preventDefault();
						if (!event.repeat) select();
					});
					modelTypeRadios.set(type, input);
				}
				typeHint.setText(this.confirmedType ? this.text.modelTypeConfirmed : this.text.modelTypeManual);
			}
			for (const [type, input] of modelTypeRadios) input.checked = this.draftType === type;
			const renderKey = this.draftType === 'embedding' ? 'embedding:' + this.typeRoute() : this.draftType;
			if (renderedType === renderKey) return;
			renderedType = renderKey;
			renderTypeFields();
		};
		this.unsubscribeProtocols?.();
		let catalogRevision = 0;
		const unsubscribe = this.plugin.services.communication.modelCatalog.subscribeProtocols(() => {
			const revision = ++catalogRevision;
			void this.catalogSource.readCatalog().then((catalog) => {
				if (revision !== catalogRevision) return;
				this.catalogSource.catalog = catalog;
				refreshConnection();
			}).catch(() => {});
		});
		this.unsubscribeProtocols = () => {
			catalogRevision++;
			unsubscribe();
		};
		refreshConnection();

		const footer = layout.createDiv({ cls: 'scribe-model-config-footer' });
		const actions = footer.createDiv({ cls: dialogClass('actions') });
		new ButtonComponent(actions).setButtonText(this.text.cancel).onClick(() => this.close());
		new ButtonComponent(actions).setCta().setButtonText(this.text.save).onClick(() => void this.save());
	}

	private renderInputModalities(container: HTMLElement, labelId: string, onChange: () => void): () => void {
		const choices = container.createDiv({
			cls: 'scribe-choice-group', attr: { role: 'group', 'aria-labelledby': labelId, 'aria-label': this.text.inputModality },
		});
		const updates: (() => void)[] = [];
		for (const [modality, icon] of INPUT_CHOICES) {
			const button = createHostButton(choices, '', 'default', 'sm');
			createHostIcon(button, icon, drawIcon);
			button.createSpan({ text: this.text.modelCapabilityLabels[icon] });
			const sync = () => setPressed(button, this.configuration.input.includes(modality));
			sync();
			updates.push(sync);
			button.addEventListener('click', () => {
				const selected = new Set<ModelInputModality>(this.configuration.input);
				if (!selected.delete(modality)) selected.add(modality);
				this.draftOverride.input = [...selected];
				onChange();
			});
		}
		return () => updates.forEach((update) => update());
	}

	private renderThinkingPicker(container: HTMLElement, onChange: () => void) {
		const chips = container.createDiv({ cls: 'scribe-thinking-chips' });
		const trigger = createHostIconButton(chips, 'plus', this.text.addThinkingLevel, drawIcon, 'scribe-thinking-add');
		trigger.setAttribute('aria-expanded', 'false');
		setTooltip(trigger, this.text.addThinkingLevel);
		const panel = container.createDiv({ cls: 'scribe-thinking-editor scribe-hidden' });
		const presets = panel.createDiv({ cls: 'scribe-thinking-chips' });
		const entry = panel.createDiv({ cls: 'scribe-thinking-entry' });
		const input = createHostInput(entry, { type: 'text', attr: { spellcheck: 'false', autocapitalize: 'off' } });
		input.placeholder = this.text.customThinkingLevel;
		input.setAttribute('aria-label', this.text.customThinkingLevel);
		const add = createHostButton(entry, '');
		add.setText(this.text.add);
		const setOpen = (open: boolean) => {
			panel.toggleClass('scribe-hidden', !open);
			trigger.setAttribute('aria-expanded', String(open));
			if (open) (presets.querySelector('button') ?? input).focus({ preventScroll: true });
		};
		const availableThinking = () => THINKING_LEVEL_PRESETS.filter((level) => (level !== 'off' && level !== 'minimal')
			|| (level === 'off' && !this.configuration.requiresReasoning) || this.configuration.thinkingLevels.includes(level));
		const setLevels = (levels: string[]) => {
			this.draftOverride.thinkingLevels = levels;
			delete this.draftOverride.thinkingLevel;
			if (this.automatic.literalThinkingLevels || levels.join() !== this.automatic.thinkingLevels.join()) this.draftOverride.literalThinkingLevels = true;
			else delete this.draftOverride.literalThinkingLevels;
			onChange();
		};
		const append = (level: string) => {
			if (!isThinkingLevel(level) || this.configuration.thinkingLevels.includes(level)
				|| ((level === 'off' || level === 'minimal') && !availableThinking().includes(level))) {
				input.setCustomValidity(this.text.invalidThinkingLevel);
				input.reportValidity();
				return;
			}
			setLevels([...this.configuration.thinkingLevels, level]);
			input.value = '';
			setOpen(false);
			trigger.focus();
		};
		/** 档位顺序决定聊天里滑块的顺序：落到目标档的位置上，向左在目标之前，向右在目标之后。 */
		const move = (level: string, index: number) => {
			if (this.configuration.thinkingLevels.indexOf(level) === index) return;
			const levels = this.configuration.thinkingLevels.filter((item) => item !== level);
			levels.splice(index, 0, level);
			setLevels(levels);
			chips.querySelector<HTMLElement>(`.scribe-thinking-reorder[data-thinking-level="${level}"]`)?.focus();
		};
		// 拖动排序：横向标签，空位整枚不可见；松手且位置变化时，把被拖的档位移到落点上原来那一档的位置。
		const levelOf = (element: HTMLElement) => element.querySelector<HTMLElement>('.scribe-thinking-reorder')?.dataset.thinkingLevel;
		this.disposeThinking?.();
		this.disposeThinking = makeSortable(chips, {
			item: '.scribe-thinking-chip', handle: '.scribe-thinking-reorder', axis: 'x', hole: 'hidden', end: '.scribe-thinking-add',
			keymap: this.app.keymap,
			onReorder: (moved, target) => {
				const level = levelOf(moved), index = this.configuration.thinkingLevels.indexOf(levelOf(target) ?? '');
				if (level && index >= 0) move(level, index);
			},
		});
		let rendered = '';
		const sync = () => {
			const levels = this.configuration.thinkingLevels;
			const available = availableThinking();
			const key = JSON.stringify([levels, available]);
			if (key === rendered) return;
			rendered = key;
			chips.querySelectorAll('.scribe-thinking-chip').forEach((chip) => chip.remove());
			presets.empty();
			const single = levels.length === 1;
			for (const [index, level] of levels.entries()) {
				const chip = createHostBadge(chips, 'neutral', 'scribe-thinking-chip');
				chips.insertBefore(chip, trigger);
				// 与 MCP 服务列表一致：拖动手柄排序，键盘和触屏从手柄菜单里左右移动。
				const grip = createHostIconButton(chip, 'grip-vertical', this.text.thinkingReorder.replace('{level}', () => level),
					drawIcon, 'scribe-thinking-reorder', 'sm');
				grip.setAttribute('aria-haspopup', 'menu');
				grip.dataset.thinkingLevel = level;
				grip.disabled = single;
				grip.addEventListener('click', () => {
					this.thinkingMenu?.hide();
					const menu = this.thinkingMenu = new Menu();
					for (const [step, label, icon] of [[-1, this.text.thinkingMoveEarlier, 'arrow-left'],
						[1, this.text.thinkingMoveLater, 'arrow-right']] as const) {
						menu.addItem((item) => item.setTitle(label).setIcon(icon).setDisabled(!levels[index + step])
							.onClick(() => move(level, index + step)));
					}
					menu.onHide(() => { if (this.thinkingMenu === menu) this.thinkingMenu = undefined; });
					const bounds = grip.getBoundingClientRect();
					menu.showAtPosition({ x: bounds.left, y: bounds.bottom }, grip.ownerDocument);
				});
				chip.createSpan({ text: level });
				const label = this.text.removeThinkingLevel.replace('{level}', () => level);
				const remove = createHostIconButton(chip, 'x', label, drawIcon, '', 'sm');
				remove.disabled = single;
				setTooltip(remove, label);
				remove.addEventListener('click', () => {
					setLevels(levels.filter((item) => item !== level));
					trigger.focus();
				});
			}
			for (const level of available.filter((level) => !levels.includes(level))) {
				const preset = createHostButton(presets, '', 'default', 'sm');
				preset.setText(level);
				preset.addEventListener('click', () => append(level));
			}
		};
		sync();
		trigger.addEventListener('click', () => preserveDisclosurePosition(trigger, () => setOpen(panel.hasClass('scribe-hidden'))));
		add.addEventListener('click', () => append(input.value.trim()));
		input.addEventListener('input', () => input.setCustomValidity(''));
		container.addEventListener('keydown', (event) => {
			if (event.isComposing || panel.hasClass('scribe-hidden')) return;
			if (event.key === 'Enter' && event.target === input) {
				event.preventDefault();
				append(input.value.trim());
			}
			if (event.key === 'Escape') {
				event.stopPropagation();
				setOpen(false);
				trigger.focus();
			}
		});
		return { trigger, sync };
	}

	/** 预设按钮一键填充 + 常驻输入框，存原始数值（128K 即 128000）；未知时留空并标明未知。 */
	private numberControl(
		container: HTMLElement, presets: number[], initial: number | undefined, label: string,
		placeholder: string, unknownPlaceholder: string, onChange: (value: number) => void,
	) {
		container.addClass('scribe-number-control');
		const presetsRow = container.createDiv({ cls: 'scribe-number-presets' });
		const input = createHostInput(container, {
			type: 'text', value: initial !== undefined ? String(initial) : '', attr: { inputmode: 'numeric', spellcheck: 'false' },
		}, 'scribe-full-input');
		const status = container.createDiv({ cls: 'scribe-dialog-muted' });
		const updateStatus = (value: number | undefined) => {
			const unknown = value === undefined;
			input.setAttrs({ placeholder: unknown ? unknownPlaceholder : placeholder, 'aria-label': label });
			status.setText(unknown ? this.text.modelLimitUnknown : '');
			status.toggleClass('scribe-hidden', !unknown);
		};
		let current = initial;
		updateStatus(current);
		const apply = (value: number): boolean => {
			if (!Number.isSafeInteger(value) || value <= 0) return false;
			current = value;
			updateStatus(current);
			onChange(value);
			return true;
		};
		for (const preset of presets) {
			const button = createHostButton(presetsRow, 'scribe-number-preset', 'default', 'sm');
			button.setText(formatTokens(preset));
			button.addEventListener('click', () => {
				input.value = String(preset);
				apply(preset);
			});
		}
		input.addEventListener('input', () => apply(Math.floor(Number(input.value))));
		input.addEventListener('change', () => {
			const value = Math.floor(Number(input.value));
			input.value = apply(value) ? String(value) : current !== undefined ? String(current) : '';
		});
		return { input, sync: (value: number | undefined) => {
			if (current === value) return;
			current = value;
			input.value = value !== undefined ? String(value) : '';
			updateStatus(value);
		} };
	}

	private createDraftService(): ModelService {
		const { settings, communication: { transport } } = this.plugin.services;
		const id = this.provider.id;
		const baseUrls = { ...settings.communication.baseUrls };
		const protocols = { ...settings.communication.protocols };
		if (this.options.providerBaseUrl !== undefined) {
			const address = this.options.providerBaseUrl.trim();
			if (address && address !== this.provider.baseUrl) baseUrls[id] = address;
			else delete baseUrls[id];
		}
		if (this.options.providerProtocol !== undefined) {
			const protocol = this.options.providerProtocol.trim();
			if (protocol && protocol !== this.provider.protocol) protocols[id] = protocol;
			else delete protocols[id];
		}
		const credentialIds = { ...settings.communication.credentialIds };
		if (this.options.providerCredentialId !== undefined) {
			if (this.options.providerCredentialId) credentialIds[id] = this.options.providerCredentialId;
			else delete credentialIds[id];
		}
		const custom = this.options.customProvider ?? settings.customProviders[id];
		return createModelService(
			createCredentialStore(this.app, { ...settings.communication, baseUrls, protocols, credentialIds }),
			transport,
			{
				baseUrls: () => baseUrls,
				protocols: () => protocols,
				publicCatalogCache: this.plugin.services.communication.publicCatalogCache,
				catalogProtocol: (_providerId, model) => (this.testCatalog ?? this.catalogSource.catalog)?.details?.get(model)?.connectionProtocol,
				catalogDetails: (_providerId, model) => modelDetailsForConnection(this.provider, model, {
					...this.catalogSource,
					catalog: this.testCatalog ?? this.catalogSource.catalog,
					overrides: { [model]: { baseUrl: this.draftBaseUrl.trim(), protocol: this.draftProtocol } },
				}).details,
				modelOverrides: () => ({ [id]: { [this.draftModel]: this.currentOverride() } }),
				customProviders: () => custom ? [{ id, ...custom, models: [this.draftModel] }] : [],
			},
		);
	}

	private async testConnection(button: ButtonComponent, status: HTMLElement): Promise<void> {
		if (!this.draftModel || (this.draftType !== 'text' && this.draftType !== 'embedding') || knownMediaModelType(this.provider.id, this.draftModel)) return;
		this.testController?.abort();
		const controller = this.testController = new AbortController();
		button.setDisabled(true);
		button.setButtonText(this.text.testingConnection);
		status.setText('');
		const provider = this.provider;
		const model = this.draftModel;
		try {
			if (this.draftType === 'embedding') {
				const slot = this.options.providerCredentialId ?? this.plugin.services.settings.communication.credentialIds[provider.id];
				const budget = this.plugin.services.embeddings?.budget;
				const account = slot || provider.id;
				if (budget?.status(account)?.pause?.reason === 'quota') await budget.retry(account);
				const control = budget?.control(account);
				const result = await checkEmbeddings(this.draftService, provider.id, model, controller.signal, control);
				if (this.testController !== controller) return;
				status.setText(tr(result.related ? 'embedding-test-ok' : 'embedding-test-weak', { n: result.dimensions }));
				status.className = 'scribe-connection-status' + (result.related ? ' is-success' : '');
				return;
			}
			const unknown = !provider.models.some(({ id }) => id === model) && !this.catalogSource.catalog?.details?.has(model);
			if (unknown) {
				const { catalogAddress: baseUrl, protocol } = this.catalogSource;
				const catalog = await queryCatalog(provider, { baseUrl, protocol: protocol === provider.protocol ? undefined : protocol },
					this.draftService, controller.signal).catch(() => undefined);
				controller.signal.throwIfAborted();
				this.testCatalog = catalog;
			}
			if (model !== this.draftModel) return;
			const resolvedProtocol = (this.testCatalog ?? this.catalogSource.catalog)?.details?.get(model)?.connectionProtocol;
			const providerProtocol = this.catalogSource.protocol === provider.protocol ? '' : this.catalogSource.protocol;
			if (unknown && isOpenCodeProvider(provider.id) && !resolvedProtocol && !this.draftProtocol && !providerProtocol) {
				throw new Error(this.text.modelCatalogFetchFailed);
			}
			await this.draftService.send({
				providerId: provider.id,
				model,
				messages: [{ role: 'user', content: 'Reply with OK.' }],
				tools: [],
				maxTokens: 16,
				signal: controller.signal,
			});
			if (this.testController !== controller) return;
			status.setText(this.text.connectionSucceeded);
			status.className = 'scribe-connection-status is-success';
		} catch (error) {
			if (this.testController !== controller) return;
			const message = this.draftType === 'embedding' ? embeddingTestError(error) : error instanceof Error ? error.message : String(error);
			status.setText(`${this.text.connectionFailed}: ${message}`);
			status.className = 'scribe-connection-status is-error';
		} finally {
			if (this.testController === controller) {
				this.testController = null;
				this.testCatalog = undefined;
				button.setDisabled(false);
				button.setButtonText(this.testLabel());
			}
		}
	}

	private async save(): Promise<void> {
		if (!this.validDraft()) return;
		if (!this.draftModel) {
			new Notice(this.text.invalidModelConfiguration);
			return;
		}
		const issue = this.fixedMediaType || this.mediaProfiles.length ? undefined : this.draftService.modelConnection(this.provider.id, this.draftModel).issue;
		if (issue && issue !== 'missing-protocol' && issue !== 'missing-address') {
			new Notice(this.text.modelConnectionIssues[issue]);
			return;
		}
		const settings = this.plugin.services.settings;
		const list = this.options.draft?.models ?? settings.providerModels[this.provider.id] ?? [];
		if (this.draftModel !== this.model && (list.includes(this.draftModel) || knownMediaModelType(this.provider.id, this.draftModel))) {
			new Notice(this.text.duplicateModelId);
			return;
		}
		try {
			const override = this.fixedMediaType ? this.savedMediaFields() : this.currentOverride();
			if (this.mediaProfiles.length) {
				delete override.mediaOptions;
				for (const profile of this.mediaProfiles) {
					const values = mediaOptions(mediaFields(profile, this.draftModel), this.draftProviderMedia[profile.operation], undefined, false);
					if (Object.keys(values).length) (override.mediaOptions ??= {})[profile.operation] = values;
				}
			}
			const change = { model: this.draftModel, previousModel: this.model, override };
			if (this.options.draft) {
				this.options.draft.save(change);
				this.options.onSaved();
				this.close();
				return;
			}
			const next = applyModelDraft(list, settings.modelOverrides[this.provider.id] ?? {}, change);
			if (!await confirmModelChanges(this.plugin, this.provider.id, next.models, next.overrides)
				|| this.options.settingsSignal?.aborted) return;
			settings.providerModels[this.provider.id] = next.models;
			if (settings.providerId === this.provider.id && settings.model === this.model) settings.model = this.draftModel;
			if (Object.keys(next.overrides).length) settings.modelOverrides[this.provider.id] = next.overrides;
			else delete settings.modelOverrides[this.provider.id];
			reconcileDefaultModel(settings, this.plugin.services.communication.models.modelType);

			await this.plugin.saveSettings();
			this.options.onSaved();
			this.close();
		} catch (error) {
			new Notice(`${this.text.saveFailed}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
