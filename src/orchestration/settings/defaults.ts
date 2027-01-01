import type { ConfiguredModelType, CustomProviderSettings, LegacyWritingRules, ModelOverride,
	ProviderModelDetails, ScribeSettings, SkillSettings } from '../../types';
import { normalizeMcpSettings } from '../../tools/external/mcpConfig';
import { normalizeWebSearchSettings } from '../../tools/external/webSearchSettings';
import { normalizeAnnotationDisplay, normalizeAnnotationSettings } from '../annotations/settings';
import { normalizePanelLocation } from './panelLocation';
import { normalizeCompletionSettings } from '../completion/settings';
import { normalizeQuickActions } from './quickActions';
import { normalizeVaultRelativePath } from '../../tools/support/pathUtils';
import { DEFAULT_SUBAGENT_SETTINGS, normalizeSubagentSettings } from './subagentSettings';
import { chatModelKey, isThinkingLevel, REASONING_CATALOG_FIELDS } from './thinking';
import { normalizePresets } from '../../interaction/slashPresets';
import { isProviderEnabled, reconcileDefaultModel } from './modelAvailability';
import { normalizeEmbeddingLimits } from '../../communication/embeddingLimits';
import { DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS, normalizeKnowledgeRetrievalSettings } from '../knowledgeSettings';
import { embeddingOptions } from '../../communication/embeddingProfiles';
import { DEFAULT_MEMORY_SETTINGS, normalizeMemorySettings } from '../memory/settings';
import { DEFAULT_MEMORY_V2_SETTINGS, normalizeMemoryV2Settings } from '../memoryV2/settings';
import { mediaFields, mediaOptions } from '../../communication/mediaApi';
import { modelMediaAdapters } from '../../communication/mediaRegistry';
import { arkMediaModelType, CONFIGURED_MODEL_TYPES, configuredModelType, normalizeMediaSettings,
	resolveImageOptions, resolveMediaVoice, resolveSpeechRecognitionOptions, resolveSpeechSynthesisOptions, resolveVideoOptions } from './mediaSettings';

export function normalizeSkillSettings(raw?: Partial<SkillSettings>): SkillSettings {
	const strings = (items: unknown) => Array.isArray(items) ? [...new Set(items.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())))] : [];
	const percent = raw?.catalogBudgetPercent;
	const max = raw?.catalogBudgetMaxTokens;
	return {
		sharedDirectories: strings(raw?.sharedDirectories),
		disabledIds: strings(raw?.disabledIds),
		catalogBudgetPercent: typeof percent === 'number' && percent > 0 && percent <= 100 ? percent : 2,
		catalogBudgetMaxTokens: typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? max : 10_000,
	};
}

export function normalizePromptCacheSettings(raw: unknown): ScribeSettings['promptCache'] {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const item = raw as { retention?: unknown; warming?: unknown };
	const retention = item.retention === 'short' || item.retention === 'long' || item.retention === 'none'
		? item.retention : undefined;
	const warming = item.warming === true ? true : undefined;
	if (!retention && !warming) return undefined;
	return { ...(retention && { retention }), ...(warming && { warming }) };
}

export const DEFAULT_SETTINGS: ScribeSettings = {
	providerId: '',
	model: '',
	providerModels: {},
	disabledProviderIds: [],
	modelOverrides: {},
	thinkingByModel: {},
	customProviders: {},
	chatLocation: 'right-sidebar',
	browserMode: 'headless',
	toolConcurrency: 4,
	confirmChatRemoval: true,
	confirmChatDeletion: true,
	smoothCaret: false,
	logRetentionDays: 30,
	standaloneTraceRetentionDays: 0,
	conversationArchiveDays: 1,
	spillCleanupDays: 30,
	subagents: DEFAULT_SUBAGENT_SETTINGS,
	skillSettings: normalizeSkillSettings(),
	knowledge: { ...DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS },
	memory: { ...DEFAULT_MEMORY_SETTINGS },
	memoryV2: { ...DEFAULT_MEMORY_V2_SETTINGS },
	mcp: normalizeMcpSettings(undefined),
	webSearch: normalizeWebSearchSettings(),
	completion: normalizeCompletionSettings(),
	quickActions: normalizeQuickActions(),
	annotations: normalizeAnnotationSettings(),
	annotationLocation: normalizePanelLocation(undefined),
	annotationDisplay: normalizeAnnotationDisplay(undefined),
	usageLocation: normalizePanelLocation(undefined),
	automationLocation: normalizePanelLocation(undefined),
	sideChatLocation: normalizePanelLocation(undefined),
	subagentLocation: normalizePanelLocation(undefined),
	videoLinkModel: null,
	communication: { credentialIds: {}, proxyUrl: '', providerNames: {}, baseUrls: {}, protocols: {} },
};

const isLimit = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isFlag = (value: unknown) => typeof value === 'boolean';
const isStringList = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const EVIDENCE_SOURCES = new Set(['provider', 'docs', 'models.dev', 'pi', 'bundled']);

function normalizeEvidence(raw: unknown, allowedFields: ReadonlySet<string>) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const result: Record<string, { source: string; checkedAt?: string; effortRoute?: string; conflict?: true }> = {};
	for (const [field, entry] of Object.entries(raw as Record<string, unknown>)) {
		if (!allowedFields.has(field) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		const { source, checkedAt, conflict, effortRoute } = entry as Record<string, unknown>;
		if (typeof source !== 'string' || !EVIDENCE_SOURCES.has(source)) continue;
		result[field] = { source, ...(typeof checkedAt === 'string' && checkedAt && { checkedAt }),
			...(REASONING_CATALOG_FIELDS.has(field)
				&& typeof effortRoute === 'string' && effortRoute && { effortRoute }),
			...(conflict === true && REASONING_CATALOG_FIELDS.has(field) && { conflict }) };
	}
	return Object.keys(result).length ? result : undefined;
}

/** 设置文件里保存的模型资料只回读结构完整的字段。 */
const SAVED_MODEL_DETAILS: Record<string, (value: unknown) => boolean> = {
	type: (value) => CONFIGURED_MODEL_TYPES.includes(value as ConfiguredModelType),
	connectionProtocol: (value) => typeof value === 'string' && Boolean(value),
	contextWindow: isLimit, maxTokens: isLimit,
	reasoning: isFlag, tools: isFlag, structuredOutput: isFlag, jsonOutput: isFlag, videoInput: isFlag,
	thinkingLevels: isStringList, reportedThinkingLevels: isStringList, inputModalities: isStringList, outputModalities: isStringList,
	thinkingOff: (value) => value === true || value === false || isThinkingLevel(value),
	lmStudioReasoningOff: isFlag,
	supportedEfforts: isStringList, defaultEffort: isThinkingLevel,
};

/** 配置校验与迁移：磁盘上的旧配置补齐缺省值，字段类型不符时回落到默认值 */
export function normalizeSettings(raw: Partial<ScribeSettings> | null): ScribeSettings {
	const stored = raw ?? {};
	const strings = (value: unknown): Record<string, string> => {
		if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
		);
	};
	const legacyRules = (value: LegacyWritingRules | undefined): LegacyWritingRules | undefined => {
		const vault = typeof value?.vault === 'string' ? value.vault.trim() : '';
		const folders = Object.fromEntries(Object.entries(strings(value?.folders)).flatMap(([path, rule]) => {
			const folder = normalizeVaultRelativePath(path);
			return folder && rule.trim() ? [[folder, rule.trim()]] : [];
		}));
		return vault || Object.keys(folders).length ? { vault, folders } : undefined;
	};
	const writingRules = legacyRules(stored.writingRules);
	const writingRulesBackup = legacyRules(stored.writingRulesBackup);
	const validAnalysisModel = (selection: ScribeSettings['videoLinkModel']) =>
		typeof selection?.providerId === 'string' && selection.providerId.trim() && typeof selection.model === 'string' && selection.model.trim()
			? { providerId: selection.providerId, model: selection.model } : undefined;
	const videoModel = validAnalysisModel(stored.videoModel);
	const pdfModel = validAnalysisModel(stored.pdfModel);
	const providerId = stored.providerId ?? DEFAULT_SETTINGS.providerId;
	const model = stored.model ?? DEFAULT_SETTINGS.model;
	const providerModels: Record<string, string[]> = {};
	const rawProviderModels = stored.providerModels as unknown;
	if (rawProviderModels && typeof rawProviderModels === 'object' && !Array.isArray(rawProviderModels)) {
		for (const [key, value] of Object.entries(rawProviderModels as Record<string, unknown>)) {
			// 旧版本存的是单个模型字符串，新版本存字符串数组
			if (typeof value === 'string' && value) providerModels[key] = [value];
			else if (Array.isArray(value)) {
				providerModels[key] = value.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
			}
		}
	}
	// 旧配置只有一对 providerId/model，迁移成按服务商记录的模型表
	if (providerId && model && !providerModels[providerId]) providerModels[providerId] = [model];
	const thinkingByModel: ScribeSettings['thinkingByModel'] = {};
	const rawThinking = stored.thinkingByModel;
	if (rawThinking && typeof rawThinking === 'object' && !Array.isArray(rawThinking)) {
		for (const [id, models] of Object.entries(providerModels)) {
			for (const modelId of models) {
				const key = chatModelKey(id, modelId);
				const level = rawThinking[key];
				if (isThinkingLevel(level)) thinkingByModel[key] = level;
			}
		}
	}
	// 自建服务商：三个字段都必须是字符串
	const customProviders: ScribeSettings['customProviders'] = {};
	const rawCustom = stored.customProviders as unknown;
	if (rawCustom && typeof rawCustom === 'object' && !Array.isArray(rawCustom)) {
		for (const [id, entry] of Object.entries(rawCustom as Record<string, unknown>)) {
			if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
			const value = entry as Partial<CustomProviderSettings>;
			customProviders[id] = {
				label: typeof value.label === 'string' ? value.label : id,
				baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
				protocol: typeof value.protocol === 'string' ? value.protocol : '',
			};
		}
	}
	// 每模型覆盖配置：忽略无效条目，移除已退役的能力设置。
	const modelOverrides: ScribeSettings['modelOverrides'] = {};
	const rawOverrides = stored.modelOverrides as unknown;
	if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
		for (const [providerId, perProvider] of Object.entries(rawOverrides as Record<string, unknown>)) {
			if (!perProvider || typeof perProvider !== 'object' || Array.isArray(perProvider)) continue;
			const models: Record<string, ModelOverride> = {};
			for (const [modelId, override] of Object.entries(perProvider as Record<string, unknown>)) {
				if (!override || typeof override !== 'object' || Array.isArray(override)) continue;
				const modelOverride = { ...override as ModelOverride };
				if (modelOverride.embedding) {
					const parsed = embeddingOptions(providerId, modelId, modelOverride.embedding, modelOverride.baseUrl);
					if (Object.keys(parsed).length) modelOverride.embedding = parsed;
					else delete modelOverride.embedding;
				}
				const savedMedia = modelOverride.mediaOptions;
				delete modelOverride.mediaOptions;
				for (const adapter of modelMediaAdapters(providerId, modelId)) {
					try {
						const values = mediaOptions(mediaFields(adapter, modelId), savedMedia?.[adapter.operation], undefined, false);
						if (Object.keys(values).length) (modelOverride.mediaOptions ??= {})[adapter.operation] = values;
					} catch { /* 忽略已不适用的媒体参数。 */ }
				}
				if (!CONFIGURED_MODEL_TYPES.includes(modelOverride.type ?? 'text')) delete modelOverride.type;
				const mediaType = arkMediaModelType(providerId, modelId);
				if (mediaType === 'image' && modelOverride.imageDefaults !== undefined) {
					try { modelOverride.imageDefaults = resolveImageOptions(modelId, modelOverride.imageDefaults); }
					catch { delete modelOverride.imageDefaults; }
				} else delete modelOverride.imageDefaults;
				if (mediaType === 'video' && modelOverride.videoDefaults !== undefined) {
					try { modelOverride.videoDefaults = resolveVideoOptions(modelId, modelOverride.videoDefaults); }
					catch { delete modelOverride.videoDefaults; }
				} else delete modelOverride.videoDefaults;
				if (mediaType === 'speech-synthesis' && modelOverride.voice !== undefined) {
					try { modelOverride.voice = resolveMediaVoice(modelOverride.voice); }
					catch { delete modelOverride.voice; }
				} else delete modelOverride.voice;
				if (mediaType === 'speech-synthesis' && modelOverride.speechSynthesis !== undefined) {
					try { modelOverride.speechSynthesis = resolveSpeechSynthesisOptions(modelOverride.speechSynthesis); }
					catch { delete modelOverride.speechSynthesis; }
				} else delete modelOverride.speechSynthesis;
				if (mediaType === 'speech-recognition' && modelOverride.speechRecognition !== undefined) {
					try { modelOverride.speechRecognition = resolveSpeechRecognitionOptions(modelOverride.speechRecognition); }
					catch { delete modelOverride.speechRecognition; }
				} else delete modelOverride.speechRecognition;
				const current = modelOverride.capabilities;
				if (current && typeof current === 'object' && 'nativeWebSearch' in current) {
					const { nativeWebSearch: _removed, ...capabilities } = current;
					if (Object.keys(capabilities).length) modelOverride.capabilities = capabilities;
					else delete modelOverride.capabilities;
				}
				if (Object.keys(modelOverride).length) models[modelId] = modelOverride;
			}
			if (Object.keys(models).length) modelOverrides[providerId] = models;
		}
	}
	// 保存时记下的模型资料：只保留仍已添加的模型和结构完整的字段。
	const providerModelDetails: ScribeSettings['providerModelDetails'] = {};
	const rawDetails = stored.providerModelDetails as unknown;
	if (rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)) {
		for (const [id, models] of Object.entries(providerModels)) {
			const entry = (rawDetails as Record<string, ProviderModelDetails | undefined>)[id];
			if (!entry || typeof entry !== 'object' || typeof entry.connection !== 'string' || typeof entry.source !== 'string') continue;
			const saved = Object.fromEntries(models.flatMap((model) => {
				const facts = entry.models?.[model];
				const fields = facts && typeof facts === 'object' && !Array.isArray(facts)
					? Object.entries(facts).filter(([field, value]) => SAVED_MODEL_DETAILS[field]?.(value)) : [];
				if (!fields.length) return [];
				const evidence = normalizeEvidence((facts as { evidence?: unknown }).evidence, new Set(fields.map(([field]) => field)));
				return [[model, { ...Object.fromEntries(fields), ...(evidence && { evidence }) }]];
			}));
			if (Object.keys(saved).length) {
				providerModelDetails[id] = { connection: entry.connection, source: entry.source, models: saved };
			}
		}
	}
	const settings: ScribeSettings = {
		providerId,
		model,
		providerModels,
		...(Object.keys(providerModelDetails).length && { providerModelDetails }),
		disabledProviderIds: Array.isArray(stored.disabledProviderIds)
			? [...new Set(stored.disabledProviderIds.filter((id) => typeof id === 'string' && Object.prototype.hasOwnProperty.call(providerModels, id)))]
			: [],
		modelOverrides,
		thinkingByModel,
		customProviders,
		chatLocation: stored.chatLocation === 'right-sidebar'
			|| stored.chatLocation === 'left-sidebar'
			|| stored.chatLocation === 'editor-tab'
			? stored.chatLocation
			: DEFAULT_SETTINGS.chatLocation,
		...(stored.shellPreference === 'bash' || stored.shellPreference === 'powershell'
			? { shellPreference: stored.shellPreference } : {}),
		browserMode: stored.browserMode === 'headless' || stored.browserMode === 'split-pane'
			? stored.browserMode
			: DEFAULT_SETTINGS.browserMode,
		toolConcurrency: typeof stored.toolConcurrency === 'number' && Number.isFinite(stored.toolConcurrency)
			? Math.max(1, Math.min(8, Math.floor(stored.toolConcurrency))) : DEFAULT_SETTINGS.toolConcurrency,
		confirmChatRemoval: typeof stored.confirmChatRemoval === 'boolean'
			? stored.confirmChatRemoval
			: DEFAULT_SETTINGS.confirmChatRemoval,
		confirmChatDeletion: stored.confirmChatDeletion !== false,
		smoothCaret: typeof stored.smoothCaret === 'boolean' ? stored.smoothCaret : DEFAULT_SETTINGS.smoothCaret,
		logRetentionDays: typeof stored.logRetentionDays === 'number' && Number.isSafeInteger(stored.logRetentionDays) && stored.logRetentionDays >= 0
			? stored.logRetentionDays
			: DEFAULT_SETTINGS.logRetentionDays,
		standaloneTraceRetentionDays: typeof stored.standaloneTraceRetentionDays === 'number'
			&& Number.isSafeInteger(stored.standaloneTraceRetentionDays) && stored.standaloneTraceRetentionDays >= -1
			? stored.standaloneTraceRetentionDays : DEFAULT_SETTINGS.standaloneTraceRetentionDays,
		conversationArchiveDays: typeof stored.conversationArchiveDays === 'number'
			&& Number.isSafeInteger(stored.conversationArchiveDays) && stored.conversationArchiveDays >= 0
			? stored.conversationArchiveDays
			: DEFAULT_SETTINGS.conversationArchiveDays,
		spillCleanupDays: typeof stored.spillCleanupDays === 'number'
			&& Number.isSafeInteger(stored.spillCleanupDays)
			&& stored.spillCleanupDays >= 0
			? stored.spillCleanupDays
			: DEFAULT_SETTINGS.spillCleanupDays,
		subagents: normalizeSubagentSettings(stored.subagents),
		skillSettings: normalizeSkillSettings(stored.skillSettings),
		knowledge: normalizeKnowledgeRetrievalSettings(stored.knowledge),
		memory: normalizeMemorySettings(stored.memory),
		memoryV2: normalizeMemoryV2Settings(stored.memoryV2),
		mcp: normalizeMcpSettings(stored.mcp),
		webSearch: normalizeWebSearchSettings(stored.webSearch),
		completion: normalizeCompletionSettings(stored.completion),
		quickActions: normalizeQuickActions(stored.quickActions, providerId && model ? { providerId, model } : undefined),
		annotations: normalizeAnnotationSettings(stored.annotations),
		annotationLocation: normalizePanelLocation(stored.annotationLocation),
		annotationDisplay: normalizeAnnotationDisplay(stored.annotationDisplay),
		usageLocation: normalizePanelLocation(stored.usageLocation),
		automationLocation: normalizePanelLocation(stored.automationLocation),
		sideChatLocation: normalizePanelLocation(stored.sideChatLocation),
		subagentLocation: normalizePanelLocation(stored.subagentLocation),
		...(stored.media !== undefined && { media: normalizeMediaSettings(stored.media, false, modelOverrides) }),
		...(videoModel && { videoModel }),
		videoLinkModel: (stored.videoLinkModel === undefined ? videoModel : validAnalysisModel(stored.videoLinkModel)) ?? null,
		...(pdfModel && { pdfModel }),
		...(stored.fileParsing !== undefined && { fileParsing: {
			...(typeof stored.fileParsing?.credentialId === 'string' && /^[a-z0-9-]+$/.test(stored.fileParsing.credentialId)
				? { credentialId: stored.fileParsing.credentialId }
				: stored.fileParsing?.credentialId === null ? { credentialId: null } : {}),
		} }),
		...(stored.slashPresets !== undefined ? { slashPresets: normalizePresets(stored.slashPresets) } : {}),
		...(writingRules ? { writingRules } : {}),
		...(writingRulesBackup ? { writingRulesBackup } : {}),
		...(stored.embeddingLimits && { embeddingLimits: normalizeEmbeddingLimits(stored.embeddingLimits) }),
		communication: {
			credentialIds: strings(stored.communication?.credentialIds),
			proxyUrl: typeof stored.communication?.proxyUrl === 'string' ? stored.communication.proxyUrl : '',
			...(typeof stored.communication?.proxyCredentialId === 'string' && stored.communication.proxyCredentialId
				&& { proxyCredentialId: stored.communication.proxyCredentialId }),
			providerNames: strings(stored.communication?.providerNames),
			baseUrls: strings(stored.communication?.baseUrls),
			protocols: strings(stored.communication?.protocols),
		},
		...(normalizePromptCacheSettings(stored.promptCache) && { promptCache: normalizePromptCacheSettings(stored.promptCache) }),
	};
	if ((!providerId && !model) || !isProviderEnabled(settings, providerId) || configuredModelType(settings, providerId, model) !== 'text') {
		reconcileDefaultModel(settings);
	}
	return settings;
}
