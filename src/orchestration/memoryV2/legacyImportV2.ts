import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';
import { parseMemoryMarkdown } from '../memory/markdown';
import { DEFAULT_MEMORY_ROOT, normalizeMemoryRootList, normalizeWorkspacePath, workspaceScopeId } from '../memory/paths';
import { MEMORY_PRIVATE_DIRECTORY } from '../memory/paths';
import { evidenceKey } from '../memory/sources';
import { inTransaction } from './db';
import { actorOf, assertContextWritable, recordScopeAccess, libraryIdOf, readLibrarySettings, workspaceBindingFor, type MemoryV2Internal } from './internal';
import { insertLegacyImportSource, insertRecordSources, insertVersionRow, newRecordId } from './recordShared';
import { assertStorable } from './materialPolicy';
import { forgetRecord, undoOperation } from './recordWrite';
import { getOperationById, insertOperation, loadRecord, rowString } from './rows';
import { invalidateDependents, scopedContentBlockKeyFor, shortContentHash } from './invalidation';
import { sha256 } from './scope';
import { MemoryV2Error, type MemoryV2Context, type MemoryV2ScopeType } from './types';

/** 第五阶段旧库只读预览、选择确认、批次导入、撤销与回退（附录 A4/A5）。
 *  旧文件保持原样；普通文件不受影响；部分失败无半批生效；撤销不覆盖后续手工编辑。
 *  S5-FIX2：按真实来源证据键识别排除、未知状态隔离、无依据旧项不激活、预览不存可还原正文、
 *  确认前完整复核内容/状态/事务/映射、跨批撤销按实际操作前后版本恢复。 */

type Row = Record<string, unknown>;

export interface LegacyImportItem {
	legacyKey: string;
	format: 'markdown' | 'topic';
	category: 'preference' | 'decision' | 'experience' | 'topic';
	title: string;
	summary: string;
	body: string;
	conditions: string;
	scopeType: MemoryV2ScopeType;
	workspaceId?: string;
	targetWorkspaceKey?: string;
	status: 'pending' | 'active' | 'disabled';
	pinned: boolean;
	contentVersion: string;
	reason?: string;
	/** 同源新版进入差异预览时指向已导入的旧条目。 */
	supersededRecordId?: string;
	identity?: string;
	/** 只读复核用的库内相对路径；确认时重新核验来源版本与遗留状态。 */
	sourcePath?: string;
}

export interface LegacyImportPreview {
	token: string;
	items: LegacyImportItem[];
	skipped: { legacyKey: string; reason: string }[];
	counts: { markdown: number; topics: number; total: number; ownIdentityTopics: number; unprocessed: number };
}

export interface LegacyImportInput {
	memoryRoot?: string;
	memoryRoots?: readonly string[];
	workspaceMapping?: Record<string, string>;
}

export interface LegacyImportConfirmInput {
	token: string;
	selectedKeys: readonly string[];
	workspaceMapping?: Record<string, string>;
	confirmShared?: boolean;
}

export interface LegacyImportResult {
	batchId: string;
	imported: number;
	skipped: number;
	duplicates: number;
}

const TOPIC_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const HEADER_LIMIT = 1_024;
const BODY_LIMIT = 8_192;
// 预览仅绑定定位和校验信息。源文件提供的标题、摘要、条件及正文只在确认时重新读取。
type ImportLocator = Pick<LegacyImportItem, 'legacyKey' | 'format' | 'category' | 'workspaceId' |
	'targetWorkspaceKey' | 'scopeType' | 'status' | 'contentVersion' | 'sourcePath'> & {
	root?: string;
	stateVersion?: string;
};

interface PreviewBinding {
	version: 2;
	workspaceKey: string | null;
	items: ImportLocator[];
}

function contentHashOf(raw: string): string {
	return sha256('scribe-memory-v2-import-source\0' + raw);
}

function sourceChanged(): never {
	throw new MemoryV2Error('denied', '旧来源、状态或事务已变化，请重新预览。', { reason: 'source-changed' });
}

async function checkedPath(vault: string, file: string): Promise<string> {
	const path = await realpath(file);
	const local = relative(await realpath(vault), path);
	if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep) || local !== relative(vault, file)) sourceChanged();
	return path;
}

function legacyKeyOf(format: string, identity: string): string {
	return sha256('scribe-memory-v2-legacy-key\0' + JSON.stringify([format, identity])).slice(0, 24);
}

async function walkMarkdown(root: string): Promise<string[]> {
	const files: string[] = [];
	async function walk(directory: string): Promise<void> {
		const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			const absolute = join(directory, entry.name);
			if (entry.isDirectory()) await walk(absolute);
			else if (entry.isFile() && entry.name.endsWith('.md')) files.push(absolute);
		}
	}
	await walk(root);
	return files.sort();
}

interface LegacyState {
	version: string;
	tombstones: Set<string>;
	exclusions: Set<string>;
	pending: boolean;
	unknown: boolean;
}

/** 旧私有目录中的事务、删除与排除状态只用于只读识别；版本无法识别时隔离，不作为正文或激活凭据。 */
async function readLegacyState(vaultRoot: string, root: string): Promise<LegacyState> {
	const directory = join(vaultRoot, ...MEMORY_PRIVATE_DIRECTORY.split('/'));
	const file = join(directory, root === DEFAULT_MEMORY_ROOT ? 'state.json' : `state-${sha256(root).slice(0, 16)}.json`);
	const empty: LegacyState = { version: 'absent', tombstones: new Set(), exclusions: new Set(), pending: false, unknown: false };
	let raw: string;
	try { raw = await readFile(await checkedPath(vaultRoot, file), 'utf8'); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
		return { ...empty, version: 'unreadable', unknown: true };
	}
	empty.version = sha256(raw);
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (parsed.version !== 1) return { ...empty, unknown: true };
		const tombstones = new Set(Object.keys((parsed.tombstones ?? {})));
		const exclusions = new Set(Object.keys((parsed.exclusions ?? {})));
		return { version: empty.version, tombstones, exclusions, pending: Boolean(parsed.pending), unknown: false };
	} catch {
		return { ...empty, unknown: true };
	}
}

/** 旧排除日志按来源证据键保存：按条目证据的真实身份核验，而不是旧条目编号。 */
function evidenceExcluded(parsed: { evidence?: { id?: string; source?: unknown }[] }, exclusions: Set<string>): boolean {
	for (const item of parsed.evidence ?? []) {
		if (item.id && exclusions.has(item.id)) return true;
		if (item.source) {
			try { if (exclusions.has(evidenceKey(item.source as Parameters<typeof evidenceKey>[0]))) return true; } catch { /* 忽略非法来源 */ }
		}
	}
	return false;
}

function markdownFields(parsed: NonNullable<ReturnType<typeof parseMemoryMarkdown>>): { summary: string; body: string; conditions: string } {
	const summary = parsed.summary || parsed.title;
	const body = [
		parsed.experience.steps.length ? '步骤：' + parsed.experience.steps.join('；') : '',
		parsed.experience.success ? '成功：' + parsed.experience.success : '',
		parsed.result ? '结果：' + parsed.result : '',
		parsed.verification ? '核验：' + parsed.verification : '',
		parsed.failures.length ? '失败边界：' + parsed.failures.join('；') : '',
		parsed.notes,
	].filter(Boolean).join('\n\n') || summary;
	return { summary, body, conditions: parsed.conditions.join('；') };
}

function markdownStatus(parsed: NonNullable<ReturnType<typeof parseMemoryMarkdown>>): LegacyImportItem['status'] {
	return parsed.status === 'disabled' ? 'disabled'
		: parsed.status === 'pending' || parsed.status === 'pending-validation' || parsed.status === 'conflict' ? 'pending' : 'active';
}

/** 只读扫描旧三类 Markdown 与旧主题；旧主题不设首批 100 上限，全部列出或明确跳过。 */
export async function previewLegacyImport(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: LegacyImportInput): Promise<LegacyImportPreview> {
	const actor = actorOf(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const vaultRoot = rt.options.vaultRoot;
	const items: LegacyImportItem[] = [];
	const locators: ImportLocator[] = [];
	const workspaceKey = (await workspaceBindingFor(rt, ctx))?.key ?? null;
	const skipped: { legacyKey: string; reason: string }[] = [];
	const configuredRoots = normalizeMemoryRootList({ memoryRoot: input.memoryRoot, memoryRoots: input.memoryRoots });
	const roots = configuredRoots.includes(DEFAULT_MEMORY_ROOT) ? configuredRoots : [DEFAULT_MEMORY_ROOT, ...configuredRoots];
	const mapping = input.workspaceMapping ?? {};
	let markdownCount = 0;
	let topicCount = 0;
	let ownIdentityTopics = 0;
	let unprocessed = 0;
	const db = await rt.db.readDb();
	const importedBy = new Map<string, { recordId: string; contentVersion: string }>();
	if (db) {
		const rows = db.prepare("SELECT legacy_key, record_id, content_version FROM import_items WHERE status = 'imported' ORDER BY created_at, rowid").all() as Row[];
		for (const row of rows) importedBy.set(rowString(row, 'legacy_key'), { recordId: rowString(row, 'record_id'), contentVersion: rowString(row, 'content_version') });
	}
	for (const root of roots) {
		const state = await readLegacyState(vaultRoot, root);
		const physicalRoot = await checkedPath(vaultRoot, join(vaultRoot, root)).catch(() => undefined);
		if (!physicalRoot) continue;
		const files = await walkMarkdown(physicalRoot);
		for (const file of files) {
			// 父目录和子目录同时被配置时，使用最具体的完整根目录查旧事务。
			const localFile = join(root, relative(physicalRoot, file));
			if (roots.some(other => other.startsWith(root + sep) && localFile.startsWith(other + sep))) continue;
			let raw: string;
			try { raw = await readFile(file, 'utf8'); } catch { skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'unreadable' }); unprocessed++; continue; }
			let parsed;
			try { parsed = parseMemoryMarkdown(raw); } catch { skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'invalid-markdown' }); unprocessed++; continue; }
			if (!parsed) { skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'not-memory-file' }); continue; }
			markdownCount++;
			const identity = parsed.id;
			const legacyKey = legacyKeyOf('markdown', identity);
			if (parsed.status === 'deleted' || parsed.status === 'invalid' || state.tombstones.has(identity)) {
				skipped.push({ legacyKey, reason: 'deleted-or-invalid' }); unprocessed++; continue;
			}
			if (evidenceExcluded(parsed, state.exclusions) || state.exclusions.has(identity)) { skipped.push({ legacyKey, reason: 'source-excluded' }); unprocessed++; continue; }
			if (parsed.status === 'superseded') { skipped.push({ legacyKey, reason: 'superseded' }); unprocessed++; continue; }
			const scopeType: MemoryV2ScopeType = parsed.category === 'preference' ? 'personal' : 'workspace';
			const workspaceId = parsed.scope.kind === 'workspace' ? parsed.scope.workspaceId : undefined;
			const targetWorkspaceKey = workspaceId ? mapping[workspaceId] : undefined;
			let status = markdownStatus(parsed);
			let reason: string | undefined;
			// 状态文件版本无法识别：关联旧项隔离为待确认，不按空状态激活。
			if (status !== 'disabled' && state.unknown) { status = 'pending'; reason = 'legacy-state-unknown'; }
			else if (status !== 'disabled' && state.pending) { status = 'pending'; reason = 'legacy-pending-transaction'; }
			// 旧文件只提供线索，证据编号及“测试通过”字样都不能证明已在新库核验原始事实。
			if (status === 'active' && (parsed.category === 'experience' || parsed.category === 'decision')) {
				status = 'pending';
				reason = parsed.category === 'experience' ? 'experience-unverified' : 'source-unverified';
			}
			if (scopeType === 'personal' && status === 'active') { status = 'pending'; reason = reason ?? 'preference-needs-shared-confirm'; }
			if (scopeType === 'workspace' && !targetWorkspaceKey && status === 'active') { status = 'pending'; reason = reason ?? 'workspace-unmapped'; }
			const { summary, body, conditions } = markdownFields(parsed);
			// 内容指纹按原始内容与状态计算，确认时重读可比对；导入调整状态不影响内容身份。
			const contentVersion = contentHashOf(raw);
			const previous = importedBy.get(legacyKey);
			const item: LegacyImportItem = {
				legacyKey, format: 'markdown', category: parsed.category, title: parsed.title, summary, body, conditions,
				scopeType, ...(workspaceId ? { workspaceId } : {}), ...(targetWorkspaceKey ? { targetWorkspaceKey } : {}),
				status, pinned: parsed.pinned === true, contentVersion, ...(reason ? { reason } : {}),
				...(previous && previous.recordId ? { supersededRecordId: previous.recordId } : {}),
				sourcePath: localFile,
			};
			// 仅当内容真正变化时才标为新版差异；没有变化再次预览不产生差异。
			if (previous && previous.recordId && previous.contentVersion && previous.contentVersion !== contentVersion) {
				item.reason = 'new-version-diff';
			}
			items.push(item);
			locators.push({
				legacyKey, format: 'markdown', category: item.category, workspaceId, targetWorkspaceKey, scopeType,
				status, contentVersion, sourcePath: item.sourcePath, root, stateVersion: state.version,
			});
		}
	}
	// 旧主题：私有目录下按本地身份分目录；其他身份明确标注且不可导入，不返回正文。
	const topicBase = join(vaultRoot, '.scribe-ai', 'memory');
	const scopeDirs = await checkedPath(vaultRoot, topicBase).then(dir => readdir(dir, { withFileTypes: true })).catch(() => []);
	for (const scopeDir of scopeDirs) {
		if (!scopeDir.isDirectory()) continue;
		const ownIdentity = scopeDir.name === rt.ownerContext;
		const files = (await readdir(join(topicBase, scopeDir.name), { withFileTypes: true }).catch(() => []))
			.filter(file => file.isFile() && file.name.endsWith('.txt')).map(file => file.name).sort();
		// 只统计外部身份目录中的文件数量，不读取文件内容或返回其名称、身份和路径。
		if (!ownIdentity) {
			topicCount += files.length;
			unprocessed += files.length;
			if (files.length && !skipped.some(s => s.reason === 'identity-mismatch')) skipped.push({ legacyKey: '', reason: 'identity-mismatch' });
			continue;
		}
		for (const name of files) {
			const file = join(topicBase, scopeDir.name, name);
			const topic = name.slice(0, -4);
			let raw: string;
			try { raw = await readFile(file, 'utf8'); } catch { skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'unreadable' }); unprocessed++; continue; }
			const newline = raw.indexOf('\n');
			if (newline < 1 || newline >= HEADER_LIMIT || Buffer.byteLength(raw) - newline - 1 > BODY_LIMIT || !TOPIC_PATTERN.test(topic)) {
				skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'invalid-topic' }); unprocessed++; continue;
			}
			let header: { topic?: unknown; summary?: unknown; workspace?: unknown; updatedAt?: unknown };
			try { header = JSON.parse(raw.slice(0, newline)) as typeof header; } catch { skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'invalid-topic' }); unprocessed++; continue; }
			if (header.topic !== topic) { skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'invalid-topic' }); unprocessed++; continue; }
			const summary = typeof header.summary === 'string' ? header.summary.trim() : '';
			const updatedAt = typeof header.updatedAt === 'string' ? header.updatedAt : '';
			const content = raw.slice(newline + 1).trim();
			if (!summary || !content || !updatedAt || !Number.isFinite(Date.parse(updatedAt))) {
				skipped.push({ legacyKey: legacyKeyOf('file', relative(vaultRoot, file)), reason: 'invalid-topic' }); unprocessed++; continue;
			}
			topicCount++;
			ownIdentityTopics++;
			const legacyKey = legacyKeyOf('topic', scopeDir.name + ':' + topic);
			const workspacePath = typeof header.workspace === 'string' && header.workspace.trim() ? header.workspace.trim() : undefined;
			const workspaceId = workspacePath ? workspaceScopeId(normalizeWorkspacePath(workspacePath)) : undefined;
			const targetWorkspaceKey = workspaceId ? mapping[workspaceId] : undefined;
			const scopeType: MemoryV2ScopeType = workspacePath ? 'workspace' : 'personal';
			const reason = scopeType === 'workspace' && !targetWorkspaceKey ? 'workspace-unmapped' : 'topic-needs-confirm';
			const locator: ImportLocator = {
				legacyKey, format: 'topic', category: 'topic', workspaceId, targetWorkspaceKey, scopeType,
				status: 'pending', contentVersion: contentHashOf(raw), sourcePath: relative(vaultRoot, file),
			};
			locators.push(locator);
			items.push({
				...locator, title: topic, summary, body: content, conditions: '', pinned: false, reason,
			});
		}
	}
	const token = 'li_' + createHash('sha256').update(JSON.stringify([libraryId, actor, Date.now(), Math.random()])).digest('hex').slice(0, 24);
	const preview: LegacyImportPreview = {
		token, items, skipped,
		counts: { markdown: markdownCount, topics: topicCount, total: items.length, ownIdentityTopics, unprocessed },
	};
	// 预览持久化仅保留必要定位、身份、摘要指纹与确认约束，不存入可还原的未授权正文副本。
	const persisted: PreviewBinding = { version: 2, workspaceKey, items: locators };
	const writeDb = await rt.db.writeDb();
	inTransaction(writeDb, () => {
		actorOf(rt, ctx);
		writeDb.prepare('INSERT INTO import_previews(token, owner_context, library_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
			.run(token, actor, libraryId, JSON.stringify(persisted), rt.now());
	});
	return preview;
}

/** 确认前重新读取真实来源内容并核验完整版本；预览后内容、状态、事务或映射变化时拒绝。 */
async function rereadItem(vaultRoot: string, item: ImportLocator) {
	if (!item.sourcePath) return sourceChanged();
	let raw: string;
	try {
		raw = await readFile(await checkedPath(vaultRoot, join(vaultRoot, item.sourcePath)), 'utf8');
	} catch { return sourceChanged(); }
	if (contentHashOf(raw) !== item.contentVersion) return sourceChanged();
	if (item.format === 'markdown') {
		if (!item.root || !item.sourcePath.startsWith(item.root + sep)) return sourceChanged();
		const parsed = parseMemoryMarkdown(raw);
		if (!parsed || parsed.category !== item.category || legacyKeyOf('markdown', parsed.id) !== item.legacyKey
			|| ['deleted', 'invalid', 'superseded'].includes(parsed.status)) return sourceChanged();
		return { title: parsed.title, ...markdownFields(parsed) };
	}
	const newline = raw.indexOf('\n');
	const header = JSON.parse(raw.slice(0, newline)) as { topic: string; summary: string };
	return { title: header.topic, summary: header.summary.trim(), body: raw.slice(newline + 1).trim(), conditions: '' };
}

/** 批次导入：单事务原子提交，重复跨批去重，无半批生效；旧文件不改写。 */
export async function confirmLegacyImport(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, input: LegacyImportConfirmInput): Promise<LegacyImportResult> {
	const actor = actorOf(rt, ctx);
	const libraryId = await libraryIdOf(rt);
	const db = await rt.db.writeDb();
	const previewRow = db.prepare('SELECT * FROM import_previews WHERE token = ?').get(input.token);
	if (!previewRow || rowString(previewRow, 'owner_context') !== actor || rowString(previewRow, 'library_id') !== libraryId
		|| (previewRow.consumed_at !== null && previewRow.consumed_at !== undefined)) {
		throw new MemoryV2Error('denied', '导入预览无效、已使用或已过期。', { reason: 'import-token' });
	}
	let preview: PreviewBinding;
	try { preview = JSON.parse(rowString(previewRow, 'payload_json')) as PreviewBinding; }
	catch { throw new MemoryV2Error('denied', '导入预览已损坏。'); }
	const masterEnabled = readLibrarySettings(db).masterEnabled;
	if (!masterEnabled) throw new MemoryV2Error('denied', '长期记忆总开关未开启。', { reason: 'master-off' });
	const selected = new Set(input.selectedKeys);
	const mapping = input.workspaceMapping ?? {};
	const currentBinding = await workspaceBindingFor(rt, ctx);
	const batchId = 'lib_' + createHash('sha256').update(JSON.stringify([input.token, [...selected].sort(), Date.now()])).digest('hex').slice(0, 24);
	const now = rt.now();
	const vaultRoot = rt.options.vaultRoot;
	if (preview.version !== 2 || !Array.isArray(preview.items) || preview.workspaceKey !== (currentBinding?.key ?? null)) return sourceChanged();
	if ([...selected].some(key => !preview.items.some(item => item.legacyKey === key))) return sourceChanged();
	const freshContent = new Map<ImportLocator, Awaited<ReturnType<typeof rereadItem>>>();
	const rootVersions = new Map<string, string>();
	const chosen = preview.items.filter(item => selected.has(item.legacyKey));
	const selectedVersions = new Map<string, string>();
	for (const item of chosen) {
		const prior = selectedVersions.get(item.legacyKey);
		if (prior !== undefined && prior !== item.contentVersion) {
			throw new MemoryV2Error('conflict', '多个旧目录中的同一条目内容不一致，请核对后重新预览。');
		}
		selectedVersions.set(item.legacyKey, item.contentVersion);
		if (item.scopeType === 'workspace' && item.workspaceId) {
			const target = item.targetWorkspaceKey;
			const selectedKey = mapping[item.workspaceId];
			if (selectedKey !== undefined && selectedKey !== target) {
				throw new MemoryV2Error('denied', '确认时不得改换预览的工作区。', { reason: 'workspace-mapping-changed' });
			}
			if (target && target !== currentBinding?.key) {
				throw new MemoryV2Error('denied', '请切换到对应工作区重新核验目标。', { reason: 'workspace-unverified' });
			}
		}
		if (item.format === 'markdown') {
			if (!item.root || !item.stateVersion) return sourceChanged();
			rootVersions.set(item.root, item.stateVersion);
		}
		const fresh = await rereadItem(vaultRoot, item);
		assertStorable(fresh);
		freshContent.set(item, fresh);
	}
	for (const [root, version] of rootVersions) {
		if ((await readLegacyState(vaultRoot, root)).version !== version) return sourceChanged();
	}
	if ((await workspaceBindingFor(rt, ctx))?.key !== currentBinding?.key) return sourceChanged();
	const result = inTransaction(db, (): LegacyImportResult => {
		actorOf(rt, ctx);
		const owner = db.prepare("SELECT value FROM meta WHERE key = 'owner_context'").get();
		if (rowString(owner, 'value') !== actor) throw new MemoryV2Error('denied', '本地身份已变化。');
		if (!readLibrarySettings(db).masterEnabled) throw new MemoryV2Error('denied', '长期记忆已关闭。');
		const claim = db.prepare("UPDATE import_previews SET consumed_at = ?, payload_json = '{}' WHERE token = ? AND owner_context = ? AND library_id = ? AND consumed_at IS NULL")
			.run(now, input.token, actor, libraryId);
		if (Number(claim.changes) !== 1) throw new MemoryV2Error('denied', '该预览已使用，请重新预览。');
		let imported = 0; let skipped = 0; let duplicates = 0;
		db.prepare('INSERT INTO import_batches(id, actor, library_id, status, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
			.run(batchId, actor, libraryId, 'active', JSON.stringify({ selectedKeys: [...selected] }), now, now);
		for (const item of chosen) {
			const targetWorkspaceKey = item.targetWorkspaceKey;
			if (item.status === 'disabled') { skipped++; continue; }
			if (item.scopeType === 'workspace' && !targetWorkspaceKey) { skipped++; continue; }
			if (item.scopeType === 'personal' && input.confirmShared !== true) { skipped++; continue; }
			const scopeKey = item.scopeType === 'personal' ? 'personal' : targetWorkspaceKey!;
			const fresh = freshContent.get(item)!;
			const dedupeKey = sha256('scribe-memory-v2-import-dedupe\0' + JSON.stringify([libraryId, item.format, item.legacyKey, item.contentVersion, item.scopeType, scopeKey]));
			const existing = db.prepare('SELECT id FROM import_items WHERE dedupe_key = ?').get(dedupeKey);
			if (existing) { duplicates++; continue; }
			const prior = db.prepare("SELECT record_id, status FROM import_items WHERE legacy_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(item.legacyKey);
			const priorRecordId = rowString(prior, 'record_id');
			const priorUndone = rowString(prior, 'status') === 'undone';
			const priorRecord = priorRecordId ? loadRecord(db, priorRecordId, { includeForgotten: true }) : undefined;
			// 禁止更换已确认映射：同源旧记录属于另一范围时拒绝跨范围更新。
			if (priorRecord && priorRecord.scope.key !== scopeKey) {
				throw new MemoryV2Error('denied', '导入映射与已确认范围不一致，不能跨工作区更新旧记录。', { reason: 'workspace-mapping-changed' });
			}
			const contentBlock = db.prepare('SELECT key FROM source_blocks WHERE key = ?')
				.get(scopedContentBlockKeyFor({ type: item.scopeType, key: scopeKey }, shortContentHash(fresh.summary)));
			// 撤销后同源重导、人工更正后再导入、被遗忘内容：进入明确审核，不重新生效或并列有效。
			const needsReview = item.status === 'pending' || priorUndone || Boolean(priorRecord?.manualLocked) || Boolean(contentBlock);
			const targetStatus: LegacyImportItem['status'] = needsReview ? 'pending' : item.status;
			// 同源新版在旧条目上追加版本，不与旧版并列有效；待确认第二版不直接生效。
			if (priorRecord && (priorRecord.status === 'active' || priorRecord.status === 'pending') && !priorRecord.manualLocked && priorRecord.scope.key === scopeKey) {
				const nextVersion = priorRecord.version + 1;
				const sourceId = insertLegacyImportSource(db, priorRecordId, nextVersion, fresh.summary, actor, now, { legacyKey: item.legacyKey, format: item.format });
				insertVersionRow(db, priorRecordId, nextVersion, {
					title: fresh.title, summary: fresh.summary, body: fresh.body, conditions: fresh.conditions,
					validity: {}, evidenceKind: 'unverified', status: targetStatus, manualLocked: false,
					...(item.category === 'topic' ? { topic: fresh.title } : {}),
				}, now);
				insertRecordSources(db, priorRecordId, nextVersion, [sourceId]);
				db.prepare('UPDATE records SET current_version = ?, updated_at = ?, status = ?, verification = ? WHERE id = ?')
					.run(nextVersion, now, targetStatus, targetStatus === 'pending' ? 'pending' : 'ok', priorRecordId);
				invalidateDependents(db, priorRecordId, 'import-updated', now);
				const operationId = 'op_' + sha256('import-update\0' + dedupeKey).slice(0, 24);
				insertOperation(db, {
					id: operationId, dedupeKey: sha256('import-op-key\0' + dedupeKey), action: 'import-create', actor,
					targets: [{ recordId: priorRecordId, beforeVersion: priorRecord.version, afterVersion: nextVersion }],
					result: { recordId: priorRecordId, states: { [priorRecordId]: { verification: priorRecord.verification } } }, appliedAt: now, undoable: true,
				});
				db.prepare('INSERT INTO import_items(id, batch_id, legacy_key, dedupe_key, record_id, operation_id, status, content_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
					.run('lii_' + sha256(dedupeKey).slice(0, 20), batchId, item.legacyKey, dedupeKey, priorRecordId, operationId, 'imported', item.contentVersion, now);
				imported++;
				continue;
			}
			const recordId = newRecordId();
			const status = targetStatus === 'pending' ? 'pending' : 'active';
			const verification = status === 'pending' ? 'pending' : 'ok';
			db.prepare(`INSERT INTO records(id, library_id, kind, scope_type, scope_key, subject, topic, status, current_version,
				manual_locked, created_at, updated_at, verification) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`)
				.run(recordId, libraryId, item.category === 'experience' ? 'experience' : 'cognition',
					item.scopeType, scopeKey, fresh.title, item.category === 'topic' ? fresh.title : null, status, now, now, verification);
			const sourceId = insertLegacyImportSource(db, recordId, 1, fresh.summary, actor, now, { legacyKey: item.legacyKey, format: item.format });
			insertVersionRow(db, recordId, 1, {
				title: fresh.title, summary: fresh.summary, body: fresh.body, conditions: fresh.conditions,
				validity: {}, evidenceKind: 'unverified', status, manualLocked: false,
				...(item.category === 'topic' ? { topic: fresh.title } : {}),
			}, now);
			insertRecordSources(db, recordId, 1, [sourceId]);
			const operationId = 'op_' + sha256('import-op\0' + dedupeKey).slice(0, 24);
			insertOperation(db, {
				id: operationId, dedupeKey: sha256('import-op-key\0' + dedupeKey), action: 'import-create', actor,
				targets: [{ recordId, beforeVersion: null, afterVersion: 1 }], result: { recordId }, appliedAt: now, undoable: true,
			});
			db.prepare('INSERT INTO import_items(id, batch_id, legacy_key, dedupe_key, record_id, operation_id, status, content_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
				.run('lii_' + sha256(dedupeKey).slice(0, 20), batchId, item.legacyKey, dedupeKey, recordId, operationId, 'imported', item.contentVersion, now);
			imported++;
		}
		db.prepare('UPDATE import_batches SET result_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ imported, skipped, duplicates }), now, batchId);
		return { batchId, imported, skipped, duplicates };
	});
	return result;
}

/** 撤销批次：按实际操作前后版本恢复；新建项遗忘，更新项还原到导入前版本；后续手工编辑保护。 */
export async function undoLegacyImport(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, batchId: string): Promise<{ undone: number; protected: number }> {
	const actor = actorOf(rt, ctx);
	const key = await assertContextWritable(rt,ctx);
	const libraryId = await libraryIdOf(rt);
	const db = await rt.db.writeDb();
	const batch = db.prepare('SELECT * FROM import_batches WHERE id = ? AND actor = ? AND library_id = ?').get(batchId, actor, libraryId);
	if (!batch) throw new MemoryV2Error('not-found', '导入批次不存在。');
	if (rowString(batch, 'status') === 'undone') return { undone: 0, protected: 0 };
	const items = db.prepare("SELECT * FROM import_items WHERE batch_id = ? AND status = 'imported' ORDER BY rowid DESC").all(batchId) as Row[];
	// 一次撤销可能关联多条记录。进入逐条恢复之前先核对整个批次的可写范围。
	for (const item of items) {
		const record = loadRecord(db,rowString(item,'record_id'),{includeForgotten:true});
		if (record && !recordScopeAccess(db,ctx,record,key,'write').allowed) {
			throw new MemoryV2Error('denied','当前范围无法撤销此导入批次。',{reason:'scope-mismatch'});
		}
	}
	let undone = 0;
	let protectedCount = 0;
	for (const item of items) {
		const recordId = rowString(item, 'record_id');
		const record = loadRecord(db, recordId, { includeForgotten: true });
		const operationId = rowString(item, 'operation_id');
		const op = getOperationById(db, operationId);
		const target = op?.targets.find(t => t.recordId === recordId);
		if (!record || !target || op?.actor !== actor || !op.undoable || op.undoneBy || record.manualLocked
			|| target.afterVersion !== record.version || record.status === 'forgotten' || record.status === 'purged') {
			protectedCount++;
			continue;
		}
		// 批次明细与对应反向变更一起提交。异常中断后，只处理仍未完成的明细。
		const markUndone = () => {
			const changed = db.prepare("UPDATE import_items SET status = 'undone' WHERE id = ? AND status = 'imported'").run(rowString(item, 'id'));
			if (Number(changed.changes) !== 1) throw new MemoryV2Error('conflict', '导入记录已变化。');
		};
		try {
			if (target.beforeVersion === null) {
				await forgetRecord(rt, ctx, { id: recordId, expectedVersion: record.version }, markUndone);
			} else {
				const before = target.beforeVersion;
				await undoOperation(rt, ctx, { operationId, versions: { [recordId]: record.version } }, (tx, result) => {
					// 标准撤销会标记为人工编辑。旧库批次恢复的是之前的保护状态，不能将其误判为人工更正。
					const next = result.versions[recordId];
					if (next !== record.version + 1) throw new MemoryV2Error('conflict', '导入撤销未产生预期的新版本。');
					tx.prepare('UPDATE record_versions SET manual_locked = (SELECT manual_locked FROM record_versions WHERE record_id = ? AND version = ?) WHERE record_id = ? AND version = ?')
						.run(recordId, before, recordId, next);
					markUndone();
				});
			}
			undone++;
		} catch (error) {
			if (!(error instanceof MemoryV2Error) || !['conflict', 'undo-invalid', 'source-invalid'].includes(error.code)) throw error;
			protectedCount++;
		}
	}
	actorOf(rt,ctx);
	db.prepare("UPDATE import_batches SET status = 'undone', updated_at = ? WHERE id = ?").run(rt.now(), batchId);
	return { undone, protected: protectedCount };
}

/** 回退验证：旧文件摘要不变，V2 新增数据保留；只读旧库预览不写入。 */
export async function legacyPrivateStateSummary(vaultRoot: string): Promise<{ hasLegacyPrivate: boolean; hasTopics: boolean }> {
	const { stat } = await import('node:fs/promises');
	const privateDir = join(vaultRoot, MEMORY_PRIVATE_DIRECTORY);
	const topicDir = join(vaultRoot, '.scribe-ai', 'memory');
	const hasLegacyPrivate = Boolean(await stat(privateDir).catch(() => undefined));
	const hasTopics = Boolean(await stat(topicDir).catch(() => undefined));
	return { hasLegacyPrivate, hasTopics };
}

export { DEFAULT_MEMORY_ROOT };