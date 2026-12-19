import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { approvedPlanContent } from '../interaction/chatPlan';
import { isTestConversationTitle, missingDirectAuthorization } from '../tools/conversationTools';
import { nonEmptyText } from '../tools/support/toolInput';
import type { ConversationArguments, ConversationCommit, ConversationOperation, ConversationToolAccess } from '../tools/conversationTools';
import type { ConversationActivity } from './conversationActivity';
import { sameConversation, withConversationMetadata } from './conversationVersion';
import { ConversationPublicationError } from '../types';
import type { ConversationSnapshot, ConversationStore, ConversationSummary, ExecutionMode, Message,
	QueuedModelDestination, RunContext, RunState, SavedRun, TaskRequest, ToolApproval } from '../types';

type Model = RunContext['model'];
type Destination = NonNullable<SavedRun['destination']>;
type EvidenceItem = { role: 'user' | 'assistant'; content: string };
export type ReviewEvidence = { body: string; history?: EvidenceItem[]; route?: QueuedModelDestination; historyDestination?: Destination };
export type ManagedRun = {
	taskId: string; model?: Model; state?: RunState; mode?: ExecutionMode; accepts: boolean;
	route?: QueuedModelDestination; destination?: Destination;
};
export interface Delivery {
	request: TaskRequest;
	model: Model;
	mode: ExecutionMode;
	source: string;
	title: string;
	targetTaskId?: string;
	expectedTurnId?: string;
	route?: QueuedModelDestination;
	activeDestination?: Destination;
	creation?: true;
	evidence?: ReviewEvidence;
}

interface Host {
	store: ConversationStore;
	fork?(id: string, taskId?: string, commit?: ConversationCommit): Promise<ConversationSnapshot>;
	activity: ConversationActivity;
	active(id: string): ManagedRun | undefined;
	mode(id: string): ExecutionMode;
	saveMode(id: string, mode: ExecutionMode, check?: () => void): Promise<void>;
	archive(id: string, archived: boolean, expected?: ConversationSummary, check?: () => void, grouped?: boolean): Promise<void>;
	deleteBatch(targets: ConversationSummary[], signal: AbortSignal, commit?: ConversationCommit): Promise<{ deletedIds: string[]; failure?: string }>;
	rename(id: string, title: string, expected?: ConversationSummary, check?: () => void): Promise<void>;
	selection(model: Model, signal: AbortSignal): Promise<Model>;
	route(model: Model): QueuedModelDestination | undefined;
	routed: boolean;
	deliver(delivery: Delivery, signal: AbortSignal, commit?: ConversationCommit): Promise<{ taskId: string; status: 'started' | 'accepted'; deliveryId?: string }>;
}

const reference = (data: object) => JSON.stringify({ referenceOnly: true, ...data });
const invalidCursor = 'Invalid cursor. Restart from page one.';
const idPattern = /^[a-z0-9][a-z0-9-]{0,127}$/iu;
const short = (value: string, max: number) => value.length <= max ? value : value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';

function id(value: string): string {
	if (!idPattern.test(value)) throw new Error('Invalid conversation or turn ID.');
	return value;
}

function cursor(value: string | undefined, scope: string): number {
	if (value === undefined) return 0;
	if (value.length > 1000) throw new Error(invalidCursor);
	const decoded = Buffer.from(value, 'base64url').toString('utf8');
	const offset = Number(decoded.slice(scope.length + 1));
	if (!decoded.startsWith(scope + '/') || !Number.isSafeInteger(offset) || offset < 0
		|| value !== nextCursor(scope, offset)) throw new Error(invalidCursor);
	return offset;
}

function nextCursor(scope: string, offset: number): string {
	return Buffer.from(scope + '/' + offset).toString('base64url');
}

function title(value: string): string {
	const result = value.trim();
	if (!result || result.length > 120) throw new Error('Enter a title of 1–120 characters.');
	return result;
}

function requestedModel(input: Model | undefined): Model | undefined {
	if (!input) return;
	return { providerId: nonEmptyText(input.providerId, 'providerId'), model: nonEmptyText(input.model, 'model') };
}

export function addressWithin(address: string, base: string): boolean {
	const url = URL.parse(address);
	const root = URL.parse(base);
	return Boolean(url && root && url.origin === root.origin
		&& (url.pathname === root.pathname || url.pathname.startsWith(root.pathname.replace(/\/+$/u, '') + '/')));
}

function sameRecipient(left?: QueuedModelDestination, right?: QueuedModelDestination) {
	return Boolean(left && right && left.baseUrl === right.baseUrl && left.api === right.api && left.fingerprint === right.fingerprint);
}

function directAuthorization(ctx: RunContext, state: RunState | undefined, quoted: string): string {
	const { request } = ctx.task;
	const authorization = quoted.trim();
	const direct = !ctx.subagentId && !request.conversationSource && !request.goalRound
		? approvedPlanContent(request)?.instruction ?? request.instruction : '';
	const steering = state?.messages.some((message) => message.role === 'user' && !message.local && !message.conversationSource
		&& message.id?.startsWith('steer:') && message.taskPrompt && message.content.slice(0, message.taskPrompt.instruction).includes(authorization));
	const userNote = ctx.inbox?.().some((note) => note.from === 'user' && note.text.includes(authorization));
	if (!authorization || !(direct.includes(authorization) || steering || userNote)) {
		throw new Error(missingDirectAuthorization);
	}
	return authorization;
}

function reviewHistory(messages: readonly Message[]): EvidenceItem[] {
	const items: EvidenceItem[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if ((m.role !== 'user' && m.role !== 'assistant') || m.local || m.incomplete || m.conversationSource) continue;
		const source = m.role === 'user' && m.taskPrompt ? m.content.slice(0, m.taskPrompt.instruction) : m.content;
		if (!source.trim()) continue;
		const content = Buffer.from(source).subarray(0, 3600).toString('utf8').replace(/\uFFFD$/u, '');
		items.unshift({ role: m.role, content });
		if (Buffer.byteLength(JSON.stringify(items)) <= 3600) continue;
		let text = content;
		while (text.length && Buffer.byteLength(JSON.stringify(items)) > 3600) {
			text = text.slice(0, -1).replace(/[\uD800-\uDBFF]$/u, '');
			items[0]!.content = text;
		}
		if (!text) items.shift();
		break;
	}
	return items;
}

const invalidDetail = 'Detail ID invalid, expired or from another conversation.';

function detailPrefix(conversationId: string) {
	return 'ReadConversation/' + conversationId + '/detail/';
}

function detailId(prefix: string, key: string) {
	return Buffer.from(prefix + key).toString('base64url');
}

function detailKey(prefix: string, value: string) {
	if (value.length > 8192) throw new Error(invalidDetail);
	const decoded = Buffer.from(value, 'base64url').toString('utf8');
	if (!decoded.startsWith(prefix) || Buffer.from(decoded).toString('base64url') !== value) throw new Error(invalidDetail);
	return decoded.slice(prefix.length);
}

function readItems(run: SavedRun, outputs: boolean, max: number, prefix: string) {
	return run.state.messages.flatMap((message, index): { detailId: string }[] => {
		if (message.role === 'system' || message.local || (!outputs && message.role === 'tool')) return [];
		const key = 'message/' + run.state.taskId + '/' + index;
		const source = message.conversationSource;
		const text = message.content || message.role !== 'assistant' ? [{
			role: message.role, content: short(message.content, max), detailId: detailId(prefix, key),
			source: source && { conversationId: source.conversationId, title: source.title, sideChat: source.sideChat },
			...(message.role === 'tool' && { callId: message.toolCallId, tool: message.toolName, isError: message.isError }),
			...(message.incomplete && { incomplete: true }),
		}] : [];
		return [...text, ...(message.toolCalls ?? []).map(({ id, name, input }, call) => ({
			role: 'tool-call', id, name, input: short(JSON.stringify(input) ?? '', max), detailId: detailId(prefix, key + '/' + call),
		}))];
	});
}

function readMessageDetail(runs: SavedRun[], key: string, offset: number, max: number) {
	const match = /^message\/([^/]+)\/(\d+)(?:\/(\d+))?$/u.exec(key);
	if (!match) throw new Error(invalidDetail);
	const [, turnId, index, callIndex] = match;
	const messages = runs.find(({ state }) => state.taskId === turnId)?.state.messages;
	const message = messages?.[Number(index)];
	if (!message || message.role === 'system' || message.local) throw new Error(invalidDetail);
	const call = callIndex === undefined ? undefined : message.toolCalls?.[Number(callIndex)];
	if (callIndex !== undefined && !call) throw new Error(invalidDetail);
	const value = call ? { call, result: messages?.find(({ toolCallId }) => toolCallId === call.id) } : message;
	const serialized = JSON.stringify(value);
	if (!offset && serialized.length <= max) return { kind: call ? 'tool-call' : 'message', detail: value };
	let content = serialized.slice(offset, offset + max);
	if (offset + max < serialized.length && /[\uD800-\uDBFF]$/u.test(content)) {
		content = content.length > 1 ? content.slice(0, -1) : serialized.slice(offset, offset + 2);
	}
	const end = offset + content.length;
	return { kind: call ? 'tool-call' : 'message', encoding: 'json', content, offset, nextOffset: end < serialized.length ? end : undefined };
}

function withLiveRun(runs: SavedRun[], live?: RunState) {
	const index = runs.findIndex((run) => run.state.taskId === live?.taskId);
	if (live && index >= 0) runs[index] = { ...runs[index]!, state: live };
	return runs;
}

export function createConversationManagement(host: Host) {
	const { store, activity } = host;
	const rowStatus = (run: ManagedRun | undefined, saved?: ConversationSnapshot) =>
		run?.state?.status ?? (run ? 'running' : saved?.runs.at(-1)?.state.status ?? 'idle');

	async function target(id: string, source?: string, rows?: ConversationSummary[]) {
		let recovered: Promise<ConversationSummary | undefined> | undefined;
		const snapshot = await store.load(id, rows ? undefined : value => { recovered = value; });
		const summary = rows ? rows.find(row => row.id === id) : await recovered ?? (await store.list(id)).find(row => row.id === id);
		const active = host.active(id);
		if (!summary && !active && !snapshot.emptySaved && id !== source) throw new Error('Conversation not found.');
		return { summary, snapshot, active, title: summary?.title ?? 'Untitled conversation' };
	}

	const routeLabel = (model: Model, route?: QueuedModelDestination) =>
		route ? `${model.providerId} / ${model.model} · ${route.baseUrl}` : `${model.providerId} / ${model.model}`;

	return (ctx: RunContext, current: () => RunState | undefined, options: {
		sideParent?: string; parentModel?: Model; resume?: boolean; readOnly?: boolean; actualDestination(): Destination | undefined;
		sideHistory?(): readonly Message[];
	}): ConversationToolAccess => {
		const source = options.sideParent ?? ctx.task.request.conversationId;
		// 只在本次任务内保留带版本的目标。游标引用这里的快照，不能用自造偏移量跳到实时列表。
		const selections = new Map<string, { scope: string; rows: ConversationSummary[] }>();
		const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
		function selection(key: string) {
			const result = selections.get(key);
			if (!result) throw new Error('Selection expired or unavailable. Request a fresh list.');
			return result;
		}
		const allowed = (name: string) => !ctx.task.request.intent && !options.resume && !options.readOnly
			&& (!options.sideParent || name === 'SendConversationMessage' || name === 'CreateConversation')
			&& ((name !== 'DeleteConversation' && name !== 'ArchiveConversations') || (!ctx.subagentId && !ctx.task.request.conversationSource && !ctx.task.request.subagentNotice));
		const independent = (run: ConversationOperation['run']): ConversationOperation => ({ independent: true, run });
		function delegate(approval: ToolApproval, run: ConversationOperation['run']): ConversationOperation {
			return { ...(ctx.permissions.executionMode === 'full-access' ? { independent: true } : { approval }), run };
		}
		function check(name: string) {
			ctx.signal.throwIfAborted();
			if (!allowed(name)) throw new Error('Conversation tools unavailable for this task.');
		}
		return {
			allows: allowed,
			async prepare(...[name, args, commit]: [...ConversationArguments, commit?: ConversationCommit]): Promise<ConversationOperation> {
				check(name);
				const publicationFailure = (error: unknown): never => {
					if (error instanceof ConversationPublicationError) {
						commit?.record({ kind: 'publication', id: error.id, operation: name === 'ForkConversation' ? 'fork' : 'create', status: error.status });
						activity.indexChanged(error.id);
					}
					throw error;
				};
				if (name === 'ListConversations') {
					const limit = args.limit ?? 10;
					const tests = args.test_candidates === true;
					const archived = tests && args.archived === undefined ? undefined : args.archived === true;
					const filter = args.title_contains === undefined ? '' : normalize(title(nonEmptyText(args.title_contains, 'title_contains')));
					const scope = name + '/' + (tests ? 'test/' : '') + (archived ?? 'all')
						+ (filter ? '/' + createHash('sha256').update(filter).digest('hex') : '');
					const [key, token, extra] = args.cursor?.split('.') ?? [randomUUID()];
					if (!key || extra !== undefined || (args.cursor !== undefined && !token)) throw new Error(invalidCursor);
					const offset = cursor(token, scope);
					return independent(async () => {
						check(name);
						const saved = token ? selection(key) : undefined;
						if (saved && saved.scope !== scope) throw new Error(invalidCursor);
						const rows = saved?.rows ?? (await store.list(undefined, { signal: ctx.signal })).filter((row) =>
							(archived === undefined || Boolean(row.archived) === archived)
							&& (!filter || normalize(row.title).includes(filter))
							&& (!tests || (row.id.toLowerCase() !== source.toLowerCase() && isTestConversationTitle(row.title))));
						if (!saved) {
							if (selections.size >= 8) selections.delete(selections.keys().next().value!);
							selections.set(key, { scope, rows });
						}
						const items = rows.slice(offset, offset + limit).map((row) => ({
							id: row.id, title: row.title, updatedAt: row.updatedAt,
							...(tests && { archived: Boolean(row.archived) }),
							status: host.active(row.id)?.state?.status ?? (host.active(row.id) ? 'running' : row.status ?? 'idle'),
						}));
						const excludedCurrent = Number(rows.some(row => row.id.toLowerCase() === source.toLowerCase()));
						return reference({ conversations: items, total: rows.length, excludedCurrent, selection: key, ...(tests && { totalCandidates: rows.length,
							candidateBasis: 'Only conversations explicitly marked as tests in the title are listed.' }),
							nextCursor: offset + items.length < rows.length ? key + '.' + nextCursor(scope, offset + items.length) : undefined });
					});
				}
				if (name === 'ReadConversation') {
					const targetId = id(nonEmptyText(args.conversation_id, 'conversation_id'));
					const scope = name + '/' + targetId;
					const prefix = detailPrefix(targetId);
					const turnLimit = args.turn_limit ?? 1;
					const itemLimit = args.item_limit ?? 32;
					const max = args.max_chars ?? 2000;
					if (args.detail_id !== undefined) {
						if (args.cursor !== undefined || args.item_cursor !== undefined) throw new Error('Use offset to continue reading details.');
						const locator = nonEmptyText(args.detail_id, 'detail_id');
						const key = detailKey(prefix, locator);
						const start = args.offset ?? 0;
						return independent(async () => {
							check(name);
							if (key.startsWith('path/')) {
								if (!store.readDetail) throw new Error('Storage has no separate conversation directory.');
								const path = key.slice('path/'.length);
								const result = await store.readDetail(targetId, path, start, { entries: itemLimit, bytes: max }, ctx.signal);
								if (result.kind === 'directory') {
									return reference({ id: targetId, detailId: locator, path, ...result, entries: result.entries.map((entry) => ({
										...entry, detailId: detailId(prefix, 'path/' + (path ? path + '/' : '') + entry.name),
									})) });
								}
								return reference({ id: targetId, detailId: locator, path, ...result });
							}
							const found = await target(targetId, source);
							const runs = withLiveRun([...found.snapshot.runs], found.active?.state);
							const run = runs.find(({ state }) => state.taskId === key.split('/')[1]);
							const workspace = ctx.task.request.workspace?.mode === 'directory' || run?.request.workspace?.mode === 'directory'
								? run?.request.workspace?.path ?? ctx.vaultRoot ?? ctx.cwd : undefined;
							return reference({ id: targetId, detailId: locator, workspace, ...readMessageDetail(runs, key, start, max) });
						});
					}
					if (args.offset !== undefined) throw new Error('offset requires a detail ID.');
					if (args.cursor !== undefined && args.item_cursor !== undefined) throw new Error('Select one cursor.');
					const offset = cursor(args.cursor, scope);
					return independent(async () => {
						const found = await target(targetId, source);
						const runs = withLiveRun([...found.snapshot.runs], found.active?.state);
						let ordered = runs.reverse();
						let itemOffset = 0;
						if (args.item_cursor !== undefined) {
							const value = nonEmptyText(args.item_cursor, 'item_cursor');
							if (value.length > 1000) throw new Error(invalidCursor);
							const turnId = Buffer.from(value, 'base64url').toString('utf8').split('/').at(-2);
							const selected = ordered.find((run) => run.state.taskId === turnId);
							if (!selected) throw new Error(invalidCursor);
							itemOffset = cursor(value, scope + '/' + selected.state.taskId);
							ordered = [selected];
						}
						const turns = [];
						let remaining = 40_000;
						for (const run of ordered.slice(offset, offset + turnLimit)) {
							const items = readItems(run, args.include_outputs === true, max, prefix);
							const end = Math.max(0, items.length - itemOffset);
							const page: object[] = [];
							for (let index = end - 1; index >= 0 && page.length < itemLimit; index--) {
								const item = items[index]!;
								const { detailId: locator, ...preview } = item;
								const size = JSON.stringify(preview).length;
								if (size > remaining && page.length) break;
								if (size > remaining && turns.length) break;
								page.unshift(size > remaining ? { preview: short(JSON.stringify(preview), remaining - 200), detailId: locator } : item);
								remaining -= Math.min(size, remaining);
							}
							if (!page.length && end && turns.length) break;
							turns.push({ id: run.state.taskId, status: run.state.status, messages: page,
								...(ctx.task.request.workspace?.mode === 'directory' || run.request.workspace?.mode === 'directory'
									? { workspace: run.request.workspace?.path ?? ctx.vaultRoot ?? ctx.cwd } : {}),
								nextItemCursor: end > page.length ? nextCursor(scope + '/' + run.state.taskId, itemOffset + page.length) : undefined });
							if (remaining < 1000) break;
						}
						return reference({ id: targetId, title: found.title, status: rowStatus(found.active, found.snapshot), turns,
							detailsId: store.readDetail && detailId(prefix, 'path/'),
							nextCursor: args.item_cursor === undefined && offset + turns.length < ordered.length ? nextCursor(scope, offset + turns.length) : undefined });
					});
				}
				if (name === 'WaitConversations') {
					const ids = args.conversation_ids;
					if (new Set(ids.map((key) => key.toLowerCase())).size !== ids.length) throw new Error('Specify 1–8 unique conversation IDs.');
					if (ids.some((key) => key.toLowerCase() === source.toLowerCase())) throw new Error('Cannot wait for the current conversation.');
					const timeout = args.timeout_ms ?? 120_000;
					return independent(async () => {
						const initial = await Promise.all(ids.map(async (key) => {
							try {
								const found = await target(id(key));
								return { id: key, title: found.title, taskId: found.active?.taskId, status: rowStatus(found.active, found.snapshot) };
							} catch (error) { return { id: key, error: error instanceof Error ? error.message : String(error) }; }
						}));
						const ready = () => initial.some((row) => {
							const running = host.active(row.id);
							return !row.taskId || running?.taskId !== row.taskId || running.state?.status === 'awaiting-approval';
						});
						let timedOut = false;
						if (timeout && !ready()) await new Promise<void>((resolve, reject) => {
							const cleanup = () => { clearTimeout(timer); unlisten(); ctx.signal.removeEventListener('abort', cancel); };
							const done = () => { cleanup(); resolve(); };
							const cancel = () => { cleanup(); reject(ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('Stopped waiting for conversation.')); };
							const unlisten = activity.subscribe(() => { if (ready()) done(); });
							const timer = setTimeout(() => { timedOut = true; done(); }, timeout);
							ctx.signal.addEventListener('abort', cancel, { once: true });
							if (ctx.signal.aborted) cancel();
						});
						return reference({ timedOut, conversations: await Promise.all(initial.map(async (row) => {
							if (row.error) return row;
							try {
								const current = await target(row.id);
								return { id: row.id, title: current.title, status: rowStatus(current.active, current.snapshot), taskId: current.active?.taskId };
							} catch { return { id: row.id, error: 'Conversation unavailable.' }; }
						})) });
					});
				}
				if (name === 'DeleteConversation') {
					const legacy = 'conversation_id' in args;
					const ids = legacy ? [id(nonEmptyText(args.conversation_id, 'conversation_id'))] : args.conversation_ids.map(id);
					const keys = new Set(ids.map((value) => value.toLowerCase()));
					if (keys.has(source.toLowerCase())) throw new Error('Cannot delete the current conversation.');
					if (keys.size !== ids.length) throw new Error('Duplicate IDs in deletion list.');
					const rows = new Map<string, ConversationSummary>();
					for (const row of await store.list(ids.length === 1 ? ids[0] : undefined)) rows.set(row.id, row);
					const targets = ids.map((key) => {
						const row = rows.get(key);
						if (!row) throw new Error(`Conversation ${key} not found in this vault.`);
						if (ctx.testCleanup && !isTestConversationTitle(row.title)) throw new Error('A conversation in the deletion list no longer has an explicit test marker.');
						return row;
					});
					return delegate({ title: targets.length === 1 ? 'Delete conversation' : `Delete ${targets.length} conversations`,
						target: targets.map((row) => `${JSON.stringify(row.title)} · ${row.id}${row.archived ? ' (archived)' : ''}`).join('\n'),
						effects: ['vault-write'], reason: 'Permanently delete all messages, subagents, plans and backups in these conversations. This cannot be undone.' }, async () => {
						check(name);
						const { deletedIds, failure } = await host.deleteBatch(targets, ctx.signal, commit);
						if (failure) return { content: reference({ deletedIds, failure }), isError: true };
						return legacy ? reference({ id: ids[0], deleted: true }) : reference({ deletedIds });
					});
				}
				if (name === 'ArchiveConversations') {
					const { archived, conversation_ids: ids } = args;
					if ([args.all, args.title_contains, ids, args.selection].filter(value => value !== undefined).length !== 1) {
						throw new Error('Choose exactly one explicit scope: all=true, title_contains, conversation_ids or selection.');
					}
					const requested = ids && new Set(ids.map(id));
					if (requested && requested.size !== ids.length) throw new Error('Duplicate conversation IDs.');
					const filter = args.title_contains === undefined ? '' : normalize(title(args.title_contains));
					const matches = (row: ConversationSummary) => (!filter || normalize(row.title).includes(filter))
						&& (!requested || requested.has(row.id));
					const rows = args.selection !== undefined ? selection(args.selection).rows
						: (await store.list(undefined, { signal: ctx.signal })).filter(matches);
					if (requested && requested.size !== rows.length) throw new Error('Unknown conversation ID. Check the entire list.');
					const others = rows.filter(row => row.id.toLowerCase() !== source.toLowerCase());
					const targets = others.filter(row => Boolean(row.archived) !== archived);
					const action = archived ? 'Archive' : 'Unarchive';
					// 直接报告实际需要变更的数量，避免把范围内的当前对话或已达目标项误报为待处理。
					const facts = { archived, targeted: targets.length, excludedCurrent: rows.length - others.length,
						alreadySet: others.length - targets.length };
					const apply = async () => {
						const changed: string[] = [];
						const failed: string[] = [];
						const errors: { id: string; reason: string }[] = [];
						const verify = () => { check(name); commit?.check(); };
						verify();
						if (targets.length) commit?.record({ kind: 'archive', archived, total: targets.length, ids: changed, failed });
						try {
							for (const row of targets) {
								verify();
								try {
									await host.archive(row.id, archived, row, verify, true);
									changed.push(row.id);
								} catch (error) {
									verify();
									failed.push(row.id);
									if (errors.length < 10) errors.push({ id: row.id, reason: short(error instanceof Error ? error.message : 'Update failed.', 240) });
								}
							}
						} finally {
							if (targets.length) activity.indexChanged();
						}
						verify();
						const latest = await store.list(undefined, { signal: ctx.signal });
						verify();
						const current = new Map(latest.map(row => [row.id, row]));
						const missing = others.filter(row => !current.has(row.id) || Boolean(current.get(row.id)!.archived) !== archived);
						const previous = new Set(rows.map(row => row.id));
						const additional = args.selection !== undefined || requested ? 0 : latest.filter(row => !previous.has(row.id)
							&& row.id.toLowerCase() !== source.toLowerCase() && matches(row) && Boolean(row.archived) !== archived).length;
						const remaining = args.all ? latest.filter(row => row.id.toLowerCase() !== source.toLowerCase()
							&& Boolean(row.archived) !== archived).length : undefined;
						const content = reference({ ...facts, changed: changed.length, failed: failed.length, errors,
							...(args.all && (archived ? { remainingUnarchivedOthers: remaining } : { remainingArchivedOthers: remaining })),
							unverified: missing.length, unverifiedIds: missing.slice(0, 10).map(row => row.id), newMatches: additional,
							verified: !failed.length && !missing.length && !additional });
						return failed.length || missing.length || additional ? { content, isError: true as const } : content;
					};
					return delegate({ title: action + ' ' + targets.length + ' conversations',
						target: targets.map(row => JSON.stringify(row.title) + ' · ' + row.id).join('\n') || 'No changes',
						after: action + ' the listed conversations only.', effects: ['vault-write'] }, apply);
				}
				if (name === 'UpdateConversation') {
					const targetId = args.conversation_id === undefined ? source : id(nonEmptyText(args.conversation_id, 'conversation_id'));
					if (args.title === undefined && args.archived === undefined) throw new Error('Specify conversation fields to change.');
					const nextTitle = args.title === undefined ? undefined : title(nonEmptyText(args.title, 'title'));
					const archive = args.archived;
					if (archive === true && targetId.toLowerCase() === source.toLowerCase()) throw new Error('Cannot archive the current conversation.');
					const { summary, title: currentTitle } = await target(targetId, source);
					return delegate({ title: 'Update conversation', target: `${JSON.stringify(currentTitle)} · ${targetId}`,
						after: [nextTitle === undefined ? '' : `New title: ${JSON.stringify(nextTitle)}`,
							archive === undefined ? '' : archive ? 'Archive conversation' : 'Unarchive conversation'].filter(Boolean).join('\n'), effects: ['vault-write'] }, async () => {
						check(name);
						let latest: ConversationSummary | undefined;
						if (summary) {
							latest = (await store.list(targetId)).find(row => row.id === targetId);
							// 本轮审批也会写入来源会话。其他会话应严格保持审批时的版本。
							if (!latest || latest.title !== summary.title || latest.archived !== summary.archived
								|| (targetId.toLowerCase() !== source.toLowerCase() && !sameConversation(latest, summary))) {
								throw new Error('Conversation changed during approval. Recheck.');
							}
						}
						if (archive !== undefined) {
							commit?.check();
							await host.archive(targetId, archive, latest, commit?.check);
							commit?.record({ kind: 'conversation', id: targetId, archived: archive,
								...(nextTitle !== undefined && { pending: 'rename' }) });
							if (latest && nextTitle !== undefined) latest = withConversationMetadata(latest, { archived: archive ? true : undefined });
						}
						if (nextTitle !== undefined) {
							commit?.check();
							await host.rename(targetId, nextTitle, latest, commit?.check);
							commit?.record({ kind: 'conversation', id: targetId, archived: archive, renamed: true });
						}
						return reference({ id: targetId, ...(nextTitle !== undefined && { title: nextTitle }),
							...(archive !== undefined && { archived: archive }) });
					});
				}
				if (name === 'ForkConversation') {
					const targetId = args.conversation_id === undefined ? source : id(nonEmptyText(args.conversation_id, 'conversation_id'));
					const found = await target(targetId, source);
					const saved = found.snapshot.runs.filter((run) => run.finalized && run.state.taskId !== found.active?.taskId);
					const explicit = args.through_turn_id === undefined ? undefined : id(nonEmptyText(args.through_turn_id, 'through_turn_id'));
					const boundary = explicit ? saved.find((run) => run.state.taskId === explicit) : saved.at(-1);
					if (explicit && !boundary) throw new Error('Fork turn missing or unfinished.');
					return delegate({ title: 'Fork conversation', target: `${found.title} · ${targetId}`, destination: 'Current vault',
						after: boundary ? `Copy through turn ${boundary.state.taskId}` : 'Create empty fork' }, async () => {
						check(name);
						commit?.check();
						const fork = await (host.fork ? host.fork(targetId, boundary?.state.taskId, commit)
							: store.fork(targetId, boundary?.state.taskId, commit?.check)).catch(publicationFailure);
						const created = { kind: 'conversation', id: fork.id, forked: true } as const;
						commit?.record({ ...created, pending: 'mode' });
						try {
							commit?.check();
							await host.saveMode(fork.id, host.mode(targetId), commit?.check);
							commit?.record(created);
						} finally { activity.indexChanged(fork.id); }
						return reference({ id: fork.id, source: targetId, status: 'idle', throughTurnId: boundary?.state.taskId });
					});
				}

				const creation = name === 'CreateConversation';
				const side = Boolean(options.sideParent);
				const body = nonEmptyText(args.message, 'message');
				if (Buffer.byteLength(body) > 4000) throw new Error('Content exceeds 4000 UTF-8 bytes.');
				const userAuthorization = creation ? undefined : directAuthorization(ctx, current(), args.authorization);
				let rows: ConversationSummary[] | undefined;
				let targetId: string;
				if (creation) targetId = randomUUID();
				else if (args.conversation_title !== undefined) {
					if (args.conversation_id !== undefined) throw new Error('Supply the target ID or title, never both.');
					const wanted = nonEmptyText(args.conversation_title, 'conversation_title').trim();
					rows = await store.list();
					const matches = rows.filter((row) => row.title === wanted);
					if (matches.length > 1) throw new Error('Multiple conversations share the title. Use the ID.');
					if (!matches.length) throw new Error('No conversation with this title in the vault.');
					targetId = matches[0]!.id;
				} else if (args.conversation_id !== undefined) targetId = id(nonEmptyText(args.conversation_id, 'conversation_id'));
				else if (side) targetId = source;
				else throw new Error('Specify target ID or exact title.');
				const found = creation ? undefined : await target(targetId, source, rows);
				if (found?.summary?.archived) throw new Error('Unarchive the target first.');
				const active = found?.active;
				if (active && (!active.accepts || !active.model)) throw new Error('Target cannot accept steering now.');
				const override = requestedModel(args.model);
				const candidate = active?.model ?? override ?? (creation ? ctx.model : found?.snapshot.runs.at(-1)?.model
					?? (side && targetId === source ? options.parentModel ?? ctx.model : undefined));
				if (!candidate) throw new Error(side ? 'Target has not used a model. Open it and send a message first.'
					: 'Target lacks a previous model. Specify an available model.');
				if (active && override && (override.model !== candidate.model || override.providerId !== candidate.providerId)) {
					throw new Error('Cannot change the model of a running turn.');
				}
				const model = await host.selection(candidate, ctx.signal);
				const route = host.route(model);
				if (host.routed && !route) throw new Error('Cannot verify model destination.');
				const label = creation ? args.title === undefined ? title(body.replace(/\s+/gu, ' ').slice(0, 80)) : title(nonEmptyText(args.title, 'title'))
					: found?.title ?? 'Untitled conversation';
				const mode = active?.mode ?? (creation ? ctx.permissions.executionMode ?? 'ask' : host.mode(targetId));
				const origin = await target(source, source, rows);
				const conversationSource = { conversationId: source, title: origin.title,
					...(options.sideParent && { sideChat: true as const, sideChatId: ctx.task.request.conversationId }) };
				const sourceDestination = options.actualDestination();
				const history = mode === 'auto-review' && sourceDestination && sameRecipient(sourceDestination.route, route)
					? reviewHistory(options.sideHistory?.() ?? [...(ctx.history ?? []), ...(current()?.messages ?? [])]) : [];
				const evidence = mode === 'auto-review' ? { body, route,
					...(history.length && { history, historyDestination: sourceDestination }),
				} : undefined;
				const destination = routeLabel(model, route);
				const approval = { title: creation ? 'Create and start conversation' : 'Send message to conversation', target: `${label} · ${targetId}`,
					destination, after: body, ...(userAuthorization && { userAuthorization }) };
				return delegate(approval, async () => {
					check(name);
					const result = await host.deliver({ request: { conversationId: targetId, instruction: body, refs: [], conversationSource },
						model, mode, source, title: label, targetTaskId: active?.taskId, expectedTurnId: found?.snapshot.runs.at(-1)?.state.taskId, route, activeDestination: active?.destination,
						evidence, ...(creation && { creation: true }) }, ctx.signal, commit).catch(publicationFailure);
					return reference({ id: targetId, ...result });
				});
			},
		};
	};
}
