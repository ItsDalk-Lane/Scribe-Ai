import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { approvedPlanContent } from '../interaction/chatPlan';
import { isTestConversationTitle } from '../tools/conversationTools';
import { fileToolInput, requiredText } from '../tools/support/fileAccess';
import type { ConversationToolAccess, ConversationToolName } from '../tools/conversationTools';
import type { ConversationActivity } from './conversationActivity';
import { sameConversation, withConversationMetadata } from './conversationVersion';
import type { ConversationSnapshot, ConversationStore, ConversationSummary, ExecutionMode, Message, PreparedTool,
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
	fork?(id: string, taskId?: string): Promise<ConversationSnapshot>;
	activity: ConversationActivity;
	active(id: string): ManagedRun | undefined;
	mode(id: string): ExecutionMode;
	saveMode(id: string, mode: ExecutionMode): Promise<void>;
	archive(id: string, archived: boolean, expected?: ConversationSummary): Promise<void>;
	deleteBatch(targets: ConversationSummary[], signal: AbortSignal): Promise<{ deletedIds: string[]; failure?: string }>;
	rename(id: string, title: string, expected?: ConversationSummary): Promise<void>;
	selection(model: Model, signal: AbortSignal): Promise<Model>;
	route(model: Model): QueuedModelDestination | undefined;
	routed: boolean;
	deliver(delivery: Delivery, signal: AbortSignal): Promise<{ taskId: string; status: 'started' | 'accepted'; deliveryId?: string }>;
}

const reference = (data: object) => JSON.stringify({ referenceOnly: true, ...data });
const invalidCursor = '分页游标无效，请从第一页重新读取。';
const idPattern = /^[a-z0-9][a-z0-9-]{0,127}$/iu;
const short = (value: string, max: number) => value.length <= max ? value : value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';

function id(value: string): string {
	if (!idPattern.test(value)) throw new Error('对话或轮次编号无效。');
	return value;
}

function cursor(value: unknown, scope: string): number {
	if (value === undefined) return 0;
	if (typeof value !== 'string' || value.length > 1000) throw new Error(invalidCursor);
	const decoded = Buffer.from(value, 'base64url').toString('utf8');
	const offset = Number(decoded.slice(scope.length + 1));
	if (!decoded.startsWith(scope + '/') || !Number.isSafeInteger(offset) || offset < 0
		|| value !== nextCursor(scope, offset)) throw new Error(invalidCursor);
	return offset;
}

function nextCursor(scope: string, offset: number): string {
	return Buffer.from(scope + '/' + offset).toString('base64url');
}

function count(value: unknown, min: number, max: number, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error('数量或时限超出范围。');
	return value;
}

function title(value: string): string {
	const result = value.trim();
	if (!result || result.length > 120) throw new Error('请输入 1 至 120 个字符的对话名称。');
	return result;
}

function requestedModel(value: unknown): Model | undefined {
	if (value === undefined) return;
	const input = fileToolInput(value, ['providerId', 'model']);
	return { providerId: requiredText(input, 'providerId'), model: requiredText(input, 'model') };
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

function directAuthorization(ctx: RunContext, state: RunState | undefined, input: Record<string, unknown>): string {
	const { request } = ctx.task;
	const authorization = typeof input.authorization === 'string' ? input.authorization.trim() : '';
	const direct = !ctx.subagentId && !request.conversationSource && !request.goalRound
		? approvedPlanContent(request)?.instruction ?? request.instruction : '';
	const steering = state?.messages.some((message) => message.role === 'user' && !message.local && !message.conversationSource
		&& message.id?.startsWith('steer:') && message.taskPrompt && message.content.slice(0, message.taskPrompt.instruction).includes(authorization));
	const userNote = ctx.inbox?.().some((note) => note.from === 'user' && note.text.includes(authorization));
	if (!authorization || !(direct.includes(authorization) || steering || userNote)) {
		throw new Error('此投递需要用户在本轮聊天中直接授权目标和要发送的内容。请先询问用户，等用户确认后引用其授权原文。');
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

const invalidDetail = '详情编号无效、已失效或不属于目标对话。';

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
		if (!summary && !active && !snapshot.emptySaved && id !== source) throw new Error('目标对话不存在。');
		return { summary, snapshot, active, title: summary?.title ?? '未命名对话' };
	}

	const routeLabel = (model: Model, route?: QueuedModelDestination) =>
		route ? `${model.providerId} / ${model.model} · ${route.baseUrl}` : `${model.providerId} / ${model.model}`;

	return (ctx: RunContext, current: () => RunState | undefined, options: {
		sideParent?: string; parentModel?: Model; resume?: boolean; readOnly?: boolean; actualDestination(): Destination | undefined;
		sideHistory?(): readonly Message[];
	}): ConversationToolAccess => {
		const source = options.sideParent ?? ctx.task.request.conversationId;
		const allowed = (name: string) => !ctx.task.request.intent && !options.resume && !options.readOnly
			&& (!options.sideParent || name === 'SendConversationMessage' || name === 'CreateConversation')
			&& (name !== 'DeleteConversation' || (!ctx.subagentId && !ctx.task.request.conversationSource && !ctx.task.request.subagentNotice));
		const independent = (run: PreparedTool['run']): PreparedTool => ({ independent: true, run });
		function delegate(approval: ToolApproval, run: PreparedTool['run']): PreparedTool {
			return { ...(ctx.permissions.executionMode === 'full-access' ? { independent: true } : { approval }), run };
		}
		function check(name: string) {
			ctx.signal.throwIfAborted();
			if (!allowed(name)) throw new Error('当前任务无法调用对话工具。');
		}
		return {
			allows: allowed,
			async prepare(name: ConversationToolName, input: unknown): Promise<PreparedTool> {
				check(name);
				if (name === 'ListConversations') {
					const args = fileToolInput(input, ['limit', 'cursor', 'archived', 'test_candidates', 'title_contains']);
					const limit = count(args.limit, 1, 50, 10);
					if (args.archived !== undefined && typeof args.archived !== 'boolean') throw new Error('归档筛选必须为布尔值。');
					if (args.test_candidates !== undefined && typeof args.test_candidates !== 'boolean') throw new Error('测试对话筛选必须为布尔值。');
					const tests = args.test_candidates === true;
					const archived = tests && args.archived === undefined ? undefined : args.archived === true;
					const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
					const filter = args.title_contains === undefined ? '' : normalize(title(requiredText(args, 'title_contains')));
					const scope = name + '/' + (tests ? 'test/' : '') + (archived ?? 'all')
						+ (filter ? '/' + createHash('sha256').update(filter).digest('hex') : '');
					const offset = cursor(args.cursor, scope);
					return independent(async () => {
						const rows = (await store.list()).filter((row) => (archived === undefined || Boolean(row.archived) === archived)
							&& (!filter || normalize(row.title).includes(filter))
							&& (!tests || (row.id.toLowerCase() !== source.toLowerCase() && isTestConversationTitle(row.title))));
						const items = rows.slice(offset, offset + limit).map((row) => ({
							id: row.id, title: row.title, updatedAt: row.updatedAt,
							...(tests && { archived: Boolean(row.archived) }),
							status: host.active(row.id)?.state?.status ?? (host.active(row.id) ? 'running' : row.status ?? 'idle'),
						}));
						return reference({ conversations: items, ...(tests && { totalCandidates: rows.length,
							candidateBasis: '标题中的明确测试标记。未标记的对话不在本清单内。' }),
							nextCursor: offset + items.length < rows.length ? nextCursor(scope, offset + items.length) : undefined });
					});
				}
				if (name === 'ReadConversation') {
					const args = fileToolInput(input, ['conversation_id', 'cursor', 'item_cursor', 'turn_limit', 'item_limit', 'max_chars', 'include_outputs', 'detail_id', 'offset']);
					const targetId = id(requiredText(args, 'conversation_id'));
					const scope = name + '/' + targetId;
					const prefix = detailPrefix(targetId);
					const turnLimit = count(args.turn_limit, 1, 10, 1);
					const itemLimit = count(args.item_limit, 1, 100, 32);
					const max = count(args.max_chars, 1, 20000, 2000);
					if (args.detail_id !== undefined) {
						if (args.cursor !== undefined || args.item_cursor !== undefined) throw new Error('读取详情请使用 offset 续读。');
						const locator = requiredText(args, 'detail_id');
						const key = detailKey(prefix, locator);
						const start = count(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
						return independent(async () => {
							check(name);
							if (key.startsWith('path/')) {
								if (!store.readDetail) throw new Error('当前存储没有独立的对话目录。');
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
					if (args.offset !== undefined) throw new Error('offset 需要与详情编号一起使用。');
					if (args.cursor !== undefined && args.item_cursor !== undefined) throw new Error('请选择一种分页游标。');
					if (args.include_outputs !== undefined && typeof args.include_outputs !== 'boolean') throw new Error('工具输出开关必须为布尔值。');
					const offset = cursor(args.cursor, scope);
					return independent(async () => {
						const found = await target(targetId, source);
						const runs = withLiveRun([...found.snapshot.runs], found.active?.state);
						let ordered = runs.reverse();
						let itemOffset = 0;
						if (args.item_cursor !== undefined) {
							const value = requiredText(args, 'item_cursor');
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
					const args = fileToolInput(input, ['conversation_ids', 'timeout_ms']);
					const ids = args.conversation_ids;
					if (!Array.isArray(ids) || !ids.length || ids.length > 8 || !ids.every((value): value is string => typeof value === 'string')
						|| new Set(ids.map((key) => key.toLowerCase())).size !== ids.length) throw new Error('请指定 1 至 8 个不重复的对话编号。');
					if (ids.some((key) => key.toLowerCase() === source.toLowerCase())) throw new Error('无法等待当前对话。');
					const timeout = count(args.timeout_ms, 0, 120_000, 120_000);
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
							const cancel = () => { cleanup(); reject(ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('已停止等待对话。')); };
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
							} catch { return { id: row.id, error: '对话已不可用。' }; }
						})) });
					});
				}
				if (name === 'DeleteConversation') {
					const args = fileToolInput(input, ['conversation_ids', 'conversation_id']);
					const legacy = args.conversation_ids === undefined;
					const values = legacy ? [requiredText(args, 'conversation_id')] : args.conversation_ids;
					if (!Array.isArray(values) || !values.length || (!legacy && args.conversation_id !== undefined)) {
						throw new Error('请一次提交一份非空的待删除对话编号清单。');
					}
					const ids = Array.from(values, (value: unknown) => {
						if (typeof value !== 'string') throw new Error('对话编号必须为字符串。');
						return id(value);
					});
					const keys = new Set(ids.map((value) => value.toLowerCase()));
					if (keys.has(source.toLowerCase())) throw new Error('无法删除当前对话。');
					if (keys.size !== ids.length) throw new Error('待删除清单包含重复的对话编号。');
					const rows = new Map<string, ConversationSummary>();
					for (const row of await store.list(ids.length === 1 ? ids[0] : undefined)) rows.set(row.id, row);
					const targets = ids.map((key) => {
						const row = rows.get(key);
						if (!row) throw new Error(`当前笔记库中找不到待删除对话 ${key}。`);
						if (ctx.testCleanup && !isTestConversationTitle(row.title)) throw new Error('待删除清单中有对话已没有明确的测试标记。');
						return row;
					});
					return delegate({ title: targets.length === 1 ? '删除对话' : `删除 ${targets.length} 段对话`,
						target: targets.map((row) => `${JSON.stringify(row.title)} · ${row.id}${row.archived ? '（已归档）' : ''}`).join('\n'),
						effects: ['vault-write'], reason: '将永久删除清单中对话的全部消息、子助手、计划和备份，无法撤销。' }, async () => {
						check(name);
						const { deletedIds, failure } = await host.deleteBatch(targets, ctx.signal);
						if (failure) return { content: reference({ deletedIds, failure }), isError: true };
						return legacy ? reference({ id: ids[0], deleted: true }) : reference({ deletedIds });
					});
				}
				if (name === 'UpdateConversation') {
					const args = fileToolInput(input, ['conversation_id', 'title', 'archived']);
					const targetId = args.conversation_id === undefined ? source : id(requiredText(args, 'conversation_id'));
					if (args.title === undefined && args.archived === undefined) throw new Error('请指定要更改的对话字段。');
					const nextTitle = args.title === undefined ? undefined : title(requiredText(args, 'title'));
					const archive = args.archived;
					if (archive !== undefined && typeof archive !== 'boolean') throw new Error('归档状态必须为布尔值。');
					if (archive === true && targetId.toLowerCase() === source.toLowerCase()) throw new Error('无法归档当前对话。');
					const { summary, title: currentTitle } = await target(targetId, source);
					return delegate({ title: '更新对话', target: `${JSON.stringify(currentTitle)} · ${targetId}`,
						after: [nextTitle === undefined ? '' : `新标题 ${JSON.stringify(nextTitle)}`,
							archive === undefined ? '' : archive ? '归档对话' : '恢复归档对话'].filter(Boolean).join('\n'), effects: ['vault-write'] }, async () => {
						check(name);
						let latest: ConversationSummary | undefined;
						if (summary) {
							latest = (await store.list(targetId)).find(row => row.id === targetId);
							// 本轮审批也会写入来源会话。其他会话应严格保持审批时的版本。
							if (!latest || latest.title !== summary.title || latest.archived !== summary.archived
								|| (targetId.toLowerCase() !== source.toLowerCase() && !sameConversation(latest, summary))) {
								throw new Error('待更新的对话在审批期间已变化，请重新核对。');
							}
						}
						if (archive !== undefined) {
							await host.archive(targetId, archive, latest);
							if (latest && nextTitle !== undefined) latest = withConversationMetadata(latest, { archived: archive ? true : undefined });
						}
						if (nextTitle !== undefined) await host.rename(targetId, nextTitle, latest);
						return reference({ id: targetId, ...(nextTitle !== undefined && { title: nextTitle }),
							...(archive !== undefined && { archived: archive }) });
					});
				}
				if (name === 'ForkConversation') {
					const args = fileToolInput(input, ['conversation_id', 'through_turn_id']);
					const targetId = args.conversation_id === undefined ? source : id(requiredText(args, 'conversation_id'));
					const found = await target(targetId, source);
					const saved = found.snapshot.runs.filter((run) => run.finalized && run.state.taskId !== found.active?.taskId);
					const explicit = args.through_turn_id === undefined ? undefined : id(requiredText(args, 'through_turn_id'));
					const boundary = explicit ? saved.find((run) => run.state.taskId === explicit) : saved.at(-1);
					if (explicit && !boundary) throw new Error('指定分叉轮次尚未结束或不存在。');
					return delegate({ title: '分叉对话', target: `${found.title} · ${targetId}`, destination: '当前笔记库',
						after: boundary ? `复制截至轮次 ${boundary.state.taskId} 的记录` : '创建空白分叉' }, async () => {
						check(name);
						const fork = await (host.fork ? host.fork(targetId, boundary?.state.taskId) : store.fork(targetId, boundary?.state.taskId));
						await host.saveMode(fork.id, host.mode(targetId));
						activity.indexChanged(fork.id);
						return reference({ id: fork.id, source: targetId, status: 'idle', throughTurnId: boundary?.state.taskId });
					});
				}

				const creation = name === 'CreateConversation';
				const side = Boolean(options.sideParent);
				const args = fileToolInput(input, creation ? ['message', 'model', 'title']
					: ['message', 'model', 'conversation_id', 'conversation_title', 'authorization']);
				const body = requiredText(args, 'message');
				if (Buffer.byteLength(body) > 4000) throw new Error('正文超过 4000 UTF-8 字节。');
				const userAuthorization = creation ? undefined : directAuthorization(ctx, current(), args);
				let rows: ConversationSummary[] | undefined;
				let targetId: string;
				if (creation) targetId = randomUUID();
				else if (args.conversation_title !== undefined) {
					if (args.conversation_id !== undefined) throw new Error('目标对话编号和标题请只填一项。');
					const wanted = requiredText(args, 'conversation_title').trim();
					rows = await store.list();
					const matches = rows.filter((row) => row.title === wanted);
					if (matches.length > 1) throw new Error('有多个同名对话，请使用对话编号。');
					if (!matches.length) throw new Error('当前笔记库中未找到这个标题的对话。');
					targetId = matches[0]!.id;
				} else if (args.conversation_id !== undefined) targetId = id(requiredText(args, 'conversation_id'));
				else if (side) targetId = source;
				else throw new Error('请指定目标对话编号或完整标题。');
				const found = creation ? undefined : await target(targetId, source, rows);
				if (found?.summary?.archived) throw new Error('请先恢复目标对话。');
				const active = found?.active;
				if (active && (!active.accepts || !active.model)) throw new Error('目标对话当前无法接收插话。');
				const override = requestedModel(args.model);
				const candidate = active?.model ?? override ?? (creation ? ctx.model : found?.snapshot.runs.at(-1)?.model
					?? (side && targetId === source ? options.parentModel ?? ctx.model : undefined));
				if (!candidate) throw new Error(side ? '目标对话尚未使用模型，请先打开目标对话并发送一轮。'
					: '目标对话没有上次使用的模型，请指定一个可用模型。');
				if (active && override && (override.model !== candidate.model || override.providerId !== candidate.providerId)) {
					throw new Error('目标正在运行，不能更换当前轮的模型。');
				}
				const model = await host.selection(candidate, ctx.signal);
				const route = host.route(model);
				if (host.routed && !route) throw new Error('无法核对模型接收方。');
				const label = creation ? args.title === undefined ? title(body.replace(/\s+/gu, ' ').slice(0, 80)) : title(requiredText(args, 'title'))
					: found?.title ?? '未命名对话';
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
				const approval = { title: creation ? '创建并启动对话' : '向对话发送消息', target: `${label} · ${targetId}`,
					destination, after: body, ...(userAuthorization && { userAuthorization }) };
				return delegate(approval, async () => {
					check(name);
					const result = await host.deliver({ request: { conversationId: targetId, instruction: body, refs: [], conversationSource },
						model, mode, source, title: label, targetTaskId: active?.taskId, expectedTurnId: found?.snapshot.runs.at(-1)?.state.taskId, route, activeDestination: active?.destination,
						evidence, ...(creation && { creation: true }) }, ctx.signal);
					return reference({ id: targetId, ...result });
				});
			},
		};
	};
}
