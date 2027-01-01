import type { AssistantRecord, ModelStreamEvent, ModelUsage, StopReason, ThinkingBlock } from './modelConversation';
export type { AssistantRecord, ModelStreamEvent, StopReason } from './modelConversation';
import type {
	AuthInteraction,
	Credential,
	CredentialStore as PiCredentialStore,
	ImageContent,
	LoginOptions,
	ThinkingLevel,
} from '@earendil-works/pi-ai';
import type { App } from 'obsidian';
import type { ChatGoal } from './orchestration/chatGoal';
import type { McpManager } from './tools/external/mcp';
import type { McpSettings } from './tools/external/mcpConfig';
import type { McpRun } from './tools/external/mcpTools';
import type { WebSearchService } from './tools/external/webTools';
import type { WebSearchSettings } from './tools/external/webSearchSettings';
import type { ShellJobHistory, ShellJobs } from './tools/external/shellJobs';
import type { ChatTask, ChatTaskBatch, ChatTaskCreate, ChatTaskEvent, ChatTaskStore, ChatTaskUpdate } from './orchestration/storage/chatTasks';
import type { ReceiptGroup } from './orchestration/subagents/receiptAudit';

/* ───────────── 对话与任务 ───────────── */

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ModelMetrics {
	endedAt: number;
	modelMs: number;
	firstDeltaMs?: number;
	decodeMs?: number;
	contextWindow?: number;
	contextBreakdown?: import('./contextMetrics').ContextBreakdown;
}

export interface ReportedUsage {
	prompt?: number;
	videoInput?: number;
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	output?: number;
	total?: number;
}

export interface ModelUsageReceipt {
	/** 同一次实际请求的标识，与请求快照的 requestId 一致。 */
	id?: string;
	requestId?: string;
	reportedUsage?: ReportedUsage;
	estimatedUsage?: Pick<ReportedUsage, 'prompt' | 'output' | 'total'>;
	cost?: number;
	attempt?: number;
	send?: number;
	messageId?: string;
	reportStatus?: 'reported' | 'not-reported';
	/** 最新累计用量是否已由服务端的收尾回执确认。 */
	usageStatus?: 'provisional' | 'final';
}

export interface AuxiliaryUsage extends ModelUsageReceipt {
	kind: 'review' | 'goal-review' | 'summary' | 'video' | 'pdf' | 'document' | 'main-attempt';
}

/** 模型请求在用量账本里的类别。 */
export type ModelUsageKind = 'main' | 'review' | 'summary' | 'video' | 'pdf' | 'document' | 'quick-action' | 'completion' | 'knowledge' | 'memory-retro' | 'memory-deep' | 'memory-extract' | 'memory-reconcile' | 'memory-consolidate' | 'memory-wiki' | 'cache-warming';

/** 一次实际发出的模型请求结算后交给用量账本的数据。 */
export interface ModelUsageEvent {
	/** 结算时的本地时间戳（毫秒）。 */
	at: number;
	providerId: string;
	model: string;
	kind: ModelUsageKind;
	receipt: ModelUsageReceipt;
}

export interface ConversationMessageSource { conversationId: string; title: string; sideChat?: true; sideChatId?: string }

export interface Message {
	/** 仅本次请求携带的临时尾部提示；不进入历史，也不作为稳定前缀缓存断点位置。 */
	transient?: true;
	/** 只由发送层生成：本次请求的记忆常驻独立块，用于缓存断点识别跨轮历史边界；不写入历史。 */
	residentMemory?: true;
	reading?: import('./orchestration/semantic/service').ReadingSnapshot;
	memoryV2Disabled?: true;
	/** 插话等真实输入随消息携带的冻结记忆授权，仅作本地授权核对。 */
	memoryGrant?: TaskMemoryGrant;
	/** 插话等真实输入随消息携带的记忆授权快照，重启后按数据库记录复核。 */
	memoryV2Grant?: import('./orchestration/memoryV2/types').MemoryV2TaskGrant;
	/** 仅进程内状态使用：记忆工具回执的引用标识；持久化时转为正文引用标记。 */
	memoryV2Receipt?: { token: string; tool: 'SearchMemory' | 'WriteMemory' };
	requestAttempt?: number;
	requestSend?: number;
	usageReportStatus?: 'reported' | 'not-reported';
	conversationSource?: ConversationMessageSource;
	/** 只由发送层生成，原始消息记录不使用此字段。 */
	promptSections?: import('./orchestration/context/promptXml').PromptSection[];
	/** 只由发送层生成的原生工具新增事件，放在首次发现后的消息边界，不写入历史记录。 */
	toolsAdded?: ToolSpec[];
	/** 只由发送层生成的原生工具移除事件。 */
	toolsRemoved?: string[];
	auditPromptSections?: import('./orchestration/context/promptXml').PromptSection[];
	/** 原始内容各段的长度，用于在发送时区分指令、所选资料与聊天引文。 */
	taskPrompt?: { instruction: number; references: number; quotes: number; assignment?: true; notice?: true; approvedPlan?: [number, number] };
	imageRefs?: ImageReference[];
	generatedMedia?: GeneratedMediaRef[];
	generatedVideoJobId?: string;
	skillInputLength?: number;
	skillMentions?: SkillMention[];
	skillScope?: string[];
	skillNotePaths?: string[];
	role: MessageRole;
	content: string;
	/** 应用生成的回复，只在聊天中显示，不计入模型用量。 */
	local?: true;
	/** 收件确认中按原题顺序保存等待回传的子任务。 */
	deliveryAgents?: string[];
	/** 保存协作消息在收到时的聊天位置。 */
	subagentActivity?: {
		id: string;
		agentId: string;
		agentName: string;
		kind: 'result' | 'instruction' | 'question';
		review?: 'pending';
	};
	/** 用于将流式更新与保存后的同一回复关联起来。 */
	id?: string;
	/** 插话被模型读到的时间，只用于气泡时间戳。 */
	steerAt?: number;
	/** 原始响应无法保留时，记录时间线上已显示的思考和正文位置。 */
	thinkingBlocks?: (ThinkingBlock & { contentIndex: number })[];
	textIndex?: number;
	/** role 为 tool 时对应的工具调用 id */
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	skipped?: boolean;
	/** 跳过结果的机器可读原因；旧记录缺省时按展示文字兼容读取。 */
	skipReason?: 'not-executed-before-exit';
	incomplete?: true;
	truncated?: true;
	metrics?: ModelMetrics;
	usage?: ModelUsage;
	/** 仅保留服务商确实报告的用量。空对象表示未报告。 */
	reportedUsage?: ReportedUsage;
	estimatedUsage?: ModelUsageReceipt['estimatedUsage'];
	usageStatus?: ModelUsageReceipt['usageStatus'];
	toolDurationMs?: number;
	/** 并发调用占用的未重叠时长，单次耗时仍由 toolDurationMs 保留。 */
	toolActiveMs?: number;
	/** 关联的审批号，可回到成对的审批请求与决定。 */
	approvalId?: string;
	execution?: ToolExecutionFacts;
	shellStatus?: ShellStatus;
	approvalReview?: ToolReviewStatus;
	noteChange?: NoteChange;
	/** A read page with a version fingerprint, eligible for reuse only if delivered intact. */
	fileRead?: FileReadPage;
	fileReads?: FileReadPage[];
	/** 命令前后比对观测到的改动文件，相对工作目录；命令失败也可能有改动。 */
	changedPaths?: string[];
	/** assistant 消息中由模型发起的工具调用 */
	toolCalls?: ToolCall[];
	/** 本次请求向模型提供了结构化目标报告工具。 */
	goalReportRequired?: true;
	/** 阶段性说明或待补查的答复，仅用于界面展示，后续不送回模型上下文。 */
	progressUpdate?: true;
	/** 模型随本段正文附带的上一阶段操作总结（不超过 20 字），用作前序内层折叠块的标题。 */
	segmentSummary?: string;
	/** 保留同一模型继续当前任务时所需的原始内容和签名 */
	rawAssistant?: AssistantRecord;
	/** 原始助手回复为含记忆调用的多工具签名批次，去掉协议原始块后保留该标记供签名协议历史投影识别。 */
	signedMemoryBatch?: true;
	/** 仅运行时历史投影使用：标记进入历史上下文的混合签名记忆批次，不落盘。 */
	historicalSignedMemoryBatch?: true;
	providerResponseId?: string;
}

export interface NoteRef {
	path: string;
	/** 由原生文本编辑器的对话入口附带，仍须核对实际文件、权限和大小。 */
	editorText?: true;
	kind?: 'file' | 'folder';
	pastedImage?: true;
	/** 本次任务显式提交的库外资料，用于恢复任务时校验授权来源。 */
	addedExternal?: true;
	/** 选区起止行，缺省表示整篇笔记 */
	lines?: [number, number];
}

export interface NoteSelection {
	path: string;
	title: string;
	text: string;
	lines: [number, number];
}

export interface SkillMention {
	sourceLabel?: string;
	id: string;
	name: string;
	start: number;
	end: number;
}

export interface SkillSettings {
	sharedDirectories: string[];
	disabledIds: string[];
	catalogBudgetPercent: number;
	catalogBudgetMaxTokens: number;
}

export interface TaskTarget {
	kind: 'mcp' | 'agent';
	id: string;
	label: string;
}

export type Workspace = import('./orchestration/workspace').Workspace;

/** 仅用于识别旧会话、队列和插话中的授权快照，不能授予当前记忆服务访问权。 */
export interface TaskMemoryGrant {
	allowed: boolean;
	recipient: string;
}

export interface TaskRequest {
	/** 提交入口判定本次请求不带记忆：未选用当前记忆管线、未取得授权或服务不可用。只作本地拒绝标记，入队、插话和恢复时沿用。 */
	memoryV2Disabled?: true;
	reading?: import('./orchestration/semantic/service').ReadingSnapshot;
	/** 用户通过 /knowledge 明确触发的只读知识库检索；仅由界面写入并与本轮问题一致。 */
	knowledgeLookup?: { query: string; mode?: 'fast' | 'deep'; limit?: number };
	/** 旧任务的授权记录。恢复时保留拒绝语义，不为历史任务补授新权限。 */
	memoryGrant?: TaskMemoryGrant;
	/** 记忆各自目的、接收方与目标版本的持久授权记录；缺省视为旧任务无授权。 */
	memoryV2Grant?: import('./orchestration/memoryV2/types').MemoryV2TaskGrant;
	workspace?: Workspace;
	conversationKind?: 'dialog';
	conversationSource?: ConversationMessageSource;
	imageSourcePath?: string;
	/** Limit image link extraction to the user's portion of a generated request. */
	imageLinkEnd?: number;
	target?: TaskTarget;
	intent?: 'plan' | 'review';
	approvedPlanTaskId?: string;
	approvedPlanMode?: 'continue' | 'fresh';
	approvedPlanRevision?: string;
	revisesPlanTaskId?: string;
	reviewMaterial?: string;
	goalRound?: true;
	/** 自动化/后台托管的非前台任务不得隐式取得记忆。 */
	automation?: true;
	goalContext?: string;
	/** 子助手按名称和来源继承已投递的用户选择。 */
	inheritedSkills?: Pick<SkillMention, 'name' | 'id'>[];
	/** 兼容只记录了来源的旧任务。 */
	inheritedSkillIds?: string[];
	skillMentions?: SkillMention[];
	skillScope?: string[];
	/** 本次请求选定的库内笔记或文件夹，文件夹以 / 结尾。 */
	skillNotePaths?: string[];
	conversationId: string;
	instruction: string;
	refs: NoteRef[];
	/** 仅用于读取旧版选区问答记录。 */
	selection?: NoteSelection;
	chatQuotes?: string[];
	/** 子任务审核使用真实用户指令，派工文字只作为上下文。 */
	approvalSource?: string;
	/** 本次分派或返工所属的上级任务。 */
	subagentCallerTaskId?: string;
	/** 侧聊请求：所属主对话编号。记忆范围与授权沿用该对话，只读。 */
	sideChatParentId?: string;
	/** 子代理请求：主模型派生时启用记忆。只读，范围沿用派生任务所属对话；授权在运行入口按子任务及其模型捕获。 */
	subagentMemory?: { conversationId: string; parentGrantId: string };
	inheritedConstraints?: import('./orchestration/context/chatConstraints').ChatConstraint[];
	/** 运行环境替子助手发起的一轮：正文就是来稿原文，聊天里按来稿行展示而不是用户消息。 */
	subagentNotice?: {
		id: string;
		agentId: string;
		name?: string;
		kind: 'result' | 'question' | 'exception' | 'message' | 'answer';
		review?: 'pending';
		/** 结果原文的读取路径；模型核对大稿时用。 */
		path?: string;
		/** 产生这条来稿的那次运行结局。 */
		status?: RunStatus;
	};
}

export interface QueuedMessage {
	id: string;
	request: TaskRequest;
	destination?: QueuedModelDestination;
	pdfDestination?: QueuedModelDestination;
	fileDestination?: QueuedModelDestination;
}

export interface QueuedModelDestination {
	providerId: string;
	model: string;
	baseUrl: string;
	api: string;
	fingerprint: string;
}

export type TaskStatus =
	| 'pending'
	| 'running'
	| 'awaiting-user'
	| 'done'
	| 'file-changes-done'
	| 'partial'
	| 'failed'
	| 'limit'
	| 'interrupted'
	| 'cancelled';

export interface Task {
	id: string;
	request: TaskRequest;
	status: TaskStatus;
	parentId?: string;
	createdAt: number;
	updatedAt: number;
}

/* ───────────── 工具 ───────────── */

export interface ToolSpec {
	name: string;
	/** 内置工具给模型的说明、参数注释和示例统一使用英文。审批文案独立维护，外部工具保留服务端原文。 */
	description: string;
	/** JSON Schema 形式的入参描述 */
	inputSchema: Record<string, unknown>;
	/** 重启后仍在重连的远端工具占位：保留原身份、顺序与定义指纹，不随请求发送声明。 */
	pending?: { fingerprint: string; identity: { server: string; tool: string; connection: string } };
}

export interface ToolCall {
	id: string;
	label?: string;
	name: string;
	input: unknown;
}

export const TOOL_NOT_APPROVED = 'The user did not approve this operation.';

export type ToolReviewStatus = 'approved' | 'denied' | 'incomplete';
export class ToolReviewDeniedError extends Error {}

export type NoteChange = { path: string; sideOperation?: FileChangeReceipt['operation']; backup?: string } & ({ before?: string; after: string } | { omitted: true });

export interface ToolResult {
	callId: string;
	approvalId?: string;
	execution?: ToolExecutionFacts;
	content: string;
	isError: boolean;
	durationMs?: number;
	fileRead?: FileReadPage;
	fileReads?: FileReadPage[];
	shellStatus?: ShellStatus;
	approvalReview?: ToolReviewStatus;
	noteChange?: NoteChange;
	changedPaths?: string[];
	imageRefs?: ImageReference[];
	generatedMedia?: GeneratedMediaRef[];
	generatedVideoJobId?: string;
	memoryV2Receipt?: { token: string; tool: 'SearchMemory' | 'WriteMemory' };
}

export interface GeneratedMediaRef {
	/** 仅旧存档可缺省。由发布时实际写入的字节生成。 */
	integrity?: { bytes: number; sha256: string };
	kind: 'image' | 'video' | 'audio';
	path: string;
	/** 原始 PCM 文件本身不包含采样率。 */
	sampleRate?: number;
}

export type ShellStatus = 'success' | 'failed' | 'timed-out' | 'stopped' | 'start-failed';

export interface ShellOutputPreview {
	stdout: string;
	stderr: string;
}

export interface FileReadPage {
	path: string;
	fingerprint: string;
	/** 零起点，end 不含。 */
	start: number;
	end: number;
	lineCount: number;
}

/** 仅供当前只读程序核对实际交付的完整原文行，不持久化，也不附加到模型消息。 */
export interface ProgrammaticReadPage {
	path: string;
	lines: ReadonlyMap<number, string>;
	complete: boolean;
	nextOffset?: number;
	partial?: true;
}

export interface ReadDelivery {
	remember(message: Message, page: FileReadPage, versions?: Map<string, string>): void;
	accept(messages: Message[]): void;
	hasFullRead(path: string, fingerprint: string): boolean;
}

export interface RunChatTasks {
	list(): Promise<ChatTaskBatch[]>;
	get(id: string): Promise<ChatTask>;
	create(input: ChatTaskCreate): Promise<ChatTask>;
	update(input: ChatTaskUpdate): Promise<ChatTask>;
}

export interface FileChangeReceipt {
	path: string;
	absolutePath?: string;
	messageId?: string;
	callId?: string;
	beforeHash?: string;
	afterHash?: string;
	operation: 'created' | 'modified' | 'deleted';
	change?: NoteChange;
	/** 仅供本地界面回看。已有笔记前后快照时不重复存储。 */
	diff?: import('./fileDiff').FileDiffHunk[];
	backup?: string;
	/** 变更前后的字节数；敏感文件只留这些元数据。 */
	bytes?: { before?: number; after?: number };
	/** 没有记前后全文时，必须说明原因。 */
	omittedReason?: string;
	tool?: string;
}

export interface ModelLogGroups {
	prepared: (snapshot: ModelRequestSnapshot, sources: Extract<ConversationAudit, { kind: 'prompt-sources' }>) => Promise<void>;
	fragments: (batches: StreamBatch[]) => Promise<void>;
	usage: (entries: UsageCheckpoint[]) => Promise<void>;
}

export type UsageCheckpoint = Extract<ConversationAudit, { kind: 'model-usage-checkpoint' }>;

export type ConversationAudit =
	| { kind: 'manual-compaction'; at: number; phase?: 'prepared'; tokenMethod?: 'utf8-bytes-divided-by-four'; throughTaskId: string; taskIds: string[]; summary: string; beforeTokens: number; afterTokens: number; requestIds: string[] }
	| { kind: 'manual-compaction-applied'; at: number; throughTaskId: string; summary: string; requestId?: string }
	| { kind: 'run'; id: string; at: number; phase: 'start' | 'end'; resumed?: boolean; resumeFrom?: number; status?: TerminalRunStatus; reason?: string }
	| { kind: 'transmission'; requestId: string; attempt: number; send: number; at: number; phase: 'dispatched' | 'response' | 'model-output' | 'ended' | 'error' | 'cancelled'; status?: number; providerRequestId?: string; message?: string; code?: string }
	| { kind: 'sdk-retry-scheduled'; at: number; requestId: string; attempt: number; previousSend?: number; retryIndex: number;
		limit: number; plannedMs: number; reason: 'http-error' | 'transport-error' | 'provider-response'; status?: number; code?: string; message?: string }
	| { kind: 'sdk-retry'; at: number; requestId: string; attempt: number; previousSend: number; send: number; elapsedMs: number; limit?: number; plannedMs?: number; policy: 'provider-sdk' | 'bedrock-sdk'; reason: 'http-error' | 'transport-error' | 'provider-response'; status?: number; code?: string; message?: string; providerRequestId?: string }
	| { kind: 'retry'; previousRequestId: string; requestId: string; attempt: number; at: number; policy: 'reconnect' | 'context' | 'skill-access' | 'confirmed'; waitMs: number }
	| { kind: 'error'; at: number; phase: 'tool' | 'auxiliary' | 'run'; id: string; code: string; message: string; retryable: boolean }
	| { kind: 'auxiliary-stream'; at: number; batch: StreamBatch }
	| { kind: 'auxiliary-output'; at: number; requestId: string; raw: unknown }
	| { kind: 'model-usage-checkpoint'; at: number; requestId: string; send: number; attempt: number; receipt: ModelUsageReceipt }
	| { kind: 'media-usage'; at: number; requestId: string; send: number; receipt: ModelUsageReceipt; rawUsage?: unknown }
	| { kind: 'prompt-sources'; at: number; requestId: string; send?: number; sections: import('./orchestration/context/promptXml').PromptSection[] }
	| { kind: 'prefix-break'; at: number; requestId: string; sessionId: string; reason: 'static' | 'system' | 'tools' | 'history' | 'shrink'; atMessage?: number }
	| { kind: 'command'; at: number; callId: string; tool: string; command: string; startedAt: number; status: string; facts: ToolExecutionFacts; changedPaths: string[]; observation: 'compared' | 'incomplete' | 'read-only' }
	| { kind: 'side-queue'; at: number; messageId: string; sideId?: string; phase: 'transferred' | 'accepted' | 'consumed' | 'failed'; reason?: string }
	| (ToolCompletionFacts & { kind: 'tool'; at: number; callId: string; tool: string; phase: 'start' | 'end'; input?: unknown;
		approvalId?: string; ok?: boolean; outcome?: 'interrupted'; code?: string; readOnly: boolean; destructive: boolean })
	| { kind: 'checkpoint'; at: number; id: string; callId?: string; path: string; backup: string };

/** 只读程序内的下一处命中。只保留位置和此前文件的身份摘要。 */
export interface MatchCursor {
	file: number;
	line: number;
	digest: string;
}

export type ToolCallOrigin = 'model' | 'history' | 'internal' | 'legacy';

/** 单次模型请求经过场景过滤、预算筛选和最终声明后生成的唯一工具与记忆访问范围。 */
export interface RequestToolScope {
	/** 本次请求实际声明并允许直接调用的入口工具名集合；与 channelTargets 严格分离，不得合并。 */
	readonly direct: ReadonlySet<string>;
	/** 当 call_tool 在 direct 中时，允许经其间接调用的已合法发现目标集合；未声明 call_tool 时为空。 */
	readonly channelTargets: ReadonlySet<string>;
	/** 因声明硬上限或预算重整被本次请求裁减的工具名集合。 */
	readonly trimmed: ReadonlySet<string>;
	/** 必要控制工具超出模型声明硬上限导致本轮工具整体不可用。 */
	readonly unavailable: boolean;
	/** 本次请求实时授权计算出的旧版记忆权限标记。 */
	readonly memoryAuthorized: boolean;
	/** 本次请求实时入口、开关与授权交集计算出的记忆访问范围。 */
	readonly memoryV2Access?: RunContext['memoryV2Access'];
}

export interface ToolCallContext {
	/** 后台视频重开时用于核对发起模型的工具开关，不携带凭据或请求正文。 */
	callerModel?: Pick<ModelRequest, 'providerId' | 'model'>;
	/** 来源只由宿主指定。没有标记的旧进程内调用按兼容协议处理。 */
	callOrigin?: ToolCallOrigin;
	task: Task;
	app: App;
	signal: AbortSignal;
	sideChat?: boolean;
	subagentId?: string;
	toolCallId?: string;
	toolName?: string;
	/** 本次模型请求对应的唯一工具与记忆访问范围；执行前复核直接入口与间接目标共用此结果。 */
	toolScope?: RequestToolScope;
	diagnosticOwner?: string;
}

export interface ToolFileAccess {
	vaultRoot?: string;
	cwd: string;
	checkWorkspace?: () => Promise<void>;
	projectRules?: RunContext['projectRules'];
	readFiles: Map<string, string>;
	readDelivery: ReadDelivery;
	readNoteAnnotations?: (path: string, doc: string, lines?: [number, number]) => Promise<string | undefined>;
	checkUnboundAnnotationEdit?: (path: string, doc: string, quote: string) => void;
	prepareAnnotationEdit?: import('./orchestration/annotations/service').AnnotationService['prepareEdit'];
	recordFileChange?: (receipt: FileChangeReceipt) => Promise<void>;
	recordRollback?: (record: RollbackRecord) => Promise<void>;
	createOnlyPath?: string;
	beforeFileCommit?: () => Promise<void>;
	noteSourceMessages?: () => Iterable<Message | import('./orchestration/context/promptContext').PromptCheckpoint>;
	allowEvidenceConfirmation?: boolean;
}

export interface ToolApprovalContext {
	/** 宿主绑定到当前调用的同步复核。只能否决，不能申请新的权限。 */
	/** 执行器复核后返回本次绑定的目标，旧入口无返回值时仍须单独校验。 */
	checkAccess?: () => ToolDefinition | void;
	permissions: PermissionPolicy;
	approve?: (approval: ToolApproval, identity?: string, approvalId?: string) => Promise<ApprovalResult>;
	retryApproval?: { approval: ToolApproval; identity: string; approvalId: string };
	saveApprovalMode?: (mode: ExecutionMode) => Promise<void>;
	recordApproval?: (record: ApprovalRecord) => Promise<void>;
}

export interface ToolCollaboration {
	automationDraft?: true;
	historySearch?: RunContext['historySearch'];
	askUser?: (questions: readonly import('./tools/askUserQuestion').UserQuestion[]) => Promise<import('./tools/askUserQuestion').QuestionResponse>;
	conversationTools?: import('./tools/conversationTools').ConversationToolAccess;
	recall?: RunContext['recall'];
	knowledge?: RunContext['knowledge'];
	memoryAuthorized?: RunContext['memoryAuthorized'];
	memoryV2?: RunContext['memoryV2'];
	memoryV2Access?: RunContext['memoryV2Access'];
	openMemoryWritePreview?: RunContext['openMemoryWritePreview'];
	goalReport?: RunContext['goalReport'];
	chatTasks?: RunChatTasks;
	plan?: import('./tools/planTools').RunPlanTools;
	skillRun?: SkillRun;
	subagents?: SubagentToolAccess;
}

export interface ToolServices {
	/** 每项写入前重新判断新指令和目录规则，不能以外层工具的准入替代。 */
	batchAdmission?: (call: ToolCall) => string | undefined | Promise<string | undefined>;
	batchSteering?: AbortSignal;
	/** 仅宿主批量入口发出的单项操作。 */
	batchEntry?: { textVerified?: true };
	mcpRun?: McpRun;
	dialogAttachments?: RunContext['dialogAttachments'];
	attachmentReports?: ReadonlyMap<string, string>;
	browserBatch?: import('./tools/external/browserRecords').BrowserBatch;
	onShellOutput?: (output: ShellOutputPreview) => void;
}

export interface ToolAuditContext {
	recordRequest?: RunContext['recordRequest'];
	recordAudit?: (audit: ConversationAudit) => Promise<void>;
	/** 仅属于本次调用。文件落盘与附属记录写入是两个独立的事实。 */
	completion?: { progress?: ToolProgress; fileCommitted?: true; issues: Set<ToolCompletionIssue>; externalRequest?: ExternalRequestFacts; verifyDelivery?: () => void };
}

export interface ProgrammaticReadContext {
	programmaticRead?: true;
	readProgramFile?: (ctx: ToolContext, path: import('./tools/support/pathUtils').ResolvedToolPath) =>
		Promise<string | ({ text: string } & import('./tools/support/lineWindow').LineCursor)>;
	readCursor?: import('./tools/support/lineWindow').LineCursor;
	/** 只登记即将交给同一批只读调用的来源，交付后即释放。 */
	programmaticSource?: (file: import('./tools/support/pathUtils').ResolvedToolPath, lines?: [number, number], textPath?: string) => void;
	programmaticReadPage?: (page: ProgrammaticReadPage) => void;
	programmaticConcurrency?: number;
	programmaticSteering?: AbortSignal;
	programmaticMatches?: {
		lines: { path: string; version: string; line: number; start: number; end: number }[];
		keep: (path: string, version: string, text: string) => void;
		resume?: MatchCursor;
		verified?: boolean;
		next?: MatchCursor;
	};
	programmaticSearchBatch?: import('./tools/workspaceTools').SearchBatch;
	programmaticSearchPage?: (page: { paths?: string[]; nextOffset?: number; complete: boolean; partial?: true }, onDelivered?: () => void) => void;
}

/** 运行时仍传递同一对象。只需要部分能力的组件依赖对应接口。 */
export interface ToolContext extends ToolCallContext, ToolFileAccess, ToolApprovalContext,
	ToolCollaboration, ToolServices, ToolAuditContext, ProgrammaticReadContext {}

/** 操作的副作用范围。命令处按实际沙箱状态精确给出，其余按审批类别给出。 */
export type ToolEffect = 'network' | 'outside-vault' | 'subprocess' | 'vault-write';

/** 由本地命令准备阶段生成。不得从模型输入或审批标题推断。 */
export interface CommandScope {
	shell: 'Bash' | 'PowerShell';
	binary: string;
	sandbox: 'vault-write' | 'unrestricted';
	directoryId: string;
	background: boolean;
	timeout: number;
}

export interface CommandRule {
	workspace?: string;
	cwd: string;
	command: string;
	/** 旧记录没有范围，仅供展示和移除。 */
	scope?: CommandScope;
}

export interface ToolApproval {
	commandScope?: CommandScope;
	workspace?: string;
	effects?: ToolEffect[];
	title: string;
	target: string;
	intent?: string;
	before?: string;
	after?: string;
	fileCreate?: true;
	editableNote?: true;
	/** 当前任务共享且已精确定位的单条批注，仅在该笔记编辑的自动审核中使用。 */
	annotationReview?: {
		evidence: Pick<import('./orchestration/annotations/model').Annotation, 'id' | 'kind' | 'body' | 'quote'>
			& { lines: number[]; column: number; headings?: string[] };
		replacement: string;
		verify(): Promise<void>;
	};
	kind?: 'shell' | 'vault-shell' | 'access' | 'mcp' | 'web-search' | 'web-fetch' | 'web-image' | 'media' | 'browser' | 'memory-deep';
	reason?: string;
	/** 随搜索发给服务方的用户原始问题，供审批卡片展示并交给自动审核。 */
	originalQuestion?: string;
	background?: true;
	destination?: string;
	humanRequired?: true;
	/** 由投递工具核对过来源的当前用户授权原文。 */
	userAuthorization?: string;
}

/** 用户对一次审批的完整决定。布尔结果仍表示单纯的允许或拒绝。 */
export interface ApprovalDecision {
	allow: boolean;
	editedContent?: string;
	/** 记住当前工作目录下的完整命令，后续相同命令不再询问。 */
	remember?: boolean;
	/** 拒绝时交给模型的下一步说明。 */
	instruction?: string;
	/** 允许后切换执行模式。 */
	switchMode?: ExecutionMode;
}

export type ApprovalResult = boolean | ApprovalDecision;

export interface ImageToolOutput {
	content: string;
	isError?: boolean;
	images?: ImageContent[];
	/** 与 images 对齐的原始来源；缺省的工具图片按会话缓存副本复核。 */
	imageSources?: (ImageSourceMeta | undefined)[];
	generatedMedia?: GeneratedMediaRef[];
	generatedVideoJobId?: string;
}

/** 本地行为分类可比审批存档更细。只有原有 ToolEffect 会进入审批记录。 */
export const toolImpacts = [
	'network', 'outside-vault', 'subprocess', 'vault-write', 'file-read', 'file-write', 'file-delete', 'history-read',
	'conversation-write', 'task-write', 'memory-write', 'user-interaction', 'agent-control', 'browser-control',
	'directory-read', 'tool-call', 'unknown',
] as const;
export type ToolImpact = typeof toolImpacts[number];

/** 调用前基于静态声明与入参的纯判断结果。只可收紧，不能突破工具的静态上界。 */
export interface ToolBehaviorHint {
	parallel?: boolean;
	effects?: readonly ToolImpact[];
	/** 若为 true，要求准备结果给出非空 resourceKeys 才允许并发。 */
	requireResourceKey?: boolean;
}

/** 准备前的动态行为初判。 */
export interface ToolBehaviorInitial {
	parallel: boolean;
	effects: readonly ToolImpact[];
	requireResourceKey: boolean;
}

/** 准备后的动态行为终判（结合真实审批、资源键与解析后的真实工具）。 */
export interface ToolBehaviorFinal {
	parallel: boolean;
	resourceKeys: readonly string[];
	effects: readonly ToolImpact[];
	destructive: boolean;
}

/** 宿主将已校验的业务输出转换成交付内容，执行器另行核定身份、审批和完成状态。 */
export type ToolDelivery = string | ImageToolOutput | FileDelivery | CommandDelivery;
export type FileDelivery = { content: string; fileReads: FileReadPage[] } | { content: string; fileRead: FileReadPage } | { content: string; noteChange: NoteChange };
export type CommandDelivery =
	| { content: string; shellStatus: ShellStatus; execution?: ToolExecutionFacts; changedPaths?: string[] }
	| { content: string; execution: ToolExecutionFacts };

export interface PreparedTool {
	/** 本次准备命中的通用资源键（如文件 dev/ino），供并发去重与冲突隔离。 */
	resourceKeys?: readonly string[];
	/** 准备阶段明确的真实副作用（用于无审批的直放路径或细化上界）。 */
	effects?: readonly ToolImpact[];
	/** 准备阶段确认本次调用不可并发（只可收紧）。 */
	parallel?: boolean;
	approval?: ToolApproval;
	approvalIdentity?: string;
	independent?: true;
	/** 记忆工具回执的引用标识：模型请求正文为 JSON，会话持久层改存引用标记。 */
	memoryV2Receipt?: { token: string; tool: 'SearchMemory' | 'WriteMemory' };
	run(editedContent?: string): Promise<ToolDelivery> | string;
}

/** 工具自身声明的静态边界。注册来源与身份由注册表确定，不从这里授予权限。 */
export interface ToolMetadata {
	isReadOnly: boolean;
	/** 可能造成不可逆后果（删除、任意命令）。只读工具一律为假。 */
	destructive?: boolean;
	/** 内部标记：可与同批独立调用并发。缺省即不并发，不进模型可见 schema。 */
	concurrentSafe?: true;
	/** 静态副作用上界；参数级纯判断与准备阶段可按真实路径细化。 */
	effects?: readonly ToolImpact[];
	maxResultSizeChars?: number;
}

type ToolPreparation = (input: unknown, ctx: ToolContext) => Promise<PreparedTool> | PreparedTool;

/** 仅保存在本地，外部服务的参数声明和本次连接的授权绑定相互独立。 */
export interface McpToolMetadata {
	kind: 'tool' | 'resource' | 'search' | 'invoke';
	binding: string;
	label: string;
	dialogReadOnly?: true;
	serverId?: string;
	connectionKey?: string;
	remoteName?: string;
}

export type ToolBehaviorContext = Pick<ToolContext, 'task' | 'dialogAttachments' | 'callOrigin'> & {
	mcpRun?: Pick<NonNullable<ToolContext['mcpRun']>, 'hasServers'>;
};

export interface ToolDefinition extends ToolSpec, ToolMetadata {
	mcp?: McpToolMetadata;
	/** 基于入参与只读上下文的纯判断，只可收紧并发或细化影响范围，不得产生副作用。 */
	classify?: (input: unknown, ctx: ToolBehaviorContext) => ToolBehaviorHint | undefined;
	/** 供并发分组的只读探测入口（不触发审批或远程/写入路径）；缺省回退到 prepare。 */
	prepareConcurrent?: ToolPreparation;
	isAvailable?(): boolean;
	/** 按本次运行判断是否值得展示，例如尚无后台命令或尚无下级分工。 */
	isVisible?(ctx: import('./tools/toolVisibility').ToolScene): boolean;
	prepare: ToolPreparation;
}

/* ───────────── 模型 ───────────── */

export interface PrefixDiagnosticHost {
	sessionId: string;
	previousBaseline?: import('./communication/prefixStability').SavedPrefixBaseline;
	hadInvalidBaseline?: boolean;
	hasPriorHistory?: boolean;
	previousWarming?: import('./communication/cacheWarmer').SavedCacheWarmingEvent;
	/** 最近一次同会话主请求的实际派发时刻（含失败请求），仅本地诊断用。 */
	lastDispatchAt?: number;
	/** 最近一次成功保温的时刻（跨重启保留，仅本地诊断用）。 */
	lastWarmedAt?: number;
	onBaselineCommitted?: (baseline: import('./communication/prefixStability').SavedPrefixBaseline) => void;
	onDispatch?: (at: number) => void;
	onWarmingEvent?: (event: import('./communication/cacheWarmer').SavedCacheWarmingEvent) => void;
	canWarm?: () => boolean;
	recordDiagnostic(diagnostic: import('./communication/prefixStability').SavedPrefixDiagnostic): Promise<void>;
	recordWarming(event: import('./communication/cacheWarmer').SavedCacheWarmingEvent): Promise<void>;
}

export interface ModelRequest {
	/** 本次请求最终产出的唯一工具与记忆访问范围（直接入口、间接目标、被裁减能力与记忆访问）；不随协议序列化。 */
	toolScope?: RequestToolScope;
	/** 本轮实际允许执行的工具名（场景/权限允许集合减去硬上限裁掉或不可用的工具）；不随协议序列化。 */
	toolExecutionAllowList?: readonly string[];
	retrievalTrace?: import('./orchestration/semantic/recall').RetrievalTrace[];
	/** 记忆只记录引用与版本，不保存正文。 */
	memoryTrace?: import('./orchestration/context/contextDelivery').LegacyMemoryTrace[];
	memoryWrite?: true;
	/** 提示中包含授权检索到的本地原文；没有会话记录接管时，独立调用轨迹只保留发送元数据。 */
	containsLocalEvidence?: true;
	/** 提示中包含记忆的参考块或工具回执；请求快照与记录对象必须显式携带此脱敏标记。 */
	containsMemoryEvidence?: true;
	/** 记忆最终传输核对：适配器转换后的实际载荷必须与获授权快照一致；仅在发送前比对，不落盘。 */
	memoryV2Wire?: {
		residentPrompt?: string;
		recallPrompt?: string;
		taskPrompt?: string;
	};
	focusedTools?: true;
	calculationDelivery?: true;
	/** 主会话前缀稳定性诊断与缓存保温状态宿主；子代理、侧聊与辅助调用不提供。 */
	prefixDiagnostic?: PrefixDiagnosticHost;
	/** 空闲缓存保温重放前的非交互式权限与路由复核；不得弹窗或绕过权限。 */
	revalidateForWarming?: (address: string, search?: string) => Promise<boolean>;
	/** Local bookkeeping carried through SDK callbacks in the Electron renderer. */
	diagnosticOwner?: string;
	requestCapture?: import('./communication/diagnostics').RequestCapture;
	onDispatch?: (address: string, send: number, meta?: { requestId: string; attempt: number }) => Promise<void>;
	/** 无派发通知的兼容通道在发送检查通过后推进工具窗口与普通上下文。此信号不能证明记忆已发送。 */
	commitTools?: () => void | Promise<void>;
	auditApprovalId?: string;
	beforeSend?: (address: string, destinationFingerprint?: string, routeFingerprint?: string, search?: string) => Promise<void>;
	/** 地址及授权检查通过，即将向模型发出网络请求。 */
	onTransmission?: (address: string) => Promise<void>;
	/** 后台请求在协议与代理适配完成后，用实际发送体的字节数做最后一次授权和额度核验。 */
	authorizeWire?: (address: string, bytes: number) => Promise<void>;
	/** Local-only names for source attribution. The provider payload contains neither map. */
	contextSources?: { mcpTools?: ReadonlyMap<string, string>; rules?: ReadonlyMap<string, string> };
	onContextComposition?: (value: import('./contextMetrics').ContextComposition) => void;
	providerId: string;
	model: string;
	system?: string;
	messages: Message[];
	tools: ToolSpec[];
	/** 旧版 Claude 延迟工具搜索可引用的窗口新增工具；用于把搜索回执转为 tool_reference。 */
	toolSearchDeferred?: readonly string[];
	signal?: AbortSignal;
	maxTokens?: number;
	temperature?: number;
	/** null 固定为不请求推理档位，缺省兼容旧请求的默认行为。 */
	reasoning?: string | null;
	/** 无法确认本连接可以无推理运行时，拒绝发送。 */
	requireReasoningOff?: true;
	/** 后台建议的最低推理档位。只有连接已确认且不会升档时才采用，显式设置优先。 */
	reasoningPreference?: 'off' | 'low' | 'medium';
	sessionId?: string;
	maxRetries?: number;
	/** 本次请求的最终答复需要遵循的 JSON Schema。 */
	responseSchema?: Record<string, unknown>;
	/** Explicitly attached to a user message. Binary data is loaded for this request only. */
	video?: { messageIndex: number; hasFiles: boolean; load: (signal: AbortSignal) => Promise<ModelVideo[]> };
	/** PDF 原件只随独立解析请求读取和发送。 */
	pdf?: { messageIndex: number; load: (signal: AbortSignal) => Promise<{ filename: string; data: string }> };
	/** 已上传到 DeepSeek Files API 的文档只随独立解析请求引用；显式密钥走固定官方端点。 */
	file?: { messageIndex: number; fileId: string; apiKey: string };
	images?: {
		required: boolean;
		references: ReadonlyMap<number, readonly ImageReference[]>;
		load: (signal: AbortSignal, onAsset?: (messageIndex: number, path: string, data: string) => void) => Promise<Map<number, ImageContent[]>>;
	};
	contextCompactionId?: string;
	auditInputs?: RequestInputSource[];
	/** 用量账本归类；缺省为主聊天请求。 */
	usageKind?: ModelUsageKind;
}

export interface RequestInputSource {
	kind: 'image' | 'video' | 'pdf' | 'document' | 'audio';
	messageIndex?: number;
	path: string;
	fingerprint?: string;
}

/**
 * 一次准备发送的完整快照。wire 来自最终序列化边界，是否派发以关联的传输记录为准。
 * payload 保留用于识别旧版记录的较早捕获口径。
 */
export interface ModelRequestSnapshot {
	retrievalTrace?: import('./orchestration/semantic/recall').RetrievalTrace[];
	memoryTrace?: import('./orchestration/context/contextDelivery').LegacyMemoryTrace[];
	memoryWrite?: true;
	taskId: string;
	/** 与本轮助手消息标识一致，便于把请求和回复对上。 */
	requestId: string;
	/** 插件层第几次重试。 */
	attempt: number;
	/** 同一次重试内第几次实际发送（含 SDK 内部重试）。 */
	send: number;
	at: number;
	providerId: string;
	model: string;
	api: string;
	baseUrl: string;
	address: string;
	method: string;
	source: 'wire' | 'payload';
	delivery?: 'prepared';
	approvalId?: string;
	contextCompactionId?: string;
	bodyBase64?: string;
	media?: { toolCallId?: string; jobId?: string; frame?: number };
	inputs?: RequestInputSource[];
	/** 只保留诊断必需头，凭据一律不落盘。 */
	headers: Record<string, string>;
	body?: unknown;
	bodyText?: string;
	bodyBytes: number;
	status?: number;
	providerRequestId?: string;
	stopReason?: string;
	endedAt?: number;
}

/** 一次文件级回退的事实。undo 指向恢复前内容的备份，使回退本身可再撤销。 */
export interface RollbackRecord {
	callId?: string;
	checkpoint: string;
	path: string;
	target: string;
	result: 'restored' | 'unchanged' | 'failed';
	at: number;
	bytes?: number;
	undo?: string;
	error?: string;
}

export type ToolProgress =
	| { kind: 'archive'; archived: boolean; ids: string[]; failed: string[]; total: number }
	| { kind: 'batch'; completed: number; total: number; operation: string }
	| { kind: 'backup'; backup: string }
	| { kind: 'publication'; id: string; operation: 'create' | 'fork'; status: 'present' | 'unknown' }
	| { kind: 'memory'; action: 'saved' | 'removed' }
	| { kind: 'deleted'; ids: string[] }
	| { kind: 'delivery'; id: string; status: 'created' | 'started' | 'accepted' }
	| { kind: 'conversation'; id: string; archived?: boolean; renamed?: true; forked?: true; pending?: 'rename' | 'workspace' | 'mode' }
	| { kind: 'browser'; completed: number; total: number; stop?: 'denied' | 'stopped' | 'uncertain' };

export interface ExternalRequestFacts {
	kind: 'media' | 'mcp';
	state: 'not-sent' | 'uncertain' | 'responded';
	/** 仅供核对。展示必须使用经过路径和归属复核的独立引用。 */
	saved?: GeneratedMediaRef;
	videoJobId?: string;
	deliveryFailed?: true;
}

export const toolCompletionIssues = [
	'file-change', 'checkpoint', 'rollback', 'cleanup', 'annotation', 'command-audit', 'command-observation',
	'tool-audit-end', 'error-audit',
] as const;
export type ToolCompletionIssue = typeof toolCompletionIssues[number];

/** 工具结束审计与可恢复的消息共用同一组执行事实。 */
interface ToolCompletionFacts {
	/** 仅由宿主更新。已发生的步骤在取消、回执失败和恢复时也不能丢弃。 */
	progress?: ToolProgress;
	operation?: string;
	impacts?: ToolImpact[];
	externalRequest?: ExternalRequestFacts;
	/** 在提交后的回执异常或记录不完整时，明确目标文件已经变更。 */
	fileCommitted?: true;
	completionIssues?: ToolCompletionIssue[];
}

/** 一次工具执行的事实。命令类必须有退出码与输出字节数；外置必须给出路径。 */
export interface ToolExecutionFacts extends ToolCompletionFacts {
	/** 本机检索器报告的范围，不由模型或检索到的文本填写。 */
	searchPage?: { complete: boolean; nextOffset?: number; partial?: true };
	exitCode?: number | null;
	stdoutBytes?: number;
	stderrBytes?: number;
	truncated?: boolean;
	spillPath?: string;
	spillBytes?: number;
	outputPaths?: { stdout?: string; stderr?: string };
	/** 输出过大但外置保存失败，全文已丢失。 */
	spillFailed?: boolean;
	cwd?: string;
	sandbox?: string;
	readOnly?: boolean;
	destructive?: boolean;
	/** 外置文件被丢弃时，记下哪个流丢了多少字节。 */
	lostOutput?: { channel: string; bytes: number }[];
}

/** 审批的请求侧与决定侧，按 approvalId 成对。拒绝与预批准短路同样留证。 */
export interface ApprovalRecord {
	approvalId: string;
	/** 人工重试所对应的自动拒绝记录。 */
	retryOf?: string;
	callId: string;
	toolName: string;
	phase: 'request' | 'decision';
	at: number;
	kind?: ToolApproval['kind'];
	effects?: ToolEffect[];
	target?: string;
	reason?: string;
	intent?: string;
	background?: boolean;
	humanRequired?: boolean;
	fileCreate?: true;
	/** 模型提交的实际参数。 */
	input?: unknown;
	outcome?: 'allow-once' | 'always-allow' | 'allow-switch-mode' | 'deny' | 'aborted'
		| 'pre-approved' | 'auto-approved' | 'auto-denied' | 'auto-timeout' | 'auto-incomplete';
	decidedBy?: 'user' | 'auto-review' | 'rule' | 'runtime';
	instruction?: string;
	switchMode?: ExecutionMode;
	/** 命中或写入的「始终允许」规则。 */
	rule?: CommandRule;
	durationMs?: number;
}

/** 轮次与步骤的一等边界记录。纯审计，不参与恢复点推进。 */
export interface RunBoundary {
	runId?: string;
	kind: 'turn-start' | 'turn-end' | 'step-start' | 'step-end';
	turn: number;
	at: number;
	step?: number;
	phase?: RunStep['phase'];
	call?: Pick<ToolCall, 'id' | 'name'>;
	outcome?: 'ok' | 'error' | 'skipped' | 'interrupted';
}

/** 一段流式增量。dt 是相对本批起点的毫秒偏移。 */
export interface StreamDelta {
	kind: 'text' | 'thinking' | 'tool-input';
	contentIndex: number;
	dt: number;
	text: string;
}

/** 一批增量；end 只出现在该次尝试的最后一批，失败与中断同样留下已产出的部分。 */
export interface StreamBatch {
	channel?: 'auxiliary';
	send?: number;
	requestId: string;
	attempt: number;
	at: number;
	deltas: StreamDelta[];
	end?: {
		at: number;
		outcome: 'ok' | 'error' | 'aborted';
		stopReason?: string;
		rawStopReason?: string;
		firstDeltaMs?: number;
	};
}

/** 一次失败的结构化事实。自由文本只作补充，判定依据都在字段里。 */
export interface RunFailure {
	requestId: string;
	attempt: number;
	at: number;
	phase: 'model' | 'context' | 'skill-access';
	message: string;
	retryable: boolean;
	code?: string;
	httpStatus?: number;
	providerRequestId?: string;
	/** 随后安排的重试等待；不再重试时缺省。 */
	retryDelayMs?: number;
	retryLimit?: number;
}

export interface ImageSourceMeta {
	kind: 'file' | 'cache' | 'url';
	path: string;
	/** 文件解析后的稳定位置（库内相对路径或绝对路径）；回放时用于确认仍是同一文件。 */
	resolved?: string;
}

export type ImageReference =
	| { kind: 'file'; path: string; fingerprint?: string; source?: ImageSourceMeta; replayCredential?: import('./orchestration/context/contextDelivery').SavedImageCredential }
	| { kind: 'vault-link'; path: string; sourcePath?: string; fingerprint?: string; source?: ImageSourceMeta; replayCredential?: import('./orchestration/context/contextDelivery').SavedImageCredential }
	| { kind: 'url'; path: string; source?: ImageSourceMeta; replayCredential?: import('./orchestration/context/contextDelivery').SavedImageCredential }
	| { kind: 'pasted' | 'tool'; path: string; fingerprint?: string; source?: ImageSourceMeta; replayCredential?: import('./orchestration/context/contextDelivery').SavedImageCredential };

export type ModelVideo = { mimeType: string } & ({ data: string; url?: never } | { url: string; data?: never });
export type VideoSourceKind = 'file' | 'link';

export interface ModelResponse {
	/** 仅在进度提醒或补查轮次识别，表示本次正文还不是正式答复。 */
	progressOnly?: true;
	id?: string;
	attempt?: number;
	send?: number;
	structuredOutput?: true;
	content: string;
	thinking?: string;
	toolCalls: ToolCall[];
	stopReason: StopReason;
	usage?: ModelUsage;
	reportedUsage?: ReportedUsage;
	estimatedUsage?: ModelUsageReceipt['estimatedUsage'];
	usageStatus?: ModelUsageReceipt['usageStatus'];
	metrics?: ModelMetrics;
	/** 模型随正文开头附带的上一阶段操作总结（不超过 20 字）。 */
	segmentSummary?: string;
	/** 可保存与回放的 Scribe AI 回复，包含有序内容块及服务商续调所需信息 */
	raw: AssistantRecord;
}

export interface ContextOverflowLimits {
	maxContextTokens?: number;
	actualInputTokens?: number;
	maxBodyBytes?: number;
}

export class ContextOverflowError extends Error {
	readonly limits?: ContextOverflowLimits;
	constructor(message?: string, limits?: ContextOverflowLimits) {
		super(message);
		if (limits && (limits.maxContextTokens !== undefined || limits.actualInputTokens !== undefined || limits.maxBodyBytes !== undefined)) {
			this.limits = limits;
		}
	}
}
export class RetryableModelError extends Error {}

export interface ModelStream extends AsyncIterable<ModelStreamEvent> {
	/** 上游已返回最终结果，余下增量全部在本地，无需等待网络。 */
	readonly inputComplete?: boolean;
	result(): Promise<ModelResponse>;
	cancel(reason?: unknown): void;
}

/* ───────────── 运行状态 ───────────── */

export type TerminalRunStatus = 'done' | 'file-changes-done' | 'partial' | 'failed' | 'cancelled' | 'limit' | 'interrupted';
export type RunStatus = 'idle' | 'running' | 'awaiting-approval' | TerminalRunStatus;

export type CompactionSource = { taskId: string; messageIndex?: number; derivedIndex?: number };
type CompactionMessage = { index: number; role: Message['role']; id?: string; source?: CompactionSource };
export interface ContextCompaction {
	id?: string;
	tokenMethod?: 'utf8-bytes-divided-by-four';
	summaryRequestIds?: string[];
	removed?: { history: CompactionMessage[]; current: CompactionMessage[] };
	retained?: { history: CompactionMessage[]; current: CompactionMessage[] };
	summaryText?: string[];
	summaryRequestId?: string;
	reason: 'budget' | 'overflow';
	summary: 'none' | 'saved' | 'reused' | 'failed';
	droppedHistory: number;
	droppedCurrent: number;
	shortenedToolResults: number;
	throughMessage?: number;
	/** 压缩前后的估算 token，按字节保守折算。 */
	beforeTokens?: number;
	afterTokens?: number;
	/** 被丢弃的区间，按压缩前各自序列的下标，左闭右开。 */
	droppedHistoryRange?: { from: number; to: number };
	droppedCurrentRange?: { from: number; to: number };
}

export interface RunState {
	waitingForMailbox?: boolean;
	mailboxWaitStartedAt?: number;
	mailboxWaitMs?: number;
	/** 本轮结束时的语义验收结论，由目标状态保存。 */
	goalReview?: 'passed' | 'needs-evidence';
	taskId: string;
	turn: number;
	messages: Message[];
	pendingCalls: ToolCall[];
	auxiliaryUsage?: AuxiliaryUsage[];
	contextCompaction?: ContextCompaction;
	status: RunStatus;
	createdAt?: number;
	finishedAt?: number;
	resumed?: boolean;
	error?: string;
	/** 真实派发后交付记录写盘失败：存在无法确认的记忆交付/派发尝试记录；无正文，仅供任务状态与诊断消费。 */
	deliveryUnconfirmed?: true;
}

/** 本地 MCP 恢复结果的原因分类；只传枚举与按服务去重的计数，不带服务名称或地址。 */
export type McpRestoreReason = 'disabled' | 'revoked' | 'auth' | 'failed' | 'definition-changed' | 'timed-out' | 'recovered';

export type RunEvent =
	| { type: 'state'; state: RunState }
	| { type: 'file-change'; taskId: string; receipt: FileChangeReceipt }
	| { type: 'auxiliary-usage'; auxiliaryUsage: AuxiliaryUsage[] }
	| { type: 'turn-start'; turn: number }
	| { type: 'context-compaction'; compaction: ContextCompaction }
	| { type: 'model-retry'; messageId: string; waiting: boolean; reason?: 'context' }
	| { type: 'model-intent'; intent: string }
	| { type: 'mcp-restore'; phase: 'waiting' | 'recovered' | 'timed-out' | 'unavailable'; reasons?: McpRestoreReason[]; counts?: Partial<Record<McpRestoreReason, number>>; recovered?: number; unavailable?: number }
	| { type: 'text-delta'; messageId: string; contentIndex: number; text: string; segmentSummary?: string }
	| { type: 'thinking-delta'; messageId: string; contentIndex: number; text: string }
	| { type: 'thinking-end'; messageId: string; contentIndex: number; durationMs: number }
	| { type: 'tool-start'; call: ToolCall }
	| { type: 'tool-output'; callId: string; output: ShellOutputPreview }
	| { type: 'tool-end'; call: ToolCall; result: ToolResult; skipped?: boolean }
	| { type: 'steer'; message: Message & { id: string }; dropped?: true };

export type RunCheckpoint = Exclude<RunEvent, {
	type: 'text-delta' | 'thinking-delta' | 'thinking-end' | 'model-retry' | 'model-intent' | 'mcp-restore' | 'tool-output' | 'auxiliary-usage' | 'steer' | 'file-change';
}>;

export interface SavedRetry {
	beforeMessage: number;
	event: Extract<RunEvent, { type: 'model-retry' }>;
	draft?: Pick<Message, 'content' | 'textIndex' | 'thinkingBlocks'>;
	blocks?: ({ type: 'text'; contentIndex: number; text: string } | (ThinkingBlock & { contentIndex: number }))[];
}

export interface RunObserver {
	askUser?: {
		available(): boolean;
		request(questions: readonly import('./tools/askUserQuestion').UserQuestion[], signal: AbortSignal): Promise<import('./tools/askUserQuestion').QuestionResponse>;
	};
	onEvent?: (event: RunEvent) => void;
	onWork?: (taskId: string, active: boolean) => void;
	onAutoReviewDenied?: (denial: AutoReviewDenial) => void;
	approve?: (approval: ToolApproval, signal: AbortSignal) => Promise<ApprovalResult>;
	retryConnection?: (signal: AbortSignal) => Promise<void>;
	confirmResume?: (preview: ResumePreview, signal: AbortSignal) => Promise<boolean>;
	/** 记忆写入需要用户确认时展示可取消预览；确认与取消由宿主界面直接提交本地待办。 */
	memoryWritePreview?: (preview: import('./orchestration/memoryV2/toolTypes').MemoryV2WritePreview, actions?: {
		confirm(): Promise<import('./orchestration/memoryV2/toolTypes').MemoryV2WriteResult>;
		cancel(): Promise<import('./orchestration/memoryV2/toolTypes').MemoryV2WriteResult>;
	}) => void;
}

export interface AutoReviewDenial {
	id: string;
	approval: ToolApproval;
	retry(signal: AbortSignal): Promise<ToolResult>;
}

export interface ResumePreview {
	address: string;
	request: ModelRequest;
	source: TaskRequest;
}

export interface ResumeReview {
	prepare(request: ModelRequest): void;
	beforeSend(this: void, address: string): Promise<void>;
}

/* ───────────── 第五层：通信层接口 ───────────── */

export type ModelModality = 'text' | 'image';
/** 配置中记录模型能力，当前 SDK 传输所用的 ModelModality 仍是文本和图像。 */
export type ModelInputModality = ModelModality | 'audio' | 'video' | 'pdf';
export type ConfiguredModelType = 'text' | 'image' | 'video' | 'speech-synthesis' | 'speech-recognition' | 'embedding' | 'rerank' | 'audio' | 'other';

export interface CustomProviderSettings {
	label: string;
	baseUrl: string;
	protocol: string;
}

/** 传给通信层的自建服务商定义，模型 ID 来自设置里的模型列表 */
export interface CustomProviderDef extends CustomProviderSettings {
	id: string;
	models: string[];
}

export interface ProviderModelInfo {
	id: string;
	/** 模型上下文长度，未知时为 0 */
	contextWindow: number;
	/** 输出上限，未知时为 0 */
	maxTokens: number;
	/** 输入模态（pi 聊天模型只有 text/image） */
	input: ModelModality[];
	/** pi 是否标记该模型支持推理 */
	reasoning: boolean;
	/** 目录明确标记该模型不能关闭推理 */
	requiresReasoning?: boolean;
	/** 目录里该模型自己的地址与协议 */
	baseUrl: string;
	api: string;
	/** 支持的推理档位，不含关闭 */
	thinkingLevels: ThinkingLevel[];
}

/** 单个模型的覆盖配置；缺省字段回落到服务商配置，再回落到目录元数据 */
export interface ModelOverride {
	embedding?: import('./communication/embeddingProfiles').EmbeddingOptions;
	type?: ConfiguredModelType;
	mediaOptions?: Partial<Record<import('./communication/mediaApi').MediaOperation, import('./communication/mediaApi').MediaValues>>;
	imageDefaults?: import('./orchestration/settings/mediaSettings').ImageOptions;
	videoDefaults?: import('./orchestration/settings/mediaSettings').VideoOptions;
	voice?: string;
	speechSynthesis?: import('./orchestration/settings/mediaSettings').SpeechSynthesisOptions;
	speechRecognition?: import('./orchestration/settings/mediaSettings').SpeechRecognitionOptions;
	baseUrl?: string;
	protocol?: string;
	contextWindow?: number;
	maxTokens?: number;
	input?: ModelInputModality[];
	output?: ModelModality[];
	capabilities?: {
		reasoning?: boolean;
		tools?: boolean;
		structuredOutput?: boolean;
	};
	/** 该模型开放的推理档位，供聊天界面的档位选择器使用 */
	thinkingLevels?: string[];
	/** 新配置保留用户填写的英文值，旧配置沿用原有模型映射。 */
	literalThinkingLevels?: true;
	/** 旧版单档位字段，仅用于迁移读取 */
	thinkingLevel?: string;
}

export interface ModelProviderInfo {
	id: string;
	label: string;
	models: ProviderModelInfo[];
	/** 目录另列的专用模型类型，不能作为聊天模型使用。 */
	nonChatModelTypes?: ReadonlyMap<string, ConfiguredModelType>;
	/** 服务商自带的默认地址；模型地址不统一时为空 */
	baseUrl: string;
	/** 服务商自带的协议；模型协议不统一时为空 */
	protocol: string;
	/** 该服务商可选的协议（来自其模型目录） */
	protocols: string[];
	/** OAuth 登录能力及是否由订阅套餐提供 */
	oauth?: { subscription: boolean };
}

export type ModelCatalogModelType = ConfiguredModelType;

export interface ModelCatalogDetails {
	/** 服务商目录明确标注的模型类型，缺失时不作推断 */
	type?: ModelCatalogModelType;
	connectionProtocol?: string;
	contextWindow?: number;
	/** 本地推理服务当前实际加载的上下文长度（运行时上限，优先约束预算）。 */
	loadedContextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	tools?: boolean;
	thinkingLevels?: readonly string[];
	reportedThinkingLevels?: readonly string[];
	/** 目录对本模型能否关闭推理的确认：true 可以，字符串是可以且关闭时发送该档位值，false 是服务商官方目录明确说不能 */
	thinkingOff?: false | true | string;
	/** 本次本机目录是否确认 LM Studio 的 off 支持，包括实例别名。false 仅表示没有确认。 */
	lmStudioReasoningOff?: boolean;
	/** 当前协议公布的无序选项，与可影响前台初始选择的有序档位列表分开。 */
	supportedEfforts?: readonly string[];
	/** 服务端明确公布的默认值。不能把无序选项的第一项当成默认。 */
	defaultEffort?: string;
	inputModalities?: readonly string[];
	videoInput?: boolean;
	outputModalities?: readonly string[];
	structuredOutput?: boolean;
	/** The catalog advertises structured JSON without specifying a schema contract. */
	jsonOutput?: boolean;
	evidence?: Partial<Record<ModelCatalogField, ModelCatalogEvidence>>;
}

export interface ProviderModelDetails {
	/** 确认资料时服务商的地址和协议 */
	connection: string;
	source: ModelCatalogResult['source'];
	models: Record<string, ModelCatalogDetails>;
}

export type ModelCatalogField = Exclude<keyof ModelCatalogDetails, 'evidence'>;
export interface ModelCatalogEvidence {
	source: 'provider' | 'docs' | 'models.dev' | 'pi' | 'bundled';
	checkedAt?: string;
	/** 在线公共目录逐字段核实的服务商、接口地址、协议和完整型号。 */
	effortRoute?: string;
	conflict?: true;
}

export interface ModelCatalogNotice {
	source: 'models.dev' | 'pi';
	status: 'stale-fallback' | 'failed';
	reason?: 'timeout' | 'network' | 'http' | 'invalid';
}

export interface ModelCatalogResult {
	models: string[];
	specializedModels?: string[];
	source: 'provider' | 'docs' | 'pi' | 'models.dev' | 'bundled';
	details?: ReadonlyMap<string, ModelCatalogDetails>;
	updatedAt?: string;
	stale?: true;
	partial?: true;
	/** 目录明确停用的型号不能由公共资料补回。 */
	unavailable?: readonly string[];
	embeddingNotice?: 'partial' | 'unavailable' | 'subscription';
	notices?: readonly ModelCatalogNotice[];
}

export type ModelConnectionIssue = 'unknown-provider' | 'missing-protocol' | 'unsupported-protocol' | 'missing-address' | 'invalid-address' | 'incompatible-address';

export interface ModelConnection {
	api: string;
	baseUrl: string;
	source: 'catalog' | 'compatible' | 'configured' | 'unresolved';
	issue?: ModelConnectionIssue;
	addressFromAuth?: true;
	/** Resolved Cloudflare routing header, part of the receiver selected for embedding. */
	gatewayId?: string;
}

export interface ModelService {
	embed?(request: import('./communication/embeddings').EmbeddingInput): Promise<Float32Array[]>;
	readonly tracksDispatch?: true;
	providers(): ModelProviderInfo[];
	withPreparedModels?<T>(work: () => Promise<T>): Promise<T>;
	prepareModel?(this: void, model: Pick<RunContext['model'], 'providerId' | 'model'>, signal?: AbortSignal): Promise<void>;
	modelConnection(this: void, providerId: string, model: string): ModelConnection;
	modelType?(this: void, providerId: string, model: string): ConfiguredModelType | undefined;
	modelCapabilities?(this: void, providerId: string, model: string): {
		structuredOutput: boolean; tools?: boolean; imageInput?: boolean; videoAnalysis?: VideoSourceKind; pdfAnalysis?: boolean;
	};
	thinkingOptions(this: void, model: Pick<ModelRequest, 'providerId' | 'model'>, preferred?: string): {
		levels: string[];
		level?: string;
	};
	/** 官方资料对本模型能否关闭推理的结论，含内置记录；没有资料时为 undefined */
	thinkingOffSupport?(this: void, providerId: string, model: string): false | true | string | undefined;
	/** 本连接确认支持关闭推理，或确认模型没有推理模式。 */
	canRunWithoutReasoning?(this: void, providerId: string, model: string): boolean;
	modelOrigin?(model: RunContext['model']): string | undefined;
	contextLimits?(model: RunContext['model']): Pick<ProviderModelInfo, 'contextWindow' | 'maxTokens'> | undefined;
	/** 最终模型与协议是否支持原生的对话中工具新增/变更事件；只看能力标记，不按服务商名称推断。 */
	toolTransport?(this: void, model: RunContext['model']): import('./tools/toolWindow').ToolTransport;
	modelPrice?(model: RunContext['model']): { input: number; output: number; cacheRead: number; cacheWrite: number; endpoint: string } | undefined;
	login(providerId: string, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential>;
	listProviderModels(providerId: string, signal?: AbortSignal, refresh?: 'manual'): Promise<ModelCatalogResult>;
	/** 自建/本地服务商：直接向它的 /models 查询模型清单 */
	listCustomModels(providerId: string, baseUrl: string, signal?: AbortSignal): Promise<Omit<ModelCatalogResult, 'source'> & { baseUrl: string }>;
	/** 用量回调更新当前尝试的累计快照，同一次请求的多次回调只保留最新值。 */
	send(request: ModelRequest, onUsage?: (usage: ModelUsageReceipt) => void): Promise<ModelResponse>;
	stream(request: ModelRequest, onUsage?: (receipt: ModelUsageReceipt) => void): ModelStream;
	/** 当前模型服务实例的启动标识，用于区分重启前后的保温与诊断记录。 */
	readonly runtimeInstanceId?: string;
	/** 读取当前进程内空闲缓存保温状态（仅内存元数据，不含正文或凭据）。 */
	cacheWarmingStatus?(): import('./communication/cacheWarmer').CacheWarmingRuntimeStatus;
	/** 订阅空闲缓存保温状态变更（供设置界面刷新）。 */
	subscribeCacheWarming?(listener: () => void): () => void;
	/** 主动取消待触发或进行中的缓存保温（关闭开关、变更设置、切换或删除会话、权限变化时调用）。 */
	cancelCacheWarming?(reason?: import('./communication/cacheWarmer').CacheWarmingReason, sessionId?: string): void;
	/** 清理指定会话的内存前缀基准与保温记录（删除会话时调用）。 */
	resetPrefixSession?(sessionId: string): void;
	/** 卸载或停止服务时释放定时器与在途保温请求。 */
	dispose?(): void;
	/** 上传文档到服务商的 Files API，供随后的独立解析请求按 file_id 引用。 */
	uploadFile?(request: FileUploadRequest): Promise<UploadedFile>;
}

export interface FileUploadRequest {
	/** 显式密钥；文件解析走固定端点，不依赖已注册的服务商连接。 */
	apiKey: string;
	purpose: 'text_recognition' | 'rich_layout_recognition';
	filename: string;
	blob: Blob;
	signal?: AbortSignal;
	beforeSend?: (address: string) => Promise<void>;
	onTransmission?: (address: string) => Promise<void>;
	diagnosticOwner?: string;
}

export interface UploadedFile {
	id: string;
	expiresAt?: number;
	remove(): Promise<void>;
}

export type ConnectionPhase = 'connecting' | 'streaming' | 'done' | 'error';

export interface CommunicationLogEntry {
	requestId: string;
	phase: ConnectionPhase;
	at: number;
	method?: string;
	origin?: string;
	path?: string;
	status?: number;
	error?: string;
	proxy?: 'direct' | 'configured' | 'environment' | 'system';
	contextUsage?: { system: number; tools: number; project: number; session: number; dialog: number; cacheRead?: number; cacheWrite?: number };
}

export interface Transport {
	fetch: typeof fetch;
	configure(settings: CommunicationSettings): void;
	logs(): CommunicationLogEntry[];
}

export type CredentialStore = PiCredentialStore & {
	embeddingResources?(providerId: string): import('./communication/embeddingConnection').EmbeddingResources;
	/** 按密钥槽位直取；固定端点的独立服务不经服务商 ID 映射。 */
	readSecret(secretId: string, options?: { signal?: AbortSignal }): Promise<Credential | undefined>;
};

export interface CommunicationLayer {
	models: ModelService;
	modelCatalog: import('./orchestration/storage/modelCatalogStore').ModelCatalogStore;
	publicCatalogCache?: import('./communication/publicCatalogCache').PublicCatalogCache;
	transport: Transport;
	credentials: CredentialStore;
}

/* ───────────── 第四层：工具层接口 ───────────── */

/** 各模块提供工具定义，校验、授权和结果处理统一走执行入口 */
export type ToolModule = () => ToolDefinition[];

/** 注册来源只用于本地决策，不随模型声明、审批记录或工具参数传递。 */
export interface RegisteredTool {
	tool: ToolDefinition;
	/** 仅由注册模块分配，复制工具定义不会继承。 */
	exemption?: 'job-stop' | 'skill-confirmation' | 'browser-preview' | 'memory-write';
	source: 'builtin' | 'dynamic' | 'mcp';
	category: 'standard' | 'skill-app' | 'batch' | 'task' | 'plan' | 'conversation' | 'channel' | 'web' | 'media' | 'shell' | 'automation' | 'mcp';
	id: string;
	version: string;
}

export interface ToolRegistry {
	all(): ToolDefinition[];
	find(name: string): ToolDefinition | undefined;
	lookup?(name: string): RegisteredTool | undefined;
}

export interface ToolExecutor {
	/** 静态资格：内置、显式 opting-in、只读、非破坏性且当前许可放行。 */
	concurrentCall?(call: ToolCall, ctx: ToolContext): boolean;
	/** 逐个无审批探测；任一不合格整组返回 undefined，退回屏障。 */
	prepareConcurrentGroup?(calls: ToolCall[], ctx: ToolContext, contexts?: readonly ToolContext[]): Promise<Array<() => Promise<ToolResult>> | undefined>;
	execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult>;
}

export interface ExternalToolModules {
	web: ToolModule;
	shell: ToolModule;
	mcp: ToolModule;
}

export interface ToolLayer {
	disposeBrowser?(): void;
	mcp?: McpManager;
	registry: ToolRegistry;
	executor: ToolExecutor;
	external: ExternalToolModules;
	shellJobs: ShellJobs;
}

/* ───────────── 第二层：编排层接口 ───────────── */

export class MissingConversationError extends Error {}

/** 存储层已尝试发布主记录，异常时不能再把它当成一次普通的未执行。 */
export class ConversationPublicationError extends Error {
	constructor(readonly id: string, readonly status: 'present' | 'unknown', readonly cause: unknown) {
		super('对话 ' + id + (status === 'present' ? ' 已写入，后续处理未完成。' : ' 写入结果待核实。') + '请先查看记录，避免重复创建。');
	}
}

export interface HistoryRead {
	signal: AbortSignal;
	archived: boolean;
	/** 共用目录中的关联卡片只读取本批请求的会话。 */
	onlyIds?: ReadonlySet<string>;
}

/** 一个面板只请求已展开分组的有序前缀。未指定分组时按全局顺序读取。 */
export interface HistoryScope {
	group?: string;
	paths?: readonly string[];
	includeVault?: boolean;
	limit: number;
}

export interface HistoryQuery extends HistoryRead {
	scopes: readonly HistoryScope[];
	/** 平铺面板无需构建未展开的目录列表。 */
	omitFolders?: boolean;
	linked?: readonly string[];
	local?: readonly ConversationSummary[];
	/** 仅用于同一个已打开面板内的续页，重新打开或收到变更时不传。 */
	previous?: HistoryPage;
	editing?: ReadonlySet<string>;
}

export interface HistoryPage {
	rows: ConversationSummary[];
	more: string[];
	folders: string[];
}

export interface ConversationStore {
	/** 仅在内存中跟踪尚未发送的附件。服务层包装同一存储时共享这份登记。 */
	readonly cacheDrafts?: Set<{ owner: string; refs: NoteRef[] }>;
	retrieval?: import('./orchestration/semantic/service').Retrieval;
	workspaceLocked?(id: string): Promise<boolean>;
	workspaceRecord?(id: string): Promise<import('./orchestration/workspace').WorkspaceRecord | undefined>;
	saveWorkspace?(id: string, record: import('./orchestration/workspace').WorkspaceRecord, guarded: (previous: import('./orchestration/workspace').WorkspaceRecord | undefined, locked: boolean) => Promise<() => void>, check?: () => void): Promise<void>;
	subagentThreads: {
		read(rootId: string, agentId: string, legacy?: SavedSubagentEntry[]): Promise<SavedSubagentEntry[]>;
		append(rootId: string, agentId: string, records: SavedSubagentEntry[]): Promise<void>;
	};
	mediaVideoHistory?: import('./orchestration/storage/mediaVideoRecords').VideoJobHistory;
	saveRunProgress(id: string, taskId: string, summary: RunSummary): Promise<void>;
	chatTasks: ChatTaskStore;
	readPlanDraft(id: string, taskId: string): Promise<import('./orchestration/chatPlan').PlanDraft | undefined>;
	savePlanDraft(id: string, taskId: string, draft: import('./orchestration/chatPlan').PlanDraft, expectedRevision?: string): Promise<import('./orchestration/chatPlan').PlanDraft>;
	shellJobHistory: ShellJobHistory;
	list(onlyId?: string, read?: Omit<HistoryRead, 'archived'> & { archived?: boolean }): Promise<ConversationSummary[]>;
	historyPage?(query: HistoryQuery): Promise<HistoryPage>;
	observeHistory?(): () => void;
	getSummary(id: string): Promise<ConversationSummary | undefined>;
	mostRecent?(): Promise<ConversationSummary | undefined>;
	createEmpty(id: string, title?: string, check?: () => void, created?: () => void): Promise<void>;
	/** 可选的单次恢复提示。摘要与工作区核验并行，文件发生变化时返回空，由调用方单独读取。 */
	load(id: string, onSummary?: (summary: Promise<ConversationSummary | undefined>) => void): Promise<ConversationSnapshot>;
	modelTraces?: import('./orchestration/storage/modelTrace').ModelTraces;
	readDetail?: (id: string, path: string, offset: number, limits: { entries: number; bytes: number }, signal: AbortSignal) =>
		ReturnType<typeof import('./orchestration/storage/conversationDetails').readConversationDetail>;
	loadGoal(id: string): Promise<ChatGoal | null | undefined>;
	saveGoal(id: string, goal: ChatGoal | null): Promise<void>;
	rename(id: string, title: string, expected?: ConversationSummary, check?: () => void): Promise<void>;
	setArchived(id: string, archived: boolean, expected?: ConversationSummary, check?: () => void): Promise<void>;
	prepareDeletion?(id: string, expected: ConversationSummary, stop: () => Promise<void>,
		commands?: readonly { taskId: string; callId?: string }[]): Promise<ConversationSummary>;
	saveManualCompaction(id: string, summary: HistorySummary): Promise<void>;
	delete(id: string, expected?: ConversationSummary, signal?: AbortSignal, check?: () => void, removed?: () => void): Promise<void>;
	/** 按最后写入时间无损压缩。0 关闭压缩，不影响独立的诊断日志清理。 */
	archiveInactive(idleDays: number, now?: number, cleanDiagnostics?: (id: string) => boolean, isCurrent?: () => boolean): Promise<void>;
	lastOpened(): Promise<string | undefined>;
	setLastOpened(id: string): Promise<void>;
	append(id: string, entries: ConversationEntry[], consumption?: { messages: QueuedMessage[]; fifo?: boolean }): Promise<void>;
	getQueued(id: string): Promise<QueuedMessage[]>;
	assetReferences?(id: string): Promise<Set<string>>;
	cacheReferences?(deleting?: string): Promise<{ paths: Set<string>; recheck: () => void }>;
	reclaimHistoryPages?(current: () => boolean): Promise<void>;
	enqueue(id: string, message: QueuedMessage): Promise<void>;
	editQueued(id: string, messageId: string, instruction: string, skillMentions?: SkillMention[]): Promise<void>;
	deleteQueued(id: string, messageId: string): Promise<void>;
	rejectQueued(id: string, messageId: string, reason: string): Promise<void>;
	consumeSideQueue?(id: string, messageId: string, taskId: string, sideId: string): Promise<void>;
	reorderQueued(id: string, messageIds: string[]): Promise<void>;
	fork(id: string, taskId?: string, check?: () => void, inherited?: import('./orchestration/workspace').WorkspaceRecord): Promise<ConversationSnapshot>;
	replaceFrom(id: string, taskId: string, entries: ConversationEntry[], messageId?: string): Promise<void>;
}

export interface RunStep {
	phase: 'starting' | 'model' | 'tool' | 'approval' | 'tool-result' | 'mailbox';
	turn: number;
	call?: Pick<ToolCall, 'id' | 'name'>;
}

/** 记录可见性由写入方声明。注意 Message.local 只表示不计用量，不表示不进模型上下文。 */
export type RecordVisibility = 'model' | 'ui' | 'audit';

/** 每条记录的自描述信封。旧记录缺这些字段时按缺省语义解释，不回头改写。 */
export interface RecordEnvelope {
	/** 会话内单调递增，跨追加与重开连续。 */
	seq?: number;
	at?: number;
	/** 记录结构版本，与插件 data.json 里的存储布局版本无关。 */
	rv?: number;
	vis?: RecordVisibility;
	/** 读取方不认识该类型时，是否允许安全跳过。已知类型结构损坏不受此标记影响。 */
	sk?: boolean;
}

/** 会话头描述文件自身，首行且仅一条。缺项按「未启用/未知」解释。 */
export interface SessionHeader {
	type: 'session';
	conversationId: string;
	createdAt: number;
	/** 分叉的直接父会话与最初根会话，用于沿用旧版原话撤回来源。 */
	forkedFrom?: string;
	forkRoot?: string;
	vaultId?: string;
	vaultRoot?: string;
	pluginVersion?: string;
	appVersion?: string;
	platform?: string;
	timeZone?: string;
	executionMode?: string;
	permissionMode?: string;
	tools?: string[];
	skills?: string[];
	mcpServers?: string[];
	model?: RunContext['model'];
}

export type ConversationEntry = (MainConversationEntry
	| ChatTaskEvent
	| ({ type: 'subagent' } & SavedSubagentEntry)
	| { type: 'subagent-report'; taskId: string; report: SubagentReport }
	| SessionHeader) & RecordEnvelope;

export type SideRecord =
	| { type: 'side-file'; recordId: string; receipt: FileChangeReceipt; workspace?: Workspace }
	| { type: 'side-usage'; recordId: string; messages: Message[]; auxiliaryUsage?: AuxiliaryUsage[] };

export type MainConversationEntry =
	| { type: 'audit'; taskId: string; audit: ConversationAudit }
	| SideRecord
	| { type: 'queue-add'; message: QueuedMessage }
	| { type: 'queue-edit'; messageId: string; instruction: string; skillMentions?: SkillMention[] }
	| { type: 'queue-delete'; messageId: string }
	| { type: 'queue-reorder'; messageIds: string[] }
	| { type: 'queue-reject'; messageId: string; reason: string; discarded?: true }
	| { type: 'delivery'; source: string; target: string; targetTaskId: string; status: 'accepted' | 'started'; deliveryId: string }
	| { type: 'start'; task: Task; model: RunContext['model']; consumedQueueIds?: string[]; consumedAt?: number; consumedVia?: 'task' | 'steer'; resumed?: boolean; resumeFrom?: number }
	| { type: 'messages'; taskId: string; messages: Message[]; step?: RunStep; consumedQueueIds?: string[]; consumedAt?: number; consumedVia?: 'task' | 'steer' }
	| { type: 'step'; taskId: string; step: RunStep }
	| { type: 'truncate-from'; taskId: string; messageId?: string }
	| { type: 'segment'; segment: number; firstSeq: number }
	| { type: 'request'; taskId: string; snapshot: ModelRequestSnapshot }
	| { type: 'failure'; taskId: string; failure: RunFailure }
	| { type: 'stream'; taskId: string; batch: StreamBatch }
	| { type: 'boundary'; taskId: string; boundary: RunBoundary }
	| { type: 'approval'; taskId: string; approval: ApprovalRecord; sideChatId?: string }
	| { type: 'file-change'; taskId: string; receipt: FileChangeReceipt }
	| { type: 'file-summary'; taskId: string; summary: { files: number; addedLines: number; removedLines: number; tools: string[]; uncounted: number; restoredFiles: number } }
	| { type: 'rollback'; taskId: string; rollback: RollbackRecord }
	| { type: 'plan-enter'; taskId: string }
	| { type: 'destination'; taskId: string; address: string; fingerprint?: string; route?: QueuedModelDestination }
	| { type: 'retry'; taskId: string; retry: SavedRetry }
	| { type: 'history-summary'; taskId: string; summary: HistorySummary }
	| { type: 'run-summary'; taskId: string; summary: RunSummary }
	| { type: 'prompt-context'; taskId: string; checkpoint: import('./orchestration/context/promptContext').PromptCheckpoint }
	| { type: 'tool-window'; taskId: string; window: import('./tools/toolWindow').SavedToolWindow }
	| { type: 'context-delivery'; taskId: string; delivery: import('./orchestration/context/contextDelivery').SavedContextDelivery }
	| { type: 'prefix-diagnostic'; taskId: string; diagnostic: import('./communication/prefixStability').SavedPrefixDiagnostic }
	| { type: 'cache-warming'; taskId: string; event: import('./communication/cacheWarmer').SavedCacheWarmingEvent }
	| { type: 'video-item' | 'pdf-item' | 'file-item'; taskId: string; item: SavedMediaAnalysisItem }
	| { type: 'video-analysis'; taskId: string; content: string; sources?: VideoSourceKind[]; keys?: string[] }
	| { type: 'file-analysis'; taskId: string; content: string; includesPdf?: boolean; includesImages?: boolean; keys?: string[] }
	| { type: 'context-compaction'; taskId: string; compaction: ContextCompaction }
	| { type: 'auxiliary-usage'; taskId: string; usage: AuxiliaryUsage }
	| { type: 'subagent-result'; taskId: string }
	| { type: 'finish'; taskId: string; status: TerminalRunStatus; turn: number; error?: string; partial?: string; resumed?: boolean; finishedAt?: number; deliveryUnconfirmed?: true };

export interface HistorySummary {
	requestId?: string;
	throughTaskId: string;
	text: string;
	proactive?: true;
}

export interface RunSummary {
	requestId?: string;
	throughMessage: number;
	text: string;
}

export interface AttachmentVersion {
	path: string;
	fingerprint: string;
}

export interface SavedMediaAnalysisItem {
	key: string;
	content: string;
	label?: string;
	source?: AttachmentVersion;
	evidenceScopeKey?: string;
}

export interface SavedRun {
	/** 本轮真实落盘的操作，独立于发给模型的消息。 */
	fileChanges?: FileChangeReceipt[];
	/** 从现有传输审计重放，只取请求编号和终态，不复制响应、错误详情或请求头。 */
	transmissionOutcomes?: Record<string,'failed'|'cancelled'|'success'>;
	recoveredReply?: Message;
	openAudit?: import('./orchestration/storage/interruptedAudit').OpenAuditRun;
	destination?: { address: string; fingerprint?: string; route?: QueuedModelDestination };
	request: TaskRequest;
	planDraft?: import('./orchestration/chatPlan').PlanDraft;
	planArchived?: true;
	model: RunContext['model'];
	state: RunState;
	step?: RunStep;
	lastApproval?: Pick<ApprovalRecord, 'callId' | 'phase' | 'outcome' | 'target' | 'fileCreate'>;
	subagentReport?: SubagentReport;
	partial?: string;
	finalized?: boolean;
	retries?: SavedRetry[];
	historySummary?: HistorySummary;
	runSummary?: RunSummary;
	promptCheckpoints?: import('./orchestration/context/promptContext').PromptCheckpoint[];
	toolWindows?: import('./tools/toolWindow').SavedToolWindow[];
	/** 请求真正发出时交付的记忆提醒、共享待办、附带材料、技能正文与 MCP 参考块；丢失后可按当前授权与版本重建。 */
	deliveries?: import('./orchestration/context/contextDelivery').SavedContextDelivery[];
	videoItems?: SavedMediaAnalysisItem[];
	videoAnalysis?: string;
	videoAnalysisKeys?: string[];
	videoAnalysisSources?: VideoSourceKind[];
	pdfItems?: SavedMediaAnalysisItem[];
	fileItems?: SavedMediaAnalysisItem[];
	fileAnalysis?: string;
	fileAnalysisKeys?: string[];
	fileAnalysisIncludesPdf?: boolean;
	fileAnalysisIncludesImages?: boolean;
	legacyAttachmentVersions?: Map<string, string>;
}

export interface SubagentRole {
	name: string;
	description: string;
	instructions: string;
	model?: RunContext['model'];
	readOnly?: boolean;
}

export interface SubagentSettings {
	mode: 'auto' | 'explicit' | 'off';
	economicalRouting?: false;
	maxConcurrent: number;
	maxDepth: number;
	roles: SubagentRole[];
}

export interface SubagentIdentity {
	id: string;
	agentPath?: string;
	parentId?: string;
	parentTaskId?: string;
	rootTaskId: string;
	name: string;
	role: string;
	model: RunContext['model'];
	fallbackModel?: RunContext['model'];
	/** 主模型派生时启用记忆；同一子代理的后续轮次沿用。 */
	memory?: true;
}

export interface SubagentNote {
	id: string;
	from: string;
	to: string;
	text: string;
	kind: 'message' | 'result' | 'question' | 'answer' | 'exception';
	status?: RunStatus;
	agentName?: string;
	questionId?: string;
	path?: string;
	inline?: boolean;
	review?: { status: 'pending' | 'returned' | 'passed' | 'blocked'; reason?: string };
}

export interface SubagentReview {
	kind: 'review';
	noteId: string;
	disposition: 'use' | 'defer' | 'revise' | 'blocked';
	reason?: string;
	errorKey?: string;
}

export type SubagentRecord =
	| { kind: 'create'; agent: SubagentIdentity; history?: Message[]; instructions?: string; readOnly?: boolean; planning?: true; allowProvider?: boolean; modelOrigin?: string; reportDestination?: QueuedModelDestination; thread?: true; receiptAudit?: true; receiptBatches?: string[] }
	| { kind: 'manual-compaction-applied'; at: number; throughTaskId: string; summary: string; requestId?: string }
	| { kind: 'run'; entry: Exclude<MainConversationEntry, SideRecord | { type: 'segment' } | { type: 'truncate-from' } | { type: 'queue-add' | 'queue-edit' | 'queue-delete' | 'queue-reorder' | 'queue-reject' | 'delivery' }> }
	| { kind: 'visibility'; closed: boolean; notification?: SubagentNote }
	| { kind: 'schedule'; task: Task; mode?: ExecutionMode; restored?: true; review?: SubagentReview; model?: RunContext['model'] }
	| { kind: 'unschedule'; taskId: string }
	| { kind: 'run-link'; taskId: string; planning?: true; finished?: true }
	| { kind: 'submission'; taskId: string; text: string; receiptGroups?: ReceiptGroup[] }
	| { kind: 'note'; note: SubagentNote }
	| SubagentReview
	| { kind: 'delivered'; ids: string[] }
	| { kind: 'request'; request: SubagentRequest }
	| { kind: 'request-answer'; requestId: string; at: number; allowed: boolean; aborted?: boolean; instruction?: string };

export interface SavedSubagentEntry {
	agentId: string;
	threadAfter?: number;
	record: SubagentRecord;
}

export interface SubagentView extends SubagentIdentity {
	queued?: boolean;
	awaitingReport?: boolean;
	closed?: boolean;
	runs: SavedRun[];
	notes?: SubagentNote[];
	status: RunStatus;
}

export type SubagentRequest = { id: string; agentId: string; createdAt: number } & (
	| { kind: 'approval'; approval: ToolApproval }
	| { kind: 'retry' }
	| { kind: 'send'; preview: ResumePreview }
);

export interface SubagentReport {
	content: string;
	sentAt: number;
}

export interface SubagentSnapshot {
	reports?: Readonly<Record<string, SubagentReport>>;
	reportUsage?: Readonly<Record<string, AuxiliaryUsage>>;
	submissions?: Readonly<Record<string, SubagentNote>>;
	agents: SubagentView[];
	requests: SubagentRequest[];
	error?: string;
}

export interface SubagentController {
	watchSupervisor?(listener: () => void): () => void;
	supervisor?(): Array<{ conversationId: string; name: string; agentId: string; status: RunStatus; attention: 'approval' | 'question' | 'review' | 'error' | 'work' }>;
	subscribe(conversationId: string, listener: () => void): () => void;
	snapshot(conversationId: string): SubagentSnapshot;
	load(conversationId: string): Promise<void>;
	inspect?(conversationId: string, agentId: string, listener: () => void): () => void;
	settingsChanged?(): void;
	addInstruction(conversationId: string, agentId: string, text: string, executionMode?: ExecutionMode): Promise<void>;
	stop(conversationId: string, agentId?: string): Promise<void>;
	close(conversationId: string, agentId: string): Promise<void>;
	reopen(conversationId: string, agentId: string): Promise<void>;
	resume(conversationId: string, agentId: string, executionMode?: ExecutionMode): Promise<void>;
	respond(conversationId: string, requestId: string, accepted: ApprovalResult): void;
}

export interface SubagentToolAccess {
	canSpawn: boolean;
	canAskParent?: boolean;
	inspecting?: true;
	receiptAudit?: true;
	/** 用方法而非布尔值，转交续做时展开也不会把当时的状态固定下来。 */
	hasChildren?(): boolean;
	hasResults?(): boolean;
	resuming?: boolean;
	execute(name: string, input: unknown, signal: AbortSignal): Promise<string>;
}

export interface ConversationSnapshot {
	forkedFrom?: string;
	forkRoot?: string;
	workspaceStatus?: import('./orchestration/workspace').WorkspaceStatus;
	workspace?: Workspace;
	kind?: TaskRequest['conversationKind'];
	hasGoal?: true;
	emptySaved?: true;
	sideRecords?: SideRecord[];
	subagents?: SavedSubagentEntry[];
	id: string;
	runs: SavedRun[];
	queue?: QueuedMessage[];
	manualCompaction?: HistorySummary;
	/** 本会话最近一次确认成功的主会话请求前缀候选基准（不可逆分段指纹，不随分叉继承）。 */
	prefixBaseline?: import('./communication/prefixStability').SavedPrefixBaseline;
	/** 本会话最近一次实际派发的主会话请求时刻（含失败、取消等未确认请求）。 */
	prefixDispatchAt?: number;
	lastWarmedAt?: number;
	/** 本会话存在格式损坏或版本不兼容的旧前缀基准，供首次重建时避免误报。 */
	hadInvalidPrefixBaseline?: true;
	/** 本会话在无 P2 前缀基准前已有实际主会话记录（旧会话），供首次重建时避免误报。 */
	hasPriorMainRequest?: true;
	/** 本会话最近一次非敏感缓存保温生命周期事件。 */
	lastCacheWarming?: import('./communication/cacheWarmer').SavedCacheWarmingEvent;
}

export interface ConversationSummary {
	kind?: TaskRequest['conversationKind'];
	id: string;
	workspacePath?: string;
	latestReply?: string;
	title: string;
	updatedAt: number;
	status?: RunStatus;
	unreadResult?: boolean;
	archived?: true;
}

export interface SessionRunOptions {
	interactiveTitle?: string;
	goal?: ChatGoal;
	model?: RunContext['model'];
	rememberConversation?: boolean;
	executionMode?: ExecutionMode;
	requireExistingConversation?: boolean;
	confirmQueuedDestination?: (previous: QueuedModelDestination | undefined, current: QueuedModelDestination, signal: AbortSignal) => Promise<boolean>;
}

export interface SessionController {
	runHook?(instruction: string, options: { model?: RunContext['model']; mode: Exclude<ExecutionMode, 'ask'>;
		skillIds?: string[]; maxIterations: number; filePath?: string; signal: AbortSignal }): Promise<RunState>;
	onInteractiveTurnEnd?(listener: (turn: import('./orchestration/automation/hookRules').HookTurn) => void): () => void;
	workspaceStatus?(id: string): Promise<import('./orchestration/workspace').WorkspaceStatus>;
	previewWorkspace?(path: string): Promise<import('./orchestration/workspace').WorkspaceChoice>;
	addWorkspace?(path: string): Promise<Workspace>;
	editWorkspaceGroup?(group: import('./orchestration/workspace').WorkspaceGroup, folders: string[]): Promise<void>;
	pinWorkspaceGroup?(group: import('./orchestration/workspace').WorkspaceGroup): Promise<void>;
	workspaceConversations?(group: import('./orchestration/workspace').WorkspaceGroup): Promise<ConversationSummary[]>;
	deleteWorkspaceGroup?(group: import('./orchestration/workspace').WorkspaceGroup, expected: ConversationSummary[]): Promise<void>;
	changeWorkspace?(id: string, workspace: Workspace, expectedVersion?: string): Promise<void>;
	activity: import('./orchestration/conversationActivity').ConversationActivity;
	goals: import('./orchestration/chatGoalScheduler').ChatGoalScheduler;
	setConversationArchived(id: string, archived: boolean, expected?: ConversationSummary): Promise<void>;
	subagents?: SubagentController;
	createConversation(rememberConversation?: boolean): Promise<string>;
	isBusy(conversationId?: string): boolean;
	listConversations(onlyId?: string, read?: HistoryRead): Promise<ConversationSummary[]>;
	historyPage?(query: HistoryQuery): Promise<HistoryPage>;
	openConversation(id?: string, onSelected?: (id: string | undefined, listed?: ConversationSummary[], current?: ConversationSummary) => void, options?: { prepare?: boolean }): Promise<ConversationSnapshot | null>;
	/** 真正选中旧会话后共用的本地准备入口（只提前准备有效范围内曾用且仍授权的 MCP 连接，不改 lastOpened）。 */
	prepareConversation?(snapshot: ConversationSnapshot): Promise<void>;
	forkConversation(id: string, taskId: string, rememberConversation?: boolean): Promise<ConversationSnapshot>;
	renameConversation(id: string, title: string, expected?: ConversationSummary): Promise<void>;
	deleteConversation(id: string, expected?: ConversationSummary): Promise<void>;
	createSideChat(parentRuns: SavedRun[], options: {
		kind?: TaskRequest['conversationKind'];
		parentId: string; mode: ExecutionMode; model?: RunContext['model']; workspace?: Workspace;
	}): SideChat;
	submit(request: TaskRequest, observer?: RunObserver, replaceFromTaskId?: string, options?: SessionRunOptions): { taskId: string; result: Promise<RunState> };
	enqueue(id: string, message: QueuedMessage): Promise<QueuedMessage>;
	submitQueued(message: QueuedMessage, observer: RunObserver, onStarted: () => void, options?: SessionRunOptions): { taskId: string; result: Promise<RunState> };
	canSteer(conversationId: string, taskId: string): boolean;
	steer(taskId: string, message: QueuedMessage): Promise<void>;
	resume(conversationId: string, taskId: string, observer?: RunObserver, options?: SessionRunOptions): { taskId: string; result: Promise<RunState> };
	cancel(taskId: string): Promise<void>;
	pause(taskId: string): void;
	dispose(): void;
}

export interface SideChat {
	workspace?: Workspace;
	id: string;
	kind?: TaskRequest['conversationKind'];
	readPlanDraft(taskId: string): Promise<SavedRun['planDraft']>;
	skillScope?: string[];
	submit(draft: Pick<TaskRequest, 'instruction' | 'chatQuotes' | 'skillMentions' | 'skillScope' | 'skillNotePaths' | 'imageSourcePath' | 'imageLinkEnd' | 'approvedPlanTaskId' | 'approvedPlanRevision' | 'approvedPlanMode'> & {
		refs?: NoteRef[]; model?: RunContext['model']; queued?: { id?: string; destination?: QueuedModelDestination };
	}, observer?: RunObserver): {
		taskId: string; request: TaskRequest; model: SavedRun['model']; prepared?: Promise<void>; result: Promise<RunState>;
	};
	stop(): void;
	close(): Promise<void>;
	/** 侧聊当前使用的执行模式；切换后用于后续追问。 */
	executionMode(): ExecutionMode;
}

export interface SkillInfo {
	id: string;
	name: string;
	description: string;
	sourceLabel: string;
	sourceKind?: 'builtin' | 'agent' | 'system' | 'local' | 'github' | 'vault' | 'installer';
	displayName?: string;
	defaultPrompt?: string;
	enabled: boolean;
	manual: boolean;
	implicit: boolean;
}

export type SkillRegistry = import('./orchestration/context/skills').SkillRegistry;
export type SkillRun = import('./orchestration/context/skillRun').SkillRun;

export type ExecutionMode = 'ask' | 'auto-review' | 'full-access';

export interface PermissionPolicy {
	executionMode?: ExecutionMode;
	canRequestPath?(this: void, path: string, operation: 'read' | 'write'): boolean;
	canRead(path: string): boolean;
	/** Applies only to a separately enabled and authorized note index. Never grants file tool access. */
	canRetrieveNote?(path: string): boolean;
	/** 独立于文件读取权限的知识库检索范围；不含私有/配置目录，并遵守显式行区间限制。 */
	canRetrieveKnowledge?(path: string): boolean;
	readLines?(path: string): [number, number] | undefined;
	canWrite(path: string): boolean;
	canCallTool(tool: ToolDefinition): boolean;
	canSendOutbound(): boolean;
	/** 仅匹配本地已记录的完整命令及其实际执行范围。 */
	isPreApproved?(this: void, approval: ToolApproval): boolean;
}

export interface RunContext {
	automationDraft?: true;
	hookToolBudget?: number;
	noteSourceMessages?: () => Iterable<Message | import('./orchestration/context/promptContext').PromptCheckpoint>;
	previousWorkspace?: Workspace;
	vaultRoot?: string;
	checkWorkspace?: () => Promise<void>;
	projectRules?: import('./orchestration/context/projectRules').ProjectRules;
	dialogAttachments?: import('./orchestration/context/dialogAttachments').DialogAttachmentAccess;
	diagnosticOwner?: string;
	recordFileChange?: ToolContext['recordFileChange'];
	recordRollback?: ToolContext['recordRollback'];
	conversationTools?: import('./tools/conversationTools').ConversationToolAccess;
	chatTasks?: RunChatTasks;
	goalReport?: { criterionCount: number; recorded(): boolean };
	mechanicalGoal?: true;
	goalCommand?: ToolCall;
	/** 本轮明确 /knowledge 命令在首次模型请求前执行一次的本地工具调用。 */
	knowledgeCommand?: ToolCall;
	/** 本地知识库只读检索运行时；仅在主聊天与普通对话中提供。 */
	knowledge?: import('./orchestration/knowledge/chatRun').KnowledgeRun;
	testCleanup?: () => Promise<{ targets: ConversationSummary[]; unmarked: number }>;
	plan?: import('./tools/planTools').RunPlanTools;
	mcpRun?: McpRun;
	/** 重启后续聊时等待已加载 MCP 服务重连的上限（毫秒）；缺省有界短等待。 */
	mcpRestoreWaitMs?: number;
	videoAnalysis?: { sources: readonly VideoSourceKind[]; read(previewBytes: number): Promise<import('./orchestration/context/analysisReports').AnalysisReport[]> };
	pdfAnalysis?: (previewBytes: number) => Promise<import('./orchestration/context/analysisReports').AnalysisReport[]>;
	fileAnalysis?: (previewBytes: number) => Promise<import('./orchestration/context/analysisReports').AnalysisReport[]>;
	/** 引用笔记时附带的批注段落；没有批注或设置关闭时返回空 */
	readNoteAnnotations?: ToolContext['readNoteAnnotations'];
	checkUnboundAnnotationEdit?: ToolContext['checkUnboundAnnotationEdit'];
	prepareAnnotationEdit?: ToolContext['prepareAnnotationEdit'];
	annotations?: (path: string, content: string, lines?: [number, number]) => Promise<string | undefined>;
	attachmentReports?: Map<string, string>;
	previousAttachmentVersions?: ReadonlyMap<string, import('./orchestration/context/analysisReports').AttachmentVersionHistory>;
	attachmentReportChecks?: (() => Promise<void>)[];
	scheduleAttachment?: <T>(work: () => Promise<T>) => Promise<T>;
	/** 已交给文件解析的图片路径；构建模型请求时不再按原生图片发送。 */
	fileAnalysisImages?: ReadonlySet<string>;
	/** 独立服务的密钥读取入口；文件解析按槽位直取，不经服务商映射。 */
	credentials?: Pick<CredentialStore, 'readSecret'>;
	manualSummary?: string;
	/** 手动摘要覆盖到的最后任务编号；同一摘要边界重复请求时不反复重整窗口。 */
	manualSummaryBoundary?: string;
	skillRun?: SkillRun;
	subagents?: SubagentToolAccess;
	subagentId?: string;
	subagentCatalog?: string;
	subagentPrompt?: string;
	subagentInstructions?: string;
	isolatedAgent?: boolean;
	destinationCheck?: (request: ModelRequest, address: string, destinationFingerprint?: string) => Promise<void>;
	recordDestination?: (address: string, destinationFingerprint?: string) => Promise<void>;
	inbox?: () => readonly SubagentNote[];
	acceptInbox?: (ids: string[]) => Promise<void>;
	collaboration?: {
		pending(deliveredResults?: ReadonlySet<string>): { blocking: boolean; questions: boolean; actionable: boolean };
		resultStatus?(id: string): SubagentNote['review'];
		waitForProgress(signal: AbortSignal): Promise<void>;
	};
	waitInMailbox?: <T>(wait: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
	submission?: {
		/** A tool-capable worker submits through its collaboration tool. */
		textOnly: boolean;
		staged(): boolean;
		save(text: string, receiptGroups?: ReceiptGroup[]): Promise<void>;
	};
	task: Task;
	/** Runtime UI language for this run's status-line instructions and fallback statuses; never persisted. */
	uiLanguage?: import('./interaction/uiLanguage').UiLanguage;
	sideChat?: boolean;
	sideReferenceCount?: number;
	/** 跨轮复用的工具声明窗口；隔离场景每轮独立宿主。 */
	toolWindow?: import('./tools/toolWindow').ToolWindowHost;
	/** 本次请求采用的原生或扁平声明方式。 */
	toolTransport?: import('./tools/toolWindow').ToolTransport;
	/** 会话记录里仍有效的工具声明窗口，按记录顺序；由运行入口取自对话快照。 */
	savedToolWindows?: readonly import('./tools/toolWindow').SavedToolWindow[];
	/** 请求实际发出后把主聊天的工具声明窗口追加到会话记录。 */
	recordToolWindow?: (window: import('./tools/toolWindow').SavedToolWindow) => Promise<void>;
	/** 主聊天跨轮沿用的已交付上下文（记忆提醒、共享待办、附带材料）；隔离场景不提供。 */
	delivered?: import('./orchestration/context/contextDelivery').DeliveryHost;
	/** 主会话前缀稳定性诊断与缓存保温记录宿主；子代理、侧聊、审查与辅助调用不提供。 */
	prefixStability?: PrefixDiagnosticHost;
	replaySideSkill?: (message: Message) => Promise<string | undefined> | undefined;
	delegatedRun?: boolean;
	permissions: PermissionPolicy;
	cwd: string;
	model: Pick<ModelRequest, 'providerId' | 'model' | 'reasoning'>;
	checkModel?: () => void;
	reviewTool?: (approval: ToolApproval, signal: AbortSignal, approvalId?: string) => Promise<boolean>;
	commitApprovalMode?: (mode: ExecutionMode) => Promise<() => void>;
	resumeReview?: ResumeReview;
	resumeCreate?: { call: ToolCall; path: string; commit(): Promise<void> };
	resumeEvidence?: Awaited<ReturnType<typeof import('./orchestration/runResume').createResumeEvidence>>;
	takeSteering?: () => readonly QueuedMessage[];
	nextSteeringSignal?: () => AbortSignal;
	rejectSteering?: (ids: string[], reason?: string) => void;
	signal: AbortSignal;
	observer: RunObserver;
	readFiles: Map<string, string>;
	readDelivery: ReadDelivery;
	history?: Message[];
	/** taskList 标出由已交付记录回放的共享待办段落；任务清单工具不可用时不再发送。 */
	historySources?: ReadonlyMap<Message, { source: CompactionSource; original?: Message; originals?: Message[]; taskList?: import('./orchestration/context/promptXml').PromptSection }>;
	/** 历史里已结束任务中连续、完整的调用与回执；只在确实需要压缩时才折成计数摘要。 */
	receiptGroups?: readonly import('./orchestration/context/receiptProjection').CompletedReceiptGroup[];
	agreements?: string[];
	constraintLedger?: () => import('./orchestration/context/chatConstraints').ChatConstraint[];
	softContextBytes?: number;
	preparedHistory?: () => HistorySummary | undefined;
	historySearch?: (query: string, offset: number) => string;
	summarizeHistory?: (dropped: ReadonlySet<Message>, room: number, maxBytes: number, proactive?: true) => Promise<{
		text?: string;
		requestId?: string;
		status: ContextCompaction['summary'];
	}>;
	runCompaction?: {
		summary?: RunSummary;
		summarize(messages: Message[], throughMessage: number, room: number): Promise<ContextCompaction['summary']>;
	};
	writingRules?: string;
	writingRulesCurrent?: () => Promise<string | undefined>;
	canDescribeTool?: PermissionPolicy['canCallTool'];
	recall?: import('./orchestration/semantic/recall').Recall;
	/** 记忆快速路径运行绑定：只给取得授权的入口提供；审查与受限任务不注入。 */
	memoryV2?: import('./orchestration/memoryV2/quickTypes').MemoryV2RunContext;
	/** 本轮实时开关与冻结授权取交集后的结果，供工具可见性和执行核对。 */
	memoryAuthorized?: boolean;
	/** 本轮已确认的模型接收方，用于发送前核验带记忆请求的实际地址。 */
	modelDestination?: QueuedModelDestination;
	/** 本次模型请求对应的唯一工具与记忆访问范围；经统一入口传递给执行端，避免在多个上下文对象间逐项复制。 */
	toolScope?: RequestToolScope;
	/** 第四阶段记忆工具在当前入口与授权下的固定声明与执行许可；由上下文组装实时计算。 */
	memoryV2Access?: {
		query: boolean; write: boolean; deep: boolean;
		entry: import('./orchestration/memoryV2/types').MemoryV2EntryKind;
		userTexts: string[];
		steeringTexts: string[];
		/** 主请求剩余输入空间换算的工具结果预算上限（Token），用于约束同步深度结果。 */
		resultBudgetTokens?: number;
	};
	/** 宿主界面打开可取消的写入预览待办。 */
	openMemoryWritePreview?: RunObserver['memoryWritePreview'];
	/** 当前模型实际支持的思考档位（用于兼容旧版把档位计入工具窗口路由的记录）。 */
	reasoningLevels?: readonly string[];
	directoryRules?: import('./orchestration/context/writingRules').DirectoryRules;
	promptContext?: import('./orchestration/context/promptContext').RunPromptContext;
	promptMessageCount?: number;
	promptResuming?: boolean;
	/** 仅本次请求使用，不写成用户消息。 */
	promptDeliveryCheck?: string;
	/** 超过两分钟未输出正文时，在本次请求末尾临时附加阶段性说明提醒，不持久化。 */
	promptProgressUpdate?: boolean;
	record?: (event: RunCheckpoint) => Promise<void>;
	previewModelUsage?: (receipt: ModelUsageReceipt) => void;
	recordUnfinishedRequest?: (receipt: ModelUsageReceipt) => Promise<void>;
	/** 把一次实际发送的完整请求体落盘；侧聊不记录。 */
	recordRequest?: (snapshot: ModelRequestSnapshot) => Promise<void>;
	recordAudit?: ToolContext['recordAudit'];
	/** 结构化失败与随后的重试安排。 */
	recordFailure?: (failure: RunFailure) => Promise<void>;
	/** 流式增量按时间窗批量落盘。 */
	recordStream?: (batch: StreamBatch) => Promise<void>;
	/** 主会话可将已就绪的同类记录一次提交，逐条保留时间、序号与归属。 */
	modelLogGroups?: ModelLogGroups;
	recordParallelStart?: (call: ToolCall) => void;
	/** 审批请求与决定成对落盘。 */
	recordApproval?: (record: ApprovalRecord) => Promise<void>;
}

export interface ContextBuilder {
	build(
		ctx: RunContext,
		current: Message[],
		maxBytes: number,
		reason?: ContextCompaction['reason'],
	): Promise<ModelRequest>;
}

export interface OrchestrationLayer {
	sessions: SessionController;
	context: ContextBuilder;
	skills: SkillRegistry;
	conversations: ConversationStore;
}

/* ───────────── 第三层：核心循环层接口 ───────────── */

export interface ModelCoordinator {
	nextTurn(state: RunState, ctx: RunContext): Promise<ModelResponse & {
		goalReportRequired?: true;
		deliveredResults?: ReadonlySet<string>;
		/** 本次模型响应对应的唯一请求工具与记忆访问范围（经场景、预算与最终声明确定）。 */
		toolScope?: RequestToolScope;
		calculationDelivery?: true;
		toolsAvailable?: boolean;
	}>;
}

export interface ToolCoordinator {
	runCalls(
		state: RunState,
		ctx: RunContext & Pick<ToolCallContext, 'callOrigin'>,
		approve: ToolContext['approve'],
		skip?: (call: ToolCall) => string | undefined | Promise<string | undefined>,
	): AsyncIterable<{ call: ToolCall; result: ToolResult; skipped?: boolean; group?: number; activeMs?: number }>;
}

export interface AgentLoop {
	run(ctx: RunContext, state: RunState): Promise<RunState>;
}

export interface Agent {
	loop: AgentLoop;
	state: RunState;
}

export interface RuntimeLayer {
	createAgent(ctx: RunContext, state?: RunState): Agent;
	newState(ctx: RunContext): RunState;
	models: ModelCoordinator;
	tools: ToolCoordinator;
}

/* ───────────── 跨层汇总 ───────────── */

export interface CommunicationSettings {
	/** SecretStorage 条目的 ID；条目的值才是凭据，不保存到这里 */
	credentialIds: Record<string, string>;
	proxyUrl: string;
	proxyCredentialId?: string;
	/** 仅影响显示名称，索引仍然用服务商 ID */
	providerNames: Record<string, string>;
	/** 端点覆盖：该服务商的所有模型都走这里，空表示用自带地址 */
	baseUrls: Record<string, string>;
	/** 协议覆盖：该服务商的所有模型都走这个协议，空表示用模型自带协议 */
	protocols: Record<string, string>;
}

export type ChatLocation = 'right-sidebar' | 'left-sidebar' | 'editor-tab';

export interface LegacyWritingRules {
	vault: string;
	folders: Record<string, string>;
}

export interface ScribeSettings {
	embeddingLimits?: import('./communication/embeddingLimits').EmbeddingLimits;
	/** 本地知识库在聊天侧的检索偏好；索引范围与模型保存在库内独立配置。 */
	knowledge?: import('./orchestration/knowledgeSettings').KnowledgeRetrievalSettings;
	/** 保留旧版记忆配置，供定位旧资料和排除索引路径使用。 */
	memory?: import('./orchestration/settings/legacyMemory').MemorySettings;
	/** 默认加载 V2，历史旧版选择保持停用。 */
	memoryV2?: import('./orchestration/memoryV2/settings').MemoryV2PluginSettings;
	mcp?: McpSettings;
	webSearch?: WebSearchSettings;
	/** 编辑器自动补全（DeepSeek 中间填充通道）的配置。 */
	completion?: import('./orchestration/completion/settings').CompletionSettings;
	quickActions?: import('./orchestration/settings/quickActions').QuickActionSettings;
	/** 评论与备注：边框颜色、生成批注的模型、是否随引用的笔记发送批注 */
	annotations?: import('./orchestration/annotations/settings').AnnotationSettings;
	annotationLocation?: import('./orchestration/settings/panelLocation').PanelLocation;
	annotationDisplay?: import('./orchestration/annotations/settings').AnnotationDisplay;
	usageLocation?: import('./orchestration/settings/panelLocation').PanelLocation;
	automationLocation?: import('./orchestration/settings/panelLocation').PanelLocation;
	sideChatLocation?: import('./orchestration/settings/panelLocation').PanelLocation;
	subagentLocation?: import('./orchestration/settings/panelLocation').PanelLocation;
	media?: import('./orchestration/settings/mediaSettings').MediaSettings;
	videoModel?: Pick<ModelRequest, 'providerId' | 'model'>;
	videoLinkModel?: ScribeSettings['videoModel'] | null;
	pdfModel?: Pick<ModelRequest, 'providerId' | 'model'>;
	/** 文件解析是固定端点的独立服务：只需密钥。缺省复用模型设置关联的 DeepSeek 密钥，null 表示已解除链接。 */
	fileParsing?: { credentialId?: string | null };
	skillSettings?: SkillSettings;
	subagents?: SubagentSettings;
	slashPresets?: Array<{ label: string; content: string } | null>;
	/** 聊天默认模型；服务商是否启用单独保存 */
	providerId: string;
	model: string;
	/** 每个已添加服务商的模型列表，键是内部服务商 ID */
	providerModels: Record<string, string[]>;
	/** 保存服务商时在线目录为已添加模型确认的资料，键是服务商 ID；只在记录的地址和协议上沿用 */
	providerModelDetails?: Record<string, ProviderModelDetails>;
	disabledProviderIds: string[];
	chatLocation: ChatLocation;
	/** Windows 上优先使用的命令行；其他平台固定 Bash。缺省按可用性选择。 */
	shellPreference?: 'bash' | 'powershell';
	/** 智能体打开网页的方式：无头后台窗口（默认，不可用时自动降级到右侧分栏）或右侧分栏。 */
	browserMode: 'headless' | 'split-pane';
	/** 单轮并发组的上限，1 即全串行；只来自插件设置。 */
	toolConcurrency: number;
	/** 旧的共享开关只沿用到归档和取消归档。 */
	confirmChatRemoval: boolean;
	/** 永久删除对话独立确认。有文件备份时总是询问。 */
	confirmChatDeletion: boolean;
	/** 编辑器与聊天、批注输入框的平滑光标；缺省关闭，沿用系统光标。 */
	smoothCaret: boolean;
	/** 诊断日志保留天数；超过该天数没有新写入的日志文件会被清理，0 表示永久保留。 */
	logRetentionDays: number;
	/** 非对话请求正文保留天数。0 仅记录新请求用量，-1 永久保留。 */
	standaloneTraceRetentionDays: number;
	/** 对话闲置多少天后压缩原始记录。0 关闭自动压缩。 */
	conversationArchiveDays: number;
	/** Days before the one-shot startup cleanup removes spill files; 0 disables cleanup. */
	spillCleanupDays: number;
	/** 仅用于读取并迁移旧版配置。 */
	writingRules?: LegacyWritingRules;
	/** 旧文件夹规则和未迁移的全库规则，仅供恢复。 */
	writingRulesBackup?: LegacyWritingRules;
	/** providerId → modelId → 该模型的覆盖配置 */
	modelOverrides: Record<string, Record<string, ModelOverride>>;
	/** [服务商 ID, 模型 ID] 编码为键，记住各模型上次选中的推理档位。 */
	thinkingByModel: Record<string, string>;
	/** 自建服务商（自定义端点 / 本地模型）：label、地址与协议由用户填写 */
	customProviders: Record<string, CustomProviderSettings>;
	communication: CommunicationSettings;
	/** 提示词前缀缓存：retention 缓存档位（缺省 short，long 为 1 小时档）；warming 空闲保温开关（缺省关闭）。 */
	promptCache?: { retention?: 'short' | 'long' | 'none'; warming?: boolean };
}

export interface ScribeServices {
	embeddings: import('./orchestration/semantic/backend').EmbeddingService;
	/** 本地知识库宿主；SQLite 不可用时返回不可用诊断，不影响聊天与其他功能。 */
	knowledge: import('./orchestration/knowledgeHost').KnowledgeHost;
	localSearch: import('./orchestration/semantic/sourceIndex').SourceIndex;
	memory: import('./orchestration/semantic/sourceIndex').SourceIndex;
	retrieval: import('./orchestration/semantic/service').Retrieval;
	memoryV2?: import('./orchestration/memoryV2/service').MemoryV2Service;
	mediaVideos?: import('./orchestration/mediaVideoJobs').MediaVideoJobs;
	app: App;
	settings: ScribeSettings;
	/** 插件自己的数据目录，供设置界面展示与清理。 */
	paths: { data: string; logs: string; cache: string };
	logs: import('./orchestration/storage/conversationLog').ConversationLogStore;
	/** 独立维护的模型用量账本，保存在数据目录的 usage/ 下，不随对话删除。 */
	usageLedger: import('./orchestration/storage/usageLedger').UsageLedger;
	standaloneTraces: import('./orchestration/storage/standaloneTraces').StandaloneTraceStore;
	localState: import('./orchestration/storage/localState').LocalState;
	communication: CommunicationLayer;
	tools: ToolLayer;
	webSearch: WebSearchService;
	/** 编辑器自动补全管线，独立于聊天的消息组装与工具循环。 */
	completion: import('./orchestration/completion/pipeline').CompletionService;
	/** 笔记批注（评论与备注）的读写入口，数据保存在库内数据目录 */
	annotations: import('./orchestration/annotations/service').AnnotationService;
	/** 交互视图的本机回环临时服务，负责页面组装与技能自带库分发。 */
	interactiveViews: import('./interaction/interactiveViewHost').InteractiveViewHost;
	orchestration: OrchestrationLayer;
	runtime: RuntimeLayer;
}
