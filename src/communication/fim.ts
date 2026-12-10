import { createNodeFetch } from './nodeFetch';
import { observeOutbound } from './outboundLog';
import { isSecureServiceUrl } from './serviceAddress';

/** FIM 请求体只带这些字段；不发送 thinking、tools、messages、top_p、echo、logprobs。 */
export interface FimCall {
	baseUrl: string;
	model: string;
	temperature: number;
	prefix: string;
	suffix: string;
	stop: string[];
	maxTokens: number;
}

export interface FimUsage {
	promptTokens?: number;
	completionTokens?: number;
	cacheHitTokens?: number;
}

export interface FimResponse {
	text: string;
	finishReason: string | null;
	usage?: FimUsage;
}

/** 失败分类只用于日志与熔断，不弹提示。 */
export class FimFailure extends Error {
	constructor(message: string, readonly kind: 'http' | 'response', readonly status?: number) {
		super(message);
		this.name = 'FimFailure';
	}
}

const fimFetch = createNodeFetch(undefined, { observer: observeOutbound });

const object = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const count = (value: unknown): number | undefined =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** 服务方的错误说明若带出密钥，抹掉后再写日志。 */
async function failureDetail(response: Response, key: string): Promise<string> {
	const detail = await response.text().then((body) => {
		const parsed = object(JSON.parse(body.slice(0, 4096)));
		const message = object(parsed?.error)?.message ?? parsed?.message;
		return typeof message === 'string' ? message.replace(/\s+/gu, ' ').trim().slice(0, 200) : '';
	}).catch(() => '');
	return detail.split(key).join('[已隐藏]');
}

/** DeepSeek 原生补全每次只发一次请求，不重试。 */
export async function sendFim(call: FimCall, key: string, signal: AbortSignal, fetcher: typeof fetch = fimFetch): Promise<FimResponse> {
	const url = new URL(call.baseUrl.replace(/\/+$/u, '') + '/completions');
	if (!isSecureServiceUrl(url)) throw new FimFailure('补全接口地址必须是 HTTPS 或本机地址。', 'http');
	const body: Record<string, unknown> = {
		model: call.model,
		prompt: call.prefix,
		max_tokens: call.maxTokens,
		temperature: call.temperature,
		stop: call.stop,
		stream: false,
	};
	// 空或仅空白的后文视为无后文，整个字段省略。
	if (call.suffix.trim()) body.suffix = call.suffix;
	const response = await fetcher(url.toString(), {
		method: 'POST', redirect: 'error', signal,
		headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		// 错误正文已被读取，不能再 cancel 已锁定的流。
		const detail = await failureDetail(response, key);
		throw new FimFailure(`补全请求失败（HTTP ${response.status}）${detail ? '：' + detail : ''}`, 'http', response.status);
	}
	const parsed = object(await response.json().catch(() => undefined));
	const choice = object(Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined);
	if (typeof choice?.text !== 'string') throw new FimFailure('补全服务没有返回文本。', 'response');
	const usage = object(parsed?.usage);
	const promptTokens = count(usage?.prompt_tokens);
	const completionTokens = count(usage?.completion_tokens);
	const cacheHitTokens = count(usage?.prompt_cache_hit_tokens);
	return {
		text: choice.text,
		finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
		...(promptTokens !== undefined || completionTokens !== undefined || cacheHitTokens !== undefined
			? { usage: { promptTokens, completionTokens, cacheHitTokens } } : {}),
	};
}
