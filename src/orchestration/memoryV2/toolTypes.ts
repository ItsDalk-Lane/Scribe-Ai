import type { MemoryV2RecipientBinding, MemoryV2ScopeType, MemoryV2TaskGrant } from './types';

/** 第四阶段两个记忆工具与深度执行器的共享接口类型。 */

export type MemoryV2SearchMode = 'fast' | 'detail' | 'relation' | 'timeline' | 'source' | 'history' | 'deep';

export interface MemoryV2SearchInput {
	mode?: MemoryV2SearchMode;
	query?: string;
	id?: string;
	ref?: string;
	scope?: MemoryV2ScopeType;
	after?: string;
	before?: string;
	limit?: number;
}

/** 查询与深度分析共用。来源由宿主按记录类型和消息角色填写，不采用正文自述。 */
export interface MemoryV2ToolCard {
	id: string;
	/** 记忆条目的来源现记为“记忆”；“长期记忆”只出现在改名前保存的回执里，读取时同样接受。 */
	origin: '记忆' | '长期记忆' | '用户原话' | '助手原话';
	v: number;
	scope: MemoryV2ScopeType;
	text: string;
	when: string;
	at: string | null;
	refs: string[];
}

export interface MemoryV2DeepClaim {
	text: string;
	ids: string[];
}

export interface MemoryV2DeepAnalysis {
	selected: string[];
	facts: MemoryV2DeepClaim[];
	inferences: MemoryV2DeepClaim[];
	gaps: string[];
	advice: string;
}

export interface MemoryV2SearchResult {
	status: 'ok' | 'empty' | 'pending' | 'unavailable' | 'denied' | 'timeout' | 'cancelled' | 'budget' | 'stale' | 'invalid';
	items: MemoryV2ToolCard[];
	analysis: MemoryV2DeepAnalysis | null;
	excerpt: { ref: string; text: string } | null;
	job: string | null;
	gaps: string[];
	truncated: boolean;
	detail: string | null;
}

export type MemoryV2WriteAction = 'remember' | 'correct' | 'supersede' | 'disable' | 'forget' | 'undo';

export interface MemoryV2WriteInput {
	action: MemoryV2WriteAction;
	quote: string;
	scope?: 'personal' | 'workspace' | 'conversation';
	text?: string;
	pin?: boolean;
	id?: string;
	expectedVersion?: number;
	undo?: string;
}

export interface MemoryV2WriteResult {
	status: 'applied' | 'preview' | 'conflict' | 'denied' | 'unavailable' | 'invalid' | 'cancelled' | 'stale';
	id: string | null;
	v: number | null;
	undo: string | null;
	reason: string;
}

/** 宿主界面可取消的写入预览；只含本次待确认动作与绑定，不含完整正文副本。 */
export interface MemoryV2WritePreview {
	id: string;
	action: MemoryV2WriteAction;
	quote: string;
	scope: 'personal' | 'workspace' | 'conversation' | null;
	text: string | null;
	pin: boolean;
	targetId: string | null;
	expectedVersion: number | null;
	status: 'preview' | 'applied' | 'cancelled' | 'stale';
	expiresAt: number;
	reason: string;
	/** 可选展示信息：可见范围、Token 估算与常驻容量超额提示。 */
	scopeDescription?: string;
	estimatedTokens?: number;
	residentBudgetTokens?: number;
	residentUsedTokens?: number;
	wouldExceedBudget?: boolean;
}

export interface MemoryV2DeepJobInfo {
	id: string;
	status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'stale' | 'delivered';
	goal: 'answer' | 'apply';
	createdAt: number;
	updatedAt: number;
	deliveredAt?: number;
	error?: string;
	conversationId?: string;
	taskId?: string;
}

export interface MemoryV2ToolRunOptions {
	grant?: MemoryV2TaskGrant | null;
	instruction?: string;
	steeringTexts?: string[];
	/** 当前真实用户输入（首条指令与插话），用于逐字核对写入引文。 */
	userTexts?: string[];
	signal?: AbortSignal;
	parallelDeep?: boolean;
	onWritePreview?: (preview: MemoryV2WritePreview) => void;
	/** 当前工具调用编号：用于绑定回执引用与消息边界。 */
	callId?: string;
	/** 深度审批包摘要；材料、问题、上下文或接收方变化时失效。 */
	approvedDigest?: string;
	/** 真实工具执行器提供的最新出站网络权限复核。 */
	canSend?: () => boolean;
	/** 当前工具回执可用剩余空间换算的结果预算上限（Token）。 */
	resultBudgetTokens?: number;
}

export interface MemoryV2DeepLimits {
	taskLimit: number;
	dailyLimit: number;
	monthlyLimit: number;
	maxInputBytes: number;
	maxOutputTokens: number;
	timeoutMs: number;
}

export const DEFAULT_MEMORY_V2_DEEP_LIMITS: MemoryV2DeepLimits = {
	taskLimit: 1,
	dailyLimit: 5,
	monthlyLimit: 50,
	maxInputBytes: 12_000,
	maxOutputTokens: 1_500,
	timeoutMs: 60_000,
};

export interface MemoryV2DeepOptions {
	/** 解析本次深度推理接收方；未配置或不可用时返回 undefined。 */
	resolveReceiver?: () => MemoryV2RecipientBinding | undefined;
	send?: (request: import('../../types').ModelRequest, onUsage?: (receipt: import('../../types').ModelUsageReceipt) => void) => Promise<import('../../types').ModelResponse>;
	modelPrice?: (receiver: MemoryV2RecipientBinding) => { input: number; output: number; cacheRead: number; cacheWrite: number; endpoint: string } | undefined;
	paused?: () => boolean;
	parallel?: boolean | (() => boolean);
	limits?: Partial<MemoryV2DeepLimits>;
	/** 主服务使用实时限额，独立调用方仍可传固定配置。 */
	resolveLimits?: () => (Partial<MemoryV2DeepLimits> & { resultBudgetTokens?: number }) | undefined;
	/** 同步或尾块结果预算（Token，默认 1600，可设 200～8000）。 */
	resultBudgetTokens?: number;
	/** 内部通知：任务状态或结果变化时触发界面刷新，不包含任何正文。 */
	onJobChange?: () => void;
}
