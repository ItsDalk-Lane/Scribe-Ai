import type { ToolDefinition } from '../types';
import type { ToolOperation } from './defineTool';
import { defineTool, textOutput } from './defineTool';
import { ToolError } from './toolErrors';
import {
	SEARCH_MODEL_INPUT_SCHEMA, SEARCH_INPUT_SCHEMA, SEARCH_TOOL_DESCRIPTION, WRITE_MODEL_INPUT_SCHEMA,
	WRITE_INPUT_SCHEMA, WRITE_TOOL_DESCRIPTION, validateSearchResultShape, validateWriteResultShape,
} from '../orchestration/memoryV2/toolContract';
import { searchResult } from '../orchestration/memoryV2/searchOps';
import { pauseRun } from '../orchestration/runResume';
import type { MemoryV2WritePreview } from '../orchestration/memoryV2/toolTypes';
import type { ToolContext } from '../types';

function memoryContext(ctx: ToolContext) {
	return ctx.memoryV2?.context;
}

function deniedSearch(ctx: ToolContext) {
	const context = memoryContext(ctx);
	const result = context ? searchResult('denied') : searchResult('unavailable');
	return JSON.stringify(result);
}

const deniedWrite = JSON.stringify({ status: 'denied', id: null, v: null, undo: null, reason: 'write-denied' });

export const searchMemoryV2: ToolDefinition = defineTool({
	name: 'SearchMemory',
	description: SEARCH_TOOL_DESCRIPTION,
	inputSchema: SEARCH_INPUT_SCHEMA,
	modelInputSchema: SEARCH_MODEL_INPUT_SCHEMA,
	// 精简声明没有条件必填项。给模型具体的修正方向，不代填查询或自动切换模式。
	adaptLegacyInput(raw) {
		if (raw.query === undefined) {
			if (raw.mode === 'history') {
				throw new ToolError('tool-input-invalid', 'history 必须提供非空 query（原话关键词），不能只传条数或日期。已找到原句就直接回答，勿重复查询。');
			}
			if (raw.mode === 'deep' || raw.mode === 'fast' || raw.mode === undefined) {
				throw new ToolError('tool-input-invalid', '请在 query 中写明要核实的对象和问题。');
			}
			if ((raw.mode === 'timeline' || raw.mode === 'relation') && raw.id === undefined) {
				throw new ToolError('tool-input-invalid', 'timeline 和 relation 只查记忆，必须提供 query 或记忆 id。无法用它们补查历史原话。');
			}
		}
		return raw;
	},
	...textOutput,
	isReadOnly: true,
	effects: ['history-read', 'network'],
	concurrentSafe: true,
	isVisible: ctx => Boolean(ctx.memoryV2Access?.query),
	classify(input) {
		const deep = (input as { mode?: string }).mode === 'deep';
		return deep
			? { parallel: false, effects: ['history-read', 'network'] }
			: { parallel: true, effects: ['history-read'] };
	},
	async prepare(input, ctx): Promise<ToolOperation<string>> {
		const raw = input;
		const mode = raw.mode ?? 'fast';
		const service = ctx.memoryV2?.service;
		const context = memoryContext(ctx);
		if (!service || !context || !ctx.memoryV2Access?.query) {
			return { run: () => deniedSearch(ctx) };
		}
		const callId = ctx.toolCallId ?? undefined;
		const runOptions = {
			grant: ctx.task.request.memoryV2Grant, instruction: ctx.task.request.instruction,
			steeringTexts: ctx.memoryV2Access.steeringTexts, signal: ctx.signal,
			canSend: () => ctx.permissions.canSendOutbound(),
		};
		const token = service.allocateReceiptToken('SearchMemory');
		if (mode === 'deep') {
			// 预检失败也签发无正文回执，让宿主区分当轮拒绝与历史上不可验证的同名结果。
			const stopped = (output:ReturnType<typeof searchResult>) => ({
				independent:true as const,
				memoryV2Receipt:{token,tool:'SearchMemory' as const},
				async run() {
					await service.issueSearchReceipt(context,token,output,{mode:'deep',...(callId?{callId}:{})},runOptions);
					return JSON.stringify(output);
				},
			});
			if (!ctx.permissions.canSendOutbound()) return stopped(searchResult('denied'));
			const preflight = await service.searchDeepPreflight(context, raw, runOptions);
			if (!preflight.allowed) return stopped(preflight.result);
			const approvedDigest = preflight.approval.digest;
			const deepRunOptions = {
				...runOptions, approvedDigest,
				...((ctx.memoryV2Access?.resultBudgetTokens) !== undefined ? { resultBudgetTokens: (ctx.memoryV2Access?.resultBudgetTokens) } : {}),
			};
			return {
				independent: true,
				parallel: false,
				effects: ['history-read', 'network'],
				approval: {
					kind: 'memory-deep', title: 'Approve deep memory recall', target: preflight.approval.target,
					after: preflight.approval.summary, reason: preflight.approval.reason, humanRequired: true, effects: ['network'],
				},
				memoryV2Receipt: { token, tool: 'SearchMemory' },
				async run() {
					// 审批期间权限变化立即拒绝，不再进入深度模型发送包。
					let output = searchResult('denied');
					if (ctx.permissions.canSendOutbound()) {
						const result = await service.search(context, raw, deepRunOptions);
						output = validateSearchResultShape(result) ? result : searchResult('invalid');
					}
					await service.issueSearchReceipt(context, token, output, {
						mode: 'deep',
						...(callId ? { callId } : {}),
						...(output.truncated ? { truncated: true } : {}),
						...(output.job ? { job: output.job } : {}),
					}, { ...deepRunOptions, grant: ctx.task.request.memoryV2Grant });
					return JSON.stringify(output);
				},
			};
		}
		return {
			independent: true,
			parallel: true,
			effects: ['history-read'],
			memoryV2Receipt: { token, tool: 'SearchMemory' },
			async run() {
				const result = await service.search(context, raw, { ...runOptions, ...((ctx.memoryV2Access?.resultBudgetTokens) !== undefined ? { resultBudgetTokens: (ctx.memoryV2Access?.resultBudgetTokens) } : {}) });
				const output = validateSearchResultShape(result) ? result : searchResult('invalid');
				await service.issueSearchReceipt(context, token, output, {
					mode,
					...(callId ? { callId } : {}),
					...(mode==='detail' && raw.id && /^T[a-f0-9]+$/u.test(raw.id)?{topicId:raw.id}:{}),
					...(mode === 'detail' && output.truncated ? { detailTruncated: true } : {}),
					...(output.truncated ? { truncated: true } : {}),
					...(output.excerpt ? { excerptRef: output.excerpt.ref } : {}),
					...(output.job ? { job: output.job } : {}),
				}, runOptions);
				return JSON.stringify(output);
			},
		};
	},
});

export const memoryWriteV2: ToolDefinition = defineTool({
	name: 'WriteMemory',
	description: WRITE_TOOL_DESCRIPTION,
	inputSchema: WRITE_INPUT_SCHEMA,
	modelInputSchema: WRITE_MODEL_INPUT_SCHEMA,
	...textOutput,
	isReadOnly: false,
	effects: ['memory-write'],
	resultError: 'memory',
	isVisible: ctx => Boolean(ctx.memoryV2Access?.write),
	async prepare(input, ctx): Promise<ToolOperation<string>> {
		const raw = input;
		const service = ctx.memoryV2?.service;
		const context = memoryContext(ctx);
		if (!service || !context || !ctx.memoryV2Access?.write) {
			return { independent: true, run: () => deniedWrite };
		}
		const token = service.allocateReceiptToken('WriteMemory');
		const callId = ctx.toolCallId ?? undefined;
		let pendingId: string | undefined;
		const runOptions = {
			grant: ctx.task.request.memoryV2Grant, instruction: ctx.task.request.instruction,
			steeringTexts: ctx.memoryV2Access.steeringTexts, userTexts: ctx.memoryV2Access.userTexts,
			signal: ctx.signal,
			onWritePreview: (preview: MemoryV2WritePreview) => {
				if (ctx.signal.aborted && ctx.signal.reason !== pauseRun) return;
				pendingId = preview.id;
				ctx.openMemoryWritePreview?.(preview);
			},
		};
		return {
			independent: true,
			effects: ['memory-write'],
			memoryV2Receipt: { token, tool: 'WriteMemory' },
			async run() {
				const result = await service.write(context, raw, runOptions);
				const output = validateWriteResultShape(result) ? result : { status: 'invalid' as const, id: null, v: null, undo: null, reason: 'invalid-result' };
				await service.issueWriteReceipt(context, token, output, { ...runOptions, ...(pendingId ? { pendingId } : {}), ...(callId ? { callId } : {}) });
				return JSON.stringify(output);
			},
		};
	},
});
