import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { completeNoteEvidence, evidenceNames, noteEvidence, noteFieldSchema, rememberNoteEvidence } from './noteEvidence';
import { isSensitiveFile } from './support/fileBackups';
import type { App } from 'obsidian';
import type { ToolContext, ToolModule } from '../types';
import { defineTool, objectSchema, omitUnsetOptions, type InferSchema } from './defineTool';
import { fileFingerprint, readToolFile } from './support/fileAccess';
import { nonEmptyText } from './support/toolInput';
import { assertReadAccess, authorizedLineRange, isWithinPath, normalizeVaultRelativePath, recheckToolPath, resolveToolPath, type ResolvedToolPath } from './support/pathUtils';

export const obsidianSearchToolName = 'ObsidianSearch';

interface NativeSearchFlags {
	query: string;
	format: 'json';
	path?: string;
}

type NativeSearchHandler = (flags: NativeSearchFlags) => Promise<string>;

function nativeSearch(app?: App): NativeSearchHandler | undefined {
	// Obsidian's core Search plugin registers this handler in the desktop app, independent of the external CLI.
	if (!app || !('cli' in app)) return;
	const cli = app.cli as { handlers?: ReadonlyMap<string, { handler?: NativeSearchHandler }> } | undefined;
	const handler = cli?.handlers?.get?.('search')?.handler;
	return typeof handler === 'function' ? handler : undefined;
}

const pageSize = 50;
const evidencePageBytes = 12_000;
const evidencePageNotes = 16;
// Skip quoted strings and regex literals so their contents do not count as structural operators.
const queryToken = /\\.|"(?:\\.|[^"\\])*"|(?<![^\s:[(])\/(?:\\.|[^/\\\r\n])+\/|(?<![^\s(-])(?<structure>\[|(?:tag|section|block|task(?:-todo|-done)?):)/gu;

function nativePaths(output: string): string[] {
	if (output === 'No matches found.') return [];
	let paths: unknown;
	try { paths = JSON.parse(output); } catch { throw new Error('Unrecognized native Obsidian search result.'); }
	if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) {
		throw new Error('Unrecognized native Obsidian search result.');
	}
	return paths;
}

/** 仅由一个只读脚本的连续翻页持有。普通搜索和下一个脚本永远重新查询。 */
export interface SearchBatch {
	pending?: {
		key: string;
		search: NativeSearchHandler;
		permissions: ToolContext['permissions'];
		offset: number;
		digest: string;
		matches?: string[];
	};
}

const batchChanged = 'Directory, files or permissions changed during the batch. Recheck from page one.';

function visibleFile(ctx: ToolContext, target: ResolvedToolPath, path: string, absoluteFolder?: string) {
	return target.vaultPath === path && target.stat?.isFile() && !isSensitiveFile(ctx, target) && !authorizedLineRange(ctx, target)
		&& (!absoluteFolder || isWithinPath(absoluteFolder, target.absolutePath));
}

async function searchMatches(ctx: ToolContext, search: NativeSearchHandler, flags: NativeSearchFlags, absoluteFolder?: string, verifyOnly = false) {
	let result = await search(flags);
	ctx.signal.throwIfAborted();
	// 解析后尽早放开原始 JSON。按输入顺序逐项复核，去重结果就地写回这份独立数组。
	const hash = ctx.programmaticSearchBatch ? createHash('sha256').update(result) : undefined;
	const retain = result.length <= 262144;
	const paths = nativePaths(result);
	result = '';
	const matches = verifyOnly ? undefined : new Set<string>();
	let aliases: Map<string, string> | undefined;
	for (const path of paths) {
		ctx.signal.throwIfAborted();
		if (!/\.md$/iu.test(path) || path !== normalizeVaultRelativePath(path)
			|| (flags.path && !path.startsWith(flags.path + '/'))) continue;
		try {
			const target = await resolveToolPath(ctx, path, 'read');
			if (!target.stat || !visibleFile(ctx, target, path, absoluteFolder)) continue;
			if (matches && !matches.has(path)) {
				paths[matches.size] = path;
				matches.add(path);
			}
			// 仅在逻辑根与实际路径不同的情况下，保留这次查询用于交付前复核的别名。
			if (matches && target.requestedPath !== target.absolutePath) {
				(aliases ??= new Map()).set(path, target.absolutePath);
			}
			if (hash) {
				const { dev, ino, size, ctimeMs, mtimeMs, nlink } = target.stat;
				hash.update(JSON.stringify([path, target.absolutePath, dev, ino, size, ctimeMs, mtimeMs, nlink]));
			}
		} catch {
			ctx.signal.throwIfAborted();
		}
	}
	ctx.signal.throwIfAborted();
	paths.length = matches?.size ?? 0;
	if (paths.length > 1) {
		// Intl.Collator returns a bound comparison function. Sorting needs no receiver or wrapper.
		const order: { compare(this: void, left: string, right: string): number } = new Intl.Collator(undefined, { numeric: true });
		paths.sort(order.compare);
	}
	return { paths, aliases, digest: hash?.digest('hex'), retain: paths.length <= 4096 && retain };
}

// Obsidian's index suggests only names literally requested by the user. Values and line numbers always come from the file.
async function requestedNames(ctx: ToolContext, paths: string[], offset: number) {
	const question = ctx.task.request.instruction;
	const properties = new Set<string>(), sections = new Set<string>();
	if (!ctx.app.metadataCache || !/(?:原文|出处|行号|引文|line numbers?|citations?|quotes?)/iu.test(question)) return;
	const named = (name: string) => name.length >= 2 && name.length <= 120 && !/[\r\n\0]/u.test(name) && question.includes(name);
	for (let i = offset; i < Math.min(paths.length, offset + evidencePageNotes); i++) {
		const path = paths[i]!;
		try {
			const target = await resolveToolPath(ctx, path, 'read');
			if (target.vaultPath !== path || target.stat?.nlink !== 1 || target.requiresApproval
				|| isSensitiveFile(ctx, target) || authorizedLineRange(ctx, target)) continue;
		} catch { ctx.signal.throwIfAborted(); continue; }
		const file = ctx.app.vault.getFileByPath(path);
		const metadata = file && ctx.app.metadataCache.getFileCache(file);
		if (!metadata) continue;
		for (const key of Object.keys(metadata.frontmatter ?? {})) if (key !== 'position' && named(key)) properties.add(key);
		for (const { heading } of metadata.headings ?? []) if (named(heading)) sections.add(heading);
	}
	if ((properties.size || sections.size) && properties.size <= 8 && sections.size <= 8) return { properties: [...properties], sections: [...sections] };
	return undefined;
}

const text = { type: 'string' } as const;
const nonNegativeInteger = { type: 'integer', minimum: 0 } as const;
const positiveInteger = { type: 'integer', minimum: 1 } as const;
const obsidianSearchInputSchema = objectSchema({
	query: { type: 'string' },
	path: { type: 'string', description: 'Folder (default whole vault).' },
	properties: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Exact top-level YAML keys.' },
	sections: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Exact headings.' },
	offset: { type: 'integer', minimum: 0 },
}, ['query']);
const noteEvidenceSchema = objectSchema({
	path: text,
	version: text,
	fields: { type: 'array', items: noteFieldSchema },
}, ['path', 'version', 'fields']);
const noteErrorSchema = objectSchema({ path: text, error: text }, ['path', 'error']);
const noteResultSchema = { oneOf: [noteEvidenceSchema, noteErrorSchema] } as const;
const searchSummaryOutputSchema = objectSchema({
	query: text,
	folder: text,
	total: nonNegativeInteger,
	paths: { type: 'array', items: text },
	nextOffset: positiveInteger,
}, ['query', 'total', 'paths']);
const searchEvidenceOutputSchema = objectSchema({
	query: text,
	folder: text,
	total: nonNegativeInteger,
	paths: { type: 'array', items: text },
	notes: { type: 'array', items: noteResultSchema },
	complete: { type: 'boolean' },
	coverage: text,
	nextOffset: positiveInteger,
}, ['query', 'total', 'paths', 'notes', 'complete', 'coverage']);
const obsidianSearchOutputSchema = {
	oneOf: [searchSummaryOutputSchema, searchEvidenceOutputSchema],
} as const;
type NoteResult = InferSchema<typeof noteResultSchema>;
type ObsidianSearchOutput = InferSchema<typeof obsidianSearchOutputSchema>;

function searchFieldError(field: string): string {
	if (field === 'properties' || field === 'sections') return 'Provide up to eight nonempty property names or section headings.';
	if (field === 'offset') return 'Search offset must be a nonnegative integer.';
	return `${field} must be nonempty text.`;
}

const obsidianSearchTool = defineTool({
	name: obsidianSearchToolName,
	description: 'Query Markdown by tag, property, section, block or task (e.g. tag:#AI OR [status:open]). Request properties or sections for numbered excerpts.',
	isReadOnly: true,
	effects: ['file-read'],
	concurrentSafe: true,
	inputSchema: obsidianSearchInputSchema,
	outputSchema: obsidianSearchOutputSchema,
	adaptLegacyInput: omitUnsetOptions,
	reportUnknownFields: true,
	fieldError: searchFieldError,
	prepare(args, ctx) {
		const query = nonEmptyText(args.query, 'query').trim();
		if (query.length > 4096 || query.includes('\0') || /[\r\n]/u.test(query)) throw new Error('Use a single-line Obsidian query of up to 4096 characters.');
		let structured = false;
		for (const match of query.matchAll(queryToken)) {
			if (match.groups?.structure) { structured = true; break; }
		}
		if (!structured) {
			throw new Error('Specify a tag, property, heading, block or task filter. Use Glob for filenames and paths or Grep for raw text.');
		}
		const selected = { properties: evidenceNames(args.properties), sections: evidenceNames(args.sections) };
		const rawPath = args.path === undefined ? undefined : nonEmptyText(args.path, 'path');
		const folder = rawPath === undefined ? undefined : normalizeVaultRelativePath(rawPath);
		if (rawPath !== undefined && !folder) throw new Error('Supply a folder path within this vault.');
		const offset = args.offset ?? 0;
		if (!Number.isSafeInteger(offset)) throw new Error('Search offset must be a nonnegative integer.');
		return {
			async run(): Promise<ObsidianSearchOutput> {
				const search = nativeSearch(ctx.app);
				if (!search) throw new Error('Native Obsidian search unavailable.');
				const target = folder ? await resolveToolPath(ctx, folder, 'read') : undefined;
				if (target && (!target.vaultPath || !target.stat?.isDirectory())) throw new Error('Select a folder in this vault.');
				const batch = ctx.programmaticSearchBatch;
				const prior = batch?.pending;
				const flags: NativeSearchFlags = { query, format: 'json', ...(folder && { path: folder }) };
				const key = batch ? JSON.stringify([flags, selected, args.properties === undefined, args.sections === undefined,
					ctx.cwd, ctx.vaultRoot, ctx.task.request.workspace, target?.absolutePath, ctx.permissions.executionMode]) : '';
				if (batch && (offset !== (prior?.offset ?? 0) || (prior && (prior.search !== search || prior.key !== key
					|| prior.permissions !== ctx.permissions)))) throw new Error(batchChanged);
				// 超出暂存上限时按原逻辑逐页查询，仍需核对同一批次的版本。
				const page = prior?.matches ? { paths: prior.matches, digest: prior.digest, retain: true }
					: await searchMatches(ctx, search, flags, target?.absolutePath);
				if (prior && prior.digest !== page.digest) throw new Error(batchChanged);
				const matches = page.paths;
				const { properties, sections } = args.properties === undefined && args.sections === undefined
					? await requestedNames(ctx, matches, offset) ?? selected : selected;
				const requested = properties.length + sections.length;
				// 短字段按实际字节装页。至少交付一个完整笔记单元，避免同一 offset 反复返回空结果。
				const count = requested ? Math.min(evidencePageNotes, Math.max(1, Math.floor(48 / requested))) : pageSize;
				const paths = matches.slice(offset, offset + count);
				if (prior?.matches && !requested) {
					for (const path of paths) {
						const current = await resolveToolPath(ctx, path, 'read');
						if (!visibleFile(ctx, current, path, target?.absolutePath)) throw new Error(batchChanged);
						ctx.programmaticSource?.(current, [1, Infinity]);
					}
				}
				const notes: NoteResult[] = [];
				const confirmations = requested && !ctx.programmaticRead && ctx.allowEvidenceConfirmation !== false
					? new Map<string, { stat: NonNullable<ResolvedToolPath['stat']>; serialized: string; complete: boolean }>() : undefined;
				let allComplete = true;
				let used = 0;
				if (requested) for (const [index, path] of paths.entries()) {
					try {
						const file = await resolveToolPath(ctx, path, 'read');
						const permitted = (current: typeof file) => current.stat?.nlink === 1 && visibleFile(ctx, current, path, target?.absolutePath);
						if (!permitted(file)) {
							if (prior?.matches) throw new Error(batchChanged);
							continue;
						}
						if (prior?.matches) ctx.programmaticSource?.(file, [1, Infinity]);
						await ctx.projectRules?.include(file.absolutePath);
						const content = await readToolFile(ctx, file);
						const current = await recheckToolPath(ctx, file, 'read');
						if (!permitted(current) || !current.stat || current.stat.ctimeMs !== file.stat?.ctimeMs
							|| current.stat.mtimeMs !== file.stat.mtimeMs || current.stat.size !== file.stat.size) {
							allComplete = false;
							notes.push({ path, error: 'File state changed during evidence collection.' });
							continue;
						}
						const fields = noteEvidence(content, properties, sections);
						const note = { path, version: fileFingerprint(content), fields };
						const serialized = JSON.stringify(note);
						used += Buffer.byteLength(serialized);
						if (index > 0 && used > evidencePageBytes) { paths.length = index; break; }
						const complete = completeNoteEvidence(fields);
						confirmations?.set(path, { stat: current.stat, serialized, complete });
						allComplete &&= complete;
						notes.push(note);
					} catch {
						ctx.signal.throwIfAborted();
						if (prior?.matches) throw new Error(batchChanged);
						allComplete = false;
						notes.push({ path, error: 'Cannot read or verify the note.' });
					}
				}
				const complete = notes.length === paths.length && allComplete;
				const next = offset + paths.length;
				if (batch && page.digest) {
					if (next < matches.length) {
						batch.pending = { key, search, permissions: ctx.permissions, offset: next,
							digest: page.digest, matches: page.retain && (prior?.matches || matches.length > next + count) ? matches : undefined };
					} else {
						if (prior?.matches && (await searchMatches(ctx, search, flags, target?.absolutePath, true)).digest !== prior.digest) {
							throw new Error(batchChanged);
						}
						batch.pending = undefined;
					}
				}
				// 字节预算可能把最后一项留给下一页，只复核与登记实际返回的范围。
				if ('aliases' in page) for (const path of paths) {
					const requestedPath = resolve(ctx.cwd, path);
					const source = { displayPath: path, requestedPath, absolutePath: page.aliases?.get(path) ?? requestedPath };
					if (ctx.programmaticSource) ctx.programmaticSource(source, [1, Infinity]);
					else assertReadAccess(ctx, source, 1);
				}
				const task = ctx.task;
				const onDelivered = confirmations?.size ? () => {
					for (const [path, saved] of confirmations) rememberNoteEvidence(task, path, saved.stat, saved);
				} : undefined;
				if (ctx.programmaticSearchPage) ctx.programmaticSearchPage({ paths, complete: next >= matches.length && (!requested || complete),
					...(requested && !complete && { partial: true }), ...(next < matches.length && { nextOffset: next }) }, onDelivered);
				else onDelivered?.();
				const header = { query, ...(folder && { folder }), total: matches.length, paths };
				const continuation = next < matches.length ? { nextOffset: next } : undefined;
				if (!requested) return { ...header, ...continuation };
				return {
					...header,
					notes,
					complete,
					coverage: 'This page checked top-level properties, mentions in prose and matching headings. Each matches quote starts at firstLine. Interpret bodyMentions in context.'
						+ (complete ? 'Fields and sources listed. If they answer the question and no pages remain, deliver the result directly.' : 'Read individual lines only to fill gaps.'),
					...continuation,
				};
			},
		};
	},
	render: output => JSON.stringify(output),
});

export const workspaceTools = (app?: App): ReturnType<ToolModule> => [{
	...obsidianSearchTool,
	isAvailable: () => Boolean(nativeSearch(app)),
}];
