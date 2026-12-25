import type { ModelRequest, ModelResponse, ModelService, ModelStream, ModelUsageReceipt, ScribeSettings } from '../../../../types';
import type { NovelBook } from '../../model';
import { prepareNovel, runNovel, type NovelHooks, type NovelPlan, type NovelRequest } from '..';

export function candidate(plan: NovelPlan, values: Record<string, string> = {}) {
	return { alts: Array.from({ length: plan.request.count! }, (_, i) => ({
		rows: plan.targets.map((row, j) => ({ n: j + 1, value: values[row.field] ?? (row.field === 'kind' ? '地点' : '短稿' + i + '-' + j) })),
	})) };
}

export function fixture() {
	const settings = { providerId: 'test', model: 'writer', providerModels: { test: ['writer'] }, modelOverrides: {},
		customProviders: {}, disabledProviderIds: [], thinkingByModel: {},
		communication: { baseUrls: {}, protocols: {}, credentialIds: {} } } as unknown as ScribeSettings;
	const sent: ModelRequest[] = [];
	const state = { content: '', endpoint: 'https://models.example/v1/chat/completions', base: 'https://models.example/v1',
		contextWindow: 16_384, structured: true, stop: 'end' as ModelResponse['stopReason'], cancelled: false,
		beforeSend: () => {}, onStream: () => {} };
	const models = {
		modelType: () => 'text',
		modelConnection: () => ({ api: 'openai-completions', baseUrl: state.base, source: 'configured' }),
		thinkingOptions: () => ({ levels: ['off'] }),
		modelCapabilities: () => ({ structuredOutput: state.structured }),
		contextLimits: () => ({ contextWindow: state.contextWindow, maxTokens: 4096 }),
		stream(request: ModelRequest, usage: (receipt: ModelUsageReceipt) => void): ModelStream {
			return {
				async *[Symbol.asyncIterator]() {
					state.beforeSend();
					await request.beforeSend?.(state.endpoint);
					await request.onTransmission?.(state.endpoint);
					sent.push(request);
					await request.onDispatch?.(state.endpoint, 0);
					usage({ reportedUsage: { output: 3 }, usageStatus: 'provisional' });
					state.onStream();
					yield { type: 'thinking_delta', contentIndex: 0, delta: '内部思考不可见' };
					yield { type: 'text_delta', contentIndex: 1, delta: state.content.slice(0, -2) };
					yield { type: 'text_delta', contentIndex: 1, delta: state.content.slice(-2) };
				},
				result: async () => ({ raw: { version: 1, protocol: 'test', provider: 'test', model: 'writer', content: [],
					stopReason: state.stop, timestamp: 0, usage: { input: 2, cacheRead: 0, cacheWrite: 0, output: 7, totalTokens: 9,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
					content: state.content, toolCalls: [], stopReason: state.stop, reportedUsage: { output: 7 }, usageStatus: 'final' }),
				cancel() { state.cancelled = true; },
			};
		},
	} as unknown as ModelService;
	const controller = new AbortController();
	const preview = (b: NovelBook, r: NovelRequest) => prepareNovel(b, r, settings, models);
	const run = (p: NovelPlan, hooks?: Partial<NovelHooks>) => runNovel(p, settings, models,
		{ signal: controller.signal, verify: async () => true, ...hooks });
	return { settings, models, sent, state, controller, preview, run };
}
