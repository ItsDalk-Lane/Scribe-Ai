import { isThinkingLevel } from '../orchestration/settings/thinking';
import { catalogVideoInput } from '../communication/modelVideo';
import { thinkingOffOf } from '../communication/modelCatalog';
import type { ModelCatalogDetails, ModelInputModality, ModelOverride, ProviderModelInfo } from '../types';

const DEFAULT_THINKING = ['minimal', 'low', 'medium', 'high'];
const INPUT_MODALITIES = new Set<string>(['text', 'image', 'audio', 'video', 'pdf']);

function tokenLimit(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function inputModalities(value: unknown): ModelInputModality[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return [...new Set(value.filter((entry: unknown): entry is ModelInputModality => typeof entry === 'string' && INPUT_MODALITIES.has(entry)))];
}

/** 只按当前连接的模型资料补齐缺失字段，保留已保存的值和明确的 false。 */
export function prefillModelConfiguration(
	override: ModelOverride | undefined, details?: ModelCatalogDetails, bundled?: ProviderModelInfo,
	off: ModelCatalogDetails['thinkingOff'] = thinkingOffOf(details),
) {
	const catalogContext = tokenLimit(details?.contextWindow) ?? tokenLimit(bundled?.contextWindow);
	const catalogOutput = tokenLimit(details?.maxTokens) ?? tokenLimit(bundled?.maxTokens);
	const knownInput = inputModalities(details?.evidence?.inputModalities?.conflict ? undefined : details?.inputModalities)
		?? inputModalities(bundled?.input);
	const video = catalogVideoInput(details);
	const catalogInput: ModelInputModality[] | undefined = video === undefined || video === knownInput?.includes('video')
		? knownInput : video ? [...(knownInput ?? ['text']), 'video'] : knownInput?.filter((value) => value !== 'video');
	const nativeLevels = bundled?.thinkingLevels ?? [];
	const reportedLevels = Array.isArray(details?.reportedThinkingLevels) ? details.reportedThinkingLevels.filter(isThinkingLevel) : undefined;
	const catalogLevels = reportedLevels ?? (details?.thinkingLevels?.length ? details.thinkingLevels.filter(isThinkingLevel) : undefined)
		?? (nativeLevels.length ? nativeLevels : undefined);
	const savedLevels = Array.isArray(override?.thinkingLevels) ? override.thinkingLevels.filter(isThinkingLevel)
		: isThinkingLevel(override?.thinkingLevel) ? [override.thinkingLevel] : undefined;
	// 官方资料说能关闭就解锁，即使内置记录标成必须推理；明确说不能或没有说明时沿用内置记录的限制。
	const canOff = off !== undefined && off !== false;
	const requiresReasoning = !canOff && (off === false || bundled?.requiresReasoning === true);
	// 能关闭时「关」排在档位首位；已保存的列表是用户自己的排列。
	const offFirst = canOff || (!requiresReasoning && bundled?.reasoning === true);
	const thinkingLevels = [...new Set([...(offFirst && savedLevels === undefined ? ['off'] : []), ...(savedLevels ?? catalogLevels ?? DEFAULT_THINKING)])]
		.filter((level) => level !== 'off' || !requiresReasoning);
	return {
		contextWindow: tokenLimit(override?.contextWindow) ?? catalogContext ?? 128000,
		maxTokens: tokenLimit(override?.maxTokens) ?? catalogOutput ?? 8000,
		input: inputModalities(override?.input) ?? catalogInput ?? ['text' as const],
		// 官方资料说能关闭，也就确认了这个型号支持推理。
		reasoning: requiresReasoning || (override?.capabilities?.reasoning ?? (canOff || (details?.reasoning ?? bundled?.reasoning) || false)),
		tools: override?.capabilities?.tools ?? details?.tools ?? true,
		structuredOutput: override?.capabilities?.structuredOutput ?? (!details?.evidence?.structuredOutput?.conflict && details?.structuredOutput === true),
		requiresReasoning,
		thinkingLevels,
		literalThinkingLevels: override?.literalThinkingLevels === true || (savedLevels === undefined && reportedLevels !== undefined
			&& reportedLevels.some((level) => level !== 'off' && level !== 'minimal' && !nativeLevels.some((native) => native === level))),
	};
}

export interface ModelDraftChange {
	model: string;
	previousModel: string;
	override: ModelOverride;
}

/** 更新模型列表和覆盖项，由调用方决定何时提交。 */
export function applyModelDraft(
	models: string[],
	overrides: Record<string, ModelOverride>,
	change: ModelDraftChange,
): { models: string[]; overrides: Record<string, ModelOverride> } {
	const nextModels = [...new Set(models.map((entry) => entry === change.previousModel ? change.model : entry))];
	if (!nextModels.includes(change.model)) nextModels.push(change.model);
	const nextOverrides = { ...overrides };
	if (change.previousModel !== change.model) delete nextOverrides[change.previousModel];
	if (Object.keys(change.override).length) nextOverrides[change.model] = change.override;
	else delete nextOverrides[change.model];
	return { models: nextModels, overrides: nextOverrides };
}
