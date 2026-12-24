import type { ConversationSourceStore } from './sources';
import type { MemorySourceRef } from './types';

export type MemorySourceSnapshot = Awaited<ReturnType<ConversationSourceStore['load']>>;

/** 记忆来源在当前历史授权下的判定；permanent 表示永久删除等不可恢复，反转排除则只需暂时阻止发送。 */
export interface MemorySourceDecision {
	allowed: boolean;
	permanent?: boolean;
	reason?: string;
}

/** 可供阶段 3 复用的来源授权判定接口；生产由原话检索配置对象注入。 */
export type MemorySourceAuthorizer = (ref: MemorySourceRef, snapshot: MemorySourceSnapshot) => MemorySourceDecision | Promise<MemorySourceDecision>;
