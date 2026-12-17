import { Buffer } from 'node:buffer';
import { obsidianSearchToolName, type SearchBatch } from './workspaceTools';
import { fileToolInput, readToolFile, requiredText } from './support/fileAccess';
import { authorizedLineRange, fileVersion, recheckToolPath, resolveToolPath, type ResolvedToolPath } from './support/pathUtils';
import { programTextAllowed } from './readTools';
import { readCoverage } from './support/readCoverage';
import { maxProgramCalls, runReadProgram } from './support/ptcSandbox';
import type { ProgrammaticReadPage, ToolContext, ToolExecutor, ToolModule, ToolRegistry, ToolResult } from '../types';
import type { ToolScene } from './toolVisibility';

export const programmaticReadName = 'run_code';
export const scopedProgramTools = ['Glob', 'Grep', 'Read', obsidianSearchToolName, 'SearchChatHistory'] as const;
const outputBytes = 16_000;
const resultBytes = 5_000;
const minCopiedLineChars = 20;
const maxCachedChars = 4 * 1024 * 1024;
interface RunEvidence {
	files: Map<string, { version: string; text: string }>;
	chars: number;
	receipts: Map<string, { files: Map<string, { version: string; lines: number[] }>; count: number }>;
	sequence: number;
}
const runEvidence = new WeakMap<ToolContext['readFiles'], RunEvidence>();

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
		if (version !== fileVersion(await recheckToolPath(ctx, path, 'read'))) throw new Error('文件读取期间发生变化，请重新读取。');
		rememberVersion(versions, path.displayPath, version);
		return cacheVersion(evidence, key, version, text);
	};
}

async function verifyReceipt(ctx: ToolContext, id: string, withCode: boolean) {
	const receipt = runEvidence.get(ctx.readFiles)?.receipts.get(id);
	if (!receipt) throw new Error('本轮没有这个取证回执。可补读需要的原文及行号。');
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
	return JSON.stringify({ evidence: id, verified: !outdated.length, count: receipt.count,
		...(withCode && { codeIgnored: true }),
		...(outdated.length && { reread: outdated }),
		guidance: outdated.length ? '只补查已变更或读取范围变化的原文件，按新回执引用。' : '沿用该回执的原文件和正文行号。' });
}

// 其他文件读取与审计都可能让已经检查过的授权失效。只在本批交付前保留路径和允许的行。
interface PendingSource extends Pick<ResolvedToolPath, 'absolutePath' | 'requestedPath' | 'displayPath'> {
	lines?: [number, number];
	textPath?: string;
}

function checkSources(ctx: ToolContext, pending: PendingSource[]) {
	for (const file of pending) {
		const { lines, textPath } = file;
		const range = lines && authorizedLineRange(ctx, file);
		if (!ctx.permissions.canRead(file.absolutePath)
			|| (file.requestedPath !== file.absolutePath && !ctx.permissions.canRead(file.requestedPath))
			|| (range && lines && (lines[0] < range[0] || lines[1] > range[1]))
			|| (textPath !== undefined && !programTextAllowed(ctx, file.displayPath, textPath))) {
			throw new Error('取证期间读取范围或文本资格发生变化，请按当前权限重新读取。');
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
	if (!Array.isArray(refs) || refs.length > 128) throw new Error('citations 需要数组，最多 32 个不同出处。');
	const verified: { path: string; line: number; quote: string }[] = [];
	for (const entry of refs as unknown[]) {
		const { source, path, line, quote, text } = fileToolInput(entry, ['source', 'path', 'line', 'quote', 'text']);
		if (typeof line === 'number' && Number.isSafeInteger(line) && line > 0) {
			const receipt = sourceForLine(sources, source, path, line);
			const original = receipt?.lines.get(line);
			if (receipt && original !== undefined && (path === undefined || path === receipt.path)
				&& (quote === undefined || quote === original) && (text === undefined || text === original)) {
				if (verified.some(item => item.line === line && item.path === receipt.path && item.quote === original)) continue;
				verified.push({ path: receipt.path, line, quote: original });
				if (verified.length > 32) throw new Error('引用超过 32 个不同出处。只保留支持结论的关键原文行。');
				continue;
			}
		}
		throw new Error('引用须给出本次程序完整读取的 {source:row.source,line:row.lines[i].line}。可用 path 代替 source；附带的路径、原文必须相符。');
	}
	return verified;
}

export function programmaticReadTools(find: ToolRegistry['find'], executor: () => ToolExecutor): ToolModule {
	return () => [{
		name: programmaticReadName,
		description: '只读 JS。await tools.MatchLines({pattern}) 的 lines 可引用。await tools.ReadMany(p) 读 Glob/Grep 文件页或≤128条路径，得 source、lines(line,text)。查 ok/partial，nextOffset 续页。for await(const p of tools.SearchPages({query}))。return {result:汇总,citations:[{source,line}]}，≤5KB，不抄原文，引用≤32条。',
		inputSchema: { type: 'object', properties: { code: { type: 'string', description: '异步函数体，必须显式 return。' },
			verify: { type: 'string', description: '本轮回执的 evidence，仅复核引用，不执行脚本。' } }, additionalProperties: false },
		isReadOnly: true,
		isVisible: availableIn,
		maxResultSizeChars: outputBytes,
		prepare(input, ctx) {
			if (!availableIn(ctx)) throw new Error('当前聊天不可使用程序化取证。');
			const args = fileToolInput(input, ['code', 'verify']);
			if (args.verify !== undefined) {
				const id = requiredText(args, 'verify');
				return { run: () => {
					const reader = find('Read');
					if (!reader || !ctx.permissions.canCallTool(reader) || reader.isVisible?.(ctx) === false) {
						throw new Error('当前任务无法读取原文以复核该回执。');
					}
					return verifyReceipt(ctx, id, args.code !== undefined);
				} };
			}
			const code = requiredText(args, 'code');
			if (Buffer.byteLength(code) > 18_000) throw new Error('脚本超过 18 KB，请缩短。');
			return { run: async () => {
				const coverage = readCoverage();
				const sources = new Map<number, ReturnType<typeof checkedLines>>();
				const versions = new Map<string, string | undefined>();
				const evidence = evidenceFor(ctx.readFiles);
				let sequence = 0;
				// 普通读取保留原调用序号；一次匹配可以来自多个文件，另分配不重叠的来源编号。
				let matchSource = maxProgramCalls;
				let activeReads = 0, peakReads = 0, parallelReads = 0;
				let reusedReads = 0;
				const local: ToolContext = { ...ctx, programmaticRead: true, allowEvidenceConfirmation: false, readFiles: new Map(),
					readProgramFile: readWithReuse(evidence, versions, () => { reusedReads++; }) };
				const permitted = (name: string) => {
					const tool = find(name);
					return Boolean(tool?.isReadOnly && !tool.mcp && !tool.destructive && ctx.permissions.canCallTool(tool)
						&& (tool.isVisible?.(ctx) ?? true)
						&& !(name === obsidianSearchToolName && ctx.task.request.workspace?.mode === 'directory'));
				};
				const available: string[] = scopedProgramTools.filter(permitted);
				const scan: SearchBatch = {};
				const keep = (path: string, version: string, text: string) => { cacheVersion(evidence, path, version, text); };
				if (available.includes(obsidianSearchToolName)) available.push('SearchPages');
				if (available.includes('Grep') && available.includes('Read')) available.push('MatchLines');
				const completed = await runReadProgram(code, available, async (batch, signal) => {
					const checkSteering = () => {
						if (ctx.programmaticSteering?.aborted && batch.some(call => call.name === 'SearchPages' || call.name === 'MatchLines')) {
							throw new Error('用户发来了新指令。已停止本批取证，请按新指令决定是否继续。');
						}
					};
					checkSteering();
					// 回执槽位与批内调用一一对应。并发完成顺序不影响后续交付顺序。
					const pages: Parameters<NonNullable<ToolContext['programmaticSearchPage']>>[0][] = [];
					const reads: ProgrammaticReadPage[] = [];
					const base = sequence;
					const calls = batch.map(({ name, args }) => {
						const id = `${ctx.toolCallId ?? 'ptc'}/${++sequence}`;
						if (name === 'MatchLines') {
							const input = fileToolInput(args, ['pattern', 'path', 'glob', '-i', 'head_limit', 'offset']);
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
						if (result.isError) replies.push({ ok: false, content: result.content.slice(0, 1_200) });
						else if (matches) {
							const page = pages[index];
							if (!page || result.execution?.truncated) throw new Error('匹配行没有完整回执，请缩小范围后重新核对。');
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
							const receipt = checkedLines(result, (call.input as { file_path: string }).file_path, reads[index]);
							sources.set(source, receipt);
							replies.push({ ok: true, path: receipt.path, source, content: result.content, nextOffset,
								...(reads[index]?.partial && { partial: true }),
								lines: Array.from(receipt.lines, ([line, text]) => ({ line, text })) });
						} else replies.push({ ok: true, content: result.content, ...pages[index] });
					}
					// 最后一次等待结束后，按整批的当前权限决定能否交给只读程序。
					for (const [index, call] of calls.entries()) {
						if (replies[index]!.ok && (!permitted(call.name) || (contexts[index]!.programmaticMatches && !permitted('Read')))) {
							throw new Error('取证期间已失去工具权限，请按当前权限重新核对。');
						}
					}
					checkSources(ctx, pending);
					return replies;
				}, ctx.signal, ctx.programmaticConcurrency ?? 1);
				const value = completed.output;
				const envelope = value !== null && typeof value === 'object' && !Array.isArray(value)
					&& Object.prototype.hasOwnProperty.call(value, 'result') ? fileToolInput(value, ['result', 'citations']) : { result: value };
				const result = JSON.stringify(envelope.result);
				const compactOutput = '请在同一段脚本内完成筛选和汇总。result 只放结论或少量命中字段，原句通过 citations 引用。';
				const size = Buffer.byteLength(result);
				if (size > resultBytes) throw new Error('result 为 ' + size + ' 字节，上限 5000 字节。' + compactOutput);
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
				const final = JSON.stringify({ result: envelope.result, citations, toolCalls: completed.calls, incomplete: coverage.summary(),
					...(id && { evidence: id }),
					...(peakReads > 1 && { concurrentReads: { peak: peakReads, dispatched: parallelReads } }),
					...(reusedReads > 0 && { reusedReads }) });
				if (Buffer.byteLength(final) > outputBytes) throw new Error('回传内容超过 16 KB，请只保留结论与必要出处。');
				if (id) {
					evidence.receipts.set(id, { files, count: citations.length });
					if (evidence.receipts.size > 16) evidence.receipts.delete(evidence.receipts.keys().next().value!);
				}
				return final;
			} };
		},
	}];
}
