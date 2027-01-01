import { normalizeWorkspacePath } from '../settings/memoryPaths';
import type { PermissionPolicy } from '../../types';
import type { SearchReport } from './sourceIndex';
import type { Evidence } from './sources';
import type { Retrieval } from './service';

/**
 * 用户显式选择跨工作区历史原话的只读查询。
 * 仅由界面在用户明确选择范围、通过 authorize 核对授权后调用；模型工具不得调用。
 */
export interface ExplicitChatHistoryRequest {
	workspacePaths: readonly string[];
	query: string;
	/** 宿主对用户显式选中的每个工作区做授权核对；返回 false 时整体拒绝。 */
	authorize: (workspacePath: string) => boolean | Promise<boolean>;
	permissions?: PermissionPolicy;
	signal?: AbortSignal;
	limit?: number;
	archived?: boolean;
	after?: number;
	before?: number;
	folder?: string;
	/** 可选排除某个会话，例如当前会话。 */
	omit?: string;
}

export interface ExplicitChatHistoryGroup {
	workspacePath: string;
	workspaceKey: string;
	matches: Evidence[];
	issue?: SearchReport['issue'];
}

export async function searchChatHistoryExplicit(
	retrieval: Retrieval,
	request: ExplicitChatHistoryRequest,
): Promise<ExplicitChatHistoryGroup[]> {
	if (!request || !Array.isArray(request.workspacePaths) || !request.workspacePaths.length) {
		throw new Error('必须显式选择工作区范围。');
	}
	const paths: string[] = [];
	for (const raw of request.workspacePaths) {
		if (typeof raw !== 'string' || !raw.trim()) throw new Error('工作区范围无效。');
		const path = normalizeWorkspacePath(raw);
		if (!paths.includes(path)) paths.push(path);
	}
	const query = typeof request.query === 'string' ? request.query.trim() : '';
	if (!query || query.length > 500) throw new Error('请输入不超过 500 个字符的检索词。');
	for (const path of paths) {
		let allowed = false;
		try {
			allowed = await request.authorize(path) === true;
		} catch {
			allowed = false;
		}
		if (!allowed) throw new Error('未授权访问所选工作区的历史对话。');
	}
	if (!retrieval.initialized) await retrieval.initialize();
	const chats = retrieval.chats;
	if (!chats.config.enabled || !chats.authorized) throw new Error('历史聊天检索未启用或未授权。');
	const results: ExplicitChatHistoryGroup[] = [];
	for (const path of paths) {
		request.signal?.throwIfAborted();
		const workspaceKey = retrieval.workspaceChatKey(path);
		const report = await chats.search(query, {
			workspace: workspaceKey,
			permissions: request.permissions,
			signal: request.signal,
			limit: request.limit ?? 8,
			archived: request.archived,
			after: request.after,
			before: request.before,
			folder: request.folder,
			omit: request.omit,
			allowed: () => chats.config.enabled && chats.authorized,
		});
		results.push({
			workspacePath: path,
			workspaceKey,
			matches: report.items,
			...(report.issue && { issue: report.issue }),
		});
	}
	return results;
}
