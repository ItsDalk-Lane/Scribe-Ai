import type { ModelService, ScribeSettings } from '../../types';
import { isModelAvailable } from '../settings/modelAvailability';
import type { QuickActionModel } from '../settings/quickActions';
import { chatModelKey } from '../settings/thinking';

export const annotationDisplays = ['gallery', 'list', 'table'] as const;
export type AnnotationDisplay = typeof annotationDisplays[number];

export function normalizeAnnotationDisplay(value: unknown): AnnotationDisplay {
	return value === 'list' || value === 'table' ? value : 'gallery';
}

export interface AnnotationSettings {
	/** 边框颜色，#rrggbb */
	commentColor: string;
	remarkColor: string;
	/** AI 生成批注所用的模型；空值跟随聊天模型 */
	model?: QuickActionModel;
	/** 聊天引用笔记时是否附带批注 */
	sendWithNotes: boolean;
}

export const DEFAULT_ANNOTATION_SETTINGS: AnnotationSettings = {
	commentColor: '#086ddd', remarkColor: '#ec7500', sendWithNotes: true,
};

const availableModel = (value: unknown): QuickActionModel | undefined => {
	const choice = value as Partial<QuickActionModel> | null | undefined;
	return typeof choice?.providerId === 'string' && choice.providerId && typeof choice.model === 'string' && choice.model
		? { providerId: choice.providerId, model: choice.model } : undefined;
};

/** 读取时校验：不合法的颜色回落到默认值，结构不完整的模型视为跟随聊天模型。 */
export function normalizeAnnotationSettings(input?: unknown): AnnotationSettings {
	const raw = input && typeof input === 'object' ? input as Partial<AnnotationSettings> : {};
	const color = (value: unknown, fallback: string) => typeof value === 'string' && /^#[\da-f]{6}$/iu.test(value)
		? value.toLowerCase() : fallback;
	return {
		commentColor: color(raw.commentColor, DEFAULT_ANNOTATION_SETTINGS.commentColor),
		remarkColor: color(raw.remarkColor, DEFAULT_ANNOTATION_SETTINGS.remarkColor),
		...(availableModel(raw.model) && { model: availableModel(raw.model) }),
		sendWithNotes: raw.sendWithNotes !== false,
	};
}

export function annotationSettings(settings: Pick<ScribeSettings, 'annotations'>): AnnotationSettings {
	return settings.annotations ?? DEFAULT_ANNOTATION_SETTINGS;
}

/** 生成批注所用的模型：设置里选定的，否则跟随聊天模型。这里只判可用性，不替换成别的模型。 */
export function annotationModel(settings: ScribeSettings, modelType: ModelService['modelType']) {
	const choice = annotationSettings(settings).model
		?? (settings.providerId && settings.model ? { providerId: settings.providerId, model: settings.model } : undefined);
	if (!choice || !isModelAvailable(settings, choice, modelType)) return undefined;
	const preferred = annotationSettings(settings).model ? undefined : settings.thinkingByModel[chatModelKey(choice.providerId, choice.model)];
	return { choice, preferred };
}
