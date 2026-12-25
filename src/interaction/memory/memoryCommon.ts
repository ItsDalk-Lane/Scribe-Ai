import type { App, FileSystemAdapter } from 'obsidian';
import type { ConversationSnapshot, ConversationStore, ScribeServices } from '../../types';
import { normalizeWorkspacePath } from '../../orchestration/memory/paths';
import { checkConversationSource } from '../../orchestration/memory/sources';
import { queuedModelDestination } from '../../orchestration/settings/modelConnection';
import { publicServiceAddress } from '../../communication/serviceAddress';
import { userMessageText } from '../../orchestration/memory/userText';
import type { MemoryCategory, MemoryEntry, MemorySourceRef, MemoryStatus } from '../../orchestration/memory/types';
import { tr } from '../locales/translate';

export interface MemoryHost {
	app: App;
	services: ScribeServices;
	/** 入口对应的活动聊天工作区；没有时回退库根。 */
	workspacePath?: string;
	/** 当前聊天入口的会话绑定；普通对话只绑定本对话，不使用目录工作区。 */
	activeChatConversationId?: string;
	activeChatConversationKind?: 'dialog';
	/** 活动聊天的完整已签工作区对象（含设备与签名），普通对话不携带。 */
	activeChatWorkspace?: import('../../orchestration/workspace').Workspace;
	openLinkedConversation?: (link: { conversationId: string }, taskId?: string, role?: 'user' | 'assistant') => unknown;
	openOriginalSearchSettings?: () => Promise<void>;
	saveMemoryV2Options?: (next: import('../../orchestration/memoryV2/settings').MemoryV2PluginSettings, scope?: 'pause') => Promise<void>;
	saveMemoryV2Runtime?: (runtime: 'legacy' | 'v2') => Promise<void>;
}

export function memoryWorkspaceRoot(app: App): string {
	const base = (app.vault.adapter as FileSystemAdapter).getBasePath();
	return normalizeWorkspacePath(base);
}

export function messageOf(error: unknown, fallback: string): string {
	return error instanceof Error && error.message ? error.message : fallback;
}

/** 记忆操作错误映射为可处理的中文/英文提示，避免把冲突当成功。 */
export function memoryErrorText(error: unknown): string {
	const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
	if (code === 'conflict') return tr('memory-error-conflict');
	if (code === 'not-found') return tr('memory-error-not-found');
	if (code === 'deleted' || code === 'resurrection') return tr('memory-error-deleted');
	if (code === 'invalid-transition') return tr('memory-error-transition');
	if (code === 'invalid') return messageOf(error, tr('memory-error-invalid'));
	if (code === 'unsafe-path') return tr('memory-error-path');
	return messageOf(error, tr('memory-operation-failed'));
}

export function sourceKindLabel(kind: MemorySourceRef['kind']): string {
	return tr(kind === 'conversation' ? 'memory-source-kind-conversation'
		: kind === 'task' ? 'memory-source-kind-task' : 'memory-source-kind-message');
}

export function memoryFieldLabel(field: string): string {
	switch (field) {
		case 'title': return tr('memory-diff-field-title');
		case 'summary': return tr('memory-diff-field-summary');
		case 'tags': return tr('memory-diff-field-tags');
		case 'conditions': return tr('memory-diff-field-conditions');
		case 'success': return tr('memory-diff-field-success');
		case 'steps': return tr('memory-diff-field-steps');
		case 'failures': return tr('memory-diff-field-failures');
		case 'result': return tr('memory-diff-field-result');
		case 'verification': return tr('memory-diff-field-verification');
		case 'notes': return tr('memory-diff-field-notes');
		default: return field;
	}
}

export function memoryChangeStatusLabel(status: string): string {
	switch (status) {
		case 'pending': return tr('memory-suggestion-status-pending');
		case 'confirmed': return tr('memory-suggestion-status-confirmed');
		case 'ignored': return tr('memory-suggestion-status-ignored');
		case 'invalidated': return tr('memory-suggestion-status-invalidated');
		case 'expired': return tr('memory-suggestion-status-expired');
		case 'applied': return tr('memory-change-status-applied');
		case 'undone': return tr('memory-change-status-undone');
		default: return status;
	}
}

export function categoryLabel(category: MemoryCategory): string {
	return tr(category === 'preference' ? 'memory-category-preference' : category === 'decision' ? 'memory-category-decision' : 'memory-category-experience');
}

export function statusLabel(status: MemoryStatus): string {
	const keys = {
		pending: 'memory-status-pending',
		active: 'memory-status-active',
		'pending-validation': 'memory-status-pending-validation',
		conflict: 'memory-status-conflict',
		superseded: 'memory-status-superseded',
		disabled: 'memory-status-disabled',
		deleted: 'memory-status-deleted',
		invalid: 'memory-status-invalid',
	} as const;
	return tr(keys[status]);
}

export function statusTone(status: MemoryStatus): 'done' | 'error' | 'active' | 'stopped' | 'neutral' {
	if (status === 'active') return 'done';
	if (status === 'pending' || status === 'pending-validation' || status === 'conflict') return 'active';
	if (status === 'invalid' || status === 'deleted') return 'error';
	if (status === 'disabled' || status === 'superseded') return 'stopped';
	return 'neutral';
}

export function formatDateTime(ms: number | undefined): string {
	if (!ms || !Number.isFinite(ms)) return '';
	try { return new Date(ms).toLocaleString(); } catch { return ''; }
}

export function scopeLabel(entry: Pick<MemoryEntry, 'scope'>): string {
	return entry.scope.kind === 'global' ? tr('memory-scope-global') : tr('memory-scope-workspace');
}

export interface WorkspaceEntry {
	path: string;
	root: boolean;
}

/** 当前库与历史会话里出现过的真实工作区路径；不读取任何笔记正文。 */
export async function listMemoryWorkspaces(services: ScribeServices, extraPath?: string): Promise<WorkspaceEntry[]> {
	const root = memoryWorkspaceRoot(services.app);
	const paths = [root];
	if (extraPath && extraPath.trim()) {
		try {
			const normalized = normalizeWorkspacePath(extraPath);
			if (!paths.includes(normalized)) paths.push(normalized);
		} catch { /* 无效的活动工作区路径忽略。 */ }
	}
	const conversations = services.orchestration?.conversations as ConversationStore | undefined;
	if (conversations && typeof conversations.list === 'function') {
		try {
			for (const row of await conversations.list()) {
				if (typeof row.workspacePath !== 'string' || !row.workspacePath.trim()) continue;
				try {
					const normalized = normalizeWorkspacePath(row.workspacePath);
					if (!paths.includes(normalized)) paths.push(normalized);
				} catch { /* 无效路径不列入工作区。 */ }
				if (paths.length >= 60) break;
			}
		} catch { /* 列表失败时仍保留当前库工作区。 */ }
	}
	return paths.map(path => ({ path, root: path === root }));
}

export interface ReceiverDisplay {
	label: string;
	address?: string;
	inherited: boolean;
}

/** 计算复盘实际接收方与脱敏地址；继承模式如实说明按任务原模型处理。 */
export function retrospectiveReceiverDisplay(host: MemoryHost, model: { providerId: string; model: string } | null): ReceiverDisplay {
	if (!model) return { label: tr('memory-retro-receiver-inherit'), inherited: true };
	let address: string | undefined;
	try {
		const connection = host.services.communication?.models?.modelConnection?.(model.providerId, model.model);
		if (connection && !connection.issue) {
			const destination = queuedModelDestination({ providerId: model.providerId, model: model.model }, () => connection);
			if (destination) address = publicServiceAddress(destination.baseUrl);
		}
	} catch { address = undefined; }
	return { label: model.providerId + ' / ' + model.model, ...(address ? { address } : {}), inherited: false };
}

export function workspaceDisplay(entry: WorkspaceEntry): string {
	return entry.root ? tr('memory-workspace-root', { path: entry.path }) : entry.path;
}

export interface SourceOriginalResult {
	status: 'ok' | 'missing' | 'changed' | 'excluded';
	reason?: string;
	parts: { role: string; text: string }[];
}

function roleLabel(role: string): string {
	if (role === 'user') return tr('memory-source-role-user');
	if (role === 'assistant') return tr('memory-source-role-assistant');
	return role;
}

export async function loadMemorySourceOriginal(services: ScribeServices, source: MemorySourceRef): Promise<SourceOriginalResult> {
	const conversations = services.orchestration.conversations;
	let snapshot: ConversationSnapshot;
	try {
		snapshot = await conversations.load(source.conversationId);
	} catch {
		return { status: 'missing', parts: [] };
	}
	let cached: ConversationSnapshot | undefined = snapshot;
	const store = { load: async (id: string) => {
		if (id === source.conversationId && cached) return cached;
		cached = await conversations.load(id);
		return cached;
	} };
	const checked = await checkConversationSource(store, source).catch(() => ({ valid: false }));
	if (!checked.valid) return { status: 'changed', parts: [] };
	if (services.retrieval && typeof services.retrieval.authorizeMemorySource === 'function') {
		try {
			const decision = await services.retrieval.authorizeMemorySource(source, snapshot);
			if (!decision?.allowed) return { status: 'excluded', parts: [] };
		} catch { /* 无法核验来源排除状态时保守拒绝展开原文。 */ return { status: 'excluded', parts: [] }; }
	}
	const run = source.taskId ? snapshot.runs.find(item => item.state.taskId === source.taskId) : undefined;
	const runs = run ? [run] : source.kind === 'conversation' ? snapshot.runs : [];
	const parts: { role: string; text: string }[] = [];
	if (source.kind === 'message') {
		for (const item of runs) {
			const messages = item.state.messages ?? [];
			const wanted = source.messageId
				? messages.filter(message => message.id === source.messageId)
				: messages.filter(message => message.role === 'user').slice(0, 1);
			for (const message of wanted) {
				const text = message.role === 'user' ? userMessageText(message) : message.content;
				if (text.trim()) parts.push({ role: roleLabel(message.role), text });
			}
		}
	} else {
		for (const item of runs.slice(0, 4)) {
			const instruction = item.request?.instruction?.trim();
			if (instruction) parts.push({ role: roleLabel('user'), text: instruction });
			const reply = [...(item.state.messages ?? [])].reverse().find(message => message.role === 'assistant'
				&& !message.toolCalls?.length && message.content.trim());
			if (reply) parts.push({ role: roleLabel('assistant'), text: reply.content });
		}
	}
	if (!parts.length) return { status: 'missing', parts: [] };
	return { status: 'ok', parts: parts.slice(0, 6) };
}

/** 供界面展示的记忆状态文案：状态已删除/失效时给出明确说明。 */
export function entrySourceSummary(entry: MemoryEntry): string {
	const active = entry.evidence.filter(item => item.active).length;
	return tr('memory-source-count', { active, total: entry.evidence.length });
}