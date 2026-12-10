import { completeNoteEvidence, evidenceNames, noteEvidence, rememberNoteEvidence } from './noteEvidence';
import { isSensitiveFile } from './support/fileBackups';
import type { App } from 'obsidian';
import type { ToolContext, ToolModule } from '../types';
import { fileFingerprint, fileToolInput, readToolFile, requiredText } from './support/fileAccess';
import { authorizedLineRange, isWithinPath, normalizeVaultRelativePath, recheckToolPath, resolveToolPath } from './support/pathUtils';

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

async function visibleMatches(paths: string[], ctx: ToolContext, folder?: string, absoluteFolder?: string) {
	const matches = new Set<string>();
	for (const path of paths) {
		ctx.signal.throwIfAborted();
		if (!/\.md$/iu.test(path) || path !== normalizeVaultRelativePath(path)
			|| (folder && !path.startsWith(folder + '/'))) continue;
		try {
			const target = await resolveToolPath(ctx, path, 'read');
			if (target.vaultPath === path && target.stat?.isFile() && !isSensitiveFile(ctx, target) && !authorizedLineRange(ctx, target)
				&& (!absoluteFolder || isWithinPath(absoluteFolder, target.absolutePath))) matches.add(path);
		} catch {
			ctx.signal.throwIfAborted();
		}
	}
	return [...matches].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// Obsidian's index suggests only names literally requested by the user. Values and line numbers always come from the file.
async function requestedNames(ctx: ToolContext, paths: string[]) {
	const question = ctx.task.request.instruction;
	const properties = new Set<string>(), sections = new Set<string>();
	if (!ctx.app.metadataCache || !/(?:原文|出处|行号|引文|line numbers?|citations?|quotes?)/iu.test(question)) return;
	const named = (name: string) => name.length >= 2 && name.length <= 120 && !/[\r\n\0]/u.test(name) && question.includes(name);
	for (const path of paths) {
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
		if (![...query.matchAll(queryToken)].some(({ groups }) => groups?.structure)) {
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
				const result = await search({ query, format: 'json', ...(folder && { path: folder }) });
				ctx.signal.throwIfAborted();
				const matches = await visibleMatches(nativePaths(result), ctx, folder, target?.absolutePath);
				const { properties, sections } = args.properties === undefined && args.sections === undefined
					? await requestedNames(ctx, matches.slice(offset, offset + 4)) ?? selected : selected;
				const requested = properties.length + sections.length;
				const evidencePageSize = Math.min(4, Math.max(1, Math.floor(24 / Math.max(requested, 1))));
				const paths = matches.slice(offset, offset + (requested ? evidencePageSize : pageSize));
				const notes = [];
				if (requested) for (const path of paths) {
					try {
						const file = await resolveToolPath(ctx, path, 'read');
						const permitted = (current: typeof file) => current.vaultPath === path && current.stat?.nlink === 1
							&& !isSensitiveFile(ctx, current) && !authorizedLineRange(ctx, current);
						if (!permitted(file)) continue;
						await ctx.projectRules?.include(file.absolutePath);
						const content = await readToolFile(ctx, file);
						const current = await recheckToolPath(ctx, file, 'read');
						if (!permitted(current) || !current.stat || current.stat.ctimeMs !== file.stat?.ctimeMs
							|| current.stat.mtimeMs !== file.stat.mtimeMs || current.stat.size !== file.stat.size) {
							notes.push({ path, error: '取证期间文件状态已变化。' });
							continue;
						}
						const note = { path, version: fileFingerprint(content), fields: noteEvidence(content, properties, sections) };
						rememberNoteEvidence(ctx.task, path, current.stat, note);
						notes.push(note);
					} catch { ctx.signal.throwIfAborted(); notes.push({ path, error: '无法读取或验证这份笔记。' }); }
				}
				const complete = notes.length === paths.length && notes.every(note => 'fields' in note && completeNoteEvidence(note.fields));
				const next = offset + paths.length;
				ctx.programmaticSearchPage?.({ paths, complete: next >= matches.length && (!requested || complete),
					...(next < matches.length && { nextOffset: next }) });
				return JSON.stringify({ query, ...(folder && { folder }), total: matches.length, paths, ...(requested && { notes, complete,
						coverage: '本页已检查指定顶层属性、正文中的同名提及和同名小节。matches 的 quote 从 firstLine 起逐行对应。bodyMentions 是正文提及，需结合原句判断。'
							+ (complete ? '列出的字段和出处已齐；若已覆盖所问项目且无续页，直接交付。' : '仅对有缺口的项目按行补读。') }),
					...(next < matches.length && { nextOffset: next }) });
			},
		};
	},
}];
