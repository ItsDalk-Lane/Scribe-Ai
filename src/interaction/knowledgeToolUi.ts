import type { App } from 'obsidian';
import { createKnowledgeAccess } from '../orchestration/knowledge/chatAccess';
import type { KnowledgeRetrievalAccess } from '../orchestration/knowledge';
import type { TaskRequest } from '../types';

export type KnowledgeCardRequest = Pick<TaskRequest, 'conversationKind' | 'refs' | 'workspace'>;

/** 工具卡片展开时的本地读取范围：与聊天调用端共用同一套知识库范围判定。 */
export function knowledgeUiAccess(app: App, request?: KnowledgeCardRequest, memoryRoots?: readonly string[]): KnowledgeRetrievalAccess {
	const adapter = app.vault.adapter as { getBasePath?: () => string };
	const root = adapter.getBasePath?.() ?? '';
	if (!root) return { canRead: () => false };
	return createKnowledgeAccess({
		root,
		configDir: app.vault.configDir,
		...(memoryRoots ? { memoryRoots } : {}),
		workspacePath: request?.workspace?.mode === 'directory' ? request.workspace.path : undefined,
		referenceRoot: request?.workspace?.mode === 'directory' ? request.workspace.path : root,
		currentRefs: request?.refs ?? [],
	});
}