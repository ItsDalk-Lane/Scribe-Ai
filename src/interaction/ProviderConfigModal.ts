import {
	App,
	ButtonComponent,
	DropdownComponent,
	Modal,
	Notice,
} from 'obsidian';
import { createModalContentRoot } from '../ui/host/createModalContentRoot';
import { drawIcon } from '../ui/host/drawIcon';
import { createHostBadge, createHostDialogContainer, createHostIconButton, createHostInput } from '../ui/host/nativeControls';
import { setTooltip } from '../ui/host/tooltip';
import { dialogClass, emptyStateClass, listItemClass, spinnerClass } from '../ui/presentation';
import { createCredentialStore, credentialIdForProvider, isOAuthCredentialId, removeSecret } from '../communication/credentials';
import { isVolcengineSubscriptionProvider } from '../communication/extraProviders';
import { createModelService } from '../communication/providers';
import type ScribeAiPlugin from '../main';
import { knownMediaModelType, confirmedCatalogModelType, isModelOffered } from '../orchestration/settings/mediaSettings';
import { embeddingDiscovery, isEmbeddingSearch, modelChoices, normalizeSearch, providerSearch, searchModelChoices } from './modelSearch';
import { groupProviders } from './providerGroups';
import { reconcileDefaultModel } from '../orchestration/settings/modelAvailability';
import { rememberModelDetails, type ModelCatalogStore } from '../orchestration/storage/modelCatalogStore';
import type { ConfiguredModelType, ModelCatalogResult, ModelOverride, ModelProviderInfo } from '../types';
import { removalText, confirmModelChanges } from './retrievalUi';
import { confirmAction } from './ConfirmModal';
import { renderCredentialLink } from './credentialLink';
import { modelCatalogAddress, modelDetailsForConnection, modelTypeForConnection, renderModelCapabilityIcons } from './modelCapabilityIcons';
import { applyModelDraft } from './modelDraft';
import { createOAuthInteraction } from './oauthInteraction';
import { ScribeModelConfigModal } from './ModelConfigModal';
import { updateOverflowTitle } from './overflowTitle';
import { renderModelPickerEmpty, renderModelPickerPanel, renderModelPickerPopover, renderModelPickerRow, renderModelPickerTab, type PickerAutoOpen } from './providerModelPicker';
import { tr } from './locales/translate';
import { removeProviderSettings } from './providerSettings';
import type { UiText } from './uiText';

// 三个常见本地服务的 OpenAI 兼容地址
const LOCAL_PRESETS = [
	{ label: 'Ollama', url: 'http://127.0.0.1:11434/v1' },
	{ label: 'LM Studio', url: 'http://127.0.0.1:1234/v1' },
	{ label: 'llama.cpp', url: 'http://127.0.0.1:8080/v1' },
];
const NAME_MAX = 40;
/** 名称可见宽度上限（半角算 1、全角算 2），超出按字符截断，避免撑破输入框 */
const NAME_WIDTH = 28;
function clampName(value: string): string {
	let width = 0;
	const kept: string[] = [];
	for (const char of Array.from(value)) {
		width += /[\u1100-\uFFFF]/.test(char) ? 2 : 1;
		if (width > NAME_WIDTH) break;
		kept.push(char);
	}
	return kept.join('');
}

/** 上下文长度按 K/M 显示，未知时留短横线 */
function formatContext(tokens: number): string {
	if (!tokens) return '—';
	if (tokens < 1000) return String(tokens);
	if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
	return `${Math.round(tokens / 100) / 10}K`;
}

function preventRepeatedActivation(event: KeyboardEvent): void {
	if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
}

interface ConfigureOptions {
	mode: 'new' | 'edit';
	/** 自建服务商（自定义端点/本地模型），名称与地址写入 customProviders */
	custom?: boolean;
	/** 添加服务商时可选择同一厂商的不同端点 */
	variants?: ModelProviderInfo[];
	initialModelQuery?: string;
	settingsSignal?: AbortSignal;
	onSaved: () => void;
}

interface ProviderDraft {
	models: string[];
	overrides: Record<string, ModelOverride>;
	activeModel: string;
	credentialId: string;
	name: string;
	baseUrl: string;
	protocol: string;
}

function formField(container: HTMLElement, label: string, inputId?: string): HTMLDivElement {
	const field = container.createDiv({ cls: 'scribe-form-field' });
	field.createEl('label', { text: label, attr: inputId ? { for: inputId } : undefined });
	return field.createDiv({ cls: 'scribe-form-control' });
}

export class ConfigureProviderModal extends Modal {
	private draftModels: string[] = [];
	private draftOverrides: Record<string, ModelOverride> = {};
	private draftActiveModel = '';
	private draftCredentialId = '';
	private draftName = '';
	private draftBaseUrl = '';
	private draftProtocol = '';
	private defaultCredentialId = '';
	private variantDrafts = new Map<string, ProviderDraft>();
	private customIds = new Set<string>();
	private panelOpen = false;
	private modelCatalog: ModelCatalogResult | null = null;
	private catalogMessage = '';
	private fetchRequest: { controller: AbortController; manual: boolean } | null = null;
	private fetchedCatalog: { connection: Parameters<ModelCatalogStore['fetchConnection']>[1]; result: ModelCatalogResult & { baseUrl?: string } } | null = null;
	private fetchButton: ButtonComponent | null = null;
	private picker: { root: ReturnType<typeof createModalContentRoot>; baseUrlInput: HTMLInputElement } | null = null;
	private addedListEl: HTMLElement | null = null;
	private saveButtons: ButtonComponent[] = [];
	private panelType: ConfiguredModelType = 'text';
	private visibleType?: ConfiguredModelType;
	private readonly panelTitleId = 'scribe-provider-models-' + crypto.randomUUID();
	private panelQuery = '';
	private panelManual = '';
	private panelSearch: HTMLInputElement | null = null;
	private manualInput: HTMLInputElement | null = null;
	private readonly setManualInput = (element: HTMLInputElement | null) => {
		this.manualInput = element;
		if (element) element.value = this.panelManual;
	};
	private pickerTrigger: HTMLButtonElement | null = null;
	private readonly setPickerTrigger = (button: HTMLButtonElement | null) => { this.pickerTrigger = button; };
	private addModelButton: ButtonComponent | null = null;
	private pickerAutoOpen?: PickerAutoOpen;
	private loginController: AbortController | null = null;
	private loginButton: ButtonComponent | null = null;
	private pendingOAuthSecrets = new Set<string>();
	private readonly closeOnSettingsLeave = () => this.close();

	constructor(
		app: App,
		private plugin: ScribeAiPlugin,
		private provider: ModelProviderInfo,
		private text: UiText,
		private options: ConfigureOptions,
	) {
		super(app);
		this.loadDraft(provider);
	}

	private loadDraft(provider: ModelProviderInfo): void {
		const settings = this.plugin.services.settings;
		const cached = this.variantDrafts.get(provider.id);
		const custom = settings.customProviders[provider.id];
		const active = settings.providerId === provider.id ? settings.model : '';
		const firstModel = active || (this.options.mode === 'new' && !this.options.initialModelQuery ? provider.models[0]?.id : undefined);
		this.draftModels = cached?.models ?? [...(settings.providerModels[provider.id] ?? (firstModel ? [firstModel] : []))];
		this.draftOverrides = cached?.overrides ?? { ...(settings.modelOverrides[provider.id] ?? {}) };
		this.draftActiveModel = cached?.activeModel ?? active;
		this.defaultCredentialId = /^[a-z0-9][a-z0-9-]*$/.test(provider.id)
			? credentialIdForProvider(provider.id)
			: 'scribe-ai-provider';
		this.draftCredentialId = cached?.credentialId ?? settings.communication.credentialIds[provider.id] ?? '';
		// 已保存的旧版自建服务商可能把编辑结果放在服务商覆盖项里。
		this.draftName = cached?.name ?? clampName(settings.communication.providerNames[provider.id] ?? custom?.label ?? provider.label);
		this.draftBaseUrl = cached?.baseUrl ?? settings.communication.baseUrls[provider.id] ?? custom?.baseUrl ?? provider.baseUrl;
		this.draftProtocol = cached?.protocol ?? settings.communication.protocols[provider.id] ?? custom?.protocol ?? provider.protocol;
		this.customIds = new Set(this.draftModels.filter((model) => !provider.models.some((entry) => entry.id === model)));
	}

	onOpen(): void {
		this.options.settingsSignal?.addEventListener('abort', this.closeOnSettingsLeave, { once: true });
		this.modalEl.addClass('scribe-configure-modal');
		this.contentEl.addClass('scribe-dialog-content');
		this.renderForm();
	}

	onClose(): void {
		this.options.settingsSignal?.removeEventListener('abort', this.closeOnSettingsLeave);
		this.fetchRequest?.controller.abort();
		this.fetchRequest = null;
		this.fetchedCatalog = null;
		this.modelCatalog = null;
		this.catalogMessage = '';
		this.panelOpen = false;
		this.pickerAutoOpen = undefined;
		this.loginController?.abort();
		this.loginController = null;
		const linked = new Set(Object.values(this.plugin.services.settings.communication.credentialIds));
		for (const id of this.pendingOAuthSecrets) {
			if (!linked.has(id) && this.app.secretStorage.getSecret(id)) removeSecret(this.app.secretStorage, id);
		}
		this.pendingOAuthSecrets.clear();
		this.releasePicker();
		this.contentEl.empty();
	}

	private renderHeader(parent: HTMLElement, title: string, description: string): HTMLHeadingElement {
		const header = parent.createDiv({ cls: 'scribe-dialog-header' });
		const titleEl = header.createEl('h2', { cls: dialogClass('heading'), text: title });
		header.createDiv({ cls: 'scribe-dialog-muted', text: description });
		return titleEl;
	}

	private createDraftService(credentialId = this.draftCredentialId) {
		const settings = this.plugin.services.settings;
		const baseUrls = { ...settings.communication.baseUrls };
		const draftUrl = this.draftBaseUrl.trim();
		if (draftUrl) baseUrls[this.provider.id] = draftUrl;
		else delete baseUrls[this.provider.id];
		const protocols = { ...settings.communication.protocols };
		const draftProtocol = this.draftProtocol.trim();
		if (draftProtocol) protocols[this.provider.id] = draftProtocol;
		else delete protocols[this.provider.id];
		const communication = {
			...settings.communication,
			baseUrls,
			credentialIds: {
				...settings.communication.credentialIds,
				[this.provider.id]: credentialId,
			},
		};
		return createModelService(
			createCredentialStore(this.app, communication),
			this.plugin.services.communication.transport,
			{
				baseUrls: () => baseUrls,
				protocols: () => protocols,
				publicCatalogCache: this.plugin.services.communication.publicCatalogCache,
			},
		);
	}

	/** 换登录或移除服务商后退役插件自建的旧槽位；仍被引用的和用户自建的条目保留。 */
	private retireCredential(id?: string): void {
		if (!id || !isOAuthCredentialId(id)) return;
		if (Object.values(this.plugin.services.settings.communication.credentialIds).includes(id)) return;
		if (this.app.secretStorage.getSecret(id)) removeSecret(this.app.secretStorage, id);
	}

	private catalogAddress(): string | undefined {
		return modelCatalogAddress(this.provider, this.draftBaseUrl, this.isCustomProvider());
	}

	private draftConnection() {
		return {
			baseUrl: this.draftBaseUrl,
			protocol: this.draftProtocol,
			catalogAddress: this.catalogAddress(),
			catalog: this.modelCatalog,
			overrides: this.draftOverrides,
		};
	}

	private modelDetails(modelId: string) {
		return modelDetailsForConnection(this.provider, modelId, this.draftConnection());
	}

	private confirmedModelType(modelId: string, evidence = this.modelDetails(modelId)) {
		return knownMediaModelType(this.provider.id, modelId) ?? confirmedCatalogModelType(evidence.details, evidence.bundled);
	}

	/** 未接通的专用模型不能用于任何功能，已选列表和保存都只认这里列出的模型。 */
	private offeredModels(): string[] {
		return this.draftModels.filter((model) => isModelOffered(this.provider.id, model, this.confirmedModelType(model)));
	}

	private isCustomProvider(): boolean {
		return Boolean(this.options.custom) || Boolean(this.plugin.services.settings.customProviders[this.provider.id]);
	}

	private isAdded(modelId: string): boolean {
		return this.draftModels.includes(modelId);
	}

	private toggleModel(modelId: string): void {
		const removing = this.isAdded(modelId);
		this.draftModels = removing
			? this.draftModels.filter((model) => model !== modelId)
			: [...this.draftModels, modelId];
		if (removing) delete this.draftOverrides[modelId];
		else this.preserveEmbeddingType(modelId);
		this.renderPanelRows();
		this.renderAddedList();
		this.refreshSaveState();
	}

	private refreshSaveState(): void {
		const disabled = this.options.mode === 'new' && this.offeredModels().length === 0;
		for (const button of this.saveButtons) button.setDisabled(disabled);
	}

	/** 切回原端点时恢复正在编辑的内容，仍只保存当前端点。 */
	private switchTo(next: ModelProviderInfo): void {
		this.loginController?.abort();
		this.resetModelCatalog();
		this.variantDrafts.set(this.provider.id, {
			models: this.draftModels,
			overrides: this.draftOverrides,
			activeModel: this.draftActiveModel,
			credentialId: this.draftCredentialId,
			name: this.draftName,
			baseUrl: this.draftBaseUrl,
			protocol: this.draftProtocol,
		});
		this.provider = next;
		this.loadDraft(next);
		this.panelOpen = false;
		this.renderForm();
	}

	private releasePicker(): void {
		const picker = this.picker;
		this.picker = null;
		picker?.root.unmount();
	}

	private renderForm(): void {
		this.releasePicker();
		this.contentEl.empty();
		// 重绘时旧引用全部失效，避免叠加上一轮的按钮和面板
		this.saveButtons = [];
		this.loginButton = null;
		this.fetchButton = null;
		this.addedListEl = null;
		this.panelQuery = this.options.initialModelQuery ?? '';
		this.panelManual = '';
		this.pickerAutoOpen = undefined;
		const layout = createHostDialogContainer(this.contentEl);
		const headerTitle = this.renderHeader(layout, `${this.text.configureProvider} ${this.draftName}`, this.text.configureProviderDescription);
		const scroll = layout.createDiv({ cls: dialogClass('body', 'scribe-dialog-scroll') });
		const fields = scroll.createDiv({ cls: 'scribe-dialog-fields' });

		const variants = this.options.variants ?? [];
		if (variants.length > 1) {
			const variantControl = formField(fields, this.text.providerVariant);
			const variantSelect = new DropdownComponent(variantControl);
			for (const variant of variants) variantSelect.addOption(variant.id, variant.label);
			variantSelect.setValue(this.provider.id);
			variantSelect.onChange((value) => {
				const next = variants.find((variant) => variant.id === value);
				if (next) this.switchTo(next);
			});
		}

		const fieldPrefix = `scribe-provider-field-${crypto.randomUUID()}`;
		const nameId = fieldPrefix + '-name';
		const nameControl = formField(fields, this.text.providerName, nameId);
		const nameInput = createHostInput(nameControl, {
			type: 'text', value: this.draftName, attr: { id: nameId, maxlength: String(NAME_MAX) },
		}, 'scribe-full-input');
		nameInput.placeholder = this.provider.label;
		const nameNote = nameControl.createDiv({ cls: 'scribe-field-note is-warn' });
		const renderNameNote = () => {
			const empty = !this.draftName.trim();
			nameNote.toggleClass('scribe-hidden', !empty);
			if (empty) nameNote.setText(this.text.providerNameEmptyHint.replace('{label}', this.provider.label));
		};
		nameInput.addEventListener('input', () => {
			// 超过可见宽度直接截断，避免长名称撑破输入框和卡片标题
			const clamped = clampName(nameInput.value);
			if (clamped !== nameInput.value) nameInput.value = clamped;
			this.draftName = nameInput.value;
			headerTitle.setText(`${this.text.configureProvider} ${this.draftName.trim() || this.provider.label}`);
			renderNameNote();
		});
		renderNameNote();

		const credentialControl = formField(fields, this.text.credential);
		renderCredentialLink(this.app, credentialControl, credentialControl.parentElement?.querySelector('label') ?? null, {
			text: this.text,
			read: () => this.draftCredentialId,
			change: (id) => {
				this.loginController?.abort();
				this.draftCredentialId = id;
				this.resetModelCatalog();
				void this.requestModelCatalog(baseUrlInput, false);
			},
		});
		if (this.provider.oauth) {
			this.loginButton = new ButtonComponent(credentialControl)
				.setButtonText(this.provider.oauth.subscription ? this.text.subscriptionLogin : this.text.oauthLogin);
			this.loginButton.onClick(() => void this.login());
		}

		// 本地模型：先画“本地服务”预设行，选中即填入下面的 Base URL
		let applyPreset: ((url: string) => void) | undefined;
		let presetSelect: DropdownComponent | undefined;
		if (this.provider.id.startsWith('local-')) {
			const presetControl = formField(fields, this.text.localService);
			presetSelect = new DropdownComponent(presetControl);
			for (const preset of LOCAL_PRESETS) presetSelect.addOption(preset.url, preset.label);
			presetSelect.addOption('', this.text.customAddress);
			presetSelect.setValue(LOCAL_PRESETS.some((preset) => preset.url === this.draftBaseUrl) ? this.draftBaseUrl : '');
			presetSelect.onChange((value) => {
				if (value) applyPreset?.(value);
			});
		}
		const addressId = fieldPrefix + '-address';
		const baseUrlControl = formField(fields, this.text.baseUrl, addressId);
		const baseUrlInput = createHostInput(baseUrlControl, {
			type: 'text', value: this.draftBaseUrl, attr: { id: addressId },
		}, 'scribe-full-input');
		baseUrlInput.placeholder = this.provider.baseUrl || this.text.baseUrlNone;
		applyPreset = (url) => {
			const selected = LOCAL_PRESETS.find(preset => preset.url === url);
			if (selected && this.options.mode === 'new' && (this.draftName === this.provider.label
				|| LOCAL_PRESETS.some(preset => preset.label === this.draftName))) {
				this.draftName = nameInput.value = selected.label;
				headerTitle.setText(`${this.text.configureProvider} ${this.draftName}`);
				renderNameNote();
			}
			this.draftBaseUrl = url;
			baseUrlInput.value = url;
			this.resetModelCatalog();
			void this.requestModelCatalog(baseUrlInput, false);
		};
		baseUrlInput.addEventListener('input', () => {
			this.draftBaseUrl = baseUrlInput.value;
			// 地址一改，旧的扫描结果就作废
			this.resetModelCatalog();
			if (presetSelect) {
				const matched = LOCAL_PRESETS.find((preset) => preset.url === baseUrlInput.value.trim());
				presetSelect.setValue(matched?.url ?? '');
			}
		});
		baseUrlInput.addEventListener('change', () => void this.requestModelCatalog(baseUrlInput, false));

		const protocols = [...this.provider.protocols];
		if (this.draftProtocol && !protocols.includes(this.draftProtocol)) protocols.push(this.draftProtocol);
		const protocolControl = formField(fields, this.text.protocol);
		const protocolDropdown = new DropdownComponent(protocolControl);
		if (!this.provider.protocol) protocolDropdown.addOption('', this.text.protocolAuto);
		for (const option of protocols) protocolDropdown.addOption(option, option);
		protocolDropdown.setValue(this.draftProtocol);
		protocolDropdown.onChange((value) => {
			this.draftProtocol = value;
			this.resetModelCatalog();
			void this.requestModelCatalog(baseUrlInput, false);
		});

		this.renderModelBar(layout, baseUrlInput);
		this.renderAddedList();
		void this.requestModelCatalog(baseUrlInput, false);

		const actions = layout.createDiv({
			cls: dialogClass('actions', this.options.mode === 'new' ? 'scribe-modal-actions' : 'scribe-modal-actions is-between'),
		});
		if (this.options.mode === 'new') {
			new ButtonComponent(actions).setButtonText(this.text.cancel).onClick(() => this.close());
			const save = new ButtonComponent(actions).setCta().setButtonText(this.text.save);
			save.onClick(() => void this.save());
			this.saveButtons.push(save);
		} else {
			new ButtonComponent(actions).setClass('mod-warning').setButtonText(this.text.removeProvider).onClick(() => this.remove());
			const right = actions.createDiv({ cls: 'scribe-modal-action-group' });
			new ButtonComponent(right).setButtonText(this.text.cancel).onClick(() => this.close());
			const save = new ButtonComponent(right).setCta().setButtonText(this.text.save);
			save.onClick(() => void this.save());
			this.saveButtons.push(save);
		}
		this.refreshSaveState();
	}

	private async login(): Promise<void> {
		const oauth = this.provider.oauth;
		if (!oauth || this.loginController) return;
		const providerId = this.provider.id;
		// 登录总是新建槽位，避免覆盖仍被其他服务商使用的密钥。
		const credentialId = `${this.defaultCredentialId}-oauth-${crypto.randomUUID()}`;
		this.pendingOAuthSecrets.add(credentialId);
		const button = this.loginButton;
		const controller = new AbortController();
		this.loginController = controller;
		button?.setDisabled(true).setButtonText(this.text.oauthLoggingIn);
		const interaction = createOAuthInteraction(this.app, this.text, controller.signal);
		try {
			const deviceId = await this.plugin.services.localState.getOAuthDeviceId();
			await this.createDraftService(credentialId).login(providerId, interaction, {
				agentName: 'Scribe AI',
				getDeviceId: () => deviceId,
			});
			if (!controller.signal.aborted && this.provider.id === providerId) {
				this.draftCredentialId = credentialId;
				this.resetModelCatalog();
				this.renderForm();
				new Notice(this.text.oauthLoginSucceeded);
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				new Notice(message === this.text.oauthLoginCancelled
					? message
					: `${this.text.oauthLoginFailed}: ${message}`);
			}
		} finally {
			interaction.close();
			if (this.loginController === controller) this.loginController = null;
			if (this.loginButton === button) {
				button?.setDisabled(false).setButtonText(oauth.subscription ? this.text.subscriptionLogin : this.text.oauthLogin);
			}
		}
	}

	private readonly ownsPickerForeground = () => {
		const host = this.containerEl;
		const doc = host.ownerDocument;
		if (!host.isConnected || !doc.hasFocus()) return false;
		// Obsidian appends each Modal over its siblings. A disabled fetch button can leave focus on the body.
		const stack = host.parentElement?.querySelectorAll(':scope > .modal-container');
		return stack?.item(stack.length - 1) === host
			&& (doc.activeElement === doc.body || host.contains(doc.activeElement));
	};

	private setPanelOpen(open: boolean, focusSearch = false): void {
		this.panelOpen = open;
		const automatic = focusSearch ? {
			allowed: this.ownsPickerForeground,
			cancel: () => {
				if (this.pickerAutoOpen === automatic) this.setPanelOpen(false);
			},
		} : undefined;
		this.pickerAutoOpen = automatic;
		this.renderPanelRows();
	}

	private resetModelCatalog(): void {
		this.fetchRequest?.controller.abort();
		this.fetchRequest = null;
		this.fetchedCatalog = null;
		this.modelCatalog = null;
		this.catalogMessage = '';
		this.panelType = 'text';
		if (this.pickerAutoOpen) {
			this.pickerAutoOpen.cancel();
		} else this.renderPanelRows();
		this.renderAddedList();
	}

	private catalogNoticeText(notices?: ModelCatalogResult['notices']): string[] {
		if (!notices?.length) return [];
		return [...new Set(notices.map((notice) => {
			if (notice.status === 'stale-fallback') return this.text.modelsDevStaleFallback;
			return notice.reason === 'timeout' ? this.text.modelsDevFetchTimeout : this.text.modelsDevFetchFailed;
		}))];
	}

	private async requestModelCatalog(baseUrlInput: HTMLInputElement, manual: boolean): Promise<void> {
		if (this.fetchRequest?.manual || (!manual && (this.fetchRequest || this.fetchedCatalog))) return;
		const baseUrl = this.catalogAddress();
		if (baseUrl === '') {
			if (manual) new Notice(this.text.baseUrlRequired);
			return;
		}
		this.fetchRequest?.controller.abort();
		const controller = new AbortController();
		const request = this.fetchRequest = { controller, manual };
		const isCurrent = () => this.fetchRequest === request && !controller.signal.aborted;
		const provider = this.provider;
		const credentialId = this.draftCredentialId;
		const protocol = this.isCustomProvider() || this.draftProtocol !== provider.protocol ? this.draftProtocol || undefined : undefined;
		const connection = { baseUrl, credentialId, protocol };
		const catalog = this.plugin.services.communication.modelCatalog;
		this.catalogMessage = '';
		if (manual) this.setPanelOpen(false);
		else this.renderPanelRows();
		let ready = false;
		try {
			const found = manual
				? await catalog.fetchConnection(provider, connection, this.createDraftService(credentialId), controller.signal)
				: await catalog.read(provider.id, baseUrl, credentialId, protocol ?? '');
			if (!isCurrent()) return;
			if (!found) {
				this.catalogMessage = manual ? this.text.modelCatalogFetchFailed : this.text.modelCatalogUnavailable;
				return;
			}
			if ((manual || this.panelOpen) && baseUrl && found.baseUrl) {
				this.draftBaseUrl = baseUrlInput.value = found.baseUrl;
			}
			this.modelCatalog = found;
			if (manual) {
				this.fetchedCatalog = { connection, result: found };
				for (const warning of this.catalogNoticeText(found.notices)) new Notice(warning);
			}
			this.renderAddedList();
			this.refreshSaveState();
			ready = true;
		} catch {
			if (!isCurrent()) return;
			this.catalogMessage = manual ? this.text.modelCatalogFetchFailed : this.text.modelCatalogReadFailed;
		} finally {
			if (isCurrent()) {
				this.fetchRequest = null;
				if (manual && ready && this.ownsPickerForeground()) {
					this.setPanelOpen(true, true);
				} else {
					this.renderPanelRows();
					if (manual && this.catalogMessage) new Notice(this.catalogMessage);
				}
			}
		}
	}

	private renderModelBar(parent: HTMLElement, baseUrlInput: HTMLInputElement): void {
		const bar = parent.createDiv({ cls: 'scribe-model-bar' });
		const picker = bar.createDiv({ cls: 'scribe-model-picker' });
		this.picker = { root: createModalContentRoot(this, this.app.keymap, picker), baseUrlInput };
		this.fetchButton = new ButtonComponent(bar).setClass('scribe-model-fetch')
			.setTooltip(this.text.fetchModelsDescription).onClick(() => void this.requestModelCatalog(baseUrlInput, true));

		this.renderPanelRows();
		this.addedListEl = parent.createDiv({ cls: 'scribe-model-added-list', attr: { tabindex: '-1' } });
	}

	/** “添加模型”一行下方的常驻区域：显示已添加模型，浮层只管搜索与挑选。 */
	private renderAddedList(): void {
		const list = this.addedListEl;
		if (!list) return;
		const previous = Array.from(list.querySelectorAll<HTMLButtonElement>('.scribe-model-added-remove'));
		const active = list.ownerDocument.activeElement;
		const focusedIndex = previous.findIndex((button) => button === active);
		const focusedModel = previous[focusedIndex]?.dataset.model;
		const removeButtons: HTMLButtonElement[] = [];
		const offered = this.offeredModels();
		list.empty();
		const title = list.createDiv({ cls: 'scribe-model-added-title', text: this.text.selectedModels });
		if (offered.length) createHostBadge(title, 'neutral').setText(String(offered.length));
		const rows = list.createDiv({ cls: 'scribe-model-added-rows', attr: { role: 'list' } });
		for (const model of offered) {
			const row = rows.createDiv({ cls: listItemClass('scribe-model-added-row'), attr: { role: 'listitem' } });
			const summary = row.createDiv({ cls: 'scribe-model-panel-summary' });
			const name = summary.createSpan({ cls: 'scribe-model-panel-name', text: model });
			name.id = 'scribe-added-model-' + crypto.randomUUID();
			name.addEventListener('pointerenter', () => updateOverflowTitle(name, name, setTooltip));
			const evidence = this.modelDetails(model);
			renderModelCapabilityIcons(summary, evidence, this.text.modelCapabilityLabels, drawIcon, setTooltip);
			const context = evidence.override?.contextWindow ?? evidence.details?.contextWindow ?? evidence.bundled?.contextWindow ?? 0;
			const type = modelTypeForConnection(this.provider.id, model, evidence);
			createHostBadge(summary, 'neutral', 'scribe-model-context')
				.setText(type && type !== 'text' ? this.text.modelTypeLabels[type] : context ? formatContext(context) : this.text.modelLimitUnknown);
			const meta = row.createSpan({ cls: 'scribe-model-added-actions' });
			const configure = new ButtonComponent(meta)
				.setIcon('pencil')
				.setTooltip(this.text.configureModel)
				.setClass('scribe-icon-button')
				.onClick(() => {
					void ScribeModelConfigModal.openFor(this.app, this.plugin, this.provider, model, this.text, {
						settingsSignal: this.options.settingsSignal,
						catalog: this.modelCatalog ?? undefined,
						providerBaseUrl: this.draftBaseUrl,
						providerProtocol: this.draftProtocol,
						providerCredentialId: this.draftCredentialId,
						customProvider: this.isCustomProvider() ? {
							label: this.draftName.trim() || this.provider.label,
							baseUrl: this.draftBaseUrl.trim(),
							protocol: this.draftProtocol,
						} : undefined,
						draft: {
							models: this.draftModels,
							overrides: this.draftOverrides,
							save: (change) => {
								const next = applyModelDraft(this.draftModels, this.draftOverrides, change);
								this.draftModels = next.models;
								this.draftOverrides = next.overrides;
								if (change.previousModel !== change.model) this.customIds.delete(change.previousModel);
								if (!this.provider.models.some((entry) => entry.id === change.model)) this.customIds.add(change.model);
								if (this.draftActiveModel === change.previousModel) this.draftActiveModel = change.model;
							},
						},
						onSaved: () => {
							this.renderAddedList();
							this.renderPanelRows();
							this.refreshSaveState();
						},
					});
				});
			configure.buttonEl.setAttribute('aria-describedby', name.id);
			const remove = createHostIconButton(meta, 'x', this.text.removeModel, drawIcon, 'scribe-model-added-remove', 'sm');
			remove.setAttribute('aria-describedby', name.id);
			remove.dataset.model = model;
			remove.addEventListener('keydown', preventRepeatedActivation);
			remove.addEventListener('click', () => {
				if (list.contains(remove) && this.isAdded(model)) this.toggleModel(model);
			});
			removeButtons.push(remove);
		}
		if (!offered.length) rows.createDiv({ cls: emptyStateClass('scribe-models-empty'), text: this.text.noModelsAdded });
		if (focusedIndex < 0) return;
		const next = removeButtons.find((button) => button.dataset.model === focusedModel)
			?? removeButtons[Math.min(focusedIndex, removeButtons.length - 1)];
		if (next) next.focus();
		else this.focusAfterLastRemoval(list);
	}

	private focusAfterLastRemoval(list: HTMLElement): void {
		const trigger = this.pickerTrigger;
		if (!trigger || trigger.disabled) {
			list.focus();
			return;
		}
		// A held key that removed the final row must not activate the newly focused trigger.
		trigger.addEventListener('keydown', preventRepeatedActivation);
		trigger.addEventListener('blur', () => trigger.removeEventListener('keydown', preventRepeatedActivation), { once: true });
		trigger.focus();
	}

	private renderPanelRows(): void {
		const fetching = this.fetchRequest?.manual === true;
		const fetchControl = this.fetchButton?.setDisabled(fetching).buttonEl;
		if (fetchControl) {
			fetchControl.setAttribute('aria-busy', String(fetching));
			fetchControl.setAttribute('aria-label', fetching ? this.text.loadingModels : this.text.fetchModels);
			fetchControl.empty();
			fetchControl.createSpan({ cls: 'scribe-model-fetch-label', text: this.text.fetchModels });
			if (fetching) fetchControl.createSpan({ cls: spinnerClass(), attr: { 'aria-hidden': 'true' } });
		}

		const picker = this.picker;
		if (!picker) return;
		const automatic = this.pickerAutoOpen;
		picker.root.render(renderModelPickerPopover(this.text.addModel, fetching, {
			'aria-labelledby': this.panelTitleId,
			anchor: this.contentEl,
			open: this.panelOpen,
			triggerRef: this.setPickerTrigger,
			automatic,
			initialFocus: () => {
				if (automatic && this.pickerAutoOpen === automatic) {
					if (automatic.allowed() && this.panelSearch) {
						this.pickerAutoOpen = undefined;
						// Base UI otherwise defers focusing the returned element to the next frame.
						this.panelSearch.focus();
					} else automatic.cancel();
				}
				return false;
			},
			onOpenChange: (open, change) => {
				if (open && this.fetchRequest?.manual) {
					change.cancel();
					return;
				}
				this.setPanelOpen(open);
				if (open) void this.requestModelCatalog(picker.baseUrlInput, false);
				else if (change.reason === 'imperative-action') this.pickerTrigger?.focus();
			},
			children: this.panelOpen ? this.renderPickerContents() : null,
		}));
	}

	private preserveEmbeddingType(id: string) {
		if (this.confirmedModelType(id) === 'embedding' || (!this.confirmedModelType(id) && this.visibleType === 'embedding')) {
			this.draftOverrides[id] = { ...this.draftOverrides[id], type: 'embedding' };
		}
	}

	private addCustomModel(): void {
		const id = this.panelManual.trim();
		if (!id) return;
		if (!this.provider.models.some((entry) => entry.id === id)) this.customIds.add(id);
		if (!this.isAdded(id)) {
			this.draftModels = [...this.draftModels, id];
			this.preserveEmbeddingType(id);
		}
		this.panelManual = '';
		if (this.manualInput) this.manualInput.value = '';
		this.addModelButton?.setDisabled(true);
		this.renderPanelRows();
		this.renderAddedList();
		this.refreshSaveState();
	}

	private readonly mountManualAddButton = (parent: HTMLDivElement) => {
		const button = this.addModelButton = new ButtonComponent(parent)
			.setButtonText(this.text.add).setDisabled(!this.panelManual.trim());
		button.onClick(() => this.addCustomModel());
		return () => {
			if (this.addModelButton === button) this.addModelButton = null;
		};
	};

	private embeddingHint(query: string): string | undefined {
		if (!isEmbeddingSearch(query) || this.isCustomProvider()) return;
		const mode = embeddingDiscovery(this.provider.id);
		if (mode) return mode === 'fetch' && this.modelCatalog?.source === 'provider' ? undefined : tr(`embedding-search-${mode}`);
		const { settings, communication } = this.plugin.services;
		const group = groupProviders(this.options.variants ?? communication.models.providers())
			.find(group => group.providers.some(provider => provider.id === this.provider.id));
		if (group && group.providers.length > 1) {
			const domestic = this.provider.id.endsWith('-cn');
			const other = group.providers.filter(provider => provider.id !== this.provider.id)
				.sort((a, b) => Number(b.id.endsWith('-cn') === domestic) - Number(a.id.endsWith('-cn') === domestic));
			const match = providerSearch(settings, communication.modelCatalog).find({ ...group, providers: other }, query);
			if (match?.initialModelQuery) {
				const variant = match.provider.label;
				return this.options.variants ? tr('embedding-select-variant', { variant })
					: tr('embedding-add-variant', { group: group.label, variant });
			}
		}
		return undefined;
	}

	private renderPickerContents() {
		const normalized = normalizeSearch(this.panelQuery);
		const catalog = this.modelCatalog;
		const status = catalog?.source === 'provider' ? this.text.modelsFromProvider
			: catalog?.source === 'pi' ? this.text.modelsFromPi
			: catalog?.source === 'models.dev' ? this.text.modelsFromModelsDev
			: catalog?.source === 'docs' ? isVolcengineSubscriptionProvider(this.provider.id) ? this.text.modelsFromArkPlan : this.text.modelsFromDocs
			: catalog ? this.text.modelsFromBundled : '';
		const checkedAt = catalog?.updatedAt ? new Date(catalog.updatedAt) : undefined;
		const freshness = catalog ? [catalog.stale && this.text.modelsStale, catalog.partial && this.text.modelsPartial,
			checkedAt && Number.isFinite(checkedAt.getTime()) ? checkedAt.toLocaleString() : ''] : [];
		const items = modelChoices(this.provider, this.draftConnection(), this.draftModels, this.customIds);
		const { types, activeType, visible } = searchModelChoices(items, normalized, this.panelType);
		this.visibleType = activeType;
		const missingCapabilities = catalog && visible.some(({ evidence: { details, bundled }, type }) => type === 'text' && !bundled
			&& details?.inputModalities === undefined && details?.reasoning === undefined && details?.tools === undefined
			&& details?.videoInput === undefined && details?.structuredOutput === undefined && details?.jsonOutput === undefined);
		const notices = this.catalogNoticeText(catalog?.notices);
		const hint = !visible.length && !this.fetchRequest ? this.embeddingHint(normalized) : undefined;
		if (!hint && catalog?.embeddingNotice && (activeType === 'embedding' || !types.includes('embedding'))) {
			notices.push(tr(`embedding-notice-${catalog.embeddingNotice}`));
		}
		if (activeType === 'embedding') notices.push(`${visible.length} ${this.text.modelTypeLabels.embedding}`);
		const panelStatus = [status, ...freshness, ...notices, missingCapabilities && this.text.modelsMissingCapabilities, this.catalogMessage].filter(Boolean).join(' · ');
		const showEmpty = !visible.length && !this.fetchRequest && !(this.catalogMessage && !catalog);
		return renderModelPickerPanel({
			title: this.text.models,
			titleId: this.panelTitleId,
			searchLabel: this.text.searchAvailableModels,
			setSearchElement: (element) => { this.panelSearch = element; },
			query: this.panelQuery,
			setQuery: (query) => {
				this.panelQuery = query;
				this.renderPanelRows();
			},
			manualPlaceholder: this.text.enterModelId,
			setManualElement: this.setManualInput,
			setManual: (manual) => {
				this.panelManual = manual;
				this.addModelButton?.setDisabled(!manual.trim());
			},
			addManual: () => this.addCustomModel(),
			mountAddButton: this.mountManualAddButton,
			typeLabel: this.text.modelType,
			activeType,
			selectType: (type) => {
				this.panelType = type;
				this.renderPanelRows();
			},
			types,
			tabs: types.map((type) => renderModelPickerTab(type, this.text.modelTypeLabels[type])),
			panelStatus,
			rows: visible.map(({ model, evidence }) => renderModelPickerRow({
				model,
				selectable: Boolean(catalog || knownMediaModelType(this.provider.id, model)),
				added: this.isAdded(model),
				mountCapabilities: (host) => {
					if (activeType === 'embedding' && evidence.details?.evidence?.type?.source === 'docs') {
						host.createSpan({ text: tr('embedding-documented'), cls: 'scribe-dialog-muted' });
						return;
					}
					return renderModelCapabilityIcons(host, evidence, this.text.modelCapabilityLabels, drawIcon, setTooltip);
				},
				removeLabel: this.text.removeModel,
				toggle: () => this.toggleModel(model),
			})),
			empty: showEmpty ? renderModelPickerEmpty(hint ?? (normalized ? this.text.noModelsMatch
				: catalog ? this.text.noModelsDiscovered : this.text.noModelsAdded)) : null,
		});
	}

	private async save(): Promise<void> {
		if (this.options.mode === 'new' && this.offeredModels().length === 0) return;
		const name = clampName(this.draftName.trim());
		const baseUrl = this.draftBaseUrl.trim();
		const protocol = this.draftProtocol.trim();
		const custom = this.isCustomProvider();
		if (custom && !baseUrl) {
			new Notice(this.text.baseUrlRequired);
			return;
		}
		try {
			const settings = this.plugin.services.settings;
			const provider = this.provider;
			const providerId = provider.id;
			const fetched = this.fetchedCatalog;
			const offered = this.offeredModels();
			for (const id of offered) if (this.confirmedModelType(id) === 'embedding') this.preserveEmbeddingType(id);
			const before = settings.communication.baseUrls[providerId] ?? settings.customProviders[providerId]?.baseUrl ?? provider.baseUrl;
			if (!await confirmModelChanges(this.plugin, providerId, offered, this.draftOverrides, before !== (baseUrl || provider.baseUrl))
				|| this.options.settingsSignal?.aborted) return;
			settings.providerModels[providerId] = offered;
			if (Object.keys(this.draftOverrides).length) settings.modelOverrides[providerId] = { ...this.draftOverrides };
			else delete settings.modelOverrides[providerId];
			if (settings.providerId === providerId && !offered.includes(settings.model) && offered.includes(this.draftActiveModel)) {
				settings.model = this.draftActiveModel;
			}
			if (custom) {
				// 自建服务商由用户保存的名称、地址和协议定义。
				settings.customProviders[providerId] = { label: name || this.provider.label, baseUrl, protocol };
				delete settings.communication.providerNames[providerId];
				delete settings.communication.baseUrls[providerId];
				delete settings.communication.protocols[providerId];
			} else {
				if (name && name !== this.provider.label) settings.communication.providerNames[this.provider.id] = name;
				else delete settings.communication.providerNames[this.provider.id];
				if (baseUrl && baseUrl !== this.provider.baseUrl) settings.communication.baseUrls[this.provider.id] = baseUrl;
				else delete settings.communication.baseUrls[this.provider.id];
				if (protocol && protocol !== this.provider.protocol) settings.communication.protocols[this.provider.id] = protocol;
				else delete settings.communication.protocols[this.provider.id];
			}
			// 只记录真的存在于密钥库里的链接，避免留下悬空的 credentialId
			const previousCredentialId = settings.communication.credentialIds[this.provider.id];
			if (this.draftCredentialId && this.app.secretStorage.getSecret(this.draftCredentialId)) {
				settings.communication.credentialIds[this.provider.id] = this.draftCredentialId;
			} else {
				delete settings.communication.credentialIds[this.provider.id];
			}
			// 在线目录确认的资料随本次保存的地址和协议记住，离开设置后仍按保存时的类型和能力显示。
			const catalog = this.modelCatalog?.source === 'bundled' ? undefined : this.modelCatalog;
			rememberModelDetails(settings, provider, offered, catalog?.source,
				catalog ? new Map(offered.map((model) => [model, this.modelDetails(model).details])) : undefined);
			const { modelType } = this.plugin.services.communication.models;
			reconcileDefaultModel(settings, (id, model) => (id === providerId ? this.confirmedModelType(model) : undefined) ?? modelType?.(id, model));
			await this.plugin.saveSettings();
			this.retireCredential(previousCredentialId);
			if (this.options.settingsSignal?.aborted) return;
			if (fetched) await this.plugin.services.communication.modelCatalog.rememberConnection(provider, fetched.connection, fetched.result).catch(() => {});
			if (this.options.settingsSignal?.aborted) return;
			this.options.onSaved();
			this.close();
		} catch (error) {
			new Notice(`${this.text.saveFailed}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private remove(): void {
		confirmAction(this.app, {
			title: this.text.removeProvider,
			message: removalText(this.plugin, this.text.removeProviderConfirm.replace('{provider}', this.draftName.trim() || this.provider.label), this.provider.id),
			confirmText: this.text.remove,
			cancelText: this.text.cancel,
			onConfirm: async () => {
				const previousCredentialId = this.plugin.services.settings.communication.credentialIds[this.provider.id];
				removeProviderSettings(this.plugin.services.settings, this.provider.id, this.plugin.services.communication.models.modelType);
				await this.plugin.saveSettings();
				this.retireCredential(previousCredentialId);
				this.options.onSaved();
				this.close();
			},
		});
	}
}
