import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { completeNoteEvidence, evidenceNames, noteEvidence, rememberNoteEvidence } from './noteEvidence';
import { isSensitiveFile } from './support/fileBackups';
import type { App } from 'obsidian';
import type { ToolContext, ToolModule } from '../types';
import { fileFingerprint, fileToolInput, readToolFile, requiredText } from './support/fileAccess';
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
	try { paths = JSON.parse(output); } catch { throw new Error('Obsidian 原生搜索返回了无法识别的结果。'); }
	if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) {
		throw new Error('Obsidian 原生搜索返回了无法识别的结果。');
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

const batchChanged = '批量搜索期间目录、文件或授权已变化，请从第一页重新核验。';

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
	if (paths.length > 1) paths.sort(new Intl.Collator(undefined, { numeric: true }).compare);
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

export const workspaceTools = (app?: App): ReturnType<ToolModule> => [{
	name: obsidianSearchToolName,
	description: '用 Obsidian 原生查询搜索当前库内 Markdown 笔记的实际标签、属性、章节、块或任务状态。'
		+ '将用户自然语言转换为查询。支持组合、OR、分组、排除及原生属性比较。'
		+ '例如 tag:#AI、[/^scribe$/]（存在这个属性）、[/./:/^acsd$/]（任意属性的值匹配 acsd）。'
		+ '文件名、路径和正文可作为组合条件。跨笔记取证时同时传 properties 和/或 sections，一页返回原文和行号。仅枚举文件用 Glob，仅查原始文本和匹配行用 Grep。',
	isReadOnly: true,
	concurrentSafe: true,
	isAvailable: () => Boolean(nativeSearch(app)),
	inputSchema: {
		type: 'object',
		properties: {
			query: { type: 'string', description: '一条完整的 Obsidian 原生查询，包含至少一个标签、属性、章节、块或任务条件。' },
			path: { type: 'string', description: '可选的当前库内文件夹路径。省略则搜索整个当前库。' },
			properties: { type: 'array', items: { type: 'string' }, maxItems: 8, description: '精确的 YAML 顶层属性名。' },
			sections: { type: 'array', items: { type: 'string' }, maxItems: 8, description: '精确的小节标题，返回标题及正文行号。' },
			offset: { type: 'integer', minimum: 0, description: '从第几条匹配后继续读取。第一页省略，后续使用返回的 nextOffset。' },
		},
		required: ['query'],
		additionalProperties: false,
	},
	prepare(input, ctx) {
		const args = fileToolInput(input, ['query', 'path', 'offset', 'properties', 'sections']);
		const query = requiredText(args, 'query').trim();
		if (query.length > 4096 || query.includes('\0') || /[\r\n]/u.test(query)) throw new Error('请提供不超过 4096 字符的单行 Obsidian 查询。');
		let structured = false;
		for (const match of query.matchAll(queryToken)) {
			if (match.groups?.structure) { structured = true; break; }
		}
		if (!structured) {
			throw new Error('请至少指定一个标签、属性、章节、块或任务条件。只按文件名或路径查文件请用 Glob，只查原始文本请用 Grep。');
		}
		const selected = { properties: evidenceNames(args.properties), sections: evidenceNames(args.sections) };
		const rawPath = args.path === undefined ? undefined : requiredText(args, 'path');
		const folder = rawPath === undefined ? undefined : normalizeVaultRelativePath(rawPath);
		if (rawPath !== undefined && !folder) throw new Error('请使用当前笔记库内的文件夹路径。');
		const offset = args.offset === undefined ? 0 : args.offset;
		if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('搜索结果偏移量必须是非负整数。');
		return {
			async run() {
				const search = nativeSearch(ctx.app);
				if (!search) throw new Error('当前 Obsidian 的原生搜索入口不可用。');
				const target = folder ? await resolveToolPath(ctx, folder, 'read') : undefined;
				if (target && (!target.vaultPath || !target.stat?.isDirectory())) throw new Error('请选择当前笔记库内的文件夹。');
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
				// 计算字节预算时已经得到完整的 JSON 对象，交付页面时可以直接沿用。
				const notes: string[] = [];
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
							notes.push(JSON.stringify({ path, error: '取证期间文件状态已变化。' }));
							continue;
						}
						const note = { path, version: fileFingerprint(content), fields: noteEvidence(content, properties, sections) };
						const serialized = JSON.stringify(note);
						used += Buffer.byteLength(serialized);
						if (index > 0 && used > evidencePageBytes) { paths.length = index; break; }
						const complete = completeNoteEvidence(note.fields);
						confirmations?.set(path, { stat: current.stat, serialized, complete });
						allComplete &&= complete;
						notes.push(serialized);
					} catch {
						ctx.signal.throwIfAborted();
						if (prior?.matches) throw new Error(batchChanged);
						allComplete = false;
						notes.push(JSON.stringify({ path, error: '无法读取或验证这份笔记。' }));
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
				if (!requested) return JSON.stringify({ ...header, ...continuation });
				const tail = JSON.stringify({ complete,
					coverage: '本页已检查指定顶层属性、正文中的同名提及和同名小节。matches 的 quote 从 firstLine 起逐行对应。bodyMentions 是正文提及，需结合原句判断。'
						+ (complete ? '列出的字段和出处已齐；若已覆盖所问项目且无续页，直接交付。' : '仅对有缺口的项目按行补读。'),
					...continuation });
				return JSON.stringify(header).slice(0, -1) + ',"notes":[' + notes.join(',') + '],' + tail.slice(1);
			},
		};
	},
}];
