import { isSecureServiceUrl } from '../../communication/serviceAddress';

export const DEFAULT_COMPLETION_BASE_URL = 'https://api.deepseek.com/beta';
export const DEFAULT_COMPLETION_MODEL = 'deepseek-flash';
export const DEFAULT_COMPLETION_TRIGGER = 'Tab';

/** 管线调参常量。文档里未标「可配置」的数值集中在这里，便于用真实笔记样例实测后调整。 */
export const COMPLETION_TUNING = {
	prefixMax: 2000,
	suffixMax: 500,
	evidenceDistance: 12_000,
	alignShrinkMax: 0.4,
	suffixMinCutRatio: 0.3,
	fenceExtendMax: 4000,
	minOverlap: 3,
	minRepeat: 4,
	breakerFailures: 3,
	breakerCooldownMs: 30_000,
} as const;

export interface CompletionSettings {
	enabled: boolean;
	autoTrigger: boolean;
	/** 未指定时使用 DeepSeek 的原生补全接口。 */
	promptModel?: { providerId: string; model: string };
	baseUrl: string;
	model: string;
	temperature: number;
	timeoutMs: number;
	/** 请求与接受共用的组合键名，顺序固定为 Ctrl-Alt-Shift-Meta-键。 */
	triggerKey: string;
	/** length 回退时允许再退到分句标点。 */
	clauseFallback: boolean;
	/** 在前文最前面拼上标题层级路径，给模型全局主题。 */
	includeHeadingContext: boolean;
	/** 缺省复用模型设置里关联的 DeepSeek 密钥，null 表示用户已解除链接。 */
	credentialId?: string | null;
}

export const DEFAULT_COMPLETION_SETTINGS: CompletionSettings = {
	enabled: false,
	autoTrigger: false,
	baseUrl: DEFAULT_COMPLETION_BASE_URL,
	model: DEFAULT_COMPLETION_MODEL,
	temperature: 0.4,
	timeoutMs: 6000,
	triggerKey: DEFAULT_COMPLETION_TRIGGER,
	clauseFallback: false,
	includeHeadingContext: false,
};

/** 只接受不带凭据的 HTTPS 地址（本机服务允许 HTTP），其余回落到官方 Beta 地址。 */
export function completionBaseUrl(value: unknown): string {
	if (typeof value !== 'string' || !value.trim()) return DEFAULT_COMPLETION_BASE_URL;
	const trimmed = value.trim().replace(/\/+$/u, '');
	if (!URL.canParse(trimmed)) return DEFAULT_COMPLETION_BASE_URL;
	const url = new URL(trimmed);
	return isSecureServiceUrl(url) ? trimmed : DEFAULT_COMPLETION_BASE_URL;
}

const number = (value: unknown, fallback: number, min: number, max: number) =>
	typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : fallback;

/** 只接受修饰键加一个实际按键的组合，单按修饰键和空白一律回落到 Tab。 */
export function completionTriggerKey(value: unknown): string {
	if (typeof value !== 'string') return DEFAULT_COMPLETION_TRIGGER;
	const trimmed = value.trim();
	return /^(?:(?:Ctrl|Alt|Shift|Meta)-)*\S{1,20}$/u.test(trimmed) && !/^(?:Ctrl|Alt|Shift|Meta)$/u.test(trimmed)
		? trimmed : DEFAULT_COMPLETION_TRIGGER;
}

export function normalizeCompletionSettings(raw?: Partial<CompletionSettings>): CompletionSettings {
	const model = typeof raw?.model === 'string' ? raw.model.trim() : '';
	const credentialId = raw?.credentialId;
	const providerId = typeof raw?.promptModel?.providerId === 'string' ? raw.promptModel.providerId.trim() : '';
	const promptModel = typeof raw?.promptModel?.model === 'string' ? raw.promptModel.model.trim() : '';
	return {
		enabled: raw?.enabled === true,
		autoTrigger: raw?.autoTrigger === true,
		...(providerId && promptModel && { promptModel: { providerId, model: promptModel } }),
		baseUrl: completionBaseUrl(raw?.baseUrl),
		model: model || DEFAULT_COMPLETION_MODEL,
		temperature: number(raw?.temperature, DEFAULT_COMPLETION_SETTINGS.temperature, 0, 2),
		timeoutMs: Math.round(number(raw?.timeoutMs, DEFAULT_COMPLETION_SETTINGS.timeoutMs, 1000, 30_000)),
		triggerKey: completionTriggerKey(raw?.triggerKey),
		clauseFallback: raw?.clauseFallback === true,
		includeHeadingContext: raw?.includeHeadingContext === true,
		...(credentialId === null || (typeof credentialId === 'string' && /^[a-z0-9-]+$/u.test(credentialId))
			? { credentialId } : {}),
	};
}
