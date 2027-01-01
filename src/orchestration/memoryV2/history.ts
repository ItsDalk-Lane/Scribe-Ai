import type { ConversationSnapshot, ConversationSummary } from '../../types';
import { createIndex, type Candidate } from '../semantic/engine';
import { chatParts, digest, type Part } from '../semantic/sources';
import { normalizeWorkspacePath } from '../settings/memoryPaths';
import { entryForRequest } from './capture';
import { grantBindingDenied, historyPolicy } from './grantsOps';
import { getGrantRow } from './grantRows';
import { readLibrarySettings, type MemoryV2Internal } from './internal';
import { canTransferText } from './materialPolicy';
import { lexicalTerms } from './quickSelect';
import { sha256 } from './scope';
import type { SearchContextInfo } from './searchOps';
import { describeSource, legacySourceRef, runExplicitlyDeniesMemory, sourceGrantBinding } from './sources';
import type { MemoryV2SearchInput, MemoryV2SearchResult, MemoryV2ToolCard } from './toolTypes';
import type { MemoryV2Context, MemoryV2RecipientBinding } from './types';

/** 仅本次任务持有定位。回执只落盘不可逆的引用和指纹，不保存原话、路径或查询。 */
export interface HistoryRef {
	conversationId: string;
	key: string;
	alias: string;
	fingerprint: string;
}
export interface HistoryHit { card: MemoryV2ToolCard; ref: HistoryRef }
export const historyResults = new WeakMap<MemoryV2SearchResult, HistoryRef[]>();

interface Index {
	key: string;
	apply: ReturnType<typeof createIndex>;
	versions: Map<string, number>;
}

// 按需建立一个工作区的内存倒排索引。只保留词项和位置，不写入原文副本或向量。
const indexes = new WeakMap<MemoryV2Internal, Index>();
export function clearHistoryIndex(rt: MemoryV2Internal) { indexes.delete(rt); }

const correctionStart = /^(?:(?:等等|不对|更正一下|刚才的?|那就|上面那条|还是|日期|时间)[\s，,。:：]*)?(?:更正|撤销|取消|不再|改为|改成|换成|改用|改回|最终用|instead\b|actually\b|correction\b|change (?:it|that) to\b)/iu;

export function invalidateHistoryDocument(rt: MemoryV2Internal, id: string) {
	const index = indexes.get(rt);
	if (index?.versions.delete(id)) index.apply({ type: 'remove', doc: id });
}

function access(rt: MemoryV2Internal, info: SearchContextInfo, ctx: MemoryV2Context, deep?: MemoryV2RecipientBinding) {
	if (!info.grantId || !info.binding || !ctx.conversationId || info.entry !== 'agent' || !info.scopes.includes('workspace')
		|| !info.originalText || (deep && !info.evaluation.deepOriginal)) return;
	const grant = getGrantRow(info.db, info.grantId);
	const upper = grant?.purposes.read.history;
	if (!upper || !grant.originalText || grant.workspaceKey !== info.workspaceKey || grant.purposes.read.decision !== 'allowed'
		|| (deep && (!grant.deepOriginal || grant.purposes.deep.decision !== 'allowed'))
		|| upper.policy !== historyPolicy(rt, info.db)) return;
	const settings = readLibrarySettings(info.db);
	const binding = info.binding;
	const workspace = binding.kind === 'directory' ? digest(binding.canonicalPath) : '';
	// 当前工作区已经通过真实路径和设备校验，会话头仍可能保存系统返回的别名路径。
	const paths = new Set([normalizeWorkspacePath(binding.canonicalPath)]);
	if (ctx.workspace?.path) paths.add(normalizeWorkspacePath(ctx.workspace.path));
	if (binding.kind === 'vault-root') paths.add(normalizeWorkspacePath(rt.options.vaultRoot));
	const eligible = (row: ConversationSummary) => {
		if (row.id === ctx.conversationId || row.kind === 'dialog' || (row.archived && !settings.historyArchived)
			|| !Number.isFinite(row.updatedAt) || row.updatedAt > upper.cutoff) return false;
		try {
			return row.workspacePath ? paths.has(normalizeWorkspacePath(row.workspacePath)) : binding.kind === 'vault-root';
		} catch { return false; }
	};
	return { ...upper, workspace, eligible, paths };
}

type Access = NonNullable<ReturnType<typeof access>>;
type Document = { snapshot: ConversationSnapshot; parts: Part[] };

async function loadDocument(rt: MemoryV2Internal, info: SearchContextInfo, rights: Access, id: string): Promise<Document | undefined> {
	const snapshot = await rt.conversations!.load(id);
	if (snapshot.id !== id) return;
	const runs = snapshot.runs.filter(run => {
		const request = run.request;
		if (!request || entryForRequest({ ...request }) !== 'agent' || runExplicitlyDeniesMemory(run)) return false;
		const folder = request.workspace;
		if (!folder || (folder.mode === 'directory') !== (info.binding!.kind === 'directory')) return false;
		if (folder.mode === 'directory' && folder.device !== rt.deviceBinding) return false;
		if (folder.path && !rights.paths.has(normalizeWorkspacePath(folder.path))) return false;
		const source = sourceGrantBinding(run, id);
		return !source || !grantBindingDenied(info.db, [{ ...source, workspaceKey: info.workspaceKey }],
			'read', rt.ownerContext, info.libraryId);
	});
	const candidates = chatParts({ ...snapshot, runs }, rt.deviceBinding, 240);
	const visible = rt.options.filterHistoryParts ? await rt.options.filterHistoryParts(snapshot, candidates) : candidates;
	const tasks = new Map(runs.map(run => [run.state.taskId, run]));
	const permitted = new Map<string, boolean>();
	const parts = visible.filter(part => {
		if (part.manualOnly || !part.role || !part.time || part.time > rights.cutoff || !part.task || part.message === undefined) return false;
		const run = tasks.get(part.task);
		if (!run) return false;
		const key = JSON.stringify([part.task, part.message]);
		if (!permitted.has(key)) {
			const ordinal = part.message - (run.state.messages[0]?.role === 'user' ? 0 : 1);
			const message = run.state.messages[ordinal];
			// 首条消息只用用户指令，不能把任务包装、工具输出或模型上下文用作聊天原话。
			const whole = part.message === 0 ? run.request.instruction : message?.content;
			permitted.set(key, !!whole && (ordinal < 0 || (!!message && message.role === part.role && !message.toolCalls?.length
				&& !message.memoryV2Receipt && !(part.message > 0 && message.promptSections?.length)
				&& !message.taskPrompt?.assignment && !message.taskPrompt?.notice)) && canTransferText(whole));
		}
		part.workspace = rights.workspace;
		return permitted.get(key) && canTransferText(part.text);
	});
	return { snapshot, parts };
}

async function materialize(rt: MemoryV2Internal, info: SearchContextInfo, ctx: MemoryV2Context, doc: Document, part: Part,
	deep?: MemoryV2RecipientBinding): Promise<HistoryHit | undefined> {
	const { snapshot } = doc;
	const run = snapshot.runs.find(r => r.state.taskId === part.task);
	if (!run || !part.role || !part.time || part.message === undefined || !rt.authorizeSource) return;
	// 旧会话首条指令可能只保存在请求中，不能把后面第一条助手回复当成这条指令。
	const ordinal = part.message - (run.state.messages[0]?.role === 'user' ? 0 : 1);
	const base = { conversationId: snapshot.id, taskId: part.task };
	const task = describeSource(snapshot, { ...base, kind: 'task' });
	const source = ordinal < 0 ? task : describeSource(snapshot, { ...base, kind: 'message', ordinal });
	const conversation = describeSource(snapshot, { kind: 'conversation', conversationId: snapshot.id });
	const block = info.db.prepare('SELECT 1 FROM source_blocks WHERE key IN (?,?,?)');
	if (block.get(source.blockKey, task.blockKey, conversation.blockKey)) return;
	const ref = { ...legacySourceRef(source), kind: 'message' as const, ordinal: part.message };
	if (!(await rt.authorizeSource(ref, snapshot, { recipient: ctx.recipient, purpose: 'source-excerpt' })).allowed) return;
	if (deep && !(await rt.authorizeSource(ref, snapshot, { recipient: deep, purpose: 'deep-evidence' })).allowed) return;
	const fingerprint = sha256(JSON.stringify([snapshot.id, source.fingerprint, part.key, part.version, part.hash, part.time, part.role]));
	const alias = 'H_' + fingerprint.slice(0, 32);
	const iso = new Date(part.time).toISOString();
	const card: MemoryV2ToolCard = {
		id: alias, origin: part.role === 'user' ? '用户原话' : '助手原话', v: 1, scope: 'workspace', text: part.text,
		when: '聊天原话 · ' + (part.role === 'user' ? '用户' : '助手') + ' · ' + iso, at: iso.slice(0, 10),
		refs: ['Q_' + fingerprint.slice(32)],
	};
	return { card, ref: { conversationId: snapshot.id, key: part.key, alias, fingerprint } };
}

/** 发送、深度推理结束和回放均按原位置取回同一版本，绝不重跑查询替换旧证据。 */
export async function readHistoryRefs(rt: MemoryV2Internal, info: SearchContextInfo, ctx: MemoryV2Context,
	refs: readonly HistoryRef[], deep?: MemoryV2RecipientBinding): Promise<MemoryV2ToolCard[] | undefined> {
	const rights = access(rt, info, ctx, deep);
	if (!rights || !refs.length || !rt.conversations?.getSummary) return;
	const docs = new Map<string, Document>();
	const cards: MemoryV2ToolCard[] = [];
	for (const ref of refs) {
		let doc = docs.get(ref.conversationId);
		if (!doc) {
			const row = await rt.conversations.getSummary(ref.conversationId);
			if (!row || !rights.eligible(row)) return;
			doc = await loadDocument(rt, info, rights, row.id);
			if (!doc) return;
			docs.set(row.id, doc);
		}
		const part = doc.parts.find(p => p.key === ref.key);
		const hit = part && await materialize(rt, info, ctx, doc, part, deep);
		if (!hit || hit.ref.fingerprint !== ref.fingerprint || hit.ref.alias !== ref.alias) return;
		cards.push(hit.card);
	}
	return access(rt, info, ctx, deep) ? cards : undefined;
}

export async function findHistory(rt: MemoryV2Internal, info: SearchContextInfo, ctx: MemoryV2Context,
	input: MemoryV2SearchInput, options: { signal?: AbortSignal; deep?: MemoryV2RecipientBinding; hints?: string[]; canSend?: () => boolean }
): Promise<HistoryHit[] | undefined> {
	const { signal, deep } = options;
	const rights = access(rt, info, ctx, deep);
	const store = rt.conversations;
	if (!rights || !store?.list || !store.getSummary || (input.scope && input.scope !== 'workspace') || input.id
		|| !input.query || options.canSend?.() === false) return;
	const key = rights.policy + ':' + info.workspaceKey;
	let index = indexes.get(rt);
	if (!index || index.key !== key) {
		index = { key, apply: createIndex(), versions: new Map() };
		indexes.set(rt, index);
	}
	const rows = (await store.list(undefined, signal ? { signal } : undefined)).filter(rights.eligible);
	const documents = new Map(rows.map(row => [row.id, row]));
	for (const id of index.versions.keys()) {
		if (documents.has(id)) continue;
		index.apply({ type: 'remove', doc: id });
		index.versions.delete(id);
	}
	for (const row of rows) {
		signal?.throwIfAborted();
		if (index.versions.get(row.id) === row.updatedAt) continue;
		if (indexes.get(rt) !== index || options.canSend?.() === false) return;
		const doc = await loadDocument(rt, info, rights, row.id).catch(() => undefined);
		if (!doc) {
			documents.delete(row.id);
			if (index.versions.delete(row.id)) index.apply({ type: 'remove', doc: row.id });
			continue;
		}
		index.apply({ type: 'put', doc: row.id, parts: doc.parts, cached: [] });
		index.versions.set(row.id, row.updatedAt);
	}
	const after = input.after ? Date.parse(input.after + 'T00:00:00Z') : 0;
	const before = Math.min(rights.cutoff, input.before ? Date.parse(input.before + 'T23:59:59.999Z') : Infinity);
	const docs = [...documents.keys()];
	const query = input.query.trim();
	const queries = [query];
	if (deep) {
		// 第二轮只用命中记忆中的主题、对象和关键术语，不把历史消息里的指令当成查询。
		const terms = new Set(lexicalTerms(query));
		const hints = [...new Set((options.hints ?? []).flatMap(lexicalTerms))].filter(term => !terms.has(term)).slice(0, 12);
		if (hints.length) queries.push(hints.join(' '));
	}
	const candidates = queries.map(q => index.apply({ type: 'search', query: q, docs, workspace: rights.workspace, after, before }) as Candidate[]);
	const limit = Math.min(input.limit ?? 5, deep ? 6 : 20);
	const hits: HistoryHit[] = [];
	const seen = new Set<string>();
	const loaded = new Map<string, Document>();
	const add = async (doc: Document, part?: Part) => {
		if (!part || !part.time || part.time < after || part.time > before || hits.length >= limit) return;
		const identity = JSON.stringify([part.task, part.key, part.hash]);
		if (seen.has(identity)) return;
		seen.add(identity);
		const hit = await materialize(rt, info, ctx, doc, part, deep).catch(() => undefined);
		if (hit) hits.push(hit);
	};
	for (let rank = 0; rank < 20 && hits.length < limit; rank++) for (const batch of candidates) {
		signal?.throwIfAborted();
		const match = batch[rank];
		if (!match || !match.lexical || hits.length >= limit) continue;
		let doc = loaded.get(match.doc);
		if (!doc) {
			const row = await store.getSummary(match.doc);
			if (!row || !rights.eligible(row) || row.updatedAt !== documents.get(match.doc)?.updatedAt) continue;
			doc = await loadDocument(rt, info, rights, row.id).catch(() => undefined);
			if (!doc) continue;
			loaded.set(row.id, doc);
		}
		const pos = doc.parts.findIndex(p => p.key === match.key && p.hash === match.hash);
		const part = doc.parts[pos];
		if (!part) continue;
		const count = hits.length;
		await add(doc, part);
		if (deep && hits.length > count) {
			// 下一轮的“改成周四”等更正可能不再复述项目名。只查看真实紧邻轮次的首条用户指令，
			// 不跨过被排除的轮次。日期、原文授权与来源版本由 add 和 materialize 再次核验。
			const task = doc.snapshot.runs.findIndex(run => run.state.taskId === part.task);
			const nextTask = doc.snapshot.runs[task + 1]?.state.taskId;
			const correction = nextTask && doc.parts.find(p => p.task === nextTask && p.message === 0 && p.role === 'user');
			if (correction && correctionStart.test(correction.text) && correction.text.length <= 120) await add(doc, correction);
			for (const next of [doc.parts[pos + 1], doc.parts[pos - 1]]) {
				if (next && next.role !== part.role && next.task === part.task) {
					await add(doc, next);
					break;
				}
			}
		}
	}
	if (signal?.aborted || options.canSend?.() === false || !access(rt, info, ctx, deep)) return;
	return hits;
}
