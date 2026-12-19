import { Buffer } from 'node:buffer';
import { isAbsolute, relative, posix } from 'node:path';
import { isSelectedNoteReceipt } from '../orchestration/context/promptContext';
import { SkillAccessChangedError } from '../skills/mentions';
import type { ResolvedToolPath } from './support/pathUtils';
import type { ToolContext } from '../types';
import { fileFingerprint, readToolFile, TEXT_LINE_BREAK } from './support/fileAccess';
import { isSensitiveFile } from './support/fileBackups';
import { authorizedLineRange, normalizeVaultRelativePath, recheckToolPath, resolveToolPath } from './support/pathUtils';

interface Source {
	kind: 'read' | 'attached' | 'search';
	path: string;
	version: string;
	firstLine: number;
	lines: string[];
}

function records(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? (value as unknown[]).filter((item): item is Record<string, unknown> =>
		!!item && typeof item === 'object' && !Array.isArray(item)) : [];
}

function* deliveredSources(messages: ReturnType<NonNullable<ToolContext['noteSourceMessages']>>, vault: string): Generator<Source> {
	for (const m of messages) {
		if ('section' in m) {
			const source = m.section.source;
			if (!isSelectedNoteReceipt(m) || !source || source.kind !== 'file' || typeof m.selectedNoteText !== 'string'
				|| m.selectedNoteText.length > 8192 || fileFingerprint(m.selectedNoteText) !== source.fingerprint) continue;
			const lines = m.selectedNoteText.split(TEXT_LINE_BREAK);
			if (lines.at(-1) === '') lines.pop();
			if (lines.length) yield { kind: 'attached', path: source.path, version: source.fingerprint, firstLine: 1, lines };
			continue;
		}
		if (m.role !== 'tool' || m.isError !== false || m.skipped || m.truncated || m.incomplete) continue;
		const page = m.fileRead;
		if (m.toolName === 'Read' && page && isAbsolute(page.path) && page.end > page.start) {
			const path = relative(vault, page.path).split('\\').join('/');
			const rows = m.content.split('\n').slice(1, 1 + page.end - page.start);
			if (rows.length !== page.end - page.start || !rows.every((line, i) => line.startsWith(String(page.start + i + 1) + '\t'))) continue;
			yield { kind: 'read', path, version: page.fingerprint, firstLine: page.start + 1, lines: rows.map(line => line.slice(line.indexOf('\t') + 1)) };
		}
		if (m.toolName !== 'ObsidianSearch') continue;
		try {
			const parsed: unknown = JSON.parse(m.content);
			if (!parsed || typeof parsed !== 'object' || !('notes' in parsed)) continue;
			for (const note of records(parsed.notes)) {
				if (typeof note.path !== 'string' || typeof note.version !== 'string' || !/^[a-f0-9]{64}$/u.test(note.version)) continue;
				for (const field of records(note.fields)) for (const hit of [...records(field.matches), ...records(field.bodyMentions)]) {
					if (hit.truncated || typeof hit.firstLine !== 'number' || typeof hit.lastLine !== 'number' || !Number.isSafeInteger(hit.firstLine) || hit.firstLine < 1 || typeof hit.quote !== 'string') continue;
					const lines = hit.quote.split('\n');
					if (lines.length === hit.lastLine - hit.firstLine + 1) yield { kind: 'search', path: note.path, version: note.version, firstLine: hit.firstLine, lines };
				}
			}
		} catch { /* A clipped or legacy search result has no replayable receipt. */ }
	}
}

function canReadSource(ctx: ToolContext, file: ResolvedToolPath, path: string) {
	return file.vaultPath === path && file.stat?.isFile() && file.stat.nlink === 1 && !file.requiresApproval
		&& !isSensitiveFile(ctx, file) && !authorizedLineRange(ctx, file);
}

/** Only an explicitly requested historical line with one proven file version can be inlined. */
export async function requestedHistoricalLine(ctx: ToolContext) {
	const question = ctx.task.request.instruction;
	if (!ctx.noteSourceMessages || !ctx.permissions.canSendOutbound()
		|| !/(?:旧版|原始版本|历史出处|当时读到|previous version|original version)/iu.test(question)) return;
	const references = [...question.matchAll(/(?:第\s*(\d+)\s*行|\bline\s+(\d+)\b)/giu)];
	if (!references.length || /(?:第\s*\d+\s*(?:[-–—至到]|行\s*(?:至|到))|\blines?\s+\d+\s*[-–])/iu.test(question)) return;
	const line = Number(references[0]![1] ?? references[0]![2]);
	if (!Number.isSafeInteger(line) || line < 1 || references.some(match => Number(match[1] ?? match[2]) !== line)) return;
	const named = /\.md\b/iu.test(question);
	const names = [...question.matchAll(/(?:^|[\s`"'“「《（([])([^\s`"'“”「」《》()（）[\]，。]+\.md)(?=$|[\s`"'”」》）)\]#|，。])/giu)].map(match => match[1]);
	if (named && new Set(names).size !== 1) return;
	if (!named && !/(?:当时|上轮|先前|前面|早先|最早|之前读|earlier|previously)/iu.test(question)) return;
	let selected: { source: Source; text: string } | undefined;
	let identity: Pick<Source, 'path' | 'version'> | undefined;
	for (const source of deliveredSources(ctx.noteSourceMessages(), ctx.vaultRoot ?? ctx.cwd)) {
		const { path, version, firstLine } = source;
		if (!/\.md$/iu.test(path) || normalizeVaultRelativePath(path) !== path || (named && names[0] !== path && names[0] !== posix.basename(path))) continue;
		if (ctx.task.request.refs.length && !ctx.task.request.refs.some(ref => ref.path === path && !ref.lines)) continue;
		if (identity && (identity.path !== path || identity.version !== version)) return;
		identity = { path, version };
		const text = source.lines[line - firstLine];
		if (text === undefined) continue;
		if (selected && selected.text !== text) return;
		selected ??= { source, text };
	}
	if (!selected || Buffer.byteLength(selected.text) > 1600) return;
	const { text, source: { kind, path, version, firstLine, lines } } = selected;
	try {
		const target = await resolveToolPath(ctx, path, 'read');
		if (!canReadSource(ctx, target, path)) return;
		await ctx.projectRules?.include(target.absolutePath);
		const content = await readToolFile(ctx, target);
		if (!canReadSource(ctx, await recheckToolPath(ctx, target, 'read'), path)) return;
		const currentVersion = fileFingerprint(content);
		const compare = /(?:当前|现在|新版|是否.*变|current|changed)/iu.test(question);
		const currentLine = compare && currentVersion !== version ? content.split(TEXT_LINE_BREAK)[line - 1] : undefined;
		return {
			text: JSON.stringify({ path, line, original: text, originalVersion: version,
				sourceKind: kind, sourceFirstLine: firstLine, sourceLastLine: firstLine + lines.length - 1,
				...(compare && { currentVersion }), changed: version !== currentVersion,
				...(currentLine !== undefined && Buffer.byteLength(currentLine) <= 1600 && { currentLine }) }),
			async beforeSend(this: void) {
				ctx.signal.throwIfAborted();
				const file = await recheckToolPath(ctx, target, 'read');
				if (!ctx.permissions.canSendOutbound() || !canReadSource(ctx, file, path)
					|| fileFingerprint(await readToolFile(ctx, file)) !== currentVersion
					|| !canReadSource(ctx, await recheckToolPath(ctx, file, 'read'), path)) {
					throw new SkillAccessChangedError('Access or the current note changed. Recheck the historical note.');
				}
			},
		};
	} catch { ctx.signal.throwIfAborted(); return; }
}

export async function readNoteSource(ctx: ToolContext, key: string, offset: number | undefined, limit: number | undefined) {
	if (!ctx.noteSourceMessages || !ctx.permissions.canSendOutbound()) throw new Error('No historical note source available for this task.');
	const listing = key === 'note-source:list';
	const entries = [], seen = new Set<string>();
	const start = Math.max(1, offset ?? 1);
	const size = Math.min(40, limit ?? 20);
	let count = 0;
	for (const source of deliveredSources(ctx.noteSourceMessages(), ctx.vaultRoot ?? ctx.cwd)) {
		ctx.signal.throwIfAborted();
		const { path, firstLine, version, lines } = source;
		if (!/\.md$/iu.test(path) || normalizeVaultRelativePath(path) !== path) continue;
		const lastLine = firstLine + lines.length - 1;
		const id = 'note-source:' + fileFingerprint(JSON.stringify([path, version, firstLine, lastLine]));
		if ((!listing && key !== id) || seen.has(id)) continue;
		seen.add(id);
		try {
			const target = await resolveToolPath(ctx, path, 'read');
			if (!canReadSource(ctx, target, path)) continue;
			if (listing) {
				if (++count < start) continue;
				if (entries.length === size) return JSON.stringify({ entries, nextOffset: count });
				entries.push({ id, path, firstLine, lastLine, version });
				continue;
			}
			await ctx.projectRules?.include(target.absolutePath);
			const current = await readToolFile(ctx, target);
			if (!canReadSource(ctx, await recheckToolPath(ctx, target, 'read'), path)) continue;
			const first = Math.max(firstLine, offset ?? firstLine);
			const rows = lines.slice(first - firstLine, first - firstLine + size);
			return JSON.stringify({ path, version, firstLine, lastLine, changed: fileFingerprint(current) !== version,
				original: rows.map((text, i) => ({ line: first + i, text })),
				...(first + rows.length <= lastLine && { nextOffset: first + rows.length }) });
		} catch { ctx.signal.throwIfAborted(); }
	}
	if (listing) return JSON.stringify({ entries });
	throw new Error('This source is outside the original text delivered and readable in this conversation.');
}
