import type { App, FileSystemAdapter } from 'obsidian';
import type { ScribeServices } from '../../types';
import { normalizeWorkspacePath } from '../../orchestration/settings/memoryPaths';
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

export interface WorkspaceEntry {
	path: string;
	root: boolean;
}
