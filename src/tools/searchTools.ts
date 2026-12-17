import { createHash } from 'node:crypto';
import { opendir, readdir } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { RE2JS } from 're2js';
import { excludedProjectDirectory } from '../orchestration/context/projectRules';
import { SCRIBE_DATA_DIRECTORY, SKILL_LIBRARY } from '../orchestration/storage/paths';
import type { PreparedTool, ToolContext, ToolModule } from '../types';
import { programTextAllowed } from './readTools';
import { cacheLineBatches } from './support/cacheLines';
import { fileToolInput, MAX_TEXT_BYTES, readToolFile, requiredText, TEXT_LINE_BREAK } from './support/fileAccess';
import { lineWindow, type LineCursor } from './support/lineWindow';
import { compilePathGlob } from './support/pathGlob';
import { assertReadAccess, authorizedLineRange, fileVersion, isWithinPath, recheckToolPath, resolveToolPath } from './support/pathUtils';
import type { ResolvedToolPath } from './support/pathUtils';

const MATCHING_FILES_LIMIT = 100;
const GREP_DEFAULT_LIMIT = 250;
const SCAN_LINES = 1024;
const RESULT_CHARACTERS = 30_000;
const VCS_DIRECTORIES = new Set(['.git', '.hg', '.svn']);

interface PathMatcher {
	matches(path: string): boolean;
	prefix: string;
}
type GrepMode = 'files_with_matches' | 'content' | 'count';

function optionalText(input: Record<string, unknown>, key: string): string | undefined {
	return input[key] === undefined ? undefined : requiredText(input, key);
}

function integerOption(input: Record<string, unknown>, key: string, fallback: number): number {
	const value = input[key] === undefined ? fallback : input[key];
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`参数 ${key} 必须是非负整数。`);
	}
	return value;
}

function booleanOption(input: Record<string, unknown>, key: string, fallback: boolean): boolean {
	const value = input[key] === undefined ? fallback : input[key];
	if (typeof value !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值。`);
	return value;
}

function globMatcher(pattern: string): PathMatcher {
	const normalized = pattern.replace(/\\/g, '/');
	if (normalized.length > 512 || normalized.startsWith('/') || normalized.includes('\0')
		|| normalized.split('/').includes('..')) {
		throw new Error('请在 pattern 中使用相对文件名模式，并在 path 中指定搜索位置。');
	}

	const matches = compilePathGlob(normalized);
	const literal = normalized.split(/[*?{]/u, 1)[0]!;
	return {
		matches: normalized.includes('/') ? matches : (path) => matches(path.slice(path.lastIndexOf('/') + 1)),
		// Only literal, complete directory components are safe to prune on.
		prefix: literal.slice(0, literal.lastIndexOf('/') + 1),
	};
}

async function* searchFiles(
	ctx: ToolContext,
	target: ResolvedToolPath | undefined,
	matcher: PathMatcher,
	omit: () => void,
	limitReached: () => void,
	mode: 'file' | 'directory' | 'grep',
	recursive = true,
): AsyncGenerator<ResolvedToolPath> {
	const seen = new Set<string>();
	const generic = ctx.task.request.workspace?.mode === 'directory';
	const deadline = performance.now() + 2_000;
	let entriesLeft = 20_000;
	let bytesLeft = 64 * 1024 * 1024;
	let stopped = false;
	const consume = (bytes = 0) => {
		if (!generic || (!stopped && --entriesLeft >= 0 && (bytesLeft -= bytes) >= 0 && performance.now() <= deadline)) return true;
		if (!stopped) limitReached();
		stopped = true;
		return false;
	};
	function* scopes() {
		if (target) { yield target.requestedPath; return; }
		if (ctx.task.request.conversationKind !== 'dialog') yield ctx.cwd;
		for (const ref of ctx.task.request.refs) yield ref.path;
	}
	const approvedRoot = target?.requiresApproval ? target.absolutePath : undefined;

	async function* walk(directory: ResolvedToolPath, base: string, depth = 0): AsyncGenerator<ResolvedToolPath> {
		if (stopped || seen.has(directory.absolutePath)) return;
		if (generic && depth > 48) { limitReached(); return; }
		// 全库搜索只进入技能子目录，不能把父目录标成已搜完，否则会吞掉显式引用的插件资料根目录。
		const skillsOnly = !generic && directory.vaultPath === SCRIBE_DATA_DIRECTORY && directory.absolutePath !== base
			&& !matcher.prefix.startsWith(SCRIBE_DATA_DIRECTORY + '/');
		if (!skillsOnly) seen.add(directory.absolutePath);
		const entries = generic ? await opendir(directory.absolutePath)
			: (await readdir(directory.absolutePath, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
		for await (const entry of entries) {
			if (!consume()) return;
			if (generic && entriesLeft % 128 === 0) await setImmediate();
			ctx.signal.throwIfAborted();
			const childPath = join(directory.absolutePath, entry.name);
			const isDirectory = entry.isDirectory();
			const suffix = relative(base, childPath);
			const name = sep === '/' ? suffix : suffix.split(sep).join('/');
			const match = matcher.matches(name);
			// 显式给出的完整目录段只定位搜索起点。非递归时不进入该起点下的子目录。
			const descend = recursive || matcher.prefix.startsWith(name + '/');
			if (skillsOnly && name !== SKILL_LIBRARY) continue;
			if (isDirectory) {
				if (generic ? excludedProjectDirectory(entry.name) : VCS_DIRECTORIES.has(entry.name)) continue;
				if (!generic && directory.vaultPath === '' && !matcher.prefix.startsWith(entry.name + '/')
					&& (entry.name === ctx.app.vault?.configDir || (entry.name === SCRIBE_DATA_DIRECTORY && mode === 'directory'))) continue;
				if (!descend && (mode !== 'directory' || !match)) continue;
				if (matcher.prefix && !matcher.prefix.startsWith(name + '/') && !name.startsWith(matcher.prefix)) continue;
			} else if (mode === 'directory' || !entry.isFile() || !match) continue;
			if (!ctx.permissions.canRead(childPath) && !(approvedRoot && ctx.permissions.canRequestPath?.(childPath, 'read'))) continue;
			try {
				const child = await resolveToolPath(ctx, childPath, 'read', { approvedRoot });
				if (approvedRoot && !isWithinPath(approvedRoot, child.absolutePath)) continue;
				if (isDirectory && child.stat?.isDirectory()) {
					if (mode === 'directory' && match && !seen.has(child.absolutePath)) yield child;
					if (descend) yield* walk(child, base, depth + 1);
				} else if (!isDirectory && child.stat?.isFile() && !seen.has(child.absolutePath)) {
					if (!consume(mode === 'grep' ? child.stat.size : 0)) return;
					seen.add(child.absolutePath);
					yield child;
				}
			} catch {
				ctx.signal.throwIfAborted();
				omit();
			}
		}
	}

	for (const scope of scopes()) {
		if (stopped) return;
		try {
			const root = target ? await recheckToolPath(ctx, target, 'read') : await resolveToolPath(ctx, scope, 'read');
			if (root.stat?.isDirectory()) yield* walk(root, root.absolutePath);
			else if (mode !== 'directory' && root.stat?.isFile() && !seen.has(root.absolutePath) && matcher.matches(basename(root.absolutePath))) {
				if (!consume(mode === 'grep' ? root.stat.size : 0)) return;
				seen.add(root.absolutePath);
				yield root;
			}
		} catch (error) {
			ctx.signal.throwIfAborted();
			if (target || scope === ctx.cwd) throw error;
			omit();
		}
	}
}

async function globSearch(ctx: ToolContext, target: ResolvedToolPath | undefined, matches: PathMatcher,
	mode: 'file' | 'directory', recursive: boolean, offset: number, limit: number): Promise<string> {
	type Hit = { displayPath: string; modified: number; source?: ResolvedToolPath };
	const base = ctx.cwd.endsWith(sep) ? ctx.cwd : ctx.cwd + sep;
	const results: Hit[] = [];
	const end = offset + limit;
	const compare = (a: Hit, b: Hit) => b.modified - a.modified || a.displayPath.localeCompare(b.displayPath);
	let found = 0;
	let omitted = 0;
	let incomplete = false;
	for await (const file of searchFiles(ctx, target, matches, () => omitted++, () => { incomplete = true; }, mode, recursive)) {
		const { displayPath, requestedPath, absolutePath } = file;
		const modified = file.stat?.mtimeMs ?? 0;
		// 普通规范路径可由显示名精确还原；只有别名、审批和缓存需要另存交付时的权限上下文。
		const direct = requestedPath === absolutePath && !file.requiresApproval && !file.cacheOutput
			&& (absolutePath === displayPath || (sep === '/' && absolutePath.startsWith(base)
				&& absolutePath.length === base.length + displayPath.length && absolutePath.endsWith(displayPath)));
		results.push(direct ? { displayPath, modified } : { displayPath, modified, source: {
			displayPath, requestedPath, absolutePath, requiresApproval: file.requiresApproval, cacheOutput: file.cacheOutput,
		} });
		found++;
		if (results.length >= end + Math.max(256, end)) results.sort(compare).length = end;
	}
	results.sort(compare);
	const paths: string[] = [];
	for (let i = offset; i < Math.min(end, results.length); i++) {
		const { displayPath, source } = results[i]!;
		const path = sep === '/' && !displayPath.startsWith('/') ? base + displayPath : displayPath;
		const file = source ?? { displayPath, absolutePath: path, requestedPath: path };
		if (ctx.programmaticSource) ctx.programmaticSource(file);
		else assertReadAccess(ctx, file);
		paths.push(file.displayPath);
	}
	const next = offset + paths.length;
	const label = mode === 'directory' ? '目录' : '文件';
	ctx.programmaticSearchPage?.({ paths, complete: next >= found && !incomplete && omitted === 0,
		...((incomplete || omitted) && { partial: true }), ...(next < found && { nextOffset: next }) });
	return [
		found ? `${incomplete ? '已观测到' : '找到'} ${found} 个${label}${!offset && found > limit ? `，仅显示最近修改的 ${limit} 个` : ''}。` : `${incomplete ? '已观测范围内' : ''}未找到匹配${label}。`,
		...(!found && mode === 'directory' ? ['仅匹配目录名，未检查其中的文件。核对目录本身用准确目录名，列文件用 path 指定目录并省略 type。'] : []),
		...(incomplete ? ['搜索范围超出遍历量、读取量或时间上限，结果不完整。请缩小搜索目录。'] : []),
		...paths,
		...(next < found ? [`还有匹配结果，可用 offset=${next} 继续查看。`] : []),
		...(omitted ? [`跳过 ${omitted} 个无法访问的位置。`] : []),
	].join('\n');
}

// 纯文本和可选首尾锚点仍先由 RE2 校验。忽略大小写时，有大小写形式或尚未分配的字符交给原引擎。
function lineTest(pattern: string, ignoreCase: boolean): { test: (line: string) => boolean } {
	const compiled = RE2JS.compile(pattern, ignoreCase ? RE2JS.CASE_INSENSITIVE : 0);
	const plain = /^(\^?)([^\\^$.*+?()[\]{}|\uD800-\uDFFF]+)(\$?)$/u.exec(pattern);
	if (!plain) return compiled;
	const text = plain[2]!;
	if (ignoreCase && /[\p{Cased}\p{Unassigned}]/u.test(text)) return compiled;
	if (plain[1] && plain[3]) return { test: line => line === text };
	if (plain[1]) return { test: line => line.startsWith(text) };
	if (plain[3]) return { test: line => line.endsWith(text) };
	return { test: line => line.includes(text) };
}

interface GrepOptions {
	fileMatches: PathMatcher;
	regex: ReturnType<typeof lineTest>;
	mode: GrepMode;
	showLineNumbers: boolean;
	limit: number;
	offset: number;
}

type GrepHit = string | { version: string; body: string; line: number; text: string };

interface GrepPage {
	skipLine: () => void;
	accept: (file: ResolvedToolPath, hit: GrepHit, first: number, last: number) => boolean;
}

// 只在原有的已核验版本上保留块首位置。页尾停在块内时能复查首条未交付的命中。
function* grepBatches(file: { text: string } & LineCursor, start: number, end: number) {
	const next: LineCursor = { position: file.position };
	for (let first = start; first <= end; first += SCAN_LINES) {
		const { lines, startOffset } = lineWindow(file.text, first, Math.min(end, first + SCAN_LINES - 1), Infinity, next);
		if (!lines.length) return;
		file.position = { line: first, offset: startOffset };
		yield lines;
		if (lines.length < SCAN_LINES) return;
	}
}

// 每次只在允许的当前块中寻找下一行，返回边界表示整块没有余下的命中。
function nextMatch(lines: string[], from: number, to: number, regex: GrepOptions['regex'], skipLine: () => void) {
	for (let i = from; i < to; i++) {
		const line = lines[i]!;
		if (line.length > MAX_TEXT_BYTES) skipLine();
		else if (regex.test(line)) return i;
	}
	return to;
}

// 已命中一行才需要累计该块中的其余结果。没有命中的块仍只做一次定位。
function countMatches(lines: string[], from: number, to: number, regex: GrepOptions['regex'], skipLine: () => void) {
	let hits = 0;
	while ((from = nextMatch(lines, from, to, regex, skipLine)) < to) {
		hits++;
		from++;
	}
	return hits;
}

// 每次读取一个文件或一个缓存块，块内逐行同步交付。返回 false 立即停止整个搜索。
async function grepFile(ctx: ToolContext, file: ResolvedToolPath, options: GrepOptions, { skipLine, accept }: GrepPage,
	range: [number, number] | undefined, startLine: number) {
	const [first, last] = range ?? [1, Infinity];
	const start = Math.max(first, startLine);
	let consumed = 0;
	const { mode, regex } = options;
	let batches: Iterable<string[]> | AsyncIterable<string[]>;
	let version: string | undefined;
	let body: string | undefined;
	if (file.cacheOutput) batches = cacheLineBatches(ctx, file, MAX_TEXT_BYTES + 1);
	else {
		// 在同一文件内续页时，沿用只读程序现有的版本校验与容量限制。普通搜索不保留正文。
		const source = await (startLine > 1 && ctx.readProgramFile ? ctx.readProgramFile : readToolFile)(ctx, file);
		const text = typeof source === 'string' ? source : source.text;
		if (ctx.programmaticMatches) body = text;
		if (text.length > RESULT_CHARACTERS && Number.isSafeInteger(start) && (last === Infinity || Number.isSafeInteger(last))) {
			batches = grepBatches(typeof source === 'string' ? { text } : source, start, last);
			consumed = start - 1;
		} else {
			const lines = text.split(TEXT_LINE_BREAK);
			if (lines.at(-1) === '') lines.pop();
			batches = [lines];
		}
	}
	let count = 0;
	for await (const batch of batches) {
		const end = Math.min(batch.length, last - consumed);
		let i = Math.max(0, start - consumed - 1);
		while (i < end) {
			const offset = (consumed + i) % SCAN_LINES;
			if (offset === 0) {
				await setImmediate();
				ctx.signal.throwIfAborted();
			}
			const stop = Math.min(end, i + SCAN_LINES - offset);
			while ((i = nextMatch(batch, i, stop, regex, skipLine)) < stop) {
				const index = consumed + i;
				const line = batch[i++]!;
				if (mode === 'files_with_matches') return accept(file, file.displayPath, first, last);
				count++;
				if (mode === 'count') {
					count += countMatches(batch, i, stop, regex, skipLine);
					i = stop;
					break;
				}
				if (count === 1 && ctx.programmaticMatches) {
					await ctx.projectRules?.include(file.absolutePath);
					const current = await recheckToolPath(ctx, file, 'read');
					const [from, to] = authorizedLineRange(ctx, current) ?? [1, Infinity];
					version = fileVersion(file);
					if (!version || version !== fileVersion(current) || !programTextAllowed(ctx, current.displayPath) || first !== from || last !== to) throw new Error('匹配期间文件或授权发生变化。');
				}
				const hit = version && body !== undefined ? { version, body, line: index + 1, text: line }
					: `${file.displayPath}:${options.showLineNumbers ? `${index + 1}:` : ''}${line}`;
				if (!accept(file, hit, first, last)) return false;
			}
		}
		consumed += batch.length;
		if (consumed >= last) break;
	}
	if (mode === 'count' && count) return accept(file, `${file.displayPath}:${count}`, first, last);
	return true;
}

async function grepSearch(ctx: ToolContext, target: ResolvedToolPath | undefined, options: GrepOptions): Promise<string> {
	const results: string[] = [];
	let omitted = 0;
	let longLines = 0;
	const matches = ctx.programmaticMatches;
	const cursor = matches?.resume;
	const hash = matches ? createHash('sha256')
		.update(JSON.stringify([ctx.cwd, ctx.vaultRoot, ctx.task.request.workspace, ctx.permissions.executionMode])) : undefined;
	let fileNumber = 0;
	let offset = cursor ? 0 : options.offset;
	let length = 0;
	let used = 0;
	let truncated = false;
	let clipped = false;
	let incomplete = false;
	let registered: ResolvedToolPath | undefined;
	const delivered: { file: ResolvedToolPath; first: number; last: number }[] = [];
	function accept(file: ResolvedToolPath, hit: GrepHit, first: number, last: number) {
		if (matches && cursor && !matches.verified) {
			if (typeof hit === 'string' || hit.line !== cursor.line) return false;
			matches.verified = true;
		}
		if (offset > 0) {
			offset--;
			return true;
		}
		const row = typeof hit === 'string' ? hit : hit.text;
		// 引用已有结构化的位置，内部正文不必再拼一份。空行和短行也按位置长度占用分页额度。
		const size = typeof hit === 'string' ? row.length : Math.max(row.length, file.displayPath.length + String(hit.line).length + 2);
		const remaining = RESULT_CHARACTERS - 200 - used;
		// 文件名和引用行不能截半后交给下一步。留到下一页时记录边界。
		if ((options.limit > 0 && results.length === options.limit) || remaining <= 0
			|| (size > remaining && (options.mode !== 'content' || matches) && results.length)) {
			if (matches && hash && typeof hit !== 'string') {
				matches.next = { file: fileNumber, line: hit.line, digest: hash.digest('hex') };
				if (matches.lines.at(-1)?.path === file.displayPath) matches.keep(file.absolutePath, hit.version, hit.body);
			}
			return false;
		}
		if (file !== registered) {
			if (ctx.programmaticSource) ctx.programmaticSource(file, [first, last], matches && file.displayPath);
			else {
				const { requestedPath, absolutePath, displayPath, requiresApproval, cacheOutput } = file;
				delivered.push({ file: { requestedPath, absolutePath, displayPath, requiresApproval, cacheOutput }, first, last });
			}
			registered = file;
		}
		if (size > remaining) clipped = true;
		else if (matches && typeof hit !== 'string') {
			// 保存原文在即将交付的结果中的位置，不让短行的切片长时间持有整个文件。
			const end = length + row.length;
			matches.lines.push({ path: file.displayPath, line: hit.line, start: length, end, version: hit.version });
		}
		const output = row.length > remaining ? `${row.slice(0, Math.max(0, remaining - 8))}…（行已截断）` : row;
		results.push(output);
		length += output.length + 1;
		used += (size > remaining ? output.length : size) + 1;
		return true;
	}
	const page: GrepPage = { accept, skipLine: () => { longLines++; } };
	for await (const file of searchFiles(ctx, target, options.fileMatches, () => omitted++, () => { incomplete = true; }, 'grep')) {
		try {
			// 续页仍枚举候选，核对路径、版本和行授权。核对通过后可跳过此前文件的正文。
			const range = authorizedLineRange(ctx, file);
			let startLine = 1;
			if (hash && matches) {
				if (file.cacheOutput || !programTextAllowed(ctx, file.displayPath)) throw new Error('只能引用程序获准读取的本地文本。');
				const version = fileVersion(file);
				if (!version) incomplete = true;
				hash.update(JSON.stringify([file.requestedPath, file.absolutePath, file.displayPath, version, range]));
				fileNumber++;
				if (cursor && !matches.verified) {
					if (fileNumber < cursor.file) continue;
					if (fileNumber !== cursor.file || hash.copy().digest('hex') !== cursor.digest) break;
					startLine = cursor.line;
				}
			}
			if (!(await grepFile(ctx, file, options, page, range, startLine))) {
				truncated = true;
				break;
			}
		} catch {
			ctx.signal.throwIfAborted();
			omitted++;
		}
	}
	for (const { file, first, last } of delivered) assertReadAccess(ctx, file, first, last);
	ctx.programmaticSearchPage?.({ ...(options.mode === 'files_with_matches' && { paths: results }),
		...(truncated && { nextOffset: options.offset + results.length }),
		...((incomplete || omitted || longLines || clipped) && { partial: true }),
		complete: !truncated && !incomplete && !omitted && !longLines && !clipped });
	// 分页回调可能保留文件名数组，提示只进入文本回执。
	let content = results.length ? results.join('\n') : incomplete ? '已观测范围内未找到匹配结果。' : '未找到匹配结果。';
	if (incomplete) content += '\n搜索范围超出遍历量、读取量或时间上限，结果不完整。请缩小搜索目录。';
	if (truncated) content += '\n还有匹配结果，可用 offset=' + (options.offset + results.length) + ' 继续查看。';
	if (longLines) content += '\n跳过 ' + longLines + ' 行过长的输出，这些行未参与匹配。';
	if (omitted) content += '\n跳过 ' + omitted + ' 个无法读取的位置、过大的文件或非文本文件。';
	return content;
}

const schema = {
	pattern: { type: 'string' },
	path: { type: 'string', description: '相对或绝对路径。默认搜笔记库和授权位置，跳过库根配置与插件数据目录，可显式指定。' },
};

async function prepareSearch(
	ctx: ToolContext, path: string | undefined, title: string, pattern: string,
	run: (target: ResolvedToolPath | undefined) => Promise<string>,
): Promise<PreparedTool> {
	const target = path === undefined ? undefined : await resolveToolPath(ctx, path, 'read',
		{ requestApproval: !ctx.programmaticRead, readCache: !ctx.programmaticRead });
	return {
		approval: target?.requiresApproval ? {
			kind: 'access', ...(ctx.task.request.workspace?.mode === 'directory' && { workspace: ctx.cwd }), title: ctx.task.request.workspace?.mode === 'directory' ? title.replace('库外', '工作区外') : title, target: target.absolutePath, reason: `${ctx.task.request.workspace?.mode === 'directory' ? title.replace('库外', '工作区外') : title}。匹配模式为 ${JSON.stringify(pattern)}。`,
		} : undefined,
		async run() {
			if (target && ctx.projectRules) {
				const current = await recheckToolPath(ctx, target, 'read');
				await ctx.projectRules.include(current.absolutePath, current.stat?.isDirectory());
			}
			return run(target);
		},
	};
}

export const searchTools: ToolModule = () => [
	{
		name: 'Glob',
		concurrentSafe: true,
		description: '按名称找文件或目录（包括空目录）。支持 *、**、?、{a,b}。默认递归，按最近修改排序。recursive=false 只列指定目录这一层。',
		isReadOnly: true,
		maxResultSizeChars: RESULT_CHARACTERS,
		inputSchema: { type: 'object', properties: { ...schema, type: { type: 'string', enum: ['file', 'directory'] },
			recursive: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: MATCHING_FILES_LIMIT },
		}, required: ['pattern'], additionalProperties: false },
		prepare(input, ctx) {
			const args = fileToolInput(input, ['pattern', 'path', 'type', 'recursive', 'offset', 'limit']);
			const mode = optionalText(args, 'type') ?? 'file';
			if (mode !== 'file' && mode !== 'directory') throw new Error('type 请选择 file 或 directory。');
			const limit = integerOption(args, 'limit', MATCHING_FILES_LIMIT);
			if (!limit || limit > MATCHING_FILES_LIMIT) throw new Error('limit 应为 1 到 100。');
			const offset = integerOption(args, 'offset', 0);
			const recursive = booleanOption(args, 'recursive', true);
			const pattern = requiredText(args, 'pattern');
			const matches = globMatcher(pattern);
			const path = optionalText(args, 'path');
			return prepareSearch(ctx, path, '搜索库外文件名', pattern, (target) => globSearch(ctx, target, matches, mode, recursive, offset, limit));
		},
	},
	{
		name: 'Grep',
		concurrentSafe: true,
		description: '用 RE2 正则搜索授权位置里的 UTF-8 文本，可返回文件名、匹配行或每个文件的匹配行数。',
		isReadOnly: true,
		maxResultSizeChars: RESULT_CHARACTERS,
		inputSchema: {
			type: 'object',
			properties: {
				...schema,
				glob: { type: 'string', description: '可选的文件名模式，例如 *.{md,txt}。' },
				output_mode: { type: 'string', enum: ['files_with_matches', 'content', 'count'] },
				'-i': { type: 'boolean', description: '忽略大小写。' },
				'-n': { type: 'boolean', description: '在匹配行前显示行号，默认显示。' },
				head_limit: { type: 'integer', minimum: 0, description: '默认显示 250 项。0 表示仅按结果长度限制。' },
				offset: { type: 'integer', minimum: 0, description: '跳过开头的匹配项，用于分页。' },
			},
			required: ['pattern'],
			additionalProperties: false,
		},
		prepare(input, ctx) {
			const args = fileToolInput(input, ['pattern', 'path', 'glob', 'output_mode', '-i', '-n', 'head_limit', 'offset']);
			const pattern = requiredText(args, 'pattern');
			if (pattern.length > 1024) throw new Error('Grep 正则表达式过长，请使用更短的模式。');
			const mode = optionalText(args, 'output_mode') ?? 'files_with_matches';
			if (mode !== 'files_with_matches' && mode !== 'content' && mode !== 'count') throw new Error('Grep 输出模式无效。');
			const glob = optionalText(args, 'glob');
			const options: GrepOptions = {
				fileMatches: globMatcher(glob ?? '**'),
				regex: lineTest(pattern, booleanOption(args, '-i', false)),
				mode,
				showLineNumbers: booleanOption(args, '-n', true),
				limit: integerOption(args, 'head_limit', ctx.programmaticRead && mode === 'files_with_matches' ? MATCHING_FILES_LIMIT : GREP_DEFAULT_LIMIT),
				offset: integerOption(args, 'offset', 0),
			};
			return prepareSearch(ctx, optionalText(args, 'path'), '搜索库外文件内容', pattern, (target) => grepSearch(ctx, target, options));
		},
	},
];
