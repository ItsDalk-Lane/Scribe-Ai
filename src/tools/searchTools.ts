import { createHash } from 'node:crypto';
import { opendir, readdir } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { RE2JS } from 're2js';
import { excludedProjectDirectory } from '../orchestration/context/projectRules';
import { SCRIBE_DATA_DIRECTORY, SKILL_LIBRARY } from '../orchestration/storage/paths';
import type { PreparedTool, ToolContext, ToolModule } from '../types';
import { defineTool, objectSchema, omitUnsetOptions, textOutput } from './defineTool';
import { programTextAllowed } from './readTools';
import { cacheLineBatches } from './support/cacheLines';
import { MAX_TEXT_BYTES, readToolFile, TEXT_LINE_BREAK } from './support/fileAccess';
import { nonEmptyText } from './support/toolInput';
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
const globTypes = ['file', 'directory'] as const;
const grepModes = ['files_with_matches', 'content', 'count'] as const;
type GlobType = typeof globTypes[number];

function optionalText(value: string | undefined, key: string): string | undefined {
	return value === undefined ? undefined : nonEmptyText(value, key);
}

// 参数声明已限制整数和下界。未声明上界的分页数还要能在 JavaScript 中精确表示。
function safeInteger(value: number | undefined, key: string, fallback: number): number {
	const resolved = value ?? fallback;
	if (!Number.isSafeInteger(resolved)) throw new Error(`${key} must be a nonnegative integer.`);
	return resolved;
}

function globMatcher(pattern: string): PathMatcher {
	const normalized = pattern.replace(/\\/g, '/');
	if (normalized.length > 512 || normalized.startsWith('/') || normalized.includes('\0')
		|| normalized.split('/').includes('..')) {
		throw new Error('Use a relative filename pattern in pattern and specify the search location in path.');
	}

	const matches = compilePathGlob(normalized);
	const literal = normalized.split(/[*?{]/u, 1)[0]!;
	return {
		matches: normalized.includes('/') ? matches : (path) => matches(path.slice(path.lastIndexOf('/') + 1)),
		// Only literal, complete directory components are safe to prune on.
		prefix: literal.slice(0, literal.lastIndexOf('/') + 1),
	};
}

interface SearchScope {
	target?: ResolvedToolPath;
	roots: (ResolvedToolPath | undefined)[];
}

async function* searchFiles(
	ctx: ToolContext,
	scope: SearchScope,
	matcher: PathMatcher,
	omit: () => void,
	limitReached: () => void,
	mode: GlobType | 'grep',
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
	const { target, roots } = scope;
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

	for (const prepared of roots) {
		if (stopped) return;
		try {
			if (!prepared) { omit(); continue; }
			const root = await recheckToolPath(ctx, prepared, 'read');
			if (root.stat?.isDirectory()) yield* walk(root, root.absolutePath);
			else if (mode !== 'directory' && root.stat?.isFile() && !seen.has(root.absolutePath) && matcher.matches(basename(root.absolutePath))) {
				if (!consume(mode === 'grep' ? root.stat.size : 0)) return;
				seen.add(root.absolutePath);
				yield root;
			}
		} catch (error) {
			ctx.signal.throwIfAborted();
			if (target || prepared?.requestedPath === ctx.cwd) throw error;
			omit();
		}
	}
}

async function globSearch(ctx: ToolContext, scope: SearchScope, matches: PathMatcher,
	mode: GlobType, recursive: boolean, offset: number, limit: number): Promise<string> {
	type Hit = { displayPath: string; modified: number; source?: ResolvedToolPath };
	const base = ctx.cwd.endsWith(sep) ? ctx.cwd : ctx.cwd + sep;
	const results: Hit[] = [];
	const end = offset + limit;
	const compare = (a: Hit, b: Hit) => b.modified - a.modified || a.displayPath.localeCompare(b.displayPath);
	let found = 0;
	let omitted = 0;
	let incomplete = false;
	for await (const file of searchFiles(ctx, scope, matches, () => omitted++, () => { incomplete = true; }, mode, recursive)) {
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
	const label = mode === 'directory' ? (found === 1 ? 'directory' : 'directories') : (found === 1 ? 'file' : 'files');
	ctx.programmaticSearchPage?.({ paths, complete: next >= found && !incomplete && omitted === 0,
		...((incomplete || omitted) && { partial: true }), ...(next < found && { nextOffset: next }) });
	return [
		found ? `${incomplete ? 'Observed' : 'Found'} ${found} ${label}${!offset && found > limit ? `, showing only the ${limit} most recently modified` : ''}.` : `No matching ${label}${incomplete ? ' in the observed scope' : ''}.`,
		...(!found && mode === 'directory' ? ['Only directory names were matched. Use an exact name to check a directory. To list files, specify path and omit type.'] : []),
		...(incomplete ? ['Incomplete search. Traversal, read or time limit reached. Narrow the directory.'] : []),
		...paths,
		...(next < found ? [`More matches available. Continue with offset=${next}.`] : []),
		...(omitted ? [`Skipped ${omitted} inaccessible locations.`] : []),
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
	mode: typeof grepModes[number];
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
					if (!version || version !== fileVersion(current) || !programTextAllowed(ctx, current.displayPath) || first !== from || last !== to) throw new Error('File or permissions changed during matching.');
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

async function grepSearch(ctx: ToolContext, scope: SearchScope, options: GrepOptions): Promise<string> {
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
		const output = row.length > remaining ? `${row.slice(0, Math.max(0, remaining - 18))}… (line truncated)` : row;
		results.push(output);
		length += output.length + 1;
		used += (size > remaining ? output.length : size) + 1;
		return true;
	}
	const page: GrepPage = { accept, skipLine: () => { longLines++; } };
	for await (const file of searchFiles(ctx, scope, options.fileMatches, () => omitted++, () => { incomplete = true; }, 'grep')) {
		try {
			// 续页仍枚举候选，核对路径、版本和行授权。核对通过后可跳过此前文件的正文。
			const range = authorizedLineRange(ctx, file);
			let startLine = 1;
			if (hash && matches) {
				if (file.cacheOutput || !programTextAllowed(ctx, file.displayPath)) throw new Error('Cite only authorized local text.');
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
	let content = results.length ? results.join('\n') : incomplete ? 'No matches in the observed scope.' : 'No matches.';
	if (incomplete) content += '\nIncomplete search. Traversal, read or time limit reached. Narrow the directory.';
	if (truncated) content += '\nMore matches available. Continue with offset=' + (options.offset + results.length) + '.';
	if (longLines) content += '\nSkipped ' + longLines + ' overlong lines without matching them.';
	if (omitted) content += '\nSkipped ' + omitted + ' unreadable locations, oversized files or non-text files.';
	return content;
}

const schema = {
	pattern: { type: 'string' },
	path: { type: 'string', description: 'Defaults to vault and approved paths. Specify config or plugin data explicitly.' },
} as const;

async function prepareSearch(
	ctx: ToolContext, path: string | undefined, title: string, pattern: string,
	run: (scope: SearchScope) => Promise<string>,
) {
	const target = path === undefined ? undefined : await resolveToolPath(ctx, path, 'read',
		{ requestApproval: !ctx.programmaticRead, readCache: !ctx.programmaticRead });
	// 默认搜索还会走用户引用。冻结实际范围，执行时逐根复核，不能临时加入新引用。
	const roots: SearchScope['roots'] = [];
	if (target) roots.push(target);
	else {
		if (ctx.task.request.conversationKind !== 'dialog') roots.push(await resolveToolPath(ctx, ctx.cwd, 'read'));
		for (const path of ctx.task.request.refs.map(ref => ref.path)) {
			try { roots.push(await resolveToolPath(ctx, path, 'read')); }
			catch { ctx.signal.throwIfAborted(); roots.push(undefined); }
		}
	}
	const external = roots.some(root => root && (root.vaultPath === undefined || root.requiresApproval));
	return {
		effects: external ? ['file-read', 'directory-read', 'outside-vault'] : ['file-read', 'directory-read'],
		// 库外范围（包括父子目录和单文件）一律串行。库内只读搜索允许范围重叠。
		parallel: !external,
		approval: target?.requiresApproval ? {
			kind: 'access', ...(ctx.task.request.workspace?.mode === 'directory' && { workspace: ctx.cwd }), title: ctx.task.request.workspace?.mode === 'directory' ? title.replace('outside vault', 'outside workspace') : title, target: target.absolutePath, reason: `${ctx.task.request.workspace?.mode === 'directory' ? title.replace('outside vault', 'outside workspace') : title}. Pattern: ${JSON.stringify(pattern)}.`,
		} : undefined,
		async run() {
			if (target && ctx.projectRules) {
				const current = await recheckToolPath(ctx, target, 'read');
				await ctx.projectRules.include(current.absolutePath, current.stat?.isDirectory());
			}
			return run({ target, roots });
		},
	} satisfies PreparedTool;
}

const globTool = defineTool({
	name: 'Glob',
	concurrentSafe: true,
	description: 'Match names (*, **, ?, {a,b}), newest first. Set recursive=false for one level.',
	isReadOnly: true,
	effects: ['file-read', 'directory-read', 'outside-vault'],
	classify: () => ({ parallel: true, effects: ['file-read', 'directory-read'] }),
	maxResultSizeChars: RESULT_CHARACTERS,
	inputSchema: objectSchema({
		...schema,
		type: { type: 'string', enum: globTypes },
		recursive: { type: 'boolean' },
		offset: { type: 'integer', minimum: 0 },
		limit: { type: 'integer', minimum: 1, maximum: MATCHING_FILES_LIMIT },
	}, ['pattern']),
	...textOutput,
	adaptLegacyInput: omitUnsetOptions,
	prepare(input, ctx) {
		const mode = input.type ?? 'file';
		const limit = input.limit ?? MATCHING_FILES_LIMIT;
		const offset = safeInteger(input.offset, 'offset', 0);
		const recursive = input.recursive ?? true;
		const pattern = nonEmptyText(input.pattern, 'pattern');
		const matches = globMatcher(pattern);
		const path = optionalText(input.path, 'path');
		return prepareSearch(ctx, path, 'Search filenames outside vault', pattern, (target) => globSearch(ctx, target, matches, mode, recursive, offset, limit));
	},
});

const grepTool = defineTool({
	name: 'Grep',
	concurrentSafe: true,
	description: 'RE2 search in authorized UTF-8 files. Offset skips matches.',
	isReadOnly: true,
	effects: ['file-read', 'directory-read', 'outside-vault'],
	classify: () => ({ parallel: true, effects: ['file-read', 'directory-read'] }),
	maxResultSizeChars: RESULT_CHARACTERS,
	inputSchema: objectSchema({
		...schema,
		glob: { type: 'string' },
		output_mode: { type: 'string', enum: grepModes },
		'-i': { type: 'boolean', description: 'Ignore case.' },
		'-n': { type: 'boolean', description: 'Line numbers (default on).' },
		head_limit: { type: 'integer', minimum: 0, description: '250 by default, 0 for size cap only.' },
		offset: { type: 'integer', minimum: 0 },
	}, ['pattern']),
	...textOutput,
	adaptLegacyInput: omitUnsetOptions,
	prepare(input, ctx) {
		const pattern = nonEmptyText(input.pattern, 'pattern');
		if (pattern.length > 1024) throw new Error('Grep regex is too long. Shorten the pattern.');
		const mode = input.output_mode ?? 'files_with_matches';
		const glob = optionalText(input.glob, 'glob');
		const options: GrepOptions = {
			fileMatches: globMatcher(glob ?? '**'),
			regex: lineTest(pattern, input['-i'] ?? false),
			mode,
			showLineNumbers: input['-n'] ?? true,
			limit: safeInteger(input.head_limit, 'head_limit', ctx.programmaticRead && mode === 'files_with_matches' ? MATCHING_FILES_LIMIT : GREP_DEFAULT_LIMIT),
			offset: safeInteger(input.offset, 'offset', 0),
		};
		return prepareSearch(ctx, optionalText(input.path, 'path'), 'Search file contents outside vault', pattern, (target) => grepSearch(ctx, target, options));
	},
});

export const searchTools: ToolModule = () => [globTool, grepTool];
