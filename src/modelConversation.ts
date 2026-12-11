// 会话文件和模型服务共用的契约。内容块的顺序、签名和工具调用 ID 都参与后续模型请求。
export type ModelJson = null | boolean | number | string | readonly ModelJson[] | ModelJsonObject;
export interface ModelJsonObject { [key: string]: ModelJson }

export interface ModelUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	imageOutput?: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; totalFromProvider?: boolean };
}

export interface ThinkingBlock {
	type: 'thinking';
	thinking: string;
	thinkingSignature?: string;
	redacted?: boolean;
	durationMs?: number;
}

export type AssistantBlock =
	| { type: 'text'; text: string; textSignature?: string }
	| ThinkingBlock
	| { type: 'toolCall'; id: string; name: string; input: ModelJsonObject; thoughtSignature?: string;
		namespace?: string; argumentsError?: string };

export interface AssistantRecord {
	version: 1;
	protocol: string;
	provider: string;
	model: string;
	content: AssistantBlock[];
	usage: ModelUsage;
	stopReason: StopReason | 'pending' | 'error' | 'aborted' | 'deferred';
	timestamp: number;
	durationMs?: number;
	responseId?: string;
	responseModel?: string;
	providerThinkingLevel?: string;
	thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
	rawStopReason?: string;
	endTurn?: boolean;
	errorMessage?: string;
	deferred?: { provider: string; modelId: string; api: string; id: string; expiresAt?: number; pollAfterMs?: number; data?: ModelJson };
	diagnostics?: { type: string; timestamp: number; error?: { message: string; name?: string; stack?: string; code?: string | number };
		details?: ModelJsonObject }[];
}

export type StopReason = 'end' | 'tool-calls' | 'limit';

/** 思考事件只携带允许展示和记录的内容。块索引对应最终回复的内容顺序。 */
export type ModelStreamEvent =
	| { type: 'start' }
	| { type: 'text_start'; contentIndex: number }
	| { type: 'thinking_start'; contentIndex: number }
	| { type: 'toolcall_start'; contentIndex: number }
	| { type: 'text_delta'; contentIndex: number; delta: string }
	| { type: 'thinking_delta'; contentIndex: number; delta: string }
	| { type: 'toolcall_delta'; contentIndex: number; delta: string }
	| { type: 'text_end'; contentIndex: number; content: string }
	| { type: 'thinking_end'; contentIndex: number; content: string }
	| { type: 'toolcall_end'; contentIndex: number; call: { id: string; name: string; input: ModelJsonObject } }
	| { type: 'done'; reason: StopReason; rawStopReason: string }
	| { type: 'error'; reason: 'error' | 'aborted'; reply: AssistantRecord };
