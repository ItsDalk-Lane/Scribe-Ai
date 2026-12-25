/** 长期记忆的类型定义。本阶段只负责持久化与管理，不接入运行时和界面。 */

export type MemoryCategory = 'preference' | 'decision' | 'experience';

/** 复盘等后台调用使用的模型选择；不含地址与凭据。 */
export interface ModelChoice {
	providerId: string;
	model: string;
}

/** 待确认、有效、待验证、冲突、取代、停用、删除、已失效。 */
export type MemoryStatus = 'pending' | 'active' | 'pending-validation' | 'conflict' | 'superseded' | 'disabled' | 'deleted' | 'invalid';

export type MemoryScope =
	| { kind: 'global' }
	| { kind: 'workspace'; workspaceId: string };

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

export interface MemoryEvidence {
	/** 由来源身份计算的去重键。 */
	id: string;
	source: MemorySourceRef;
	active: boolean;
	addedAt: number;
	withdrawnAt?: number;
	withdrawnReason?: string;
}

export interface MemoryExperience {
	success: string;
	steps: string[];
}

export interface MemoryEntry {
	id: string;
	version: number;
	category: MemoryCategory;
	scope: MemoryScope;
	status: MemoryStatus;
	title: string;
	summary: string;
	tags: string[];
	conditions: string[];
	experience: MemoryExperience;
	failures: string[];
	result: string;
	verification: string;
	evidence: MemoryEvidence[];
	supersedes: string[];
	supersededBy?: string;
	notes: string;
	/** 常驻优先：仅偏好与项目决定可置顶，经验不能设为常驻。 */
	pinned?: boolean;
	/** 来源核验暂时失败时记录暂停前的状态，用于读取恢复后还原。 */
	sourcePausedFrom?: MemoryStatus;
	/** 停用前的状态；只有停用前为有效状态才允许恢复为有效。 */
	disabledFrom?: MemoryStatus;
	createdAt: number;
	updatedAt: number;
	/** 文件位置与内容哈希由存储层补充。 */
	path: string;
	fileHash: string;
	coreHash: string;
	/** 最近一次写入操作编号（仅内存返回，不写入 Markdown）。 */
	operationId?: string;
}

/** 保存或更新时允许写入的内容字段。 */
export interface MemoryContentInput {
	title: string;
	summary?: string;
	tags?: string[];
	conditions?: string[];
	experience?: Partial<MemoryExperience>;
	failures?: string[];
	result?: string;
	verification?: string;
	notes?: string;
	/** 仅偏好与项目决定可设为常驻优先。 */
	pinned?: boolean;
}

export interface MemorySaveInput extends MemoryContentInput {
	id?: string;
	category: MemoryCategory;
	scope?: MemoryScope;
	status?: 'pending' | 'active' | 'pending-validation';
	sources?: MemorySourceRef[];
	evidence?: MemorySourceRef[];
	supersedes?: string[];
	createdAt?: number;
	updatedAt?: number;
}

export interface MemoryUpdatePatch {
	title?: string;
	summary?: string;
	tags?: string[];
	conditions?: string[];
	experience?: Partial<MemoryExperience>;
	failures?: string[];
	result?: string;
	verification?: string;
	notes?: string;
	/** 仅偏好与项目决定可设常驻；经验传 true 会被拒绝。 */
	pinned?: boolean;
	/** 新增来源会按来源身份去重；也可以单独使用 addEvidence。 */
	sources?: MemorySourceRef[];
}

export interface MemoryWriteExpectation {
	expectedVersion?: number;
	expectedHash?: string;
}

/** 撤销必须绑定具体操作编号和该操作完成后的条目版本。 */
export interface MemoryUndoExpectation {
	operationId: string;
	versions: Record<string, number | null>;
}

export interface MemoryQuery {
	scope?: MemoryScope;
	/** 显式跨区查询时传入多个范围；不传时只查共享偏好和当前工作区。 */
	scopes?: MemoryScope[];
	crossScope?: boolean;
	categories?: MemoryCategory[];
	statuses?: MemoryStatus[];
	tags?: string[];
	text?: string;
	includeDeleted?: boolean;
}

export interface MemoryChangeSet {
	cursor: string;
	revision: number;
	added: MemoryEntry[];
	updated: MemoryEntry[];
	moved: { entry: MemoryEntry; from: string; to: string }[];
	deleted: { id: string; path: string }[];
	invalid: { path: string; reason: string }[];
	/** 本次发生变化的全部条目（新增、更新、移动）。 */
	changed: MemoryEntry[];
}

export interface MemoryWithdrawResult {
	entryId: string;
	status: MemoryStatus;
	activeEvidence: number;
	independentSources: number;
	changed: boolean;
	/** 仅因来源暂时读不到而暂停，并未撤回来源或判为失效。 */
	paused?: boolean;
	entry?: MemoryEntry;
}

export type MemoryErrorCode =
	| 'conflict'
	| 'invalid'
	| 'not-found'
	| 'unsafe-path'
	| 'deleted'
	| 'resurrection'
	| 'invalid-transition';

export class MemoryError extends Error {
	constructor(public readonly code: MemoryErrorCode, message: string, public readonly details?: Record<string, unknown>) {
		super(message);
		this.name = 'MemoryError';
	}
}

/** 写入前的版本或哈希不一致，绝不静默覆盖。 */
export class MemoryConflictError extends MemoryError {
	constructor(message: string, details?: Record<string, unknown>) {
		super('conflict', message, details);
		this.name = 'MemoryConflictError';
	}
}