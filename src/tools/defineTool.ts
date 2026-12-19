import { Validator, type Schema, type ValidationResult } from '@cfworker/json-schema';
import type { FromSchema, JSONSchema } from 'json-schema-to-ts';
import { receiptError, ToolError, type ReceiptKind } from './toolErrors';
import { unexpectedFields } from './support/toolInput';
import { snapshotToolInput } from './support/toolSnapshot';
import type { PreparedTool, ToolBehaviorContext, ToolBehaviorHint, ToolCallOrigin, ToolContext, ToolDefinition, ToolImpact } from '../types';

type ToolSchema = Exclude<JSONSchema, boolean>;
type InputSchema = ToolSchema & { type: 'object' };
// 等具体工具给出声明后再展开类型，避免编译器递归枚举所有可能的 JSON Schema。
export type InferSchema<S> = S extends JSONSchema ? FromSchema<S, { keepDefaultedPropertiesOptional: true }> : never;

/** 保留字段、枚举与必填项的字面量类型，同时保持原有的模型参数格式。 */
export function objectSchema<const P extends Record<string, JSONSchema>, const R extends readonly (keyof P & string)[]>(
	properties: P, required: R,
) {
	return { type: 'object', properties, required, additionalProperties: false } as const;
}

// 进程内的旧调用可以显式传入 undefined。仅省略已声明的字段，未知字段仍由公共校验器拒绝。
export function omitUnsetOptions(input: Readonly<Record<string, unknown>>, fields: readonly string[]) {
	return Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== undefined || !fields.includes(key)));
}

/** 只处理指定数组中各对象的已知可选字段，不递归清理用户传入的任意 JSON。 */
export function omitUnsetItemOptions(input: Readonly<Record<string, unknown>>, key: string, fields: readonly string[]) {
	const items = input[key];
	if (!Array.isArray(items)) return input;
	return { ...input, [key]: items.map((item: unknown) => isPlainObject(item) ? omitUnsetOptions(item, fields) : item) };
}

type MaybePromise<T> = T | Promise<T>;
export type ToolOperation<T> = Omit<PreparedTool, 'run'> & {
	run(editedContent?: string): MaybePromise<T>;
};

export const textOutput = {
	outputSchema: { type: 'string' },
	render: (text: string) => text,
} as const;

// 嵌套错误只传声明中违反的规则位置，不传调用方输入或校验器原始报错。
export type ToolFieldError = (field: string, property: ToolSchema | undefined, rules: readonly string[]) => string;
type LegacyInputAdapter = (input: Readonly<Record<string, unknown>>, fields: readonly string[], origin?: ToolCallOrigin) => Record<string, unknown>;

// 工具可以要求审批和复核，审批决定、重试与持久化由宿主负责。嵌套调用仍经执行器独立授权。
type PreparationContext = Omit<ToolContext, 'approve' | 'retryApproval' | 'saveApprovalMode' | 'recordApproval'>;
type RenderContext = Pick<ToolContext, 'toolName'> & { batchEntry?: true };

type Prepare<I extends InputSchema, O extends ToolSchema> =
	(input: NoInfer<InferSchema<I>>, ctx: PreparationContext) => MaybePromise<ToolOperation<NoInfer<InferSchema<O>>>>;

type ToolHeader = Pick<ToolDefinition, 'name' | 'isAvailable' | 'isVisible' | 'maxResultSizeChars'> & {
	/** 解释器或服务商可在注册后切换，向模型列出时再取当前说明。 */
	description: string | (() => string);
};

type InputConfig<I extends InputSchema> = {
	inputSchema: I;
	/** 仅用于模型展示。旧调用、角色限制和外部协议仍由本地声明与业务规则处理。 */
	modelInputSchema?: ToolDefinition['inputSchema'];
	adaptLegacyInput?: LegacyInputAdapter;
	/** 保持旧异步调用在参数或权限错误时也返回拒绝的 Promise。 */
	asyncPreparation?: true;
};

type InputValidation = {
	emptyInput?: true;
	fieldError?: ToolFieldError;
	reportUnknownFields?: true;
	/** 仅用于原先必须先于参数校验的同步门禁。 */
	beforeValidate?: (ctx: PreparationContext, raw: unknown) => void;
};

type BehaviorConfig = Pick<ToolDefinition, 'isReadOnly' | 'destructive' | 'concurrentSafe'> & {
	/** 显式声明上界。没有外部影响时传空数组。 */
	effects: readonly ToolImpact[];
};

type OutputConfig<I extends InputSchema, O extends ToolSchema> = {
	outputSchema: O;
	resultError?: ReceiptKind;
	render: (output: NoInfer<InferSchema<O>>, ctx: RenderContext, input: NoInfer<InferSchema<I>>) => ReturnType<PreparedTool['run']>;
};

type ToolConfig<I extends InputSchema, O extends ToolSchema> = ToolHeader & InputConfig<I> & InputValidation
	& BehaviorConfig & OutputConfig<I, O> & {
		classify?: (input: Readonly<NoInfer<InferSchema<I>>>, ctx: ToolBehaviorContext) => ToolBehaviorHint | undefined;
		prepare: Prepare<I, O>;
		prepareConcurrent?: Prepare<I, O>;
	};

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === null || proto === Object.prototype;
}

// 校验器以 JSON 为前提。进程内调用还可能传入非有限数字、循环引用等非 JSON 数据。
function isJson(value: unknown, parents = new Set<object>()): boolean {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
	if (typeof value === 'number') return Number.isFinite(value);
	if (typeof value !== 'object' || parents.has(value)) return false;
	if (!Array.isArray(value) && !isPlainObject(value)) return false;
	parents.add(value);
	const children = Array.isArray(value) ? value : Object.values(value);
	for (const child of children) if (!isJson(child, parents)) return false;
	parents.delete(value);
	return true;
}

// MCP 和媒体目录会反复重建。按本地声明对象复用校验器，不缓存当前连接、权限或准备结果。
const validators = new WeakMap<ToolSchema, Validator>();
function validatorFor(schema: ToolSchema): Validator {
	const cached = validators.get(schema);
	if (cached) return cached;
	// 校验器会写入内部引用，使用私有副本，避免污染共享及发给模型的声明。
	const validator = new Validator(structuredClone(schema) as Schema, '7');
	validators.set(schema, validator);
	return validator;
}

function checker<S extends ToolSchema>(schema: S, kind: 'input' | 'output' | 'forward', adapt?: LegacyInputAdapter,
	fieldError?: ToolFieldError, reportUnknownFields = false) {
	const validator = validatorFor(schema);
	const fields = Object.keys(schema.properties ?? {});
	return (value: unknown, origin?: ToolCallOrigin): InferSchema<S> => {
		let result: ValidationResult | undefined;
		let invalidField: string | undefined;
		let extraFields: string[] | undefined;
		// 直接准备与公共执行器使用同一边界。已捕获的参数直接复用，兼容转换生成的新对象也需固定。
		if (kind === 'input') value = snapshotToolInput(value);
		try {
			if (adapt && isPlainObject(value)) {
				const adapted = adapt(value, fields, origin);
				value = kind === 'input' ? snapshotToolInput(adapted) : adapted;
			}
			// 转发时仅校验路由声明。内部参数可能含旧调用显式给出的 undefined，由目标适配并完整校验。
			if (kind === 'forward' ? isPlainObject(value) : isJson(value)) result = validator.validate(value);
			if (kind === 'input' && !result?.valid && isPlainObject(value)) {
				const args = value;
				if (reportUnknownFields) extraFields = Object.keys(args).filter(key => !fields.includes(key));
				invalidField = schema.required?.find(key => !Object.prototype.hasOwnProperty.call(args, key))
					?? fields.find(key => result ? result.errors.some(error =>
						error.instanceLocation === '#/' + key || error.instanceLocation.startsWith('#/' + key + '/'))
						: Object.prototype.hasOwnProperty.call(args, key) && !isJson(args[key]));
			}
		} catch (error) {
			// 仅保留本地适配器给出的固定参数提示，不转发校验器异常或输入内容。
			if (adapt && error instanceof ToolError && error.code === 'tool-input-invalid') throw error;
		}
		if (result?.valid) return value as InferSchema<S>;
		if (kind === 'output') throw new ToolError('tool-output-invalid', 'Tool output does not match its schema.');
		if (extraFields?.length) throw new ToolError('tool-input-invalid', unexpectedFields(extraFields, fields));
		if (fieldError && invalidField) {
			const property = schema.properties?.[invalidField];
			const rules = result?.errors.map(error => error.keywordLocation) ?? [];
			throw new ToolError('tool-input-invalid', fieldError(invalidField, typeof property === 'object' ? property : undefined, rules));
		}
		if (fieldError && (!value || typeof value !== 'object' || Array.isArray(value))) throw new ToolError('tool-input-invalid', 'Invalid tool arguments. Supply an object.');
		if (result?.errors.some(error => error.keyword === 'required') && schema.required?.length) {
			throw new ToolError('tool-input-invalid', 'Invalid tool arguments. Required fields: ' + schema.required.join(', ') + '.');
		}
		throw new ToolError('tool-input-invalid', 'Invalid tool arguments. ' + (invalidField ? `Check field ${invalidField}.`
			: fields.length ? 'Available fields: ' + fields.join(', ') + '.' : 'Check the argument object.'));
	};
}

/** 历史工具卡片需要在没有运行上下文的情况下读取同一份参数。 */
export function createInputParser<const S extends InputSchema>(schema: S, adapt?: LegacyInputAdapter) {
	return checker(schema, 'input', adapt);
}

/** 转发入口只解析自己的参数，操作、审批和输出校验整体由选中的目标工具提供。 */
export function createForwardParser<const S extends InputSchema>(schema: S, adapt?: LegacyInputAdapter) {
	return checker(schema, 'forward', adapt);
}

interface BoundCall {
	classify?: () => ToolBehaviorHint | undefined;
	prepare: () => ReturnType<ToolDefinition['prepare']>;
}

// 显式绑定在定义实例上。复制定义会保留符号属性，JSON 和模型投影不包含它。
const bindCall = Symbol('bindToolCall');
type BoundDefinition = ToolDefinition & {
	[bindCall]?: (raw: unknown, ctx: ToolContext, concurrent: boolean) => BoundCall | undefined;
};

/** 只在本次调用内复用解析结果。若副本覆盖了处理器，仍按覆盖后的公开接口执行。 */
export function bindToolCall(tool: BoundDefinition, raw: unknown, ctx: ToolContext, concurrent: boolean): BoundCall {
	const bound = tool[bindCall]?.(raw, ctx, concurrent);
	if (bound) return bound;
	return {
		classify: tool.classify && (() => tool.classify!(raw, ctx)),
		prepare: () => concurrent && tool.prepareConcurrent ? tool.prepareConcurrent(raw, ctx) : tool.prepare(raw, ctx),
	};
}

/** 只适配声明和数据边界。权限、审批和真正执行的时机仍由统一执行器决定。 */
export function defineTool<const I extends InputSchema, const O extends ToolSchema>(
	config: ToolConfig<I, O>,
): ToolDefinition {
	const { description, modelInputSchema, outputSchema, adaptLegacyInput, fieldError, reportUnknownFields, beforeValidate, asyncPreparation, resultError,
		prepare, prepareConcurrent, classify, emptyInput, render, ...definition } = config;
	const input = checker(definition.inputSchema, 'input', adaptLegacyInput, fieldError, reportUnknownFields);
	const output = checker(outputSchema, 'output');
	const failure = resultError ?? (definition.effects.some(effect => effect === 'file-write' || effect === 'file-delete')
		? 'file' : undefined);
	const rejectReceipt = (error: unknown): never => {
		if (failure) throw receiptError(failure);
		throw error;
	};

	// 普通准备和只读探测共用同一对校验器。业务报错原样上抛，只有 run 成功后才进入结果处理。
	const prepareCall = (handler: Prepare<I, O>, args: InferSchema<I>, ctx: ToolContext) => {
		const finish = (value: unknown) => {
			try {
				const result = render(output(value), { toolName: ctx.toolName, ...(ctx.batchEntry && { batchEntry: true }) }, args);
				return failure && result instanceof Promise ? result.catch(rejectReceipt) : result;
			} catch (error) {
				return rejectReceipt(error);
			}
		};
		const wrap = (prepared: ToolOperation<InferSchema<O>>): PreparedTool => ({
			...prepared,
			run(editedContent) {
				const result = prepared.run(editedContent);
				return result instanceof Promise ? result.then(finish) : finish(result);
			},
		});
		const prepared = handler(args, ctx);
		return prepared instanceof Promise ? prepared.then(wrap) : wrap(prepared);
	};
	const inspect: ToolDefinition['classify'] = classify && ((raw, ctx) => classify(input(raw, ctx.callOrigin), ctx));
	const parse = (raw: unknown, ctx: ToolContext) => {
		const value = emptyInput && raw == null ? {} : raw;
		beforeValidate?.(ctx, value);
		return input(value, ctx.callOrigin);
	};
	const bind = (handler: Prepare<I, O>): ToolDefinition['prepare'] => asyncPreparation
		? async (raw, ctx) => prepareCall(handler, parse(raw, ctx), ctx)
		: (raw, ctx) => prepareCall(handler, parse(raw, ctx), ctx);
	const direct = bind(prepare);
	const probe = prepareConcurrent && bind(prepareConcurrent);
	const tool: BoundDefinition = {
		...definition,
		...(modelInputSchema && { inputSchema: modelInputSchema }),
		description: typeof description === 'string' ? description : '',
		...(inspect && { classify: inspect }),
		prepare: direct,
		...(probe && { prepareConcurrent: probe }),
	};
	tool[bindCall] = function(raw, ctx, concurrent) {
		if (this.classify !== inspect || this.prepare !== direct || this.prepareConcurrent !== probe) return;
		const args = parse(raw, ctx);
		const handler = concurrent && prepareConcurrent ? prepareConcurrent : prepare;
		return { classify: classify && (() => classify(args, ctx)), prepare: () => prepareCall(handler, args, ctx) };
	};
	if (typeof description === 'function') Object.defineProperty(tool, 'description', { get: description });
	return tool;
}
