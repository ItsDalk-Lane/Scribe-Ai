import type { ConversationStore, Message, NoteRef } from '../../types';
import { isCachedImagePath, isGeneratedMediaCachePath } from './paths';

type DraftStore = Pick<ConversationStore, 'list' | 'cacheDrafts'>;
type Drafts = NonNullable<ConversationStore['cacheDrafts']>;
const legacyDrafts = new WeakMap<DraftStore, Drafts>();

function draftsFor(store: DraftStore) {
	if (store.cacheDrafts) return store.cacheDrafts;
	let drafts = legacyDrafts.get(store);
	if (!drafts) legacyDrafts.set(store, drafts = new Set());
	return drafts;
}

export function retainDraftImages(store: DraftStore, owner: string | null, refs: NoteRef[]): () => void {
	const drafts = draftsFor(store);
	const draft = { owner: owner ?? '', refs: refs.filter(ref => ref.pastedImage || isCachedImagePath(ref.path) || isGeneratedMediaCachePath(ref.path)) };
	if (draft.refs.length) drafts.add(draft);
	return () => { drafts.delete(draft); };
}

export function draftImagePaths(store: DraftStore, owner: string) {
	const paths = new Set<string>();
	for (const draft of draftsFor(store)) if (draft.owner === owner) addRefs(paths, draft.refs);
	return paths;
}

function addRefs(found: Set<string>, refs?: NoteRef[]) {
	for (const ref of refs ?? []) if (isCachedImagePath(ref.path) || isGeneratedMediaCachePath(ref.path)) found.add(ref.path);
}

function addMessages(found: Set<string>, messages: Message[], keepTool: boolean) {
	for (const { imageRefs, generatedMedia, execution } of messages) {
		const saved = execution?.externalRequest?.saved;
		if (saved && isGeneratedMediaCachePath(saved.path)) found.add(saved.path);
		for (const ref of imageRefs ?? []) {
			if ((ref.kind === 'pasted' || (keepTool && ref.kind === 'tool')) && isCachedImagePath(ref.path)) found.add(ref.path);
		}
		for (const { path } of generatedMedia ?? []) if (isGeneratedMediaCachePath(path)) found.add(path);
	}
}

export async function savedImagePaths(store: Pick<ConversationStore, 'load' | 'loadGoal' | 'mediaVideoHistory' | 'subagentThreads' | 'assetReferences'>, id: string): Promise<Set<string>> {
	const found = new Set<string>();
	const [saved, goal, videoJobs] = await Promise.all([store.load(id), store.loadGoal(id), store.mediaVideoHistory?.list(id)]);
	for (const { media, pendingMedia } of videoJobs ?? []) {
		const path = (media ?? pendingMedia)?.path;
		if (path && isGeneratedMediaCachePath(path)) found.add(path);
	}
	addRefs(found, goal?.refs);
	for (const { request } of saved.queue ?? []) addRefs(found, request.refs);
	for (const run of saved.runs) {
		addRefs(found, run.request.refs);
		addMessages(found, run.state.messages, !run.finalized);
	}
	const records = [...saved.subagents ?? []];
	for (const { agentId, record } of saved.subagents ?? []) if (record.kind === 'create') {
		records.push(...await store.subagentThreads.read(id, agentId));
	}
	for (const { record } of records) {
		if (record.kind === 'schedule') addRefs(found, record.task.request.refs);
		if (record.kind === 'create') addMessages(found, record.history ?? [], true);
		if (record.kind !== 'run') continue;
		const entry = record.entry;
		if (entry.type === 'start') addRefs(found, entry.task.request.refs);
		if (entry.type === 'messages') addMessages(found, entry.messages, true);
	}
	return found;
}

export async function retainedImagePaths(store: DraftStore & Pick<ConversationStore, 'load' | 'loadGoal' | 'mediaVideoHistory' | 'subagentThreads' | 'assetReferences' | 'cacheReferences'>, deleting?: string) {
	const snapshot = await store.cacheReferences?.(deleting);
	const found = snapshot?.paths ?? new Set<string>();
	if (!snapshot) for (const { id } of await store.list()) {
		if (id.toLowerCase() === deleting?.toLowerCase()) continue;
		for (const path of await savedImagePaths(store, id)) found.add(path);
		for (const path of await store.assetReferences?.(id) ?? []) found.add(path);
	}
	const includeDrafts = () => {
		for (const draft of draftsFor(store)) if (draft.owner.toLowerCase() !== deleting?.toLowerCase()) addRefs(found, draft.refs);
	};
	includeDrafts();
	// 异步扫描结束到实际删除之间可能刚收到新草稿或新提交。最后一次检查不再让出执行权。
	return Object.assign(found, { recheck: () => { snapshot?.recheck(); includeDrafts(); } });
}
