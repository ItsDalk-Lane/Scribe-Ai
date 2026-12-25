import { toolMetadata } from './toolMetadata';
import { Buffer } from 'node:buffer';
import { obsidianSearchToolName, type SearchBatch } from './workspaceTools';
import { defineTool, isPlainObject, objectSchema, omitUnsetOptions, type InferSchema } from './defineTool';
import { readToolFile } from './support/fileAccess';
import { inputObject, nonEmptyText } from './support/toolInput';
import { authorizedLineRange, fileVersion, recheckToolPath, resolveToolPath, type ResolvedToolPath } from './support/pathUtils';
import { programTextAllowed } from './readTools';
import { readCoverage } from './support/readCoverage';
import { arrayTotals, dataShape, parseData } from './support/structuredData';
import { calculationMethods, calculationUsage, manualCalculationUsage } from './support/calculationCapabilities';
import { CalculationError, maxProgramCalls, runReadProgram } from './support/ptcSandbox';
import type { ProgrammaticReadPage, ToolContext, ToolExecutor, ToolModule, ToolRegistry, ToolResult, ToolSpec } from '../types';
import type { ToolScene } from './toolVisibility';

export const programmaticReadName = 'run_code';
export const scopedProgramTools = ['Glob', 'Grep', 'Read', obsidianSearchToolName, 'SearchChatHistory'] as const;
const outputBytes = 16_000;
const resultBytes = 5_000;
const minCopiedLineChars = 20;
const maxCachedChars = 4 * 1024 * 1024;
const text = { type: 'string' } as const;
const sourceSchema = {
	...objectSchema({
		path: { type: 'string', minLength: 1, description: 'Directory to read recursively.' },
		pattern: { type: 'string', minLength: 1, description: 'Only for directory path. Omit when using paths.' },
		paths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 128, description: 'Explicit files. Use paths alone, no pattern or path.' },
	}, []),
	description: 'For a whole directory supply only {path:"folder"}. For a list of files supply only {paths:["file.csv",...]}.',
} as const;
const manualDescription = 'Read-only JS. await tools.Dataset({path:"folder",pattern:"*"}) or ({paths:[...]}) lists, pages, reads and parses short files. Returns {byFormat,rows:[{value,path,format,source,line?}],issues:[{path,line,reason}],files:[{path,rowCount,issueCount}]}. value is a header-keyed object of strings for CSV/TSV/Markdown pipe tables, parsed value for JSONL or JSON (top-level array expands, nested fields preserved), string per TXT/log line. byFormat[extension] groups rows (whole index serializes to rowCounts only). tools.items(rows,"data","entries") flattens values at row.value.data.entries. tools.field(value,...aliases) matches a unique top-level key ignoring case/spaces/_/-, undefined if absent. For raw text: for await(const f of tools.TextFiles({path,pattern})){ /* f.text, f.path, f.lines, f.source */ }. await tools.ReadMany(paths) returns ordered {ok,path,text,source,lines,partial?,nextOffset?}[] (128 max). Check partial, page with nextOffset. Use (await tools.MatchLines({pattern})).lines, for await over tools.SearchPages({query}) or tools.ConversationPages({archived:true}) for chat metadata, (await tools.TaskList({})).tasks. Return a compact object (5 KB). ' + manualCalculationUsage + ' Only to cite lines, return {result:summary,citations:[{source,line}]} (max 32).';
const programmaticReadInputSchema = {
	type: 'object',
	properties: {
		code: { type: 'string', description: 'Async function body with an explicit return.' },
		source: sourceSchema,
		deliver: { type: 'boolean', description: 'With source only. True to submit your final JSON object directly if all checks pass. Omit for intermediate results or uncertainty.' },
		verify: { type: 'string', description: 'Only to recheck a prior evidence ID (e.g. PTC-1). Omit when running code. Supplying this skips code execution.' },
	},
	additionalProperties: false,
} as const;
const citationSchema = objectSchema({
	path: text,
	line: { type: 'integer', minimum: 1 },
	quote: text,
}, ['path', 'line', 'quote']);
const coverageGapSchema = objectSchema({
	tool: text,
	step: { type: 'integer', minimum: 1 },
	nextOffset: { type: 'integer', minimum: 0 },
}, ['tool', 'step']);
const incompleteSchema = objectSchema({
	failed: { type: 'integer', minimum: 0 },
	gaps: { type: 'integer', minimum: 0 },
	pending: { type: 'array', maxItems: 5, items: coverageGapSchema },
	guidance: text,
}, ['failed', 'gaps', 'pending', 'guidance']);
const concurrentReadsSchema = objectSchema({
	peak: { type: 'integer', minimum: 2 },
	dispatched: { type: 'integer', minimum: 1 },
}, ['peak', 'dispatched']);
const verifyReceiptOutputSchema = objectSchema({
	evidence: text,
	verified: { type: 'boolean' },
	count: { type: 'integer', minimum: 1 },
	codeIgnored: { const: true },
	reread: { type: 'array', items: text, minItems: 1 },
	guidance: text,
}, ['evidence', 'verified', 'count', 'guidance']);
const programExecutionOutputSchema = objectSchema({
	result: {},
	citations: { type: 'array', maxItems: 32, items: citationSchema },
	toolCalls: { type: 'integer', minimum: 0 },
	incomplete: incompleteSchema,
	evidence: text,
	concurrentReads: concurrentReadsSchema,
	calculation: objectSchema({
		passes: { type: 'integer', minimum: 1, maximum: 2 }, assertions: { type: 'integer', minimum: 0 }, orderStable: { const: true },
		priorities: { type: 'integer', minimum: 1 }, keyTypeConflict: { const: true },
		used: { type: 'array', items: { type: 'string', enum: calculationMethods }, maxItems: calculationMethods.length },
	}, ['passes', 'assertions']),
	reusedReads: { type: 'integer', minimum: 1 },
	parsed: objectSchema({
		files: { type: 'integer' }, rows: { type: 'integer' }, rejected: { type: 'integer' },
		allListedRead: { type: 'boolean' },
		arrays: { type: 'array', maxItems: 8, items: objectSchema({ path: text, items: { type: 'integer', minimum: 0 } }, ['path', 'items']) },
	}, ['files', 'rows', 'rejected']),
}, ['result', 'citations', 'toolCalls']);
const programmaticReadOutputSchema = {
	oneOf: [verifyReceiptOutputSchema, programExecutionOutputSchema],
} as const;
type VerifyReceiptOutput = InferSchema<typeof verifyReceiptOutputSchema>;
type ProgramExecutionOutput = InferSchema<typeof programExecutionOutputSchema>;
interface RunEvidence {
	files: Map<string, { version: string; text: string }>;
	chars: number;
	receipts: Map<string, { files: Map<string, { version: string; lines: number[] }>; count: number }>;
	sequence: number;
}
const runEvidence = new WeakMap<ToolContext['readFiles'], RunEvidence>();

// 首次执行没有可以复核的回执。根据本轮真实记录投影参数，不更改执行器对旧调用的处理。
export function programRequestTool(tool: ToolSpec, scope: ToolContext['readFiles'], aggregate: boolean,
	{ calculation, delivery, examples, wholeFolder }: { calculation: boolean; delivery: boolean; examples: string; wholeFolder: boolean }): ToolSpec {
	if (tool.name !== programmaticReadName || runEvidence.get(scope)?.receipts.size) return tool;
	if (!aggregate) return { ...tool, description: manualDescription, inputSchema: objectSchema({ code: programmaticReadInputSchema.properties.code }, ['code']) };
	const code = { type: 'string' as const, description: 'Short JS body. Bind inputs from data.values or data.tables[extension]. Only data is prebound. Declare all aliases before use. End with explicit return of ' +
		(delivery ? 'the object with the exact requested keys.' : 'the computed values directly. No JSON.stringify or diagnostics.')
		+ (examples ? ' ' + examples : '') };
	const description = 'One read-only computation. With source, data.values and data.tables[extension] (e.g. data.tables.csv) are parsed arrays without wrappers. CSV/TSV/Markdown columns are strings. JSON expands top arrays only. TXT/log give strings. data.issues.length counts rejects. Preserve IDs. Return deterministic JSON under 5 KB. File order is rechecked. ' + calculationUsage;
	if (calculation) return { ...tool, description, inputSchema: objectSchema({
		source: delivery || wholeFolder ? objectSchema({ path: sourceSchema.properties.path }, ['path']) : sourceSchema,
		...(delivery && { deliver: programmaticReadInputSchema.properties.deliver }), code,
	}, ['source', 'code']) };
	return { ...tool, description: description + ' With source, data.rows contains {value,path,format,source,line?}. Only for requested line citations return {result:answer,citations:[{source,line}]}. For manual I/O instead, omit source and use await tools.Dataset({path}) or for await(const f of tools.TextFiles({path,pattern})) with f.text. ' + manualCalculationUsage,
		inputSchema: objectSchema({ source: sourceSchema, code }, ['code']) };
}

// 后台工具可能继续持有任务上下文。正文和取证回执仅供本轮工具调用，不随后台进程存活。
export function clearProgramEvidence(scope: ToolContext['readFiles']) {
	runEvidence.delete(scope);
}

function evidenceFor(scope: ToolContext['readFiles']): RunEvidence {
	let cache = runEvidence.get(scope);
	if (!cache) {
		cache = { files: new Map(), chars: 0, receipts: new Map(), sequence: 0 };
		runEvidence.set(scope, cache);
	}
	return cache;
}

function rememberVersion(versions: Map<string, string | undefined>, path: string, version: string) {
	versions.set(path, !versions.has(path) || versions.get(path) === version ? version : undefined);
}

// 普通文件与取证的跨页文件共用原有的版本缓存和容量上限。
function cacheVersion(evidence: RunEvidence, key: string, version: string, text: string) {
	const prior = evidence.files.get(key);
	if (prior?.version === version && prior.text === text) return prior;
	evidence.chars += text.length - (prior?.text.length ?? 0);
	const file = { version, text };
	evidence.files.set(key, file);
	while (evidence.chars > maxCachedChars || evidence.files.size > 256) {
		const oldest = evidence.files.keys().next().value!;
		evidence.chars -= evidence.files.get(oldest)!.text.length;
		evidence.files.delete(oldest);
	}
	return file;
}

// 仅复用已核验附件的版本缓存。实际读取仍重走工具权限和行范围检查，不为编辑登记已读凭据。
export function cacheProgramInput(scope: ToolContext['readFiles'], path: string, version: string, text: string) {
	cacheVersion(evidenceFor(scope), path, version, text);
}

function readWithReuse(evidence: RunEvidence, versions: Map<string, string | undefined>, onReuse: () => void): NonNullable<ToolContext['readProgramFile']> {
	return async (ctx, path) => {
		const version = fileVersion(path);
		if (!version) return readToolFile(ctx, path);
		const key = path.absolutePath;
		const cached = evidence.files.get(key);
		if (cached?.version === version) {
			rememberVersion(versions, path.displayPath, version);
			onReuse();
			return cached;
		}
		const text = await readToolFile(ctx, path);
		if (version !== fileVersion(await recheckToolPath(ctx, path, 'read'))) throw new Error('File changed while reading. Read again.');
		rememberVersion(versions, path.displayPath, version);
		return cacheVersion(evidence, key, version, text);
	};
}

async function verifyReceipt(ctx: ToolContext, id: string, withCode: boolean): Promise<VerifyReceiptOutput> {
	const receipt = runEvidence.get(ctx.readFiles)?.receipts.get(id);
	if (!receipt) throw new Error('No such evidence receipt this turn. No code ran. To run a script supply code and omit verify.');
	const outdated: string[] = [];
	for (const [file, { version, lines }] of receipt.files) {
		try {
			const current = await resolveToolPath(ctx, file, 'read');
			const range = authorizedLineRange(ctx, current);
			if (current.displayPath === file && programTextAllowed(ctx, file) && fileVersion(current) === version
				&& (!range || lines.every(line => line >= range[0] && line <= range[1]))) continue;
		} catch { ctx.signal.throwIfAborted(); }
		outdated.push(file);
	}
	return {
		evidence: id,
		verified: !outdated.length,
		count: receipt.count,
		...(withCode && { codeIgnored: true as const }),
		...(outdated.length && { reread: outdated }),
		guidance: outdated.length ? 'Recheck only files whose contents or readable range changed and cite the new receipt.' : 'Reuse the original files and line numbers from this receipt.',
	};
}

// 其他文件读取与审计都可能让已经检查过的授权失效。只在本批交付前保留路径和允许的行。
export interface PendingSource extends Pick<ResolvedToolPath, 'absolutePath' | 'requestedPath' | 'displayPath'> {
	lines?: [number, number];
	textPath?: string;
}

export function checkSources(ctx: ToolContext, pending: PendingSource[]) {
	for (const file of pending) {
		const { lines, textPath } = file;
		const range = lines && authorizedLineRange(ctx, file);
		if (!ctx.permissions.canRead(file.absolutePath)
			|| (file.requestedPath !== file.absolutePath && !ctx.permissions.canRead(file.requestedPath))
			|| (range && lines && (lines[0] < range[0] || lines[1] > range[1]))
			|| (textPath !== undefined && !programTextAllowed(ctx, file.displayPath, textPath))) {
			throw new Error('The readable range or text eligibility changed. Read again under current permissions.');
		}
	}
}

function availableIn({ sideChat, subagents, task }: ToolScene) {
	return !sideChat && !subagents?.receiptAudit && !task.request.intent && task.request.conversationKind !== 'dialog';
}

export function checkedLines(result: ToolResult, requested: string, page?: ProgrammaticReadPage) {
	// 执行器若再次截断输出，就不能用截断前的记录证明已交付。
	return { path: page?.path ?? requested, lines: page && !result.execution?.truncated ? page.lines : new Map<number, string>() };
}

type ReadSource = ReturnType<typeof checkedLines>;

// 路径引用可能覆盖先后几次读取。逐次核对同一行，遇到版本冲突就拒绝，不复制整份来源清单。
function sourceForLine(sources: ReadonlyMap<number, ReadSource>, source: unknown, path: unknown, line: number) {
	if (typeof source === 'number') return sources.get(source);
	if (source !== undefined || typeof path !== 'string') return;
	let first: ReadSource | undefined;
	for (const item of sources.values()) {
		if (item.path !== path || !item.lines.has(line)) continue;
		if (first && first.lines.get(line) !== item.lines.get(line)) return;
		first ??= item;
	}
	return first;
}

export function checkedProgramCitations(refs: unknown, sources: ReadonlyMap<number, ReadSource>) {
	if (!Array.isArray(refs) || refs.length > 128) throw new Error('citations must be an array with up to 32 distinct sources.');
	const entries: readonly unknown[] = refs;
	const verified: InferSchema<typeof citationSchema>[] = [];
	for (const entry of entries) {
		const { source, path, line, quote, text } = inputObject(entry, ['source', 'path', 'line', 'quote', 'text']);
		if (typeof line === 'number' && Number.isSafeInteger(line) && line > 0) {
			const receipt = sourceForLine(sources, source, path, line);
			const original = receipt?.lines.get(line);
			if (receipt && original !== undefined && (path === undefined || path === receipt.path)
				&& (quote === undefined || quote === original) && (text === undefined || text === original)) {
				if (verified.some(item => item.line === line && item.path === receipt.path && item.quote === original)) continue;
				verified.push({ path: receipt.path, line, quote: original });
				if (verified.length > 32) throw new Error('Over 32 sources. Keep only lines supporting the conclusion.');
				continue;
			}
		}
		throw new Error('Cite a full line read by this script as {source:row.source,line:row.lines[i].line}. Use path instead of source if needed. Supplied paths and quotes must match.');
	}
	return verified;
}

export function programmaticReadTools(find: ToolRegistry['find'], executor: () => ToolExecutor): ToolModule {
	const tool = defineTool({
		name: programmaticReadName,
		description: 'Read-only JS. With source, use preloaded data.values, data.tables[extension], data.rows and data.issues, without I/O. ' + calculationUsage + ' Reversing file order must not change the returned JSON answer. Without source use the following API. ' + manualDescription,
		inputSchema: programmaticReadInputSchema,
		outputSchema: programmaticReadOutputSchema,
		adaptLegacyInput(input, fields) {
			const args = omitUnsetOptions(input, fields);
			// 按回执复核时不读取也不执行附带脚本，只保留是否给过 code 的信息。
			if (args.verify !== undefined && args.code !== undefined) args.code = '';
			return args;
		},
		reportUnknownFields: true,
		fieldError: field => field === 'source' ? 'Use source {path,pattern?} or {paths:[...]}.' : `${field} must be nonempty text.`,
		isReadOnly: true,
		effects: ['file-read', 'directory-read', 'tool-call'],
		classify({ verify }) {
			return verify === undefined ? { parallel: false } : { parallel: false, effects: ['file-read'] };
		},
		isVisible: availableIn,
		maxResultSizeChars: outputBytes,
		beforeValidate(ctx) {
			if (!availableIn(ctx)) throw new Error('Programmatic evidence collection unavailable in this chat.');
		},
		prepare(args, ctx) {
			const source = args.source;
			if (args.deliver && !source) throw new Error('Direct delivery requires a declared source.');
			if (source) {
				if (ctx.callOrigin === 'internal' || args.verify !== undefined) throw new Error('Source requires a directly requested calculation without verify.');
				if (source.paths ? source.path !== undefined || source.pattern !== undefined || source.paths.some(path => !path.trim())
					|| new Set(source.paths).size !== source.paths.length : !source.path?.trim()) throw new Error('Use {path,pattern?} or {paths:[...]} with distinct file paths.');
				if (Buffer.byteLength(JSON.stringify(source)) > 16_000) throw new Error('Source selection exceeds 16 KB.');
			}
			if (args.verify !== undefined) {
				const id = nonEmptyText(args.verify, 'verify');
				return { run: () => {
					const reader = find('Read');
					if (!reader || !ctx.permissions.canCallTool(reader) || reader.isVisible?.(ctx) === false) {
						throw new Error('Cannot access source to verify the receipt.');
					}
					return verifyReceipt(ctx, id, args.code !== undefined);
				} };
			}
			if (args.code === undefined) throw new Error('code must be nonempty text.');
			const code = nonEmptyText(args.code, 'code');
			if (Buffer.byteLength(code) > 18_000) throw new Error('Script exceeds 18 KB. Shorten it.');
			return { run: async (): Promise<ProgramExecutionOutput> => {
				const coverage = readCoverage();
				const sources = new Map<number, ReturnType<typeof checkedLines>>();
				const versions = new Map<string, string | undefined>();
				const evidence = evidenceFor(ctx.readFiles);
				let sequence = 0;
				// 普通读取保留原调用序号；一次匹配可以来自多个文件，另分配不重叠的来源编号。
				let matchSource = maxProgramCalls;
				let activeReads = 0, peakReads = 0, parallelReads = 0;
				let reusedReads = 0;
				const calculationSources: PendingSource[] = [];
				const arrays = arrayTotals();
				const parsed = { files: 0, rows: 0, rejected: 0 };
				const listed = new Set<string>(), parsedPaths = new Set<string>();
				const shapes = new Set<string>();
				const local: ToolContext = { ...ctx, callOrigin: 'internal', programmaticRead: true, allowEvidenceConfirmation: false, readFiles: new Map(),
					readProgramFile: readWithReuse(evidence, versions, () => { reusedReads++; }) };
				const permitted = (name: string) => {
					const tool = find(name);
					if (name === 'ListConversations' || name === 'TaskList') {
						// 限主对话脚本使用。轻应用的内部脚本沿用原白名单。
						if (ctx.callOrigin === 'internal' || ctx.subagentId || !ctx.permissions.canSendOutbound()) return false;
						if (name === 'ListConversations' ? !ctx.conversationTools?.allows(name) : !ctx.chatTasks) return false;
					}
					return Boolean(tool && toolMetadata(tool).localRead && ctx.permissions.canCallTool(tool)
						&& (tool.isVisible?.(ctx) ?? true)
						&& !(name === obsidianSearchToolName && ctx.task.request.workspace?.mode === 'directory'));
				};
				const available: string[] = scopedProgramTools.filter(permitted);
				// run_code 是已声明的复合只读入口；其沙箱仅暴露经当前权限与可见性过滤的本地读取能力，
				// 不沿用外层模型的工具声明窗口，否则内置批量计算会因只声明 run_code 而失败。
				local.toolAllowList = new Set([...scopedProgramTools, 'ListConversations', 'TaskList'].filter(permitted));
				const scan: SearchBatch = {};
				if (available.includes('Glob') && available.includes('Read') && ctx.callOrigin !== 'internal') available.push('TextFiles', 'ReadData');
				if (permitted('ListConversations')) available.push('ConversationPages');
				if (permitted('TaskList')) available.push('TaskList');
				const cursors = new Set<string>();
				const keep = (path: string, version: string, text: string) => { cacheVersion(evidence, path, version, text); };
				if (available.includes(obsidianSearchToolName)) available.push('SearchPages');
				if (available.includes('Grep') && available.includes('Read')) available.push('MatchLines');
				const checkCalculation = async () => {
					if (parsedPaths.size !== parsed.files) throw new Error('Repeated resolved file in source. Select each file once.');
					for (const [file, version] of versions) {
						const current = await resolveToolPath(ctx, file, 'read');
						if (!version || current.displayPath !== file || fileVersion(current) !== version) {
							throw new Error('Input changed during calculation. Recompute with current sources.');
						}
					}
					if (!permitted('Read') || !permitted('Glob')) throw new Error('Tool access changed during the calculation.');
					checkSources(ctx, calculationSources);
					if (ctx.programmaticSteering?.aborted) throw new Error('New instructions arrived during the calculation. Check the requested scope.');
				};
				const completed = await runReadProgram(code, available, async (batch, signal) => {
					const checkSteering = () => {
						if (ctx.programmaticSteering?.aborted) {
							throw new Error('The user sent a new instruction. Collection stopped. Follow the new instruction to decide whether to continue.');
						}
					};
					checkSteering();
					// 回执槽位与批内调用一一对应。并发完成顺序不影响后续交付顺序。
					const pages: Parameters<NonNullable<ToolContext['programmaticSearchPage']>>[0][] = [];
					const reads: ProgrammaticReadPage[] = [];
					const base = sequence;
					const calls = batch.map(({ name, args }) => {
						const id = `${ctx.toolCallId ?? 'ptc'}/${++sequence}`;
						if (name === 'ReadData') return { id, name: 'Read', input: inputObject(args, ['file_path']) };
						if (name === 'ConversationPages') {
							const input = inputObject(args, ['archived', 'title_contains', 'test_candidates', 'cursor']);
							return { id, name: 'ListConversations', input: { ...input, limit: 50 } };
						}
						if (name === 'MatchLines') {
							const input = inputObject(args, ['pattern', 'path', 'glob', '-i', 'head_limit', 'offset']);
							// 按可交付的页面长度取证。调用者可显式限制条数，普通搜索仍沿用原来的默认值。
							return { id, name: 'Grep', input: { head_limit: 0, ...input, output_mode: 'content' } };
						}
						return { id, name: name === 'SearchPages' ? obsidianSearchToolName : name, input: args };
					});
					const pending: PendingSource[] = [];
					const programmaticSource: ToolContext['programmaticSource'] = ({ absolutePath, requestedPath, displayPath }, lines, textPath) => {
						pending.push({ absolutePath, requestedPath, displayPath, lines, textPath });
					};
					const contexts = calls.map((_call, index): ToolContext => ({ ...local, signal, programmaticSource,
						programmaticMatches: batch[index]?.name === 'MatchLines' ? { lines: [], keep } : undefined,
						programmaticSearchBatch: batch[index]?.name === 'SearchPages' ? scan : undefined,
						programmaticSearchPage: page => { pages[index] = page; },
						programmaticReadPage: page => { reads[index] = page; } }));
					const execution = executor();
					const parallel = contexts.some(context => context.programmaticSearchBatch || context.programmaticMatches) ? undefined
						: await execution.prepareConcurrentGroup?.(calls, { ...local, signal }, contexts);
					const outcomes = parallel ? await Promise.all(parallel.map(async (run, index) => {
						if (calls[index]?.name !== 'Read') return run();
						peakReads = Math.max(peakReads, ++activeReads);
						parallelReads++;
						try { return await run(); }
						finally { activeReads--; }
					})) : [];
					const replies: (Record<string, unknown> & { ok: boolean })[] = [];
					for (const [index, call] of calls.entries()) {
						signal.throwIfAborted();
						checkSteering();
						const matches = contexts[index]!.programmaticMatches;
						if (matches) matches.resume = coverage.matchCursor(call.input);
						const result = outcomes[index] ?? await execution.execute(call, contexts[index]!);
						checkSteering();
						const nextOffset = coverage.observe(batch[index]!.name, base + index + 1, call.input, result, reads[index] ?? pages[index], matches);
						if (call.name === 'Glob') for (const path of pages[index]?.paths ?? []) listed.add(path);
						if (result.isError) replies.push({ ok: false, content: result.content.slice(0, 1_200) });
						else if (call.name === 'ListConversations' || call.name === 'TaskList') {
							if (result.execution?.truncated) throw new Error('Incomplete metadata. Narrow the requested scope.');
							const data = JSON.parse(result.content) as Record<string, unknown>;
							if (call.name === 'ListConversations') {
								const prior = (call.input as { cursor?: string }).cursor;
								if (prior) cursors.delete(prior);
								if (typeof data.nextCursor === 'string') cursors.add(data.nextCursor);
							}
							replies.push({ ...data, ok: true });
						} else if (matches) {
							const page = pages[index];
							if (!page || result.execution?.truncated) throw new Error('Incomplete matching line receipt. Narrow scope and recheck.');
							let current: { path: string; version: string; lines: Map<number, string> } | undefined;
							// 只引用执行器实际交付的正文，按生成结果时记录的边界截取，不解析路径里的冒号。
							const lines = matches.lines.map(({ path, version, line, start, end }) => {
								const text = result.content.slice(start, end);
								if (!current || current.path !== path || current.version !== version || current.lines.has(line)) {
									rememberVersion(versions, path, version);
									current = { path, version, lines: new Map() };
									sources.set(++matchSource, current);
								}
								current.lines.set(line, text);
								return { path, source: matchSource, line, text };
							});
							replies.push({ ok: true, lines, ...page });
						} else if (call.name === 'Read') {
							const source = base + index + 1;
							const requested = isPlainObject(call.input) && typeof call.input.file_path === 'string' ? call.input.file_path : '';
							const receipt = checkedLines(result, requested, reads[index]);
							sources.set(source, receipt);
							if (batch[index]!.name === 'ReadData') {
								if (!reads[index]?.complete || result.execution?.truncated) throw new Error('Incomplete data file. Use Read with offset for long files.');
								const data = parseData(receipt.path, receipt.lines);
								parsedPaths.add(receipt.path);
								arrays.add(data);
								parsed.files++;
								parsed.rows += data.rows.length;
								parsed.rejected += data.issues.length;
								if (shapes.size < 3) shapes.add(dataShape(data));
								replies.push({ ok: true, path: receipt.path, source, ...data });
								continue;
							}
							replies.push({ ok: true, path: receipt.path, source, content: result.content, nextOffset,
								...(reads[index]?.partial && { partial: true }),
								lines: Array.from(receipt.lines, ([line, text]) => ({ line, text })) });
						} else replies.push({ ok: true, content: result.content, ...pages[index] });
					}
					// 最后一次等待结束后，按整批的当前权限决定能否交给只读程序。
					for (const [index, call] of calls.entries()) {
						if (replies[index]!.ok && (!permitted(call.name) || (contexts[index]!.programmaticMatches && !permitted('Read')))) {
							throw new Error('Tool access changed during collection. Recheck under current permissions.');
						}
					}
					checkSources(ctx, pending);
					if (source) calculationSources.push(...pending);
					return replies;
				}, ctx.signal, ctx.programmaticConcurrency ?? 1, source).catch(async (error: unknown) => {
					if (!(error instanceof CalculationError) || !source || !shapes.size || !permitted('Read') || !permitted('Glob')
						|| ctx.programmaticSteering?.aborted || !ctx.permissions.canSendOutbound()) throw error;
					await checkCalculation();
					if (!ctx.permissions.canSendOutbound()) throw error;
					throw new Error(error.message + ' Parsed values (keys/types): ' + [...shapes].join(' ').slice(0, 600)
						+ ' Use data.tables[format][i] directly (no wrapper). Fix the computation, not a sample.');
				});
				if (source) await checkCalculation();
				const value = completed.output;
				// 业务对象也可能包含 result。只解包标准回执，保留同级业务字段，引用仍需独立核验。
				const wrapped = isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, 'result');
				const envelope = wrapped && (Object.prototype.hasOwnProperty.call(value, 'citations') || Object.keys(value).length === 1)
					? inputObject(value, ['result', 'citations']) : { result: value };
				const result = JSON.stringify(envelope.result);
				const compactOutput = 'Filter and aggregate within one script. Keep only conclusions or a few fields in result and cite verbatim lines via citations.'
					+ (shapes.size ? ' Data shapes (reference only): ' + [...shapes].join(' ').slice(0, 600) : '');
				const size = Buffer.byteLength(result);
				if (size > resultBytes) throw new Error('result is ' + size + ' bytes. Maximum: 5000 bytes.' + compactOutput);
				if (result.length >= minCopiedLineChars) {
					// 来源按实际交付编号保留，后来改写同一路径同一行也不能覆盖较早版本。
					// 只登记在最终结果中出现的不同原文，不再为所有已读行建立第二张表。
					const copied = new Set<string>();
					for (const source of sources.values()) for (const line of source.lines.values()) {
						if (line.length < minCopiedLineChars || line.length > result.length || copied.has(line)) continue;
						if (result.includes(JSON.stringify(line).slice(1, -1)) && copied.add(line).size >= 4) throw new Error(compactOutput);
					}
				}
				const citations = checkedProgramCitations(envelope.citations ?? [], sources);
				sources.clear();
				const files = new Map<string, { version: string; lines: number[] }>();
				const verifiable = citations.length > 0 && citations.every(({ path, line }) => {
					const version = versions.get(path);
					if (!version) return false;
					const existing = files.get(path);
					if (existing) existing.lines.push(line);
					else files.set(path, { version, lines: [line] });
					return true;
				});
				const id = verifiable ? `PTC-${++evidence.sequence}` : undefined;
				if (cursors.size) throw new Error('Incomplete conversation listing. Consume all ConversationPages or use ListConversations for a single page.');
				const incomplete = coverage.summary();
				const totals = !incomplete && arrays.summary();
				const payload: ProgramExecutionOutput = {
					result: envelope.result,
					citations,
					toolCalls: completed.calls,
					...(completed.calculation && { calculation: completed.calculation }),
					...(incomplete && { incomplete }),
					...(id && { evidence: id }),
					...(peakReads > 1 && { concurrentReads: { peak: peakReads, dispatched: parallelReads } }),
					...(reusedReads > 0 && { reusedReads }),
					...(parsed.files && { parsed: { ...parsed, ...(totals && { arrays: totals }), ...(listed.size && {
						allListedRead: !incomplete && [...listed].every(path => parsedPaths.has(path)),
					}) } }),
				};
				if (Buffer.byteLength(JSON.stringify(payload)) > outputBytes) throw new Error('Output exceeds 16 KB. Keep only conclusions and required sources.');
				if (id) {
					evidence.receipts.set(id, { files, count: citations.length });
					if (evidence.receipts.size > 16) evidence.receipts.delete(evidence.receipts.keys().next().value!);
				}
				return payload;
			} };
		},
		render: output => JSON.stringify(output),
	});
	return () => [{ ...tool }];
}
