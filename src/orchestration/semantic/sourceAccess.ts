export type MemorySourceKind = 'conversation' | 'task' | 'message';

/** 来源只保留定位信息，不保存会话正文、模型请求或轨迹。 */
export interface MemorySourceRef {
	kind: MemorySourceKind;
	conversationId: string;
	taskId?: string;
	messageId?: string;
	/** 已提交来源的稳定版本定位（指纹），不含原文。 */
	sourceVersion: string;
	/** 分支原始身份；缺省按会话本身计数。 */
	branch?: string;
	/** 无稳定编号消息的已提交序号与内容指纹；用于原话检索精确核对。 */
	ordinal?: number;
	contentFingerprint?: string;
	/** 工具回执来源的调用编号；缺少编号的回执不能按首条用户原话处理。 */
	callId?: string;
}

/** 记忆来源在当前历史授权下的判定；permanent 表示永久删除等不可恢复，反转排除则只需暂时阻止发送。 */
export interface MemorySourceDecision {
	allowed: boolean;
	permanent?: boolean;
	reason?: string;
}

/** 核对授权只需要会话中已提交的任务和消息，不要求调用方持有完整会话。 */
export interface MemorySourceSnapshot {
	id: string;
	runs: readonly {
		request?: { instruction?: string };
		state: {
			taskId: string;
			status?: string;
			messages: readonly { id?: string; role?: string; content?: string }[];
		};
	}[];
}
