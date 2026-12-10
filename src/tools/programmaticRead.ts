import { Buffer } from 'node:buffer';
import { obsidianSearchToolName } from './workspaceTools';
import { fileToolInput, readToolFile, requiredText } from './support/fileAccess';
import { authorizedLineRange, recheckToolPath, resolveToolPath, type ResolvedToolPath } from './support/pathUtils';
import { runReadProgram } from './support/ptcSandbox';
import type { ToolContext, ToolExecutor, ToolModule, ToolRegistry, ToolResult } from '../types';
import type { ToolScene } from './toolVisibility';

export const programmaticReadName = 'run_code';
export const scopedProgramTools = ['Glob', 'Grep', 'Read', obsidianSearchToolName, 'SearchChatHistory'] as const;
const outputBytes = 16_000;
const resultBytes = 5_000;
const maxCachedChars = 4 * 1024 * 1024;
interface RunEvidence {
	files: Map<string, { version: string; text: string }>;
	chars: number;
	receipts: Map<string, { files: Map<string, { version: string; lines: number[] }>; count: number }>;
	sequence: number;
}
const runEvidence = new WeakMap<ToolContext['readFiles'], RunEvidence>();

function versionOf({ stat }: ResolvedToolPath): string | undefined {
	if (!stat?.isFile() || stat.ino <= 0) return;
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function evidenceFor(scope: ToolContext['readFiles']): RunEvidence {
	let cache = runEvidence.get(scope);
	if (!cache) {
		cache = { files: new Map(), chars: 0, receipts: new Map(), sequence: 0 };
		runEvidence.set(scope, cache);
	}
	return cache;
}

function readWithReuse(evidence: RunEvidence, versions: Map<string, string | undefined>, onReuse: () => void): NonNullable<ToolContext['readProgramFile']> {
	return async (ctx, path) => {
		const version = versionOf(path);
		if (!version) return readToolFile(ctx, path);
		const key = path.absolutePath;
		const remember = () => versions.set(path.displayPath,
			!versions.has(path.displayPath) || versions.get(path.displayPath) === version ? version : undefined);
		const cached = evidence.files.get(key);
		if (cached?.version === version) {
			remember();
			onReuse();
			return cached.text;
		}
		const text = await readToolFile(ctx, path);
		if (version !== versionOf(await recheckToolPath(ctx, path, 'read'))) throw new Error('文件读取期间发生变化，请重新读取。');
		remember();
		// Keep the run's working set bounded even for large sets of files.
		evidence.chars += text.length - (evidence.files.get(key)?.text.length ?? 0);
		evidence.files.set(key, { version, text });
		while (evidence.chars > maxCachedChars || evidence.files.size > 256) {
			const oldest = evidence.files.keys().next().value!;
			evidence.chars -= evidence.files.get(oldest)!.text.length;
			evidence.files.delete(oldest);
		}
		return text;
	};
}

async function verifyReceipt(ctx: ToolContext, id: string) {
	const receipt = runEvidence.get(ctx.readFiles)?.receipts.get(id);
	if (!receipt) throw new Error('本轮没有这个取证回执。可补读需要的原文及行号。');
	const outdated: string[] = [];
	for (const [file, { version, lines }] of receipt.files) {
		try {
			const current = await resolveToolPath(ctx, file, 'read');
			const range = authorizedLineRange(ctx, current);
			if (current.displayPath === file && versionOf(current) === version && (!range || lines.every(line => line >= range[0] && line <= range[1]))) continue;
		} catch { ctx.signal.throwIfAborted(); }
		outdated.push(file);
	}
	return JSON.stringify({ evidence: id, verified: !outdated.length, count: receipt.count,
		...(outdated.length && { reread: outdated }),
		guidance: outdated.length ? '只补查已变更或读取范围变化的原文件，按新回执引用。' : '沿用该回执的原文件和正文行号。' });
}

function availableIn({ sideChat, subagents, task }: ToolScene) {
	return !sideChat && !subagents?.receiptAudit && !task.request.intent && task.request.conversationKind !== 'dialog';
}

export function checkedLines(result: ToolResult, requested: string) {
	const [header, ...rows] = result.content.split('\n');
	const range = /^(.*)（第 (\d+)–(\d+) 行）$/u.exec(header ?? '');
	const lines = new Map<number, string>();
	if (range && !result.execution?.truncated) {
		for (const row of rows) {
			const entry = /^(\d+)\t(.*)$/u.exec(row);
			if (entry) lines.set(Number(entry[1]), entry[2]!);
			const clipped = /^第 (\d+) 行过长/u.exec(row);
			if (clipped) lines.delete(Number(clipped[1]));
		}
	}
	return { path: range?.[1] || requested, lines };
}

export function checkedProgramCitations(refs: unknown, sources: ReadonlyMap<number, ReturnType<typeof checkedLines>>) {
	if (!Array.isArray(refs) || refs.length > 32) throw new Error('citations 必须为数组且不超过 32 条。');
	return refs.map((entry: unknown) => {
		const { source, path, line, quote: suppliedQuote } = fileToolInput(entry, ['source', 'path', 'line', 'quote']);
		if (typeof line === 'number') {
			const matching = typeof path === 'string' && source === undefined
				? [...sources.values()].filter(receipt => receipt.path === path && receipt.lines.has(line))
				: typeof source === 'number' && path === undefined ? [sources.get(source)] : [];
			const receipt = matching[0];
			const quote = receipt?.lines.get(line);
			if (receipt && quote !== undefined && (suppliedQuote === undefined || suppliedQuote === quote)
				&& matching.every(item => item?.lines.get(line) === quote)) {
				return { path: receipt.path, line, quote };
			}
		}
		throw new Error('引用须给出本次程序取到的原文件 path（或 source）和已完整读取的正文行号。');
	});
}

export function programmaticReadTools(find: ToolRegistry['find'], executor: () => ToolExecutor): ToolModule {
	return () => [{
		name: programmaticReadName,
		description: '只读 JavaScript 沙盒。用 await tools.ReadMany(await tools.Glob({pattern:"**/*.md",path:"目录"})) 批量读取。ReadMany 也接收 Grep 的 files_with_matches。读取项有 ok、path、source、lines（line、text）。显式 return {result:汇总和关键值,citations:[{path:row.path,line:行号}]}。原句和路径留在 citations。只复核出处可传 {verify:本轮回执的 evidence}。',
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
					return verifyReceipt(ctx, id);
				} };
			}
			const code = requiredText(args, 'code');
			if (Buffer.byteLength(code) > 18_000) throw new Error('脚本超过 18 KB，请缩短。');
			return { run: async () => {
				const sources = new Map<number, ReturnType<typeof checkedLines>>();
				const versions = new Map<string, string | undefined>();
				const evidence = evidenceFor(ctx.readFiles);
				const rawLines = new Set<string>();
				let sequence = 0;
				let activeReads = 0, peakReads = 0, parallelReads = 0;
				let reusedReads = 0;
				const local: ToolContext = { ...ctx, programmaticRead: true, allowEvidenceConfirmation: false, readFiles: new Map(),
					readProgramFile: readWithReuse(evidence, versions, () => { reusedReads++; }) };
				const available = scopedProgramTools.filter(name => {
					const tool = find(name);
					return Boolean(tool?.isReadOnly && !tool.mcp && !tool.destructive && ctx.permissions.canCallTool(tool)
						&& (tool.isVisible?.(ctx) ?? true)
						&& !(name === obsidianSearchToolName && ctx.task.request.workspace?.mode === 'directory'));
				});
				const completed = await runReadProgram(code, available, async (batch, signal) => {
					const pages = new Map<number, Parameters<NonNullable<ToolContext['programmaticSearchPage']>>[0]>();
					const base = sequence;
					const calls = batch.map(({ name, args }) => ({ id: `${ctx.toolCallId ?? 'ptc'}/${++sequence}`, name, input: args }));
					const contexts = calls.map((_call, index): ToolContext => ({ ...local, signal,
						programmaticSearchPage: page => { pages.set(index, page); } }));
					const execution = executor();
					const parallel = await execution.prepareConcurrentGroup?.(calls, { ...local, signal }, contexts);
					const outcomes = parallel ? await Promise.all(parallel.map(async (run, index) => {
						if (calls[index]?.name !== 'Read') return run();
						peakReads = Math.max(peakReads, ++activeReads);
						parallelReads++;
						try { return await run(); }
						finally { activeReads--; }
					})) : [];
					const replies: object[] = [];
					for (const [index, call] of calls.entries()) {
						signal.throwIfAborted();
						const result = outcomes[index] ?? await execution.execute(call, contexts[index]!);
						if (result.isError) replies.push({ ok: false, content: result.content.slice(0, 1_200) });
						else if (call.name === 'Read') {
							const source = base + index + 1;
							const receipt = checkedLines(result, (call.input as { file_path: string }).file_path);
							sources.set(source, receipt);
							for (const line of receipt.lines.values()) if (line.length >= 20) rawLines.add(line);
							replies.push({ ok: true, path: receipt.path, source, content: result.content,
								lines: Array.from(receipt.lines, ([line, text]) => ({ line, text })) });
						} else replies.push({ ok: true, content: result.content, ...pages.get(index) });
					}
					return replies;
				}, ctx.signal, ctx.programmaticConcurrency ?? 1);
				const value = completed.output;
				const envelope = value !== null && typeof value === 'object' && !Array.isArray(value)
					&& Object.prototype.hasOwnProperty.call(value, 'result') ? fileToolInput(value, ['result', 'citations']) : { result: value };
				const result = JSON.stringify(envelope.result);
				const compactOutput = '请在同一段脚本内完成筛选和汇总。result 只放结论或少量命中字段，原句通过 citations 引用。';
				if (Buffer.byteLength(result) > resultBytes) throw new Error(compactOutput);
				let copied = 0;
				for (const line of rawLines) {
					if (result.includes(JSON.stringify(line).slice(1, -1)) && ++copied >= 4) break;
				}
				if (copied >= 4) throw new Error(compactOutput);
				const citations = checkedProgramCitations(envelope.citations ?? [], sources);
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
				const final = JSON.stringify({ result: envelope.result, citations, toolCalls: completed.calls,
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
