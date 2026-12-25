import type { App } from 'obsidian';
import { clearTimeout, setTimeout } from 'node:timers';
import { join } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import type { ConversationSnapshot, ConversationStore, PermissionPolicy } from '../../types';
import { EmbeddingPause } from '../../communication/embeddingLimits';
import { embeddingBatch, embeddingFailure } from '../../communication/embeddings';
import { builtinRef, sameRef, type EmbeddingService, type EmbeddingTarget } from './backend';
import { startEngine, type Candidate, type Corpus, type Fragment, type VectorRow } from './engine';
import { MessageLedger, matchesMemory, type MemoryFilter, type MemoryRow, type Progress } from './messageLedger';
import { compatibleLegacySpace, sourceConsent, stringList, type SourcePreferences } from './preferences';
import { chatParts, currentDecision, digest, embeddingText, noteParts, redact, selectEvidence, sourceMessageIds, type Evidence, type Part } from './sources';
import { ensurePrivateStoredDirectory } from '../storage/jsonFile';
import { normalizeWorkspacePath, shouldExcludeMemoryFromNoteIndex } from '../memory/paths';
import type { MemorySourceDecision, MemorySourceSnapshot } from '../memory/sourceAccess';
import type { MemorySourceRef } from '../memory/types';
import { scribeDataPaths } from '../storage/paths';
import { clearCorpus, openCache, prepareCache, removeCachedSource } from './storage';

export type SearchOptions = {
	workspace?: string; permissions?: PermissionPolicy; role?: Fragment['role']; omit?: string; archived?: boolean;
	before?: number; after?: number; limit?: number; folder?: string; signal?: AbortSignal;
	/** Never expand the source scope of a queued request. */
	allowed?: () => boolean;
	cutoff?: number;
};
type Condition = 'disabled' | 'indexing' | 'missing' | 'authorization' | 'restricted' | 'offline' | 'rate-limit' | 'denied'
	| 'budget' | 'quota' | 'meter' | 'invalid' | 'storage' | 'timeout' | 'uninstalled' | 'cancelled';
export type SearchReport = { items: Evidence[]; hybrid: boolean; duration: number; model: string; issue?: Condition; tokens?: number };
interface Source { title: string; parts: Part[]; archived?: boolean }
type Coverage = Progress & { archived?: boolean; messages?: Map<string, Progress> };
type Dependencies = {
	app: App; store: ConversationStore; root: string; device: string; embeddings: EmbeddingService;
	config: () => SourcePreferences; notify: () => void;
	engine?: typeof startEngine;
	memoryRoots?: () => readonly string[];
};

export function includedNote(path: string, exclude: string[], configDir?: string, memoryRoots?: readonly string[]) {
	// 长期记忆目录（当前及历史）与私有元数据不能进入普通笔记索引，避免被无意重复外发。
	if (shouldExcludeMemoryFromNoteIndex(path, memoryRoots ? { memoryRoots } : {})) return false;
	return /\.md$/iu.test(path) && !path.split('/').some(segment => !segment || segment.startsWith('.'))
		&& (!configDir || !path.toLowerCase().startsWith(configDir.toLowerCase() + '/'))
		&& !exclude.some(folder => path === folder || path.startsWith(folder + '/'));
}

/** One lifecycle per corpus. The ranking engine, queue implementation and embedding service are shared. */
export class SourceIndex {
	private engine?: ReturnType<typeof startEngine>;
	private ledger?: MessageLedger;
	private cache?: Awaited<ReturnType<typeof prepareCache>>;
	private controller = new AbortController();
	private inflight?: { id: string; cancel: AbortController };
	private serial = Promise.resolve();
	private work = Promise.resolve();
	private readonly index = new Map<string, Coverage>();
	private readonly dirty = new Set<string>();
	private readonly recent = new Set<string>();
	private readonly errors = new Set<string>();
	private readonly backlog = new Set<string>();
	private readonly versions = new Map<string, number>();
	private readonly modified = new Map<string, number>();
	private readonly locators = new Map<string, string>();
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private running = false;
	private loading = false;
	private closed = false;
	private issue?: Condition;
	private retry?: ReturnType<typeof setTimeout>;
	private failures = 0;
	private resumeAt?: number;
	private dimension?: number;
	private selected?: EmbeddingTarget;
	private legacy?: string;
	private generation = 0;
	private expected = 0;
	private readonly usage = { calls: 0, texts: 0, tokens: 0, unreported: 0 };

	constructor(readonly corpus: Corpus, private deps: Dependencies) {}

	get config() { return this.deps.config(); }
	get version() { return this.generation; }
	get target() { return this.deps.embeddings.target(this.config.model); }
	get authorized() {
		return Boolean(this.config.consent && this.config.consent === sourceConsent(this.corpus, this.config, this.deps.embeddings));
	}
	get budget() {
		const { embeddings } = this.deps;
		return !this.selected || this.selected.local ? undefined : embeddings.budget.status(embeddings.account(this.selected.providerId));
	}
	private get paused() {
		return this.issue === 'budget' || this.issue === 'quota' || this.issue === 'rate-limit' || this.issue === 'meter';
	}
	/** 沿分叉头记录的父/根会话读取有限链路，用于沿用旧版原话标识与整会话排除。 */
	private async lineageIds(snapshot: ConversationSnapshot): Promise<string[]> {
		const ids = new Set<string>([snapshot.id]);
		const add = (id: string | undefined) => {
			if (typeof id === 'string' && id.trim() && id.length <= 96 && ids.size < 32) ids.add(id);
		};
		add(snapshot.forkedFrom);
		add(snapshot.forkRoot);
		const seen = new Set<string>([snapshot.id]);
		let cursor = snapshot.forkedFrom;
		for (let depth = 0; cursor && depth < 16 && !seen.has(cursor) && ids.size < 32; depth++) {
			seen.add(cursor);
			let parent: ConversationSnapshot | undefined;
			try { parent = await this.deps.store.load(cursor); } catch { break; }
			if (!parent) break;
			add(parent.id);
			add(parent.forkedFrom);
			add(parent.forkRoot);
			cursor = parent.forkedFrom;
		}
		return [...ids];
	}

	/** 在分词前按会话谱系与稳定消息身份排除，避免被排除的高频消息占据候选名额。 */
	async filterHistoryParts(snapshot: ConversationSnapshot, parts: Part[]): Promise<Part[]> {
		const config = this.config;
		if (this.closed || this.notes) return [];
		if (!config.exclude.length && !config.excludedMessages.length && !config.deleted.length) return parts;
		const lineage = await this.lineageIds(snapshot);
		if (lineage.some(id => config.exclude.includes(id))) return [];
		if (!config.excludedMessages.length && !config.deleted.length) return parts;
		await this.identifyHistory(snapshot.id, parts, config);
		const hidden = new Set([...config.deleted, ...config.excludedMessages]);
		return parts.filter(part => !sourceMessageIds(part, lineage).some(id => hidden.has(id)));
	}

	private async identifyHistory(id: string, parts: Part[], config: SourcePreferences) {
		const directory = join(scribeDataPaths(this.deps.root).retrieval, digest(this.deps.device), 'messages');
		const ledger = this.ledger ??= new MessageLedger(directory);
		// 查询不改写账本，保留管理操作持久化的消息身份。
		await ledger.identify(id, parts, new Set(config.deleted), undefined, () => false);
	}

	/** 来源授权与是否开启历史查询无关，已保存的记忆也须服从排除记录。 */
	async authorizeMemorySource(ref: MemorySourceRef, snapshot: MemorySourceSnapshot): Promise<MemorySourceDecision> {
		const config = this.config;
		const lineage = await this.lineageIds(snapshot as unknown as ConversationSnapshot);
		if (lineage.some(id => config.exclude.includes(id))) {
			return { allowed: false, permanent: false, reason: 'conversation-excluded' };
		}
		if (!config.excludedMessages.length && !config.deleted.length) return { allowed: true };
		const parts = chatParts(snapshot as unknown as ConversationSnapshot, this.deps.device, this.size);
		if (!parts.length) return { allowed: true };
		try {
			await this.identifyHistory(snapshot.id, parts, config);
		} catch {
			return { allowed: false, permanent: false, reason: 'source-ledger-unavailable' };
		}
		let targets: Part[];
		if (ref.kind === 'conversation') {
			targets = parts;
		} else {
			const taskParts = parts.filter(part => part.task === ref.taskId);
			if (ref.kind === 'task') {
				targets = taskParts;
			} else if (ref.callId) {
				// 工具回执不是用户或助手原话；缺少消息编号时不能误归到首条用户消息。
				targets = [];
			} else if (ref.messageId) {
				targets = taskParts.filter(part => part.originalId === ref.messageId || part.messageId === ref.messageId);
			} else if (ref.ordinal !== undefined) {
				targets = taskParts.filter(part => part.message === ref.ordinal);
			} else {
				const userParts = taskParts.filter(part => part.role === 'user');
				let first: number | undefined;
				for (const part of userParts) {
					if (part.message !== undefined && (first === undefined || part.message < first)) first = part.message;
				}
				targets = first === undefined ? [] : userParts.filter(part => part.message === first);
			}
		}
		if (!targets.length) return { allowed: true };
		const excluded = new Set(config.excludedMessages);
		const deleted = new Set(config.deleted);
		const partDeleted = (part: Part) => sourceMessageIds(part, lineage).some(id => deleted.has(id));
		const partExcluded = (part: Part) => sourceMessageIds(part, lineage).some(id => excluded.has(id));
		if (targets.some(partDeleted)) {
			return { allowed: false, permanent: true, reason: 'message-deleted' };
		}
		if (targets.some(partExcluded)) {
			return { allowed: false, permanent: false, reason: 'message-excluded' };
		}
		return { allowed: true };
	}

	get status() {
		let count = 0, vectors = 0, messages = 0, completed = 0, completedNotes = 0, failedMessages = 0;
		for (const [id, item] of this.index) {
			if (item.count === item.vectors) completedNotes++;
			count += item.count;
			vectors += item.vectors;
			for (const message of item.messages?.values() ?? []) {
				messages++;
				if (!this.notes || message.count === message.vectors) completed++;
				else if (this.errors.has(id) || this.issue && !this.paused && !this.loading) failedMessages++;
			}
		}
		return { count, vectors, messages, completed, completedNotes, failedMessages, expected: this.expected, sources: this.index.size,
			vectorBytes: vectors * (this.dimension ?? 0) * 4, busy: this.loading || this.running || this.timers.size > 0,
			pending: this.dirty.size + this.recent.size + this.backlog.size + this.timers.size, issue: this.issue, resumeAt: this.resumeAt,
			errors: this.errors.size, dimensions: this.dimension, usage: { ...this.usage } };
	}

	private get size() {
		if (!this.notes) return 240;
		const limit = this.selected?.inputLimit ?? 512;
		return limit < 512 ? Math.max(12, Math.floor((limit - 4) * 0.7)) : 320;
	}
	private get notes() { return this.corpus === 'notes'; }
	private doc(id: string) { return (this.notes ? 'n:' : 'c:') + id; }
	private allowed(id: string, access?: PermissionPolicy) {
		if (this.closed || !this.config.enabled) return false;
		if (!this.notes) return !this.config.exclude.includes(id);
		const absolute = join(this.deps.root, id);
		return includedNote(id, this.config.exclude, this.deps.app.vault.configDir, this.deps.memoryRoots?.())
			&& (!access || ((access.canRetrieveNote?.(absolute) ?? access.canRead(absolute)) && !access.readLines?.(absolute)));
	}

	private async load(id: string, valid?: () => boolean): Promise<Source | undefined> {
		if (!this.allowed(id)) return;
		const { store, device, app, root } = this.deps;
		if (!this.notes) {
			const summary = await store.getSummary(id);
			if (!summary) return;
			const snapshot = await store.load(id);
			const lineage = await this.lineageIds(snapshot);
			if (lineage.some(item => this.config.exclude.includes(item))) return;
			const parts = chatParts(snapshot, device, this.size);
			const deleted = new Set(this.config.deleted);
			await this.ledger!.identify(id, parts, deleted, undefined, valid);
			const hidden = new Set([...deleted, ...this.config.excludedMessages]);
			// A generated title often repeats the first message verbatim.
			const visible = parts.filter(part => !sourceMessageIds(part, lineage).some(messageId => hidden.has(messageId)));
			return { title: visible.length === parts.length ? redact(summary.title) : '', parts: visible, archived: summary.archived };
		}
		const file = app.vault.getFileByPath(id);
		if (!file) return;
		const path = join(root, id);
		const stat = await lstat(path);
		if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path) return;
		const raw = await app.vault.read(file);
		const after = await lstat(path);
		if (after.ctimeMs !== stat.ctimeMs || after.ino !== stat.ino || file.path !== id) return;
		const aliases: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.aliases;
		return { title: id, parts: noteParts(id, raw, typeof aliases === 'string' ? [aliases] : stringList(aliases), this.size) };
	}

	private stop() {
		this.generation++;
		this.controller.abort();
		this.controller = new AbortController();
		this.engine?.close();
		this.engine = this.cache = this.inflight = undefined;
		this.index.clear();
		this.locators.clear();
		this.backlog.clear();
		this.errors.clear();
		this.dirty.clear();
		this.recent.clear();
		this.versions.clear();
		this.issue = this.dimension = this.selected = this.legacy = undefined;
		this.loading = this.running = false;
		this.expected = this.failures = 0;
		this.resumeAt = undefined;
		clearTimeout(this.retry);
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
	}

	dispose() { this.closed = true; this.stop(); }

	private blocked(target = this.target): Condition | undefined {
		if (!this.notes) return;
		if (!target) return 'missing';
		if (target.restricted) return 'restricted';
		if (sameRef(target, builtinRef) && this.deps.embeddings.builtin.installed === false) return 'uninstalled';
		if (!this.authorized || target.identity !== this.selected?.identity || target.space !== this.selected.space) return 'authorization';
		return undefined;
	}

	start(action?: 'rebuild' | 'clear') {
		if (this.closed) return Promise.resolve();
		this.stop();
		const { signal } = this.controller;
		const { root, device, app, store, embeddings } = this.deps;
		const valid = () => !signal.aborted && !this.closed;
		const previous = this.work;
		const begin = async () => {
			await previous;
			if (!valid()) return;
			if (!this.config.enabled && !action) return;
			const db = await openCache(root, device);
			if (!valid()) return;
			if (action === 'clear') { await clearCorpus(db, this.corpus); return; }
			if (!this.config.enabled) return;
			const target = this.selected = this.notes ? this.target : undefined;
			const ids = this.notes ? app.vault.getMarkdownFiles().map(f => f.path)
				: (await store.list(undefined, { signal })).map(c => c.id);
			if (!valid()) return;
			if (!this.notes) {
				this.ledger ??= new MessageLedger(join(db, 'messages'));
				await this.ledger.open(new Set(ids));
			}
			if (!valid()) return;
			const current = new Set(ids.filter(id => this.allowed(id)));
			this.expected = current.size;
			if (target) {
				const cache = await prepareCache(db, this.corpus, target.space, action === 'rebuild', current, valid);
				if (!valid()) return;
				this.cache = cache;
				this.legacy = cache.legacy ? compatibleLegacySpace(target, embeddings) : undefined;
				this.dimension = target.dimensions ?? (this.legacy ? 512 : undefined);
				if (sameRef(target, builtinRef)) await embeddings.builtin.inspect();
			}
			if (!valid()) return;
			this.issue = this.blocked();
			if (!this.issue && target && !target.local) {
				try { await embeddings.budget.restore(embeddings.account(target.providerId)); }
				catch (error) { if (valid()) this.scheduleRetry(error); }
				if (!valid()) return;
			}
			this.engine = (this.deps.engine ?? startEngine)();
			for (const id of current) this.dirty.add(id);
			if (!current.size) await this.cache?.publish();
		};
		this.loading = true;
		const ready = this.serial.then(begin).catch((error: unknown) => {
			if (valid()) { this.issue = 'storage'; throw error; }
		}).finally(() => {
			if (valid()) {
				this.loading = false;
				if (this.issue !== 'storage') this.modelChanged();
				this.pump();
				this.deps.notify();
			}
		});
		this.serial = ready.catch(() => {});
		return ready;
	}

	modelChanged() {
		if (!this.notes || !this.config.enabled || this.closed || this.loading) return;
		const current = this.target;
		if (this.selected?.space !== current?.space || this.selected?.identity !== current?.identity
			|| this.selected?.restricted !== current?.restricted) {
			void this.start().catch(() => {});
		} else if (current) {
			this.selected = current;
			if (this.blocked()) this.issue = this.blocked();
			else if (this.issue && !this.paused) this.retryPending();
		}
	}

	changed(id: string, remove = false) {
		if (this.closed) return;
		if (this.notes && !/\.md$/iu.test(id)) {
			for (const path of new Set([...this.index.keys(), ...this.dirty, ...this.recent])) if (path.startsWith(id + '/')) this.changed(path, remove);
			return;
		}
		if (remove) void this.purge(id, true).catch(() => { this.errors.add(id); });
		if (!this.config.enabled) return;
		this.modified.set(id, Date.now());
		this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
		if (this.inflight?.id === id) this.inflight.cancel.abort();
		this.index.delete(id);
		this.errors.delete(id);
		if (this.notes) this.locators.delete(digest(id));
		this.backlog.delete(id);
		this.dirty.delete(id);
		this.recent.delete(id);
		void this.engine?.run({ type: 'remove', doc: this.doc(id) }).catch(() => {});
		clearTimeout(this.timers.get(id));
		this.timers.delete(id);
		if (remove || !this.allowed(id)) {
			this.expected = this.index.size + this.dirty.size + this.recent.size + this.timers.size;
			this.deps.notify();
			return;
		}
		this.timers.set(id, setTimeout(() => {
			this.timers.delete(id);
			this.recent.add(id);
			this.pump();
		}, 250));
	}

	async purge(id: string, removeLedger = false) {
		const db = await openCache(this.deps.root, this.deps.device);
		if (this.notes) await removeCachedSource(db, this.corpus, id);
		if (!this.notes && removeLedger) {
			this.ledger ??= new MessageLedger(join(db, 'messages'));
			await this.ledger.remove(id);
		}
	}

	/** 排除与删除沿用稳定的旧消息标识，但不再创建向量文件。 */
	async pruneMessages(id: string) {
		if (this.notes || this.closed) return;
		this.changed(id);
		const { root, device, store } = this.deps;
		if (this.config.exclude.includes(id) || !await store.getSummary(id)) return;
		const dir = join(await openCache(root, device), 'messages');
		await ensurePrivateStoredDirectory(dir);
		this.ledger ??= new MessageLedger(dir);
		const parts = chatParts(await store.load(id), device, this.size);
		await this.ledger.identify(id, parts, new Set(this.config.deleted), undefined, () => !this.closed);
	}

	private pump() {
		if (!this.engine || this.running || this.loading || this.closed || this.issue === 'storage') return;
		const next = () => this.recent.size ? this.recent : this.dirty.size ? this.dirty : !this.issue && this.backlog.size ? this.backlog : undefined;
		if (!next()) return;
		const { signal } = this.controller;
		this.running = true;
		const loop = async () => {
			while (!signal.aborted) {
				const queue = next();
				if (!queue) break;
				const id = queue.values().next().value!;
				queue.delete(id);
				try { await this.update(id, signal, queue !== this.dirty); }
				catch {
					if (!signal.aborted && !this.timers.has(id) && !this.recent.has(id)) {
						this.backlog.delete(id);
						this.errors.add(id);
					}
				}
			}
			if (!signal.aborted && !this.errors.size && !this.timers.size && !this.backlog.size) await this.cache?.publish();
		};
		this.work = loop().catch(() => { if (!signal.aborted) this.issue = 'storage'; }).finally(() => {
			if (!signal.aborted) {
				this.running = false;
				if (!this.dirty.size && !this.recent.size && !this.timers.size) this.expected = this.index.size + this.errors.size;
				this.deps.notify();
				this.pump();
			}
		});
	}

	private scheduleRetry(error: unknown) {
		this.issue = this.blocked() ?? embeddingFailure(error);
		clearTimeout(this.retry);
		this.resumeAt = error instanceof EmbeddingPause ? error.until : undefined;
		if (!this.resumeAt && ['offline', 'timeout', 'rate-limit'].includes(this.issue)) {
			this.resumeAt = Date.now() + Math.min(600_000, (this.issue === 'rate-limit' ? 60_000 : 15_000) * 2 ** Math.min(6, this.failures++));
		}
		this.deps.notify();
		const wake = () => {
			if (!this.resumeAt || this.closed) return;
			const delay = this.resumeAt - Date.now();
			if (delay <= 0) this.retryPending();
			else this.retry = setTimeout(wake, Math.min(delay, 2_000_000_000));
		};
		wake();
	}

	retryPending() {
		if (!this.config.enabled || this.closed) return;
		clearTimeout(this.retry);
		this.resumeAt = undefined;
		if (this.issue === 'storage' || !this.engine) { void this.start().catch(() => {}); return; }
		this.issue = this.blocked();
		for (const id of this.errors) this.recent.add(id);
		this.pump();
		this.deps.notify();
	}

	private async embed(inputs: string[], query: boolean, signal: AbortSignal, allowed?: () => boolean) {
		let tokens: number | undefined;
		const vectors = await this.deps.embeddings.embed(this.config.model, inputs, { query, signal, dimensions: this.dimension,
			background: !query, authorize: target => {
				if (!this.config.enabled || this.blocked(target) || (allowed && !allowed())) throw new Error('Source authorization changed.');
			}, onUsage: result => {
				this.usage.calls++;
				this.usage.texts += result.count;
				if (result.tokens !== undefined) {
					tokens = (tokens ?? 0) + result.tokens;
					this.usage.tokens += result.tokens;
				} else this.usage.unreported++;
			} });
		signal.throwIfAborted();
		this.failures = 0;
		this.dimension = vectors[0]!.length;
		return { vectors, tokens };
	}

	private async update(id: string, signal: AbortSignal, embed: boolean) {
		const stamp = this.versions.get(id);
		const valid = () => !signal.aborted && stamp === this.versions.get(id);
		const engine = this.engine!, cache = this.cache?.table;
		const doc = this.doc(id), space = this.selected?.space ?? '';
		const source = await this.load(id, valid);
		if (!valid()) return;
		this.backlog.delete(id);
		this.errors.delete(id);
		if (!source?.parts.length) {
			if (source && this.notes) this.index.set(id, { count: 0, vectors: 0 });
			else this.index.delete(id);
			await Promise.all([cache?.write(id, space, [], valid), engine.run({ type: 'remove', doc })]);
			return;
		}
		const cached = await cache?.read(id, space, this.dimension, this.legacy) ?? [];
		if (!valid()) return;
		const { parts } = source;
		const rows = await engine.run({ type: 'put', doc, parts, cached }) as VectorRow[];
		const publish = async (current: VectorRow[], changed = true) => {
			if (!valid()) return;
			if (current.length !== parts.length) throw new Error('Index coverage changed.');
			const vectors = current.filter(row => row.vector).length;
			this.dimension ??= current.find(row => row.vector)?.vector?.length;
			const messages = this.notes ? undefined : new Map<string, Progress>();
			if (messages) for (const [i, part] of parts.entries()) {
				const key = part.messageId!;
				const coverage = messages.get(key) ?? { count: 0, vectors: 0 };
				coverage.count++;
				if (current[i]?.vector) coverage.vectors++;
				messages.set(key, coverage);
			}
			if (this.notes) this.locators.set(digest(id), id);
			this.index.set(id, { count: current.length, vectors, archived: source.archived, messages });
			if (this.notes && vectors < current.length) this.backlog.add(id);
			else this.backlog.delete(id);
			if (changed) await cache?.write(id, space, current, valid);
		};
		const missing = new Map(parts.filter((_, i) => !rows[i]!.vector).map(part => [part.hash, part]));
		const pending = [...missing.values()];
		const hashes = new Set(parts.map(p => p.hash));
		await publish(rows, cached.some(row => !hashes.has(row.hash)));
		if (!this.notes || !embed || !pending.length || this.issue) return;
		const remote = !this.selected?.local;
		let updates: [string, Float32Array][] = [];
		const cancel = new AbortController();
		const combined = AbortSignal.any([signal, cancel.signal]);
		this.inflight = { id, cancel };
		try {
			for (let i = 0; i < pending.length && valid() && !this.issue;) {
				const selected = this.selected!;
				const raw = pending.slice(i, i + selected.batch).map(embeddingText);
				const count = selected.totalLimit ? embeddingBatch(selected.model, false, raw, selected.totalLimit).length : raw.length;
				const start = i;
				i += count;
				try {
					const { vectors } = await this.embed(raw.slice(0, count), false, combined, () => valid() && this.allowed(id));
					updates.push(...vectors.map((v, j): [string, Float32Array] => [pending[start + j]!.hash, v]));
				} catch (error) {
					if (valid()) this.scheduleRetry(error);
				}
				if (valid() && updates.length && (remote || updates.length >= 128 || i >= pending.length || this.issue || this.recent.size)) {
					await publish(await engine.run({ type: 'vectors', doc, vectors: updates }) as VectorRow[]);
					updates = [];
					if (this.recent.size) return;
				}
			}
		} finally { if (this.inflight?.cancel === cancel) this.inflight = undefined; }
	}

	private accepts(id: string, options: SearchOptions) {
		return this.index.has(id) && this.allowed(id, options.permissions)
			&& (this.notes ? (!options.folder || id.startsWith(options.folder + '/')) : id !== options.omit
				&& (!this.index.get(id)?.archived || (this.config.archived && options.archived !== false)))
			&& (!options.cutoff || (this.modified.get(id) ?? 0) <= options.cutoff);
	}

	private acceptsPart(p: Part, options: SearchOptions) {
		return this.notes || ((options.workspace === undefined || (!p.manualOnly && p.workspace === options.workspace))
			&& (!options.before || (p.time && p.time <= options.before)) && (!options.after || (p.time && p.time >= options.after))
			&& (!options.cutoff || !p.time || p.time <= options.cutoff));
	}

	async search(query: string, options: SearchOptions = {}): Promise<SearchReport> {
		const start = Date.now();
		const q = redact(query.trim()).slice(0, 500);
		const engine = this.engine;
		const signal = options.signal ? AbortSignal.any([this.controller.signal, options.signal]) : this.controller.signal;
		const valid = () => !signal.aborted && this.config.enabled && (!options.allowed || options.allowed());
		let vector: Float32Array | undefined, tokens: number | undefined;
		const result = (items: Evidence[], issue?: Condition): SearchReport => ({
			items, hybrid: !!vector, duration: Date.now() - start, model: this.selected?.label ?? this.config.model.model, issue, tokens,
		});
		if (!valid()) return result([], 'disabled');
		if (!q || !engine) return result([], this.issue ?? 'indexing');
		const ids = [...this.index.keys()].filter(id => this.accepts(id, options));
		if (!ids.length) return result([], this.issue ?? (this.running ? 'indexing' : undefined));
		let issue = this.blocked() ?? this.issue;
		if (this.notes && this.dimension && !issue && ids.some(id => this.index.get(id)?.vectors)) {
			const timeout = AbortSignal.timeout(6000);
			try {
				const response = await this.embed([q.slice(0, Math.min(376, this.size + 56))], true, AbortSignal.any([signal, timeout]), valid);
				vector = response.vectors[0];
				tokens = response.tokens;
			} catch (error) {
				if (!valid()) return result([], 'cancelled');
				if (!timeout.aborted) this.scheduleRetry(error);
				issue = timeout.aborted ? 'timeout' : this.issue;
			}
		} else if (this.notes && !issue) issue = 'indexing';
		if (!valid()) return result([], 'cancelled');
		const docs = ids.filter(id => this.accepts(id, options)).map(id => this.doc(id));
		const op = { type: 'search' as const, query: q, vector, docs, workspace: this.notes ? undefined : options.workspace,
			before: this.notes ? undefined : options.before ?? options.cutoff, after: this.notes ? undefined : options.after,
			role: this.notes ? undefined : options.role };
		const hits = await engine.run(op) as Candidate[];
		if (!this.notes && currentDecision.test(q) && !options.role) {
			const users = await engine.run({ ...op, role: 'user' }) as Candidate[];
			for (const user of users) if (!hits.some(hit => hit.doc === user.doc && hit.key === user.key)) hits.push(user);
		}
		const data = new Map<string, Source>();
		const revisions = new Map<string, number | undefined>();
		for (const doc of new Set(hits.map(h => h.doc))) {
			if (!valid()) return result([], 'cancelled');
			const id = doc.slice(2);
			if (!this.accepts(id, options)) continue;
			revisions.set(id, this.versions.get(id));
			const source = await this.load(id).catch(() => undefined);
			if (!source || (source.archived && (!this.config.archived || options.archived === false))) continue;
			source.parts = source.parts.filter(p => this.acceptsPart(p, options));
			data.set(doc, source);
		}
		if (!valid()) return result([], 'cancelled');
		for (const [id, revision] of revisions) if (revision !== this.versions.get(id) || !this.accepts(id, options)) data.delete(this.doc(id));
		return result(selectEvidence(hits, data, q, options.limit ?? 8), issue);
	}

	async verify(items: Evidence[], options: SearchOptions) {
		const { signal } = this.controller;
		const seen = new Map<string, Source>();
		const versions = new Map<string, number | undefined>();
		for (const item of items) {
			const { id } = item;
			if (item.source !== this.corpus || !this.accepts(id, options)) return false;
			if (!seen.has(id)) versions.set(id, this.versions.get(id));
			const source = seen.get(id) ?? await this.load(id).catch(() => undefined);
			if (!source || (source.archived && (!this.config.archived || options.archived === false)) || item.title !== source.title) return false;
			seen.set(id, source);
			for (const part of [item, ...item.related ?? []]) if (!source.parts.some(p => p.key === part.key && p.hash === part.hash
				&& p.role === part.role && p.time === part.time && p.text === part.text && p.messageId === part.messageId
				&& p.version === part.version && this.acceptsPart(p, options) && (part !== item || p.line === item.line))) return false;
		}
		return !signal.aborted && !options.signal?.aborted && (!options.allowed || options.allowed())
			&& [...versions].every(([id, revision]) => revision === this.versions.get(id) && this.accepts(id, options));
	}

	async materialize(item: import('./recall').TraceLocator, options: SearchOptions) {
		const { key, hash, messageId, version } = item;
		const id = this.notes ? this.locators.get(item.id) : item.id;
		if (!id || !this.accepts(id, options) || options.signal?.aborted || options.allowed?.() === false) return;
		if (this.notes && options.workspace) {
			const segments = id.split('/');
			const roots = segments.map((_, i) => join(this.deps.root, ...segments.slice(0, i)));
			if (!roots.some(root => digest(root) === options.workspace)) return;
		}
		const { signal } = this.controller;
		const stamp = this.versions.get(id);
		const source = await this.load(id);
		if (signal.aborted || this.versions.get(id) !== stamp || !this.accepts(id, options) || !source
			|| options.signal?.aborted || options.allowed?.() === false || source.archived && !this.config.archived) return;
		const part = source.parts.find(p => p.key === key && p.hash === hash && p.messageId === messageId && p.version === version && this.acceptsPart(p, options));
		return part ? { ...part, id, archived: source.archived, title: source.title } : undefined;
	}

	markRecalled(items: Evidence[], at: number) {
		if (this.notes || !this.ledger) return;
		const { signal } = this.controller;
		for (const id of new Set(items.map(item => item.id))) {
			const stamp = this.versions.get(id);
			const ids = new Set(items.filter(item => item.id === id).flatMap(item => [item, ...item.related ?? []].map(p => p.messageId!)));
			void this.ledger.recalled(id, ids, at, () => !signal.aborted && this.versions.get(id) === stamp && this.allowed(id)).catch(() => {});
		}
	}

	/** 把工作区路径映射为聊天索引键；库根路径同时匹配库根与库根目录工作区。 */
	private memoryWorkspaceKeys(workspacePaths: readonly string[]): Set<string> {
		const rootPath = normalizeWorkspacePath(this.deps.root);
		const keys = new Set<string>();
		for (const raw of workspacePaths) {
			let normalized: string;
			try { normalized = normalizeWorkspacePath(raw); } catch { continue; }
			if (normalized === rootPath) {
				keys.add('');
				keys.add(digest(rootPath));
			} else {
				keys.add(digest(normalized));
			}
		}
		return keys;
	}

	/** Management is a paged scan of visible originals. It never issues a semantic query. */
	async *memories(options: MemoryFilter, signal: AbortSignal): AsyncGenerator<{ id: string; title: string; rows: MemoryRow[] }> {
		if (this.notes || this.closed) return;
		const { store, device, root } = this.deps;
		const rootPath = normalizeWorkspacePath(root);
		const allowedWorkspaces = options.allWorkspaces
			? undefined
			: options.workspaceKeys
				? new Set<string>(options.workspaceKeys)
				: options.workspacePaths !== undefined
					? this.memoryWorkspaceKeys(options.workspacePaths)
					: this.memoryWorkspaceKeys([rootPath]);
		const summaryAllowed = (workspacePath: string | undefined): boolean => {
			if (!allowedWorkspaces) return true;
			if (!workspacePath) return allowedWorkspaces.has('') || allowedWorkspaces.has(digest(rootPath));
			try {
				const normalized = normalizeWorkspacePath(workspacePath);
				const key = normalized === rootPath ? '' : digest(normalized);
				return allowedWorkspaces.has(key) || (normalized === rootPath && allowedWorkspaces.has(digest(rootPath)));
			} catch {
				return false;
			}
		};
		const db = await openCache(root, device);
		const dir = join(db, 'messages');
		await ensurePrivateStoredDirectory(dir);
		const ledger = this.ledger ??= new MessageLedger(dir);
		const summaries = await store.list(options.conversationId, { signal });
		for (const summary of summaries) {
			signal.throwIfAborted();
			// 在加载会话正文前先按工作区限域，避免为其他工作区读出任何原话。
			if (!summaryAllowed(summary.workspacePath)) continue;
			const { id, archived } = summary;
			const texts = new Map<string, string>();
			const snapshot = await store.load(id);
			const lineage = await this.lineageIds(snapshot);
			const pathByWorkspace = new Map<string, string>();
			for (const run of snapshot.runs) {
				const folder = run.request?.workspace;
				if (folder?.mode === 'directory') {
					try { pathByWorkspace.set(digest(folder.path), normalizeWorkspacePath(folder.path)); } catch { /* 忽略无效工作区。 */ }
				}
			}
			pathByWorkspace.set('', rootPath);
			const parts = chatParts(snapshot, device, this.size, texts, allowedWorkspaces);
			const deleted = new Set(this.config.deleted);
			const excludedMessages = new Set(this.config.excludedMessages);
			const recalled = await ledger.identify(id, parts, deleted, texts);
			const messages = new Map<string, MemoryRow>();
			const idsOf = (part: Part) => sourceMessageIds(part, lineage);
			const title = parts.some(part => idsOf(part).some(messageId => deleted.has(messageId))) ? '' : redact(summary.title);
			const conversationExcluded = lineage.some(conversationId => this.config.exclude.includes(conversationId));
			for (const p of parts) {
				const key = p.messageId!;
				const ids = idsOf(p);
				if (ids.some(messageId => deleted.has(messageId))) continue;
				const row = messages.get(key);
				if (row) { row.count++; continue; }
				const excluded = ids.some(messageId => excludedMessages.has(messageId));
				messages.set(key, {
					id: key, conversationId: id, task: p.task!, message: p.message!, role: p.role!, time: p.time!, title,
					text: texts.get(key) ?? p.text, recalled: recalled.get(key), archived: !!archived,
					workspacePath: pathByWorkspace.get(p.workspace ?? '') ?? rootPath,
					conversationExcluded, excluded, status: 'ready', count: 1, vectors: 0,
				});
			}
			const rows = [...messages.values()].filter(row => {
				row.status = conversationExcluded || row.excluded ? 'excluded' : 'ready';
				return matchesMemory(row, options);
			});
			signal.throwIfAborted();
			if (rows.length) yield { id, title, rows };
		}
	}
}
