import { createHash, randomUUID } from 'node:crypto';
import { isSecureServiceUrl } from '../../../communication/serviceAddress';
import { reportedCost } from '../../../communication/reportedUsage';
import type { ModelRequest, ModelService, ModelUsageReceipt, ScribeSettings } from '../../../types';
import { isModelAvailable } from '../../settings/modelAvailability';
import { guardModelConnection, queuedModelDestination, sameQueuedDestination, withPreparedModels } from '../../settings/modelConnection';
import { chatModelKey, chatReasoningForRequest } from '../../settings/thinking';
import type { NovelBook } from '../model';
import { composeNovel } from './payload';
import { previewText, readNovelResponse } from './response';
import type { NovelHooks, NovelPlan, NovelRequest, NovelResult } from './types';

interface Prepared {
	prompt: Pick<ModelRequest, 'system' | 'messages' | 'maxTokens' | 'responseSchema'>;
	check: () => void;
	hash: string;
}
// A preview is intentionally not serializable as a send capability. Reopen/retry must prepare again.
const previews = new WeakMap<NovelPlan, Prepared>();
const stamp = (plan: NovelPlan) => createHash('sha256').update(JSON.stringify(plan)).digest('hex');
const changed = () => new Error('创作目标、资料授权或模型接收方已变化，请重新预览。');

function tokenLimits(models: ModelService, choice: {providerId: string; model: string}) {
	// Unlisted and custom models report 0 for an unknown limit. Use the same budget at preview and dispatch.
	const limits = models.contextLimits?.(choice);
	return {windowSize: limits?.contextWindow || 16_384, output: limits?.maxTokens || 4096};
}

function destination(request: NovelRequest, settings: ScribeSettings, models: ModelService) {
	const { model, providerId } = request.model ?? settings;
	const choice = { model, providerId };
	if (!isModelAvailable(settings, choice, models.modelType)) throw new Error('请在设置中选择可用的文字模型。');
	const receiver = queuedModelDestination(choice, models.modelConnection);
	if (!receiver || !isSecureServiceUrl(new URL(receiver.baseUrl))) throw new Error('当前模型连接不可用，请核对接收地址。');
	return receiver;
}

/** Pure preview: it performs no network, file, or storage operations. */
export function prepareNovel(book: NovelBook, input: NovelRequest, settings: ScribeSettings, models: ModelService): NovelPlan {
	const request = JSON.parse(JSON.stringify(input)) as NovelRequest;
	if (request.mode === 'assist' && request.tool === 'review') {
		request.mode = 'review';
		// A local review shortcut must never inherit the broader scope of a previous operation.
		delete request.all;
	}
	request.count = ['discuss', 'review', 'memory'].includes(request.mode) ? 1 : request.count ?? 1;
	if (!Number.isInteger(request.count) || request.count < 1 || request.count > 3) throw new Error('请选择一到三份方案。');
	const receiver = destination(request, settings, models);
	const { providerId, model } = receiver;
	const check = guardModelConnection(settings, receiver, models.modelConnection, models.modelType);
	const {windowSize, output} = tokenLimits(models, {providerId, model});
	const structured = !!models.modelCapabilities?.(providerId, model).structuredOutput;
	const { prompt, ...preview } = composeNovel(book, request, windowSize, output, structured);
	const plan = { bookId: book.id, request, receiver, ...preview };
	previews.set(plan, { prompt, check, hash: stamp(plan) });
	return plan;
}

/** Execute a single approved plan. Only the content and the receipts escape this function. */
export async function runNovel(plan: NovelPlan, settings: ScribeSettings, models: ModelService, hooks: NovelHooks): Promise<NovelResult> {
	const prepared = previews.get(plan);
	if (!prepared) throw new Error('这次预览已失效，请重新确认目标和资料。');
	previews.delete(plan);
	if (plan.coverage && !plan.coverage.full && !plan.coverage.excerpts && !plan.coverage.records) {
		throw new Error('未纳入任何章节正文或有效证据。请手动引用正文片段、释放容量或改用单章审读。');
	}
	const { signal } = hooks;
	const { providerId, model } = plan.receiver;
	const choice = { providerId, model };
	const check = () => {
		signal.throwIfAborted();
		prepared.check();
		if (stamp(plan) !== prepared.hash || !sameQueuedDestination(plan.receiver, destination(plan.request, settings, models))) throw changed();
	};
	const verify = async (address?: string) => {
		check();
		if (address) {
			const actual = URL.parse(address), base = new URL(plan.receiver.baseUrl);
			const prefix = base.pathname.replace(/\/+$/u, '');
			if (!actual || !isSecureServiceUrl(actual) || actual.origin !== base.origin
				|| (prefix && actual.pathname !== prefix && !actual.pathname.startsWith(prefix + '/'))) throw changed();
		}
		if (!await hooks.verify(plan)) throw changed();
		check();
	};
	await verify();
	return withPreparedModels(models, async () => {
		await models.prepareModel?.(choice, signal);
		check();
		const {windowSize, output} = tokenLimits(models, choice);
		if (output < plan.maxTokens || windowSize < plan.inputTokens + plan.maxTokens) throw changed();
		const preferred = settings.thinkingByModel[chatModelKey(providerId, model)];
		const reasoning = chatReasoningForRequest(models.thinkingOptions(choice, preferred), preferred) ?? null;
		const id = 'novel:' + randomUUID();
		let usage: ModelUsageReceipt | undefined;
		const observe = (receipt: ModelUsageReceipt) => {
			if (signal.aborted) return;
			usage = receipt;
			hooks.onUsage?.(receipt);
		};
		const stream = models.stream({
			...choice, ...prepared.prompt, signal, reasoning, tools: [], maxRetries: 0,
			usageKind: plan.request.mode === 'review' ? 'review' : 'quick-action',
			// The provider normally mirrors standalone prompts and replies into a separate trace.
			// Novel data is owned by its private history. Keep the shared usage ledger, omit this copy.
			containsLocalEvidence: true,
			requestCapture: { taskId: id, requestId: id, attempt: 0, containsLocalEvidence: true, record: async () => {} },
			beforeSend: verify,
			onTransmission: async () => { check(); },
			onDispatch: async () => { hooks.onDispatch?.(); },
		}, observe);
		const cancel = () => stream.cancel(signal.reason);
		signal.addEventListener('abort', cancel, { once: true });
		try {
			signal.throwIfAborted();
			let raw = '', visible = '', last = 0;
			const show = (text: string) => {
				if (text && text !== visible) { visible = text; hooks.onText?.(text); }
			};
			for await (const event of stream) {
				signal.throwIfAborted();
				if (!hooks.onText || event.type !== 'text_delta') continue;
				raw += event.delta;
				if (!plan.targets.length) show(raw);
				else if (!visible || Date.now() - last > 60) {
					show(previewText(raw));
					last = Date.now();
				}
			}
			const result = await stream.result();
			signal.throwIfAborted();
			if (result.toolCalls.length || result.stopReason !== 'end' || result.progressOnly) {
				throw new Error('模型未完整返回正文。请缩小生成范围或减少方案数再试。');
			}
			const cost = reportedCost(result.usage) ?? reportedCost(result.raw.usage) ?? usage?.cost;
			const final = { ...usage, reportedUsage: result.reportedUsage ?? usage?.reportedUsage,
				estimatedUsage: result.estimatedUsage ?? usage?.estimatedUsage, cost, usageStatus: result.usageStatus ?? usage?.usageStatus ?? 'final' };
			observe(final);
			const parsed = readNovelResponse(plan, result.content);
			show(parsed.text || parsed.alts.map(a => a.rows.map(r => r.value).join('\n')).join('\n\n'));
			signal.throwIfAborted();
			return { ...parsed, usage: final };
		} catch (error) {
			if (!signal.aborted) stream.cancel(error);
			signal.throwIfAborted();
			throw error;
		} finally {
			signal.removeEventListener('abort', cancel);
		}
	});
}
