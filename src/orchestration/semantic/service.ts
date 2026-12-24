import type { App, Plugin } from 'obsidian';
import type { ConversationStore, QueuedModelDestination, ScribeSettings } from '../../types';
import type { LocalState } from '../storage/localState';
import { normalizeWorkspacePath, shouldExcludeMemoryFromNoteIndex } from '../memory/paths';
import { memoryRoots as configuredMemoryRoots } from '../memory/settings';
import { builtinRef, sameRef, type EmbeddingRef, type EmbeddingService } from './backend';
import type { Corpus } from './engine';
import type { MemoryRow } from './messageLedger';
import { corpora, migratePreferences, restorePreferences, sourceConsent, type Preferences, type SourcePreferences } from './preferences';
import { SourceIndex } from './sourceIndex';
import { digest } from './sources';
import { searchChatHistoryExplicit, type ExplicitChatHistoryRequest } from './explicit';
import type { MemorySourceDecision, MemorySourceSnapshot } from '../memory/sourceAccess';
import type { MemorySourceRef } from '../memory/types';

export function recipientKey(route?: QueuedModelDestination, workspace = '') {
	return route ? digest(JSON.stringify([route.providerId, route.model, route.fingerprint, route.baseUrl, route.api, workspace])) : '';
}

/** Compact upper bound, safe to persist with a queued turn. */
export type ReadingSnapshot = { at: number; recipient: string; notes?: string; chats?: string };
const membership = (list: string[], key: string, on: boolean) => on
	? [...new Set([...list, key])] : list.filter(item => item !== key);

export class Retrieval {
	readonly notes: SourceIndex;
	readonly chats: SourceIndex;
	private state: Preferences;
	private subscribers = new Set<() => void>();
	private ready = false;
	private disposed = false;
	private writes = Promise.resolve();
	private readonly epochs = { notes: 0, chats: 0 };
	private pending: Promise<void> = Promise.resolve();
	private failure = false;
	/** 实际插件中旧笔记来源已被本地知识库取代：禁用后台索引、隐式注入与设置入口。 */
	private notesRetired = false;

	constructor(private app: App, store: ConversationStore, private root: string, private localState: LocalState,
		readonly embeddings: EmbeddingService, private settings: ScribeSettings, private saveModels: () => Promise<void>,
		engine?: typeof import('./engine').startEngine) {
		this.state = restorePreferences(localState.retrievalPreferences?.());
		const source = (key: Corpus) => new SourceIndex(key, {
			app, store, root, device: localState.memoryScope, embeddings, config: () => this.state[key], notify: this.notify, engine,
			memoryRoots: () => configuredMemoryRoots(this.settings.memory),
		});
		this.notes = source('notes');
		this.chats = source('chats');
	}

	get migrationFailed() { return this.failure; }
	get initialized() { return this.ready; }
	/** 停用旧 notes 笔记索引；旧开关与存量授权不再触发建库或隐式注入。 */
	retireNotes() {
		this.notesRetired = true;
		if (this.state.notes.enabled || this.state.notes.consent) {
			this.state = { ...this.state, notes: { ...this.state.notes, enabled: false, consent: '' } };
			this.epochs.notes++;
			this.notify();
		}
		this.notes.dispose();
	}
	private retiredState(state: Preferences): Preferences {
		return this.notesRetired
			? { ...state, notes: { ...state.notes, enabled: false, consent: '' } }
			: state;
	}
	/** 把显式选择的工作区路径映射为聊天索引里的工作区键；库根工作区为空键。 */
	workspaceChatKey(workspacePath: string): string {
		const normalized = normalizeWorkspacePath(workspacePath);
		return normalized === normalizeWorkspacePath(this.root) ? '' : digest(normalized);
	}
	/** 用户显式选择跨工作区的历史原话只读检索；模型工具不会走这里。 */
	searchChatHistoryExplicit(request: ExplicitChatHistoryRequest) {
		return searchChatHistoryExplicit(this, request);
	}
	/** 供长期记忆校验复用的来源授权判定；读取排除配置与账本稳定标识，不启用原话索引。 */
	authorizeMemorySource(ref: MemorySourceRef, snapshot: MemorySourceSnapshot): Promise<MemorySourceDecision> {
		return this.chats.authorizeMemorySource(ref, snapshot);
	}
	subscribe = (callback: () => void) => {
		this.subscribers.add(callback);
		return () => { this.subscribers.delete(callback); };
	};
	private notify = () => { for (const render of this.subscribers) render(); };

	async initialize() {
		if (this.ready || this.disposed) return;
		this.pending = migratePreferences(this.root, this.localState, this.settings, this.embeddings, this.saveModels).then(async state => {
			if (this.disposed) return;
			this.state = this.retiredState(state);
			this.ready = true;
			this.failure = false;
			this.notify();
			await Promise.allSettled(corpora
				.filter(key => !(key === 'notes' && this.notesRetired))
				.map(key => this[key].start()));
		}).catch((error: unknown) => {
			this.failure = true;
			this.notify();
			throw error;
		});
		return this.pending;
	}

	attach(plugin: Plugin) {
		const vault = this.app.vault;
		const memoryRootsExcluded = (path: string) => shouldExcludeMemoryFromNoteIndex(path, { memoryRoots: configuredMemoryRoots(this.settings.memory) });
		const onChange = (path: string) => {
			if (this.notesRetired) return;
			if (this.notes.config.enabled && !memoryRootsExcluded(path)) this.notes.changed(path);
		};
		plugin.registerEvent(vault.on('modify', f => onChange(f.path)));
		plugin.registerEvent(vault.on('create', f => onChange(f.path)));
		plugin.registerEvent(vault.on('rename', (f, path) => {
			if (!this.notesRetired) {
				if (!memoryRootsExcluded(path)) this.notes.changed(path, true);
				onChange(f.path);
				if (this.notes.config.enabled && 'children' in f) for (const file of vault.getMarkdownFiles()) {
					if (file.path.startsWith(f.path + '/')) onChange(file.path);
				}
			}
		}));
		plugin.registerEvent(vault.on('delete', f => {
			if (!this.notesRetired && !memoryRootsExcluded(f.path)) this.notes.changed(f.path, true);
		}));
		plugin.register(() => this.dispose());
		this.app.workspace.onLayoutReady(() => { void this.initialize().catch(() => {}); });
	}

	dispose() {
		this.disposed = true;
		this.notes.dispose();
		this.chats.dispose();
		this.embeddings.dispose();
		this.subscribers.clear();
	}

	private write(update: (state: Preferences) => Preferences, apply?: () => Promise<void>) {
		const task = async () => {
			if (!this.ready) await this.pending;
			if (this.disposed || !this.ready) throw new Error('Search preferences unavailable.');
			const previous = this.state;
			this.state = this.retiredState(update(previous));
			this.notify();
			try {
				await this.localState.saveRetrievalPreferences(this.state);
			} catch (error) {
				this.state = previous;
				this.notify();
				throw error;
			}
			await apply?.();
			this.notify();
		};
		const result = this.writes.then(task);
		this.writes = result.catch(() => {});
		return result;
	}

	references(providerId: string, model?: string) {
		return corpora.filter(key => {
			const ref = this.state[key].model;
			return ref.providerId === providerId && (!model || ref.model === model);
		});
	}

	modelsChanged() {
		if (!this.ready || this.disposed) return;
		for (const key of corpora) this[key].modelChanged();
		this.notify();
	}

	async retryIndex(key: Corpus) {
		const account = this.embeddings.account(this[key].config.model.providerId);
		if (this[key].status.issue === 'quota') await this.embeddings.budget.retry(account);
		for (const other of corpora) {
			const index = this[other];
			if (key === other || (this.embeddings.account(index.config.model.providerId) === account
				&& index.status.issue === 'quota')) index.retryPending();
		}
	}

	limitsChanged() {
		for (const key of corpora) if (this[key].status.issue === 'budget') this[key].retryPending();
		this.notify();
	}

	async install() {
		try { await this.embeddings.builtin.install(); }
		finally { this.modelsChanged(); }
	}
	async uninstall() {
		try { await this.embeddings.builtin.uninstall(); }
		finally { this.modelsChanged(); }
	}

	configure(key: Corpus, change: Partial<SourcePreferences>, action?: 'rebuild' | 'clear') {
		if (key === 'notes' && this.notesRetired) return Promise.reject(new Error('旧笔记索引已停用，请使用本地知识库设置。'));
		let restart = Boolean(action);
		let dropped: string[] = [];
		return this.write(state => {
			const old = state[key];
			const next = { ...old, ...change };
			if (action === 'clear') next.enabled = false;
			const changedModel = !sameRef(old.model, next.model);
			const widened = old.exclude.some(id => !next.exclude.includes(id))
				|| old.excludedMessages.some(id => !next.excludedMessages.includes(id));
			const changedScope = widened || next.exclude.some(id => !old.exclude.includes(id))
				|| next.excludedMessages.some(id => !old.excludedMessages.includes(id));
			if (changedModel || widened) next.consent = change.consent ?? '';
			if (!next.enabled) {
				next.consent = '';
			} else {
				const grant = sourceConsent(key, next, this.embeddings);
				const narrower = !widened && !changedModel && old.consent && old.consent === sourceConsent(key, old, this.embeddings);
				if (sameRef(next.model, builtinRef) || narrower) next.consent = grant;
				if (next.consent && next.consent !== grant) next.consent = '';
			}
			dropped = next.exclude.filter(id => !old.exclude.includes(id));
			restart ||= old.enabled !== next.enabled || changedModel || changedScope || old.consent !== next.consent;
			if (restart || old.archived !== next.archived) this.epochs[key]++;
			return { ...state, [key]: next };
		}, async () => {
			if (restart) await this[key].start(action);
			if (!this[key].config.enabled && key === 'chats') for (const id of dropped) await this.chats.purge(id);
		});
	}

	recipient(route: QueuedModelDestination | undefined, workspace: string) {
		const key = recipientKey(route, workspace);
		return route && key ? digest(JSON.stringify([key, this.settings.communication.credentialIds[route.providerId],
			this.settings.communication.proxyUrl, this.settings.communication.proxyCredentialId])) : '';
	}
	private binding(key: Corpus) {
		const config = this.state[key];
		return digest(JSON.stringify([config.model, this[key].target?.identity, config.exclude, config.excludedMessages, config.archived]));
	}
	stamp(key: Corpus) { return [this.epochs[key], this[key].version].join('/'); }
	capture(route: QueuedModelDestination | undefined, workspace = ''): ReadingSnapshot {
		const state: ReadingSnapshot = { at: Date.now(), recipient: this.recipient(route, workspace) };
		for (const key of corpora) if (this.state[key].enabled) state[key] = this.binding(key);
		return state;
	}
	canRead(source: Corpus, snapshot: ReadingSnapshot) {
		return !this.disposed && this.state[source].enabled && !!snapshot.recipient && snapshot[source] === this.binding(source);
	}

	changed(id: string, remove = false) {
		this.chats.changed(id, remove);
	}

	manage(row: Pick<MemoryRow, 'id' | 'conversationId'>, action: 'exclude' | 'restore' | 'delete' | 'exclude-chat' | 'restore-chat') {
		const { conversationId, id } = row;
		const restore = action === 'restore' || action === 'restore-chat';
		return this.write(state => {
			const old = state.chats;
			const config = { ...old };
			if (action === 'exclude-chat' || action === 'restore-chat') config.exclude = membership(old.exclude, conversationId, !restore);
			else {
				config.excludedMessages = membership(old.excludedMessages, id, action === 'exclude');
				if (action === 'delete') config.deleted = membership(old.deleted, id, true);
			}
			const grant = sourceConsent('chats', config, this.embeddings);
			// 恢复会扩大资料范围：接收方变化后尚未确认时，只能到服务页点“确认授权”。
			if (restore && !this.chats.target?.local && config.enabled && grant && !this.chats.authorized) throw new Error('Restoring memory requires authorization.');
			if (this.chats.authorized) config.consent = grant;
			this.epochs.chats++;
			return { ...state, chats: config };
		}, async () => {
			if (restore) this.chats.changed(conversationId);
			else await this.chats.pruneMessages(conversationId);
		});
	}
}

export function usesModel(ref: EmbeddingRef, key: Corpus, retrieval: Retrieval) {
	return sameRef(ref, retrieval[key].config.model);
}
// Observe committed writes, never pending tokens or the mutable UI transcript.
export function trackConversationChanges(store: ConversationStore, retrieval: Retrieval): ConversationStore {
	return {
		...store, retrieval,
		async append(id, entries, consumption) {
			await store.append(id, entries, consumption);
			if (entries.some(entry => ['messages', 'finish', 'start', 'truncate-from'].includes(entry.type))) retrieval.changed(id);
		},
		async replaceFrom(...args) { await store.replaceFrom(...args); retrieval.changed(args[0]); },
		async setArchived(...args) { await store.setArchived(...args); retrieval.changed(args[0]); },
		async rename(...args) { await store.rename(...args); retrieval.changed(args[0]); },
		async delete(...args) { await store.delete(...args); retrieval.changed(args[0], true); },
		async fork(...args) {
			const fork = await store.fork(...args);
			retrieval.changed(fork.id);
			return fork;
		},
	};
}
