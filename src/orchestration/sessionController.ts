import { checkWorkspace, collectWorkspaceGroups, hasWorkspaceSignature, prepareWorkspace, vaultWorkspace, withinWorkspace, workspaceGroupPaths, type Workspace, type WorkspaceGroup, type WorkspaceRecord } from './workspace';
import { commandExecutionAvailable } from '../tools/external/shellTool';
import { createProjectRules } from './context/projectRules';
import { parseSkillReadReceipt } from '../skills/readReceipt';
import { createSideRuntime } from './sideRuntime';
import { sameConversation } from './conversationVersion';
import { createConversationActivity } from './conversationActivity';
import { addressWithin, createConversationManagement } from './conversationManagement';
import type { Delivery, ManagedRun, ReviewEvidence } from './conversationManagement';
import { createDialogAttachments } from './context/dialogAttachments';
import { createDialogAttachmentAnalysis } from './context/dialogAttachmentAnalysis';
import { createRunPromptContext } from './context/promptContext';
import { createRecall, workspaceKey } from './semantic/recall';
import { createKnowledgeCommandCall, createKnowledgeRun } from './knowledge/chatRun';
import type { KnowledgeHost } from './knowledgeHost';
import type { LongTermMemoryService } from './memory/runtime';
import { memoryGrantWasDenied } from './memory/grant';
import { createDirectoryRules } from './context/writingRules';
import type { LocalState } from './storage/localState';
import { guardModelConnection, queuedModelDestination, sameQueuedDestination, withPreparedModels } from './settings/modelConnection';
import { confirmedGoalReport, goalCommandCallPrefix, goalExitCommand, hasMechanicalGoalCriteria } from '../interaction/chatGoal';
import { configuredShellTool } from '../tools/external/shellTool';
import { FOREGROUND_WAIT_MS } from '../tools/external/shellJobs';
import type { ChatGoal } from '../interaction/chatGoal';
import { reviewGoalCompletion } from './context/goalReview';
import { matchesApprovedPlan, submittedPlan } from '../interaction/chatPlan';
import { connectPlanRun } from './context/planRun';
import { obsidianSearchToolName } from '../tools/workspaceTools';
import { chatTaskReadTools } from '../tools/chatTaskTools';
import { isTestCleanupInstruction, isTestConversationTitle, type ConversationCommit } from '../tools/conversationTools';
import { isModelAvailable, isPdfAnalysisModelAvailable, isProviderEnabled, isTextModel, videoModelFor } from './settings/modelAvailability';
import { createSkillRun } from './context/skillRun';
import { bindSkillMentions, SkillSteeringError } from '../skills/mentions';
import type { SkillRegistry } from './context/skills';
import { readOnlySkillTools } from '../tools/skillTools';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { App, FileSystemAdapter } from 'obsidian';
import type { UiLanguage } from '../interaction/uiLanguage';
import { statusPhaseIntent } from '../runtime/responseIntent';
import { logScope } from '../communication/diagnostics';
import { createCredentialStore } from '../communication/credentials';
import { meteredService } from './meteredService';
import { checkQueuedFileDestination, createFileAnalysis } from './context/fileAnalysis';
import { attachmentAnalysisScope, previousAttachmentVersions, restoredReports } from './context/analysisReports';
import { checkQueuedPdfDestination, createPdfAnalysis } from './context/pdfAnalysis';
import { pdfSources } from './context/pdfAttachments';
import { fileAttachmentSources, imageAttachmentSources } from './context/fileAttachments';
import { createVideoAnalysis } from './context/videoAnalysis';
import { transcodableVideo } from './context/videoEncoding';
import { videoSourceKind, videoSources } from './context/videoAttachments';
import { conversationHistory, historyAfterFreshPlan, runsAfterManualCompaction, sideReferenceCount } from './context/conversationHistory';
import { committedMemoryV2State, contextDeliveryKey, latestDelivery } from './context/contextDelivery';
import { memoryV2ReceiptMarker } from './memoryV2/toolReceipts';
import { sanitizeMessageMemoryArgs } from './memoryV2/sanitize';
import { createHistorySummarizer, searchHistory } from './context/historySummary';
import { chatConstraints } from './context/chatConstraints';
import { programmaticReadName } from '../tools/programmaticRead';
import { createRunSummarizer } from './context/runSummary';
import { buildWritingRulesPrompt } from './context/writingRules';
import { reviewToolApproval } from './policies/approvalReview';
import { createRunContext } from './runContext';
import { canResumeRun, createResumeEvidence, createResumeReview, pauseRun, pendingNoteCreation, ResumeThinkingUnavailable, wasSharedRef } from './runResume';
import { chatModelKey } from './settings/thinking';
import { trackRun } from './storage/runTranscript';
import { createTask } from './taskManager';
import { createSubagentController } from './subagents/controller';
import type { ChildRunOptions } from './subagents/controller';
import { deferredSearchName } from '../tools/deferredTools';
import { subagentToolNames } from '../tools/subagentTools';
import { structuredOutputToolName } from '../tools/structuredOutputTool';
import type { ShellJobs } from '../tools/external/shellJobs';
import { MissingConversationError } from '../types';
import type { MemoryV2Service } from './memoryV2/service';
import { captureTaskGrant, entryForRequest, recipientFromDestination, revalidateRunGrant } from './memoryV2/capture';
import { selectedMemoryPipeline, type MemoryRuntimeLifecycle } from './memoryV2/runtime';
import { targetVersionOf } from './memoryV2/scope';
import type { MemoryV2Context } from './memoryV2/types';
import type { ModelRequestSnapshot } from '../types';
import { createFileTally } from './context/fileTally';
import type { HookTurn } from './automation/hookRules';
import type {
	ConversationEntry, ConversationSnapshot, ConversationStore, ConversationSummary, ExecutionMode, ModelService, QueuedMessage, QueuedModelDestination, RunContext, RunObserver, RunState, RuntimeLayer, SavedMediaAnalysisItem, SavedRun, ScribeSettings, SessionController, SkillMention, Task, TaskMemoryGrant, TaskRequest,
} from '../types';

type SideRuntime = ReturnType<typeof createSideRuntime> & {
	referenceCount: number;
	recordFileChange: NonNullable<RunContext['recordFileChange']>;
	ownMessages(): RunState['messages'];
	confirmDestination: NonNullable<RunContext['destinationCheck']>;
};
type SaveApprovalMode = (id: string, taskId: string, mode: ExecutionMode) => Promise<void>;
type RunModels = Pick<ModelService, 'send' | 'contextLimits' | 'modelOrigin' | 'modelCapabilities' | 'modelType' | 'prepareModel' | 'withPreparedModels' | 'tracksDispatch'>
	& Partial<Pick<ModelService, 'modelConnection' | 'cancelCacheWarming' | 'resetPrefixSession' | 'thinkingOptions'>>;
const readOnlyTools = new Set([deferredSearchName, ...readOnlySkillTools, ...chatTaskReadTools, 'Read', 'Glob', 'Grep', obsidianSearchToolName, programmaticReadName, 'SearchMemory', ...subagentToolNames]);

interface Steering {
	workspace?: Workspace;
	memoryV2Grant?: TaskRequest['memoryV2Grant'];
	accepting: boolean;
	changed: AbortController;
	destination?: QueuedModelDestination;
	pending: Map<string, { message: QueuedMessage; request: TaskRequest; resolve: () => void; reject: (reason: Error) => void;
		evidence?: ReviewEvidence; targetDestination?: SavedRun['destination']; forwarded?: true }>;
	evidence?: ReviewEvidence;
	receivedDelivery?: true;
	recordRejection?: (messageId: string, reason: string) => Promise<void>;
}

function rejectSteering(steering: Steering, ids: Iterable<string>, reason = '当前任务无法接受这条插话。') {
	for (const id of ids) {
		const pending = steering.pending.get(id);
		if (!pending) continue;
		steering.pending.delete(id);
		if (pending.forwarded) void steering.recordRejection?.(id, reason).catch(() => {});
		pending.reject(new Error(reason));
	}
}

async function protectedConfig(app: App, vaultRoot: string, generic: boolean): Promise<string[]> {
	if (!generic) return [];
	const config = resolve(vaultRoot, app.vault.configDir);
	return [config, await realpath(config).catch(() => config)];
}

function workspaceReceipt(record: WorkspaceRecord): string {
	return 'v1:' + createHash('sha256').update(JSON.stringify([record.workspace.mode, record.workspace.path,
		record.workspace.device, record.workspace.version])).digest('hex');
}

/** 新版确认凭据是 version 里的本机签名；旧记录仍走钥匙串回执。 */
const workspaceSigned = (workspace: Workspace, state?: LocalState) => Boolean(state && hasWorkspaceSignature(workspace, state.signWorkspace));

async function readWorkspace(store: ConversationStore, id: string, vaultRoot: string, state?: LocalState) {
	const record = await store.workspaceRecord?.(id);
	const receipt = state?.workspaceReceipt?.(id);
	if (!record) {
		if (receipt?.startsWith('v1:')) throw new Error('已确认的工作区记录缺失，请重新选择目录。');
		return vaultWorkspace(vaultRoot);
	}
	if (record.workspace.mode === 'vault' && record.workspace.version === undefined && receipt === workspaceReceipt(record)) {
		return vaultWorkspace(vaultRoot);
	}
	if (record.workspace.device !== state?.memoryScope) {
		if (record.workspace.mode === 'vault' && !receipt?.startsWith('v1:')) return vaultWorkspace(vaultRoot);
		throw new Error('此工作区由另一台设备选择。');
	}
	if (!workspaceSigned(record.workspace, state) && receipt !== workspaceReceipt(record)) throw new Error('工作区记录与本机确认不一致，请重新选择目录。');
	return record.workspace;
}

function mainTask(request: TaskRequest, fromSaved = false): Task {
	if (!request.instruction.trim()) throw new Error('请输入任务。');
	if (request.intent && request.target) throw new Error('请在普通聊天中指定工具或子 Agent。');
	if (request.conversationKind === 'dialog' && (request.intent || request.goalRound || request.approvedPlanTaskId
		|| request.subagentNotice || request.target?.kind === 'agent')) throw new Error('对话模式只支持问答和资料查询。');
	const task = createTask({ ...request, refs: fromSaved ? request.refs.filter(wasSharedRef) : request.refs,
		workspace: undefined, approvalSource: undefined, subagentCallerTaskId: undefined, inheritedConstraints: undefined, inheritedSkillIds: undefined, inheritedSkills: undefined });
	for (const ref of task.request.refs) {
		if (isAbsolute(ref.path)) ref.addedExternal = true;
	}
	return task;
}

function failedRun(task: Task, signal: AbortSignal, error: unknown): RunState {
	return {
		taskId: task.id,
		turn: 0,
		messages: [],
		pendingCalls: [],
		status: signal.reason === pauseRun ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed',
		error: signal.aborted ? undefined : error instanceof Error ? error.message : String(error),
	};
}

const memoryGrantWrappedStores = new WeakSet<object>();

async function runTask(
	task: Task,
	app: App,
	settings: ScribeSettings,
	runtime: RuntimeLayer,
	conversations: ConversationStore,
	selection: RunContext['model'],
	signal: AbortSignal,
	observer: RunObserver,
	{ restored, replaceFromTaskId, sideSnapshot, management, managed, delivery, side, queued, steering, rememberConversation = true, executionMode, models, subagents, child, skills, goal, localState, saveApprovalMode, annotations, interactive, uiLanguage, knowledge, canWarmConversation, onReplaceFrom, memoryV2, memoryV2Owner, captureMemoryV2Grant }: {
		restored?: { run: SavedRun; conversation: ConversationSnapshot }; replaceFromTaskId?: string; sideSnapshot?: ConversationSnapshot;
		management?: ReturnType<typeof createConversationManagement>; managed?: ManagedRun; delivery?: Delivery; side?: SideRuntime;
		queued?: { message: QueuedMessage; address?: string; onStarted: () => void }; steering?: Steering; rememberConversation?: boolean;
		executionMode?: ExecutionMode; models?: RunModels; subagents?: ReturnType<typeof createSubagentController>; child?: ChildRunOptions; skills?: SkillRegistry; goal?: ChatGoal; localState?: LocalState;
		saveApprovalMode?: SaveApprovalMode; annotations?: Pick<import('./annotations/service').AnnotationService, 'block' | 'prepareEdit' | 'checkUnboundEdit'>;
		interactive?: boolean; uiLanguage?: UiLanguage; knowledge?: KnowledgeHost;
		canWarmConversation?: (id: string, expectedMode?: ExecutionMode) => boolean;
		onReplaceFrom?: (conversationId: string) => Promise<void>;
		memoryV2?: MemoryV2Service;
		memoryV2Owner?: string;
		/** 子代理运行入口捕获记忆授权；缺省时子代理不启用记忆。 */
		captureMemoryV2Grant?: (request: TaskRequest, capturedBy: 'submit' | 'queue' | 'steer', destination?: QueuedModelDestination,
			options?: { taskId?: string; parentGrant?: TaskRequest['memoryV2Grant']; workspace?: Workspace }) => Promise<TaskRequest['memoryV2Grant'] | undefined>;
	} = {},
): Promise<RunState> {
	const { providerId, model } = selection;
	const toolsEnabled = () => (settings.modelOverrides[providerId]?.[model]?.capabilities?.tools
		?? models?.modelCapabilities?.(providerId, model).tools) !== false;
	const toolsEnabledAtStart = toolsEnabled();
	const { intent } = task.request;
	const dialog = task.request.conversationKind === 'dialog';
	let runMode = executionMode;
	const target = task.request.target;
	const directAgent = !restored && !child && !sideSnapshot && !intent && target?.kind === 'agent' ? target : undefined;
	const checkModel = guardModelConnection(settings, selection, models?.modelConnection, models?.modelType);
	const route = queuedModelDestination(selection, models?.modelConnection);
	if (steering) steering.destination = route;
	if (managed) Object.assign(managed, { model: selection, route, mode: executionMode,
		accepts: !intent && !restored && !task.request.goalRound });
	let actualDestination: SavedRun['destination'];
	let current: RunState | undefined;
	const trackingObserver: RunObserver = {
		...observer,
		askUser: child || intent === 'review' ? undefined : observer.askUser,
		onEvent(event) {
			if (event.type === 'state') {
				current = event.state;
				if (managed) managed.state = current;
			}
			observer.onEvent?.(event);
		},
	};
	const persistMessages = (entries: ConversationEntry[]): ConversationEntry[] => entries.map(entry => {
		if (entry.type !== 'messages') return entry;
		let changed = false;
		const messages = entry.messages.map(original => {
			let message = original;
			if (message.role === 'tool' && message.memoryV2Receipt) {
				const { memoryV2Receipt, ...rest } = message;
				message = { ...rest, content: memoryV2ReceiptMarker(memoryV2Receipt.tool, memoryV2Receipt.token) };
			} else if (message.role === 'assistant') {
				message = sanitizeMessageMemoryArgs(message);
			}
			if (message !== original) changed = true;
			return message;
		});
		return changed ? { ...entry, messages } : entry;
	});
	const transcript = trackRun(child ? {
		append: (_id, entries) => child.append(entries.flatMap((entry) =>
			entry.type === 'session' || entry.type === 'segment' || entry.type === 'truncate-from' || entry.type === 'side-file' || entry.type === 'side-usage' || entry.type === 'subagent' || entry.type === 'subagent-report' || entry.type === 'chat-tasks' || entry.type === 'queue-add' || entry.type === 'queue-edit' || entry.type === 'queue-delete' || entry.type === 'queue-reorder' || entry.type === 'queue-reject' || entry.type === 'delivery' ? [] : [entry])),
	} : sideSnapshot ? undefined : {
		async append(id, entries) {
			if (entries[0]?.type === 'start') {
				if (replaceFromTaskId !== undefined) {
					await conversations.replaceFrom(id, replaceFromTaskId, persistMessages(entries));
					await onReplaceFrom?.(id);
					return;
				}
				if (queued) {
					await conversations.append(id, persistMessages(entries), { messages: [queued.message], fifo: true });
					queued.onStarted();
					return;
				}
			}
			const forwarded = entries.flatMap((entry) => entry.type === 'messages'
				? entry.messages.flatMap(({ id, role }) => {
					const item = role === 'user' && id?.startsWith('steer:') && steering?.pending.get(id.slice(6));
					return item ? [item] : [];
				}) : []);
			const consumed = forwarded.filter((item) => !item.forwarded);
			await conversations.append(id, persistMessages(entries), consumed.length ? { messages: consumed.map(({ message }) => message) } : undefined);
			for (const item of forwarded) {
				if (steering && item.forwarded) { steering.evidence = item.evidence; steering.receivedDelivery = true; }
				steering?.pending.delete(item.message.id);
				item.resolve();
			}
		},
	}, task, trackingObserver, restored?.run);
	const sendingModels = (child || side) && models ? {
		contextLimits: models.contextLimits, tracksDispatch: models.tracksDispatch,
		send: ((request, receipt) => models.send({ ...request, diagnosticOwner: side?.parent ?? task.request.conversationId,
			beforeSend: async (address, fingerprint, routeFingerprint, search) => {
				await child?.confirmDestination(request, address);
				await side?.confirmDestination(request, address, fingerprint);
				await request.beforeSend?.(address, fingerprint, routeFingerprint, search);
			},
		}, receipt)) as ModelService['send'],
	} : models;
	const fileTally = createFileTally();
	const recordAudit: import('../types').ToolContext['recordAudit'] = (audit) => side ? Promise.resolve() : child
		? child.append([{ type: 'audit', taskId: task.id, audit }])
		: conversations.append(task.request.conversationId, [{ type: 'audit', taskId: task.id, audit }]);
	let transcriptFinished = false;
	const recordRequestEntry = (snapshot: ModelRequestSnapshot) => side ? Promise.resolve() : child
		? child.append([{ type: 'request', taskId: task.id, snapshot }])
		: conversations.append(task.request.conversationId, [{ type: 'request', taskId: task.id, snapshot }]);
	const reviewModels = sendingModels
		? meteredService(sendingModels, 'review', transcript.recordUsage, transcript.previewUsage,
			side ? undefined : { taskId: task.id, conversationId: task.request.conversationId, record: recordRequestEntry, audit: recordAudit, runId: transcript.runId }) : undefined;
	const review = restored && observer.confirmResume
		? createResumeReview(task.request, observer.confirmResume, signal, checkModel, transcript.record)
		: undefined;
	const runSignal = review?.signal ?? signal;
	let started = false;
	let claimedTask = false;
	let state: RunState;
	let deepReleaseContext: MemoryV2Context | undefined;
	try {
		if (delivery && !sameQueuedDestination(delivery.route, route)) throw new Error('Target recipient changed. Resubmit.');
		const conversationId = task.request.conversationId;
			const loaded = sideSnapshot ?? restored?.conversation ?? child?.snapshot ?? await conversations.load(conversationId);
			if (!sideSnapshot && !child && loaded.kind !== task.request.conversationKind
				&& (loaded.kind || loaded.runs.length)) throw new Error('这段聊天的会话类型已变化，请重新打开。');
			const replaceAt = replaceFromTaskId === undefined ? undefined
				: loaded.runs.findIndex((run) => run.state.taskId === replaceFromTaskId);
			if (replaceAt === -1) throw new Error('对话中找不到这条消息。');
			const saved = restored || replaceAt !== undefined
				? { ...loaded, runs: loaded.runs.slice(0, restored ? -1 : replaceAt) } : loaded;
		const { approvedPlanTaskId, approvedPlanMode, revisesPlanTaskId } = task.request;
		if (approvedPlanTaskId && !restored) {
			const planRun = saved.runs.at(-1);
			if (child || (sideSnapshot && !side) || !matchesApprovedPlan(submittedPlan(planRun), task.request, Boolean(planRun?.planDraft))) {
				throw new Error('待执行计划已变化，请重新核对并确认。');
			}
		}
		const modelHistory = side ? saved : approvedPlanTaskId && approvedPlanMode === 'fresh' ? { id: conversationId, runs: [] } : historyAfterFreshPlan(saved);
		if (revisesPlanTaskId) {
			const previous = saved.runs.at(-1);
			if (child || sideSnapshot || intent !== 'plan' || previous?.request.intent !== 'plan'
				|| previous.state.taskId !== revisesPlanTaskId) throw new Error('正在修改的计划已变化，请重新选择计划。');
		}
		if (!child && !sideSnapshot && rememberConversation) await conversations.setLastOpened(conversationId);
		const vaultRoot = (app.vault.adapter as FileSystemAdapter).getBasePath();
		const workspace = restored ? restored.run.request.workspace ?? vaultWorkspace(vaultRoot)
			: child ? task.request.workspace ?? vaultWorkspace(vaultRoot)
				: sideSnapshot ? sideSnapshot.workspace ?? vaultWorkspace(vaultRoot)
					: await readWorkspace(conversations, conversationId, vaultRoot, localState);
		const generic = workspace.mode === 'directory';
		const planWorkspace = approvedPlanTaskId ? saved.runs.at(-1)?.request.workspace : undefined;
		if (!restored && planWorkspace?.version && planWorkspace.version !== workspace.version) {
			throw new Error('计划属于另一个工作区。请在当前工作区重新制定计划。');
		}
		const config = await protectedConfig(app, vaultRoot, generic);
		const canLoadProjectPath = (path: string) => !config.some(root => withinWorkspace(root, path));
		const check = generic ? async () => {
			await checkWorkspace(workspace, localState?.memoryScope);
			if (!commandExecutionAvailable(settings.shellPreference)) throw new Error('此环境不支持工作区命令执行。');
			if (!workspaceSigned(workspace, localState)
				&& localState?.workspaceReceipt?.('version-' + workspace.version) !== workspaceReceipt({ workspace })) {
				throw new Error('本轮工作区与本机确认不一致，请重新选择目录。');
			}
		} : undefined;
		await check?.();
		if (generic) {
			task.request.imageSourcePath = undefined;
			for (const ref of task.request.refs) {
				if (ref.pastedImage) continue;
				if (!isAbsolute(ref.path)) throw new Error('通用工作区的资料需要完整路径，请重新添加。');
			}
		}
		if (generic && goal?.workspace?.version && goal.workspace.version !== workspace.version) {
			throw new Error('目标属于另一个工作区。请在当前工作区新建目标。');
		}
		if (generic && intent === 'review') throw new Error('笔记检查在通用工作区不可用。');
		const cwd = generic ? workspace.path : vaultRoot;
		task.request.workspace = workspace;
		// 主模型派生子代理时启用的记忆：运行入口按子任务与其模型捕获授权，并受派生任务授权约束，只能收窄。
		if (child && task.request.subagentMemory && memoryV2 && captureMemoryV2Grant) {
			const parentGrant = await memoryV2.getGrant(task.request.subagentMemory.parentGrantId).catch(() => undefined);
			// 沿用的本对话范围以数据库授权记录登记的会话为准，请求里的会话编号不一致时不启用。
			if (parentGrant?.conversationId === task.request.subagentMemory.conversationId) {
				await captureMemoryV2Grant(task.request, 'submit', route, { taskId: task.id, parentGrant, workspace });
			}
		}
		if (steering) steering.workspace = workspace;
		if (!dialog && skills && intent !== 'review') {
			const activeNote = generic || child || sideSnapshot || delivery ? '' : undefined;
			task.request.skillScope ??= skills.scope(task.request.refs, activeNote);
			task.request.skillNotePaths = generic ? [] : task.request.skillNotePaths ?? skills.notePaths(task.request.refs, restored ? '' : activeNote);
		}
		if (queued?.message.request.workspace?.version !== undefined && queued.message.request.workspace.version !== workspace.version) {
			throw new Error('排队消息属于另一个工作区。请在当前工作区重新发送。');
		}
		let ctx: RunContext | undefined;
		let lastGoalRequest: { address: string; fingerprint: string; messages: RunState['messages'] } | undefined;
		let directSkills: SkillMention[] = [];
		try {
			const { refs } = task.request;
			if (directAgent && !toolsEnabledAtStart) throw new Error('当前模型已停用工具，无法启动选定的子 Agent。');
			if (!dialog && skills && (directAgent || queued || replaceFromTaskId !== undefined) && task.request.instruction.includes('$')) {
				directSkills = bindSkillMentions(task.request.instruction, task.request.skillMentions ?? [],
					await skills.list(refs, '', task.request.skillScope));
			}
			const writingRulesCurrent = generic || dialog || intent === 'review' ? undefined : () => buildWritingRulesPrompt(app.vault);
			const writingRules = await writingRulesCurrent?.();
			// 只有主聊天跨轮沿用已交付的上下文；侧聊、子助手、委派与计划审查等隔离场景既不记录也不回放。
			const sharedChat = !child && !side && !sideSnapshot && !delivery && !target && !intent
				&& task.request.conversationKind !== 'dialog';
			ctx = await createRunContext(task, {
				cwd, vaultRoot, checkWorkspace: check, model: selection, signal: runSignal, checkModel, observer: transcript.observed, writingRules,
				reviewTool: reviewModels ? async (operation, _signal, approvalId) => {
					checkModel();
					const received = steering?.evidence ?? (steering?.receivedDelivery ? undefined : delivery?.evidence);
					const historyDestination = received?.historyDestination;
					const evidence = received && historyDestination && (actualDestination?.address !== historyDestination.address
						|| actualDestination?.fingerprint !== historyDestination.fingerprint)
						? { body: received.body, route: received.route } : received;
					const allowed = await reviewToolApproval(reviewModels, selection, task.request, operation, runSignal, evidence,
						evidence && models?.modelConnection ? async (address, fingerprint) => {
							if (!actualDestination || address !== actualDestination.address || fingerprint !== actualDestination.fingerprint
								|| !sameQueuedDestination(evidence.route, route)) throw new Error('自动审核接收方已变化。');
						} : undefined, approvalId);
					checkModel();
					return allowed;
				} : undefined,
				record: review ? (event) => review.record(event) : transcript.record, resumeReview: review?.review,
				...(steering ? {
					takeSteering: () => Array.from(steering.pending.values(), ({ message, request }) => ({ id: message.id, request })),
					nextSteeringSignal: () => steering.changed.signal,
					rejectSteering: (ids: string[], reason?: string) => rejectSteering(steering, ids, reason),
				} : {}),
				...(intent !== 'review' && conversationHistory(modelHistory, Boolean(side), workspace, vaultRoot, sharedChat, sharedChat)),
			}, app.vault.configDir, () => toolsEnabledAtStart && toolsEnabled(), Boolean(sideSnapshot), () => runMode,
			localState && ((commandCwd, command, scope) => localState.isCommandApproved(commandCwd, command, generic ? cwd : undefined, scope)));
			if (interactive && !dialog && !generic && !intent && !task.request.goalRound
				&& !task.request.conversationSource && !task.request.subagentNotice) ctx.automationDraft = true;
			ctx.modelDestination = delivery?.route ?? route ?? queued?.message.destination;
			// 侧聊与子代理取得各自的授权后启用只读记忆，范围沿用主对话或派生任务所属对话；其余入口沿用原有限制。
			const delegatedMemory = (side || child) && task.request.memoryV2Grant !== undefined;
			if (memoryV2 && (delegatedMemory || (!child && !side && !sideSnapshot && !delivery
				&& !ctx.subagentId && !ctx.isolatedAgent && intent !== 'review' && !task.request.goalRound
				&& !task.request.conversationSource && !task.request.subagentNotice && !task.request.selection && !task.request.automation))) {
				const entry = side ? 'side' : child ? 'subagent' : entryForRequest(task.request as never);
				const dialogEntry = entry === 'dialog' || task.request.conversationKind === 'dialog';
				const scopeConversationId = task.request.sideChatParentId ?? task.request.subagentMemory?.conversationId;
				const destination = ctx.modelDestination ?? queuedModelDestination(selection, models?.modelConnection);
				const recipient = recipientFromDestination({ providerId: settings.providerId, model: settings.model }, destination);
				const memoryContext: MemoryV2Context = {
					actor: memoryV2Owner ?? '', entry, conversationId: task.request.conversationId,
					...(scopeConversationId ? { scopeConversationId } : {}),
					...(dialogEntry ? { conversationKind: 'dialog' as const } : { workspace }),
					...(task.id ? { taskId: task.id } : {}),
					targetVersion: targetVersionOf(task.request),
					...(recipient ? { recipient } : {}),
				};
				deepReleaseContext = memoryContext;
				ctx.memoryV2 = { service: memoryV2, context: memoryContext };
			}
			const onTaskCancelledPreview = () => {
				if (deepReleaseContext && runSignal.reason !== pauseRun) {
					void memoryV2?.cancelTaskPendingWrites(deepReleaseContext, 'task-cancelled').catch(() => undefined);
				}
			};
			runSignal.addEventListener('abort', onTaskCancelledPreview, { once: true });
			const previewContext = ctx;
			ctx.openMemoryWritePreview = observer.memoryWritePreview
				? (preview) => {
					if (runSignal.aborted && runSignal.reason !== pauseRun) return;
					const memoryContext = previewContext.memoryV2?.context;
					if (!memoryContext || !memoryV2) { observer.memoryWritePreview!(preview); return; }
					observer.memoryWritePreview!(preview, {
						confirm: async () => {
							if (runSignal.aborted && runSignal.reason !== pauseRun) {
								await memoryV2.cancelTaskPendingWrites(memoryContext, 'task-cancelled').catch(() => undefined);
								return { status: 'cancelled', id: null, v: null, undo: null, reason: 'task-cancelled' };
							}
							return memoryV2.confirmWrite(memoryContext, preview.id);
						},
						cancel: () => memoryV2.cancelWrite(memoryContext, preview.id),
					});
				}
				: undefined;
			ctx.reasoningLevels = models?.thinkingOptions?.(selection).levels;
			ctx.memoryGrantRequired = true;
			ctx.previousWorkspace = saved.runs.at(-1)?.request.workspace ?? (saved.runs.length ? vaultWorkspace(vaultRoot) : undefined);
			if (!generic && annotations) {
				const sharedNotes = new Map<string, [number, number] | undefined>();
				ctx.annotations = async (path, content, lines) => {
					const block = await annotations.block(path, content, lines);
					if (block) sharedNotes.set(path, lines);
					return block;
				};
				ctx.readNoteAnnotations = async (path, doc, lines) => {
					if (!sharedNotes.has(path)) throw new Error('当前任务没有共享这篇笔记的批注。');
					const shared = sharedNotes.get(path);
					const range: [number, number] | undefined = shared && lines
						? [Math.max(shared[0], lines[0]), Math.min(shared[1], lines[1])] : shared ?? lines;
					return annotations.block(path, doc, range);
				};
				ctx.prepareAnnotationEdit = (path, doc, key, quote, replacement) => {
					if (!sharedNotes.has(path) || sharedNotes.get(path)) throw new Error('请先在当前任务中引用整篇笔记及其批注。');
					return annotations.prepareEdit(path, doc, key, quote, replacement);
				};
				ctx.checkUnboundAnnotationEdit = (path, doc, quote) => {
					if (sharedNotes.has(path) && !sharedNotes.get(path)) annotations.checkUnboundEdit(path, doc, quote);
				};
			}
			if (restored) ctx.resumeEvidence = await createResumeEvidence(ctx, app, restored.run.state.messages);
			const savedCreation = !generic && restored && !sideSnapshot && runMode === 'ask' && observer.approve && pendingNoteCreation(restored.run);
			if (savedCreation) {
				const savedRules = restored.run.promptCheckpoints?.slice().reverse().find(({ key }) => key === 'rules')?.section;
				if (writingRules === (savedRules?.tag === 'project-rules' ? savedRules.text : undefined)) {
					ctx.resumeCreate = { ...savedCreation, commit: review?.commit ?? (() => Promise.resolve()) };
				}
			}
			if (saveApprovalMode) ctx.commitApprovalMode = async (mode) => {
				await saveApprovalMode(side?.parent ?? conversationId, task.id, mode);
				return () => {
					runMode = mode;
					if (managed) managed.mode = mode;
				};
			};
			ctx.conversationTools = dialog ? undefined : management?.(ctx, () => current, {
				sideParent: side?.parent, parentModel: side?.parentModel, resume: Boolean(restored), readOnly: child?.readOnly,
				actualDestination: () => actualDestination,
				sideHistory: side && (() => [...side.ownMessages(), ...(current?.messages ?? [])]),
			});
			if (!restored && !child && !sideSnapshot && !delivery && !target && !intent && !approvedPlanTaskId && !task.request.conversationSource
				&& !task.request.goalRound && !task.request.subagentNotice && !task.request.refs.length && !task.request.chatQuotes?.length
				&& toolsEnabledAtStart && ctx.conversationTools?.allows('DeleteConversation')
				&& isTestCleanupInstruction(task.request.instruction)) {
				if (managed) managed.accepts = false;
				if (steering) steering.accepting = false;
				ctx.testCleanup = async () => {
					const rows = (await conversations.list()).filter(({ id }) => id.toLowerCase() !== conversationId.toLowerCase());
					const targets = rows.filter(({ title }) => isTestConversationTitle(title));
					return { targets, unmarked: rows.length - targets.length };
				};
			}
			ctx.recordDestination = async (address, fingerprint) => {
				if (actualDestination?.address === address && actualDestination.fingerprint === fingerprint) return;
				const destination = { address, fingerprint, route };
				if (route && !sideSnapshot && !child) await conversations.append(task.request.conversationId,
					[{ type: 'destination', taskId: task.id, ...destination }]);
				actualDestination = destination;
				if (managed) managed.destination = destination;
			};
			if (delivery?.route) {
				ctx.destinationCheck = async (_request, address) => {
					if (!addressWithin(address, delivery.route!.baseUrl)) {
						throw new Error('对话实际接收方与投递时核对的地址不一致。');
					}
				};
			}
			if (side) {
				ctx.destinationCheck = side.confirmDestination;
				ctx.sideReferenceCount = side.referenceCount;
				const folders = [...new Set(modelHistory.runs.flatMap(({ request }) => request.skillScope ?? skills?.scope(request.refs, '') ?? []))];
				const replay = async (content: string) => {
					const receipt = parseSkillReadReceipt(content);
					if (receipt && skills) {
						try { return await skills.readRecorded(receipt, folders); }
						catch { return 'Historical skill material is no longer authorized or its contents changed.'; }
					}
					return undefined;
				};
				ctx.replaySideSkill = (message) => message.toolName === 'read_skill' ? replay(message.content) : undefined;
			}
			ctx.delegatedRun = Boolean(delivery);
			ctx.uiLanguage = uiLanguage;
			ctx.diagnosticOwner = side?.parent ?? conversationId;
			if (side) ctx.agreements = [];
			if (!side && !delivery && !dialog && intent !== 'review') {
				ctx.constraintLedger = () => chatConstraints(modelHistory.runs, task.request, task.id, current?.messages ?? []);
			}
			if (!child && !side && !delivery && !dialog && !intent && modelHistory.runs.length) {
				const historyContext = ctx;
				ctx.historySearch = (query, offset) => searchHistory(historyContext, modelHistory.runs, query, offset);
			}
			if (task.request.goalRound && goal) {
				if (goal.status === 'active' && !child && !sideSnapshot && !intent) {
					const criterionCount = goal.criteria?.length ?? 1;
					if (hasMechanicalGoalCriteria(goal)) ctx.mechanicalGoal = true;
					else ctx.goalReport = { criterionCount, recorded: () => Boolean(confirmedGoalReport(current?.messages ?? [], criterionCount)) };
					// 只有用户本轮原样输入、同时构成唯一验收条件的命令可直接执行。
					if (toolsEnabledAtStart && !dialog && !target && !delivery && !goal.plan && criterionCount === 1
						&& task.request.instruction === goal.objective && (goal.criteria?.[0] ?? goal.objective) === goal.objective) {
						const command = goalExitCommand(goal.objective);
						if (command) ctx.goalCommand = { id: goalCommandCallPrefix + task.id, name: configuredShellTool(settings.shellPreference),
							input: { command, cwd: '.', timeout: FOREGROUND_WAIT_MS, intent: statusPhaseIntent('goal-command-check', uiLanguage) } };
					}
				}
				ctx.destinationCheck = (request, address, fingerprint) => {
					lastGoalRequest = fingerprint ? { address, fingerprint, messages: request.messages } : undefined;
					return Promise.resolve();
				};
			}
			if (queued?.address) {
				const expected = new URL(queued.address);
				const prefix = expected.pathname.replace(/\/+$/u, '');
				ctx.destinationCheck = async (_request, address) => {
					const actual = new URL(address);
					if (actual.origin !== expected.origin || (actual.pathname !== prefix && !actual.pathname.startsWith(prefix + '/'))) {
						throw new Error('排队消息的实际接收地址已变更，请检查模型设置。');
					}
				};
			}
			ctx.writingRulesCurrent = writingRulesCurrent;
			if (!generic && !sideSnapshot && !child && !task.request.selection && intent !== 'review') {
				ctx.noteSourceMessages = function* () {
					for (const run of modelHistory.runs) {
						if (run.state.taskId === task.id || run.request.selection || run.request.workspace?.mode === 'directory') continue;
						yield* run.state.messages;
						for (const receipt of run.promptCheckpoints ?? []) if (receipt.selectedNoteText !== undefined) yield receipt;
					}
					yield* ctx?.promptContext?.deliveredNotes ?? [];
				};
			}
			if ((!sideSnapshot || side) && intent !== 'review') {
				const checkpointRuns = runsAfterManualCompaction(modelHistory);
				// 独立目录工作区只继承同一目录的历史检查点；同一目录跨日只追加，切换目录后不沿用旧目录的开场。
				const history = child ? [] : generic
					? sideSnapshot || side || delivery ? [] : checkpointRuns.filter((run) => run.request.workspace?.mode === 'directory' && run.request.workspace.path === workspace.path)
					: checkpointRuns;
				ctx.promptContext = createRunPromptContext(history, restored?.run, (checkpoint) => side ? Promise.resolve() : child
					? child.append([{ type: 'prompt-context', taskId: task.id, checkpoint }])
					: conversations.append(conversationId, [{ type: 'prompt-context', taskId: task.id, checkpoint }]));
				if (!dialog && localState) {
					if (generic) {
						ctx.projectRules = createProjectRules(cwd, runSignal, path => canLoadProjectPath(path) && ctx!.permissions.canRead(path));
						if (ctx.goalCommand && await ctx.projectRules.include(cwd, true)) ctx.goalCommand = undefined;
					} else ctx.directoryRules = createDirectoryRules(app.vault, () => localState.directoryRulesTrusted());
				}
				if (!child && !side && !sideSnapshot && !delivery && !task.request.selection && !task.request.subagentNotice
					&& !task.request.conversationSource && !task.request.goalRound && conversations.retrieval && route && task.request.reading) {
					ctx.recall = createRecall(conversations.retrieval, ctx, route);
				}
			}
			ctx.previewModelUsage = transcript.previewModelUsage;
			ctx.recordUnfinishedRequest = (receipt) => transcript.recordUsage({ kind: 'main-attempt', ...receipt });
			ctx.recordRequest = side ? undefined : recordRequestEntry;
			ctx.recordAudit = side ? undefined : recordAudit;
			ctx.recordParallelStart = transcript.recordParallelStart;
			ctx.recordFailure = side ? undefined : child
				? (failure) => child.append([{ type: 'failure', taskId: task.id, failure }])
				: (failure) => conversations.append(conversationId, [{ type: 'failure', taskId: task.id, failure }]);
			ctx.recordStream = side ? undefined : child
				? (batch) => child.append([{ type: 'stream', taskId: task.id, batch }])
				: (batch) => conversations.append(conversationId, [{ type: 'stream', taskId: task.id, batch }]);
			// 跨轮工具声明窗口只取当前仍可见的记录：手动摘要之前、改写或分叉边界之外的不沿用；续做时带上被续做那一轮自己的。
			// 已交付的记忆提醒、共享待办、附带材料、技能正文与 MCP 参考块取同一范围，按任务编号分组。
			const deliveredRuns = [...runsAfterManualCompaction(modelHistory), ...(restored ? [loaded.runs.at(-1)!] : [])];
			ctx.savedToolWindows = deliveredRuns.flatMap((run) => run.toolWindows ?? []);
			ctx.recordToolWindow = (window) => conversations.append(conversationId, [{ type: 'tool-window', taskId: task.id, window }]);
			// 计划及普通对话仅保存 V2 投递记录，其他跨轮材料保持关闭。
			const memoryOnly=ctx.memoryV2?.context.entry==='dialog'||ctx.memoryV2?.context.entry==='plan';
			if (sharedChat || memoryOnly) {
				const keep=(item:{kind:string})=>sharedChat || item.kind.startsWith('memory-v2');
				// 续做时沿用被续做那一轮自己的记录：内容不变就不重复写。
				const own = restored ? loaded.runs.at(-1)?.deliveries?.filter(keep) : undefined;
				const ownV2 = committedMemoryV2State(own);
				const seeded = (kind: 'tasks' | 'materials' | 'skills' | 'mcp' | 'recall' | 'directory-rules' | 'images' | 'knowledge' | 'memory-receipts' | 'receipt-fold') => {
					const latest = latestDelivery(own, kind); return latest && contextDeliveryKey(latest);
				};
				ctx.delivered = {
					saved: new Map(deliveredRuns.flatMap((run) => run.deliveries?.length ? [[run.state.taskId, run.deliveries.filter(keep)] as const] : [])),
					record: async deliveries => {
						const visible=deliveries.filter(keep);
						if (visible.length) await conversations.append(conversationId,
							visible.map(delivery => ({type:'context-delivery',taskId:task.id,delivery})));
					},
					...(own?.length && { committed: { tasks: seeded('tasks'), materials: seeded('materials'), skills: seeded('skills'), mcp: seeded('mcp'),
						recall: seeded('recall'), 'directory-rules': seeded('directory-rules'), images: seeded('images'), knowledge: seeded('knowledge'),
						'memory-receipts': seeded('memory-receipts'), 'receipt-fold': seeded('receipt-fold'),
						...(ownV2.signature ? { 'memory-v2': ownV2.signature } : {}) } }),
					...(ownV2.attemptKeys.length && { committedAttempts: new Set(ownV2.attemptKeys) }),
				};
			}
			// 主会话前缀稳定性诊断与缓存保温状态记录：子代理、侧聊与笔记审查隔离，不共享基准。
			if (!child && !side && !sideSnapshot && intent !== 'review') {
				let latestBaseline = loaded.prefixBaseline;
				let hadInvalid = loaded.hadInvalidPrefixBaseline;
				let hasPrior = loaded.hasPriorMainRequest;
				let latestWarming = loaded.lastCacheWarming;
				let latestWarmedAt = loaded.lastWarmedAt;
				let latestDispatchAt = loaded.prefixDispatchAt ?? loaded.prefixBaseline?.at;
				ctx.prefixStability = {
					sessionId: conversationId,
					get previousBaseline() { return latestBaseline; },
					get hadInvalidBaseline() { return hadInvalid; },
					get hasPriorHistory() { return hasPrior; },
					get previousWarming() { return latestWarming; },
					get lastWarmedAt() { return latestWarmedAt; },
					get lastDispatchAt() { return latestDispatchAt; },
					onDispatch(at) {
						latestDispatchAt = Math.max(latestDispatchAt ?? 0, at);
					},
					onBaselineCommitted(baseline) {
						latestBaseline = baseline;
						hadInvalid = undefined;
						hasPrior = undefined;
						latestWarming = undefined;
					},
					onWarmingEvent(event) {
						latestWarming = event;
						if (event.state === 'warmed') latestWarmedAt = Math.max(latestWarmedAt ?? 0, event.at);
					},
					canWarm: () => !delivery && !review && !task.request.goalRound
						&& (canWarmConversation ? canWarmConversation(conversationId, runMode) : true),
					recordDiagnostic: (diagnostic) => conversations.append(conversationId, [{ type: 'prefix-diagnostic', taskId: task.id, diagnostic }]),
					recordWarming: (event) => conversations.append(conversationId, [{ type: 'cache-warming', taskId: task.id, event }]),
				};
			}
			if (!side && !child) ctx.modelLogGroups = {
				prepared: (snapshot, audit) => conversations.append(conversationId, [
					{ type: 'request', taskId: task.id, snapshot }, { type: 'audit', taskId: task.id, audit },
				]),
				fragments: (batches) => conversations.append(conversationId,
					batches.map((batch) => ({ type: 'stream', taskId: task.id, batch }))),
				usage: (entries) => conversations.append(conversationId,
					entries.map((audit) => ({ type: 'audit', taskId: task.id, audit }))),
			};
			ctx.recordApproval = child ? (approval) => child.append([{ type: 'approval', taskId: task.id, approval }])
				: (approval) => conversations.append(side?.parent ?? conversationId, [
					{ type: 'approval', taskId: task.id, approval, ...(side && { sideChatId: conversationId }) },
				]);
			ctx.recordRollback = side ? undefined : async (rollback) => {
				if (rollback.result === 'restored') fileTally.restored();
				await (child ? child.append([{ type: 'rollback', taskId: task.id, rollback }])
					: conversations.append(task.request.conversationId, [{ type: 'rollback', taskId: task.id, rollback }]));
			};
			// 主聊天与子助手也要留下文件变更；侧聊沿用原有的旁记录入口。
			ctx.recordFileChange = async (receipt) => {
				const event = { type: 'file-change' as const, taskId: task.id, receipt };
				if (side) {
					await side.recordFileChange(receipt);
					observer.onEvent?.(event);
					return;
				}
				fileTally.add(receipt);
				const entries: Extract<import('../types').MainConversationEntry, { type: 'file-change' | 'file-summary' }>[] = [event];
				if (transcriptFinished) entries.push({ type: 'file-summary', taskId: task.id, summary: fileTally.summary() });
				await (child ? child.append(entries) : conversations.append(conversationId, entries));
				observer.onEvent?.(event);
			};
			const existingCheck = ctx.destinationCheck;
			if (steering) ctx.destinationCheck = async (request, address, fingerprint) => {
				await existingCheck?.(request, address, fingerprint);
				for (const { id } of request.messages) {
					if (!id?.startsWith('steer:')) continue;
					const item = steering.pending.get(id.slice(6));
					if (!item?.forwarded || !item.message.destination) continue;
					const target = item.targetDestination;
					if (!addressWithin(address, item.message.destination.baseUrl) || target
						&& (target.address !== address || target.fingerprint !== fingerprint)) {
						throw new SkillSteeringError(id, '目标接收方已变化，消息未投递。');
					}
				}
			};
				const runPermissions = ctx.permissions;
			const active = ctx;
			// 按当前许可展示：进入计划后收紧立即反映到工具面，不再列出这一轮执行不了的操作。
			const canDescribe = ctx.canDescribeTool ?? ((tool) => active.permissions.canCallTool(tool));
			ctx.canDescribeTool = (tool) => canDescribe(tool)
				&& (tool.name !== structuredOutputToolName || models?.modelCapabilities?.(providerId, model).structuredOutput === true);
			ctx.permissions = { ...runPermissions, get executionMode() { return runPermissions.executionMode; },
				canCallTool: (tool) => runPermissions.canCallTool(tool)
					&& (tool.name !== structuredOutputToolName || models?.modelCapabilities?.(providerId, model).structuredOutput === true) };
			if (!dialog && skills && intent !== 'review') ctx.skillRun = createSkillRun(skills, task.request,
				models?.contextLimits?.(selection)?.contextWindow, runSignal, task.id, observer.onWork && ((active) => observer.onWork?.(task.id, active)), child?.agentId ?? conversationId);
			if (child) {
				ctx.subagentId = child.agentId;
				ctx.isolatedAgent = !child.baseHistory;
				ctx.history = [...child.baseHistory ?? [], ...ctx.history ?? []];
				ctx.destinationCheck = child.confirmDestination;
				if (child.readOnly) {
					delete ctx.canDescribeTool;
					const policy = ctx.permissions;
					ctx.permissions = { ...policy, get executionMode() { return policy.executionMode; }, canWrite: () => false,
						canRequestPath: (path, operation) => operation === 'read' && policy.canRequestPath?.(path, operation) === true,
						canCallTool: (tool) => policy.canCallTool(tool) && readOnlyTools.has(tool.name) };
				}
			}
			if ((!sideSnapshot || side) && intent !== 'review') {
				if (!dialog) {
					const list = conversations.chatTasks;
					const actor = () => ({ owner: child?.agentId ?? 'root', runId: task.id, planRunId: task.request.intent === 'plan' ? task.id : undefined });
					ctx.chatTasks = {
						list: () => side ? Promise.resolve(structuredClone(side.board().batches)) : list.list(conversationId),
						get: (id) => side ? Promise.resolve(structuredClone(side.board().get(id).item)) : list.get(conversationId, id),
						create: async (input) => side ? side.change((board) => board.create(actor(), input).item) : list.create(conversationId, actor(), input),
						async update(input) {
							const changed = side ? side.change((board) => board.update(actor(), input).item) : await list.update(conversationId, actor(), input);
							if (changed.status === 'in_progress') claimedTask = true;
							return changed;
						},
					};
					if (!child) {
						connectPlanRun(ctx, side?.store ?? conversations, app.vault.configDir, () => toolsEnabledAtStart && toolsEnabled(),
							() => !restored && !claimedTask && !subagents?.busy(conversationId), () => {
								if (!steering) return;
								steering.accepting = false;
								rejectSteering(steering, steering.pending.keys());
							}, saved.runs.at(-1), Boolean(side));
					}
				}
				const summaryModels = sendingModels ? meteredService(sendingModels, 'summary', transcript.recordUsage, transcript.previewUsage,
					side ? undefined : { taskId: task.id, conversationId: task.request.conversationId, record: recordRequestEntry, audit: recordAudit, runId: transcript.runId }) : undefined;
				const save = (entries: Parameters<ChildRunOptions['append']>[0]) => side ? Promise.resolve() : child
					? child.append(entries) : conversations.append(conversationId, entries);
				ctx.runCompaction = createRunSummarizer(ctx,
					async (summary) => {
						await save([{ type: 'run-summary', taskId: task.id, summary }]);
						if (!child) await conversations.saveRunProgress(conversationId, task.id, summary).catch(() => {});
					},
					restored?.run.runSummary);
				ctx.summarizeHistory = createHistorySummarizer(runsAfterManualCompaction(modelHistory), ctx, restored ? undefined : summaryModels,
					(summary) => save([{ type: 'history-summary', taskId: task.id, summary }]),
					restored?.run.historySummary);
			}
		} finally {
			if (!restored && ((!queued && replaceFromTaskId === undefined) || ctx)) {
				if (replaceFromTaskId !== undefined || queued) {
					runSignal.throwIfAborted();
					checkModel();
				}
				await transcript.start(selection);
				started = true;
			}
		}
		if (restored) await transcript.start(selection);
		started = true;
		side?.observe({ type: 'start', task, model: selection });
		if (approvedPlanTaskId) {
			if (side) side.board().approve(approvedPlanTaskId);
			else await conversations.chatTasks.approvePlan(conversationId, approvedPlanTaskId);
		}
		if (!dialog && ctx && subagents && !sideSnapshot && intent !== 'review') {
			if (replaceFromTaskId) await subagents.reload(conversationId);
			else await subagents.controls.load(conversationId);
			if (directAgent) {
				runSignal.throwIfAborted();
				checkModel();
			}
			await subagents.connect(ctx, () => current, child?.agentId, child?.readOnly, directAgent && { role: directAgent.id, skills: directSkills });
			if (child?.instructions) ctx.subagentInstructions = child.instructions;
		}
		const attachmentHistory = restored ? [restored.run] : runsAfterManualCompaction(modelHistory);
		const documentItems = (kind: 'pdf-item' | 'file-item') => ({
			previous: attachmentHistory.flatMap(run => (kind === 'pdf-item' ? run.pdfItems : run.fileItems) ?? []),
			alreadySaved: Boolean(restored),
			save: (item: SavedMediaAnalysisItem) => conversations.append(conversationId, [{ type: kind, taskId: task.id, item }]),
		});
		const savedFile = restored?.run.fileAnalysisKeys ? undefined : restored?.run.fileAnalysis;
		const savedFileIncludesPdf = Boolean(restored?.run.fileAnalysisIncludesPdf);
		const savedFileIncludesImages = Boolean(restored?.run.fileAnalysisIncludesImages);
		let analysis: RunContext | undefined;
		const attachmentCtx = () => {
			ctx.attachmentReportChecks ??= [];
			return analysis ??= attachmentAnalysisScope(ctx, restored ? 1 : 2);
		};
		if (ctx && savedFile) {
				ctx.fileAnalysis = () => Promise.resolve(restoredReports(restored?.run.fileItems, restored?.run.fileAnalysisKeys, savedFile));
		}
		if (ctx && !child) {
			const pdfPaths = pdfSources(task.request);
			const nativeImagePaths = imageAttachmentSources(task.request);
			const docPaths = fileAttachmentSources(task.request, false);
			const pdfAvailable = Boolean(models && settings.pdfModel && isPdfAnalysisModelAvailable(settings, settings.pdfModel, models));
			const imageFallback = savedFileIncludesImages
				|| Boolean(nativeImagePaths.length && models?.modelCapabilities?.(selection.providerId, selection.model).imageInput === false);
			const filePaths = savedFile ? [] : fileAttachmentSources(task.request, !pdfAvailable, imageFallback);
			ctx.fileAnalysisImages = imageFallback ? new Set(nativeImagePaths) : undefined;
			ctx.credentials = createCredentialStore(app, settings.communication);
			if (!sideSnapshot && !intent) {
				if (pdfPaths.length && !savedFileIncludesPdf && pdfAvailable) {
					ctx.pdfAnalysis = await createPdfAnalysis(attachmentCtx(), settings, models, transcript.recordUsage,
						documentItems('pdf-item'),
						{ confirmResume: restored ? observer.confirmResume : undefined, preview: transcript.previewUsage, queued: queued?.message });
				}
				if (pdfPaths.length && !savedFileIncludesPdf && !pdfAvailable && savedFile) {
					throw new Error('PDF 解析模型不可用，无法续做已开始的文件解析。');
				}
				if (savedFile && !savedFileIncludesImages && !imageFallback && nativeImagePaths.length
					&& models?.modelCapabilities?.(selection.providerId, selection.model).imageInput === false) {
					throw new Error('主模型不支持图片，且已保存的文件解析报告不含图片。请重新提交任务。');
				}
				if (filePaths.length) {
					ctx.fileAnalysis = await createFileAnalysis(attachmentCtx(), settings, models, transcript.recordUsage, filePaths,
						documentItems('file-item'),
						{ confirmResume: restored ? observer.confirmResume : undefined, preview: transcript.previewUsage, queued: queued?.message,
							saveReport: (content, includesPdf, includesImages, keys) => conversations.append(conversationId,
								[{ type: 'file-analysis', taskId: task.id, content, includesPdf, includesImages, keys }]) });
				}
			} else if (pdfPaths.length || docPaths.length || filePaths.length || nativeImagePaths.length && imageFallback) {
				throw new Error('请在普通聊天中提交文档附件。');
			}
		}
		const savedVideo = restored?.run.videoAnalysisKeys ? undefined : restored?.run.videoAnalysis;
		if (ctx && restored && savedVideo) {
			ctx.videoAnalysis = { sources: restored.run.videoAnalysisSources ?? ['file', 'link'],
				read: () => Promise.resolve(restoredReports(restored.run.videoItems, restored.run.videoAnalysisKeys, savedVideo)) };
		} else if (ctx && models && !sideSnapshot && !child && !intent) {
			const prior = attachmentHistory.at(-1);
			const retryLinks = prior && ['interrupted', 'failed', 'cancelled'].includes(prior.state.status)
				? new Set(prior.videoItems?.map(({ key }) => key)) : undefined;
			ctx.videoAnalysis = await createVideoAnalysis(attachmentCtx(), settings, models, transcript.recordUsage,
				(content, sources, keys) => conversations.append(task.request.conversationId, [{ type: 'video-analysis', taskId: task.id, content, sources, keys }]),
				{ previous: attachmentHistory.flatMap(({ videoItems }) => videoItems ?? []), alreadySaved: Boolean(restored), retryLinks,
					save: (item) => conversations.append(task.request.conversationId, [{ type: 'video-item', taskId: task.id, item }]) },
				restored ? observer.confirmResume : undefined, transcript.previewUsage);
		}
		if (ctx.pdfAnalysis || ctx.fileAnalysis || ctx.videoAnalysis) {
			ctx.attachmentReports = new Map();
			const priorRuns = runsAfterManualCompaction(modelHistory);
			const resumedAt = restored ? priorRuns.findIndex(({ state }) => state.taskId === restored.run.state.taskId) : -1;
			ctx.previousAttachmentVersions = previousAttachmentVersions(resumedAt >= 0 ? priorRuns.slice(0, resumedAt) : priorRuns);
		}
		// 续做时已交付的报告不再重新解析（解析入口已停用等）；读取入口仍要能按会话记录恢复。
		if (ctx && restored && !ctx.attachmentReports
			&& latestDelivery(restored.run.deliveries, 'materials')?.items.some((item) => item.kind === 'report' && item.readable?.length)) {
			ctx.attachmentReports = new Map();
		}
		if (dialog && !child) {
			const analyze = !sideSnapshot ? createDialogAttachmentAnalysis(attachmentCtx(), settings, models, documentItems, transcript.recordUsage,
				transcript.previewUsage, restored ? observer.confirmResume : undefined) : undefined;
			ctx.dialogAttachments = createDialogAttachments(ctx, app.vault.configDir, modelHistory.runs, analyze);
		}
		if (ctx && knowledge && !child && !side && !sideSnapshot && !delivery && intent === undefined
			&& !task.request.automation && !task.request.goalRound && !task.request.subagentNotice
			&& !task.request.conversationSource && task.request.target?.kind !== 'agent') {
			ctx.knowledge = createKnowledgeRun(knowledge, ctx, app.vault.configDir);
			if (task.request.knowledgeLookup) ctx.knowledgeCommand = createKnowledgeCommandCall(task.id, task.request);
		}
		const agent = runtime.createAgent(ctx, restored?.run.state);
		state = await agent.loop.run(ctx, agent.state);
		if (task.request.goalRound && goal && !runSignal.aborted) {
			if (steering) steering.accepting = false;
			try {
				const verdict = await reviewGoalCompletion(ctx, app, state, goal, lastGoalRequest, models, transcript.recordUsage, transcript.previewUsage);
				if (verdict) state = { ...state, goalReview: verdict };
			} catch {
				state = { ...state, goalReview: 'needs-evidence' };
			}
			if (runSignal.aborted) state = { ...state, status: runSignal.reason === pauseRun ? 'interrupted' : 'cancelled', goalReview: undefined };
		}
	} catch (error) {
		if ((restored || replaceFromTaskId !== undefined || queued) && !started) throw error;
		state = failedRun(task, runSignal, error);
		if (started) await recordAudit({ kind: 'error', at: Date.now(), phase: 'run', id: task.id,
			code: error instanceof Error ? error.name : 'UnknownError', message: String(error), retryable: false });
	} finally {
		if (steering) {
			steering.accepting = false;
			rejectSteering(steering, steering.pending.keys());
		}
		// 每个任务结束释放自己的存储订阅，临时引用表保留在服务层供后续任务按会话重建。
	}
	if (restored && review && !review.committed) {
		if (started) await transcript.end(runSignal.aborted ? 'interrupted' : 'failed', state.error);
		if (runSignal.aborted) return restored.run.state;
		throw new Error(state.error ?? '无法确认续做请求的发送地址。');
	}
	if (started) {
		try {
			if (claimedTask) {
				if (side) side.board().release(task.id);
				else await conversations.chatTasks.release(task.request.conversationId, task.id);
			}
			if (!child && !sideSnapshot && task.request.intent === 'plan') {
				const plan = submittedPlan({ request: task.request, state, model: selection });
				if (plan && !await conversations.readPlanDraft(task.request.conversationId, task.id)) {
					await conversations.savePlanDraft(task.request.conversationId, task.id, { markdown: plan.markdown, submitted: true });
				}
			}
			// 本轮改了哪些文件、增删多少行、涉及哪些工具，收尾前汇总一次。
			if (!side && (fileTally.size || fileTally.summary().restoredFiles)) {
				const entry = { type: 'file-summary' as const, taskId: task.id, summary: fileTally.summary() };
				await (child ? child.append([entry]) : conversations.append(task.request.conversationId, [entry]));
			}
			state = await transcript.finish(state);
			transcriptFinished = true;
			if (deepReleaseContext && (state.status === 'cancelled' || (runSignal.aborted && runSignal.reason !== pauseRun))) {
				await memoryV2?.cancelTaskPendingWrites(deepReleaseContext, 'task-cancelled').catch(() => undefined);
			}
			if (state.status !== 'running' && state.status !== 'idle' && state.status !== 'awaiting-approval') {
				if (deepReleaseContext) memoryV2?.releaseDeepTask(deepReleaseContext);
			}
			if (side && state.status !== 'running' && state.status !== 'idle' && state.status !== 'awaiting-approval') {
				side.observe({ type: 'finish', taskId: task.id, status: state.status, turn: state.turn });
			}
		} catch {
			if (deepReleaseContext && runSignal.aborted && runSignal.reason !== pauseRun) {
				await memoryV2?.cancelTaskPendingWrites(deepReleaseContext, 'task-cancelled').catch(() => undefined);
			}
			if (deepReleaseContext) memoryV2?.releaseDeepTask(deepReleaseContext);
			state = { ...state, status: 'failed', error: '无法保存最后的操作进度，请检查本地对话记录。' };
		}
	} else if (deepReleaseContext && (state.status === 'cancelled' || (runSignal.aborted && runSignal.reason !== pauseRun))) {
		await memoryV2?.cancelTaskPendingWrites(deepReleaseContext, 'task-cancelled').catch(() => undefined);
	}
	state = transcript.withDetails(state);
	transcript.observed.onEvent?.({ type: 'state', state });
	return state;
}

/** 提交和续做共用一个运行入口，每段对话同时只运行一个任务。 */
/** 从会话记录提取曾使用的 MCP 服务身份，供打开会话时提前准备授权可直连的连接。 */
/** 只从当前有效范围（新鲜计划与最近手动压缩之后）的最近工具窗口提取实际加载过的 MCP 身份；不遍历压缩前记录，也不把仅列出的目录当成已用服务。 */
function savedMcpIdentities(snapshot: ConversationSnapshot): { server: string; connection: string; name?: string; important?: boolean }[] {
	const runs = runsAfterManualCompaction(historyAfterFreshPlan(snapshot));
	let latestWindow: NonNullable<SavedRun['toolWindows']>[number] | undefined;
	for (let index = runs.length - 1; index >= 0 && !latestWindow; index--) {
		const windows = runs[index]!.toolWindows ?? [];
		if (windows.length) latestWindow = windows.at(-1);
	}
	const identities = new Map<string, { server: string; connection: string; name?: string; important?: boolean }>();
	for (const identity of Object.values(latestWindow?.mcp ?? {})) {
		if (!identity.server || !identity.connection) continue;
		const key = JSON.stringify([identity.server, identity.connection, identity.tool ?? '']);
		identities.set(key, { server: identity.server, connection: identity.connection, name: identity.tool, important: true });
	}
	return [...identities.values()];
}

export function createSessionController(
	app: App,
	settings: ScribeSettings,
	runtime: RuntimeLayer,
	conversations: ConversationStore,
	thinkingOptions?: ModelService['thinkingOptions'],
	models?: RunModels,
	shellJobs?: ShellJobs,
	skills?: SkillRegistry,
	onConversationDeleted?: (id: string, memoryUpdateFailed?: boolean) => Promise<void>,
	localState?: LocalState,
	mediaVideos?: Pick<import('./mediaVideoJobs').MediaVideoJobs, 'forget' | 'restore' | 'dispose' | 'markTemporary'>,
	/** 笔记批注：引用笔记时把批注段落紧接在笔记原文之后。 */
	annotations?: Pick<import('./annotations/service').AnnotationService, 'block' | 'prepareEdit' | 'checkUnboundEdit'>,
	getUiLanguage?: () => UiLanguage,
	_retiredMemory?: LongTermMemoryService,
	knowledge?: KnowledgeHost,
	/** 主聊天打开旧会话时提前准备已授权 MCP 连接（不阻塞打开、不调用工具）。 */
	mcp?: Pick<import('../tools/external/mcp').McpManager, 'prepareSaved'>,
	memoryV2?: MemoryV2Service,
	memoryRuntime?: Pick<MemoryRuntimeLifecycle, 'active'>,
): SessionController {
	let disposed = false;
	const loadedMode = selectedMemoryPipeline(settings);
	const runtimeActive = (mode: 'legacy' | 'v2') => !disposed && loadedMode === mode
		&& selectedMemoryPipeline(settings) === mode && (memoryRuntime?.active(mode) ?? true);
	const memoryV2Active = () => Boolean(memoryV2) && runtimeActive('v2');
	if (models && thinkingOptions && !models.thinkingOptions) models = { ...models, thinkingOptions };
	// 主装配已提供动态授权。独立会话构造时同样只允许实时收窄。
	if (!memoryRuntime && memoryV2Active()) memoryV2?.setAuthorizationProvider?.(() => ({
		originalTextAuthorized: memoryV2Active() && settings.memoryV2?.originalTextAuthorized === true,
		deepOriginalAuthorized: memoryV2Active() && settings.memoryV2?.deep?.originalTextAuthorized === true,
	}));
	const memoryOwnerContext = () => localState?.memoryScope ?? '';
	const memoryV2RunOptions = () => ({
		memoryV2: memoryV2Active() ? memoryV2 : undefined, memoryV2Owner: memoryOwnerContext(), captureMemoryV2Grant: captureV2ForRequest,
	});
	function markUnavailable(request:TaskRequest) {
		request.memoryV2Disabled=true;
		delete request.memoryV2Grant;
	}
	function retainDenial(target:TaskRequest, original:TaskRequest) {
		if (memoryGrantWasDenied(original) || original.memoryGrant?.allowed===false || original.memoryV2Disabled ||
			!memoryV2Active()) target.memoryV2Disabled=true;
	}
	async function captureV2ForRequest(request: TaskRequest, capturedBy: 'submit' | 'queue' | 'steer', destination?: QueuedModelDestination, options: {
		taskId?: string; parentGrant?: TaskRequest['memoryV2Grant']; narrowGrantIds?: string[];
		workspace?: Workspace; replace?: boolean; queueGrantMissing?: boolean;
	} = {}) {
		if (!memoryV2Active()) return undefined;
		if (request.memoryV2Grant !== undefined && !options.replace) return request.memoryV2Grant;
		const workspace = options.workspace ?? request.workspace;
		const deepRecipient = memoryV2!.deepReceiver();
		const backgroundReceivers = memoryV2!.backgroundReceivers();
		const grant = await captureTaskGrant(memoryV2!, {
			ownerContext: memoryOwnerContext(), request, capturedBy,
			recipient: recipientFromDestination({ providerId: settings.providerId, model: settings.model }, destination),
			...(deepRecipient ? { deepRecipient } : {}),
			...(backgroundReceivers.extract ? { extractRecipient: backgroundReceivers.extract } : {}),
			...(backgroundReceivers.consolidate ? { consolidateRecipient: backgroundReceivers.consolidate } : {}),
			...(settings.memoryV2?.originalTextAuthorized === true ? { originalTextAuthorized: true } : {}),
			...(settings.memoryV2?.deep?.originalTextAuthorized === true ? { deepOriginalAuthorized: true } : {}),
			...(workspace ? { workspace } : {}),
			...(options.taskId ? { taskId: options.taskId } : {}),
			...(options.parentGrant ? { parentGrant: options.parentGrant, parentGrantId: options.parentGrant.id } : {}),
			...(options.narrowGrantIds?.length ? { narrowGrantIds: options.narrowGrantIds } : {}),
			...(options.queueGrantMissing ? { queueGrantMissing: true } : {}),
		});
		if (!memoryV2Active()) { markUnavailable(request); return undefined; }
		if (grant) request.memoryV2Grant = grant;
		else markUnavailable(request);
		return request.memoryV2Grant;
	}
	async function revalidateV2Request(request: TaskRequest, taskId: string, selection: RunContext['model'], workspace?: Workspace, entry?: ReturnType<typeof entryForRequest>) {
		if (!memoryV2Active() || !request.memoryV2Grant) return;
		const destination = models?.modelConnection ? queuedModelDestination(selection, models.modelConnection) : undefined;
		const evaluation = await revalidateRunGrant(memoryV2!, {
			ownerContext: memoryOwnerContext(), request, taskId,
			...(workspace ?? request.workspace ? { workspace: workspace ?? request.workspace } : {}),
			...(destination ? { recipient: recipientFromDestination({ providerId: settings.providerId, model: settings.model }, destination) } : {}),
			...(memoryV2!.deepReceiver() ? { deepRecipient: memoryV2!.deepReceiver()! } : {}),
			...(memoryV2!.backgroundReceivers().extract ? { extractRecipient: memoryV2!.backgroundReceivers().extract! } : {}),
			...(memoryV2!.backgroundReceivers().consolidate ? { consolidateRecipient: memoryV2!.backgroundReceivers().consolidate! } : {}),
			...(entry ? { entry } : {}),
		});
		const latest = await memoryV2!.getGrant(request.memoryV2Grant.id).catch(() => undefined);
		if (!latest) markUnavailable(request);
		else request.memoryV2Grant = latest;
		return evaluation;
	}
	async function bindExistingV2Grant(request: TaskRequest, taskId: string, location?: Workspace) {
		const existing = request.memoryV2Grant;
		if (!existing || !memoryV2 || !memoryV2Active()) return undefined;
		const actor = { actor: memoryOwnerContext() };
		let latest = await memoryV2.getGrant(existing.id).catch(() => undefined);
		if (!latest) {
			markUnavailable(request);
			return undefined;
		}
		if (latest.taskId && latest.taskId !== taskId) throw new Error('该输入的授权已绑定到另一个任务，请重新发送。');
		if (!latest.taskId) latest = await memoryV2.bindGrantTask(actor, latest.id, taskId);
		if (request.conversationKind !== 'dialog' && !latest.workspaceKey && location) {
			try {
				const binding = await memoryV2.resolveWorkspace(location);
				latest = await memoryV2.bindGrantWorkspace(actor, latest.id, binding.key);
			} catch { /* 绑定失败时保留原拒绝与状态，由复核阶段处理 */ }
		}
		request.memoryV2Grant = latest;
		return latest;
	}
	async function notifyMemoryV2Conversation(id: string, deleted: boolean, failed?: () => void): Promise<void> {
		if (!memoryV2 || !memoryV2Active()) return;
		try {
			if (deleted) await memoryV2.handleConversationDeleted(id);
			else await memoryV2.handleConversationChanged(id);
		} catch {
			if (memoryV2Active()) {
				failed?.();
				console.error('Scribe Ai 记忆会话来源复核失败。');
			}
		}
	}
	let restoreEnqueue: (() => void) | undefined;
	if (conversations && typeof conversations.enqueue === 'function' && !memoryGrantWrappedStores.has(conversations)) {
		memoryGrantWrappedStores.add(conversations);
		// 保存原方法的身份以便卸载时还原。下方两次转发均显式绑定原存储对象。
		// eslint-disable-next-line @typescript-eslint/unbound-method -- 仅保留方法身份，调用处显式传入原存储对象。
		const originalEnqueue = conversations.enqueue;
		const enqueue: ConversationStore['enqueue'] = async (id, message) => {
			if (disposed) return originalEnqueue.call(conversations, id, message);
			retainDenial(message.request,message.request);
			const legacySnapshot = message.request.memoryGrant !== undefined || memoryGrantWasDenied(message.request);
			const destination = message.destination
				?? queuedModelDestination({ providerId: settings.providerId, model: settings.model }, models?.modelConnection);
			delete message.request.memoryGrant;
			if (memoryV2Active()) {
				let workspace: Workspace | undefined;
				try { workspace = await projectLocation(id); } catch { workspace = message.request.workspace; }
				if (message.request.memoryV2Grant) {
					// 输入入口已捕获的授权只补齐工作区绑定，不替换既有拒绝或撤销状态。
					const existing = message.request.memoryV2Grant;
					let latest = await memoryV2!.getGrant(existing.id).catch(() => undefined);
					if (!latest) {
						markUnavailable(message.request);
					} else {
						if (message.request.conversationKind !== 'dialog' && !latest.workspaceKey && workspace) {
							try {
								const binding = await memoryV2!.resolveWorkspace(workspace);
								latest = await memoryV2!.bindGrantWorkspace({ actor: memoryOwnerContext() }, latest.id, binding.key);
							} catch { /* 留给队列启动复核 */ }
						}
						message.request.memoryV2Grant = latest;
					}
				} else if (!legacySnapshot) {
					await captureV2ForRequest(message.request, 'queue', destination, { workspace, replace: true });
				} else markUnavailable(message.request);
			}
			return originalEnqueue.call(conversations, id, message);
		};
		conversations.enqueue = enqueue;
		restoreEnqueue = () => {
			if (conversations.enqueue === enqueue) conversations.enqueue = originalEnqueue;
			memoryGrantWrappedStores.delete(conversations);
		};
	}
	const activity = createConversationActivity();
	const active = new Map<string, ManagedRun & { conversationId: string; controller: AbortController; steering: Steering }>();
	const archiving = new Set<string>();
	const deleting = new Set<string>();
	const waking = new Set<string>();
	const closeSideChats = new Set<() => Promise<void>>();
	const runningSideChats = new Map<AbortController, string>();
	const turnEndListeners = new Set<(turn: HookTurn) => void>();
	function observeInteractiveTurn(submitted: { taskId: string; result: Promise<RunState> }, request: TaskRequest,
		title: string | undefined, accepted: () => boolean = () => true) {
		if (title === undefined || request.conversationKind || request.goalRound) return submitted;
		const emit = async (outcome: HookTurn['outcome'], toolCallCount: number) => {
			if (disposed || !accepted() || !turnEndListeners.size) return;
			const row = await conversations.getSummary(request.conversationId).catch(() => undefined);
			if (disposed) return;
			for (const listener of turnEndListeners) listener({ outcome, toolCallCount,
				sessionTitle: row?.title ?? title, userMessage: request.instruction });
		};
		void submitted.result.then(state => {
			const final = state.messages.filter(message => message.role === 'assistant' && !message.local).at(-1);
			const outcome = state.status === 'cancelled' ? 'cancelled' : state.status === 'failed' ? 'failed'
				: state.status === 'done' && final?.content.trim() && !final.toolCalls?.length ? 'complete' : 'incomplete';
			return emit(outcome, state.messages.reduce((count, message) => count + (message.toolCalls?.length ?? 0), 0));
		}, () => emit('failed', 0)).catch(console.error);
		return submitted;
	}
	function conversationIsBusy(key: string) {
		return Array.from(active.values()).some(({ conversationId }) => conversationId === key);
	}
	function modelChoice(choice?: RunContext['model']): RunContext['model'] {
		const available = choice ? isModelAvailable(settings, choice, models?.modelType)
			: isProviderEnabled(settings, settings.providerId) && isTextModel(settings, settings, models?.modelType);
		if (!available) {
			throw new Error('所选模型已不可用，请重新选择。');
		}
		return choice ?? settings;
	}
	function selectedModel(choice?: RunContext['model']): RunContext['model'] {
		const { providerId, model, reasoning } = modelChoice(choice);
		if (!providerId || !model) throw new Error('请先在设置中选择模型。');
		const selection: RunContext['model'] = { providerId, model };
		const preferred = reasoning === undefined ? settings.thinkingByModel[chatModelKey(providerId, model)] : reasoning;
		selection.reasoning = preferred === null || !thinkingOptions ? preferred : thinkingOptions(selection, preferred).level ?? null;
		return selection;
	}
	function initialSelection(choice?: RunContext['model']): RunContext['model'] {
		if (!models?.prepareModel) return selectedModel(choice);
		const { providerId, model, reasoning } = modelChoice(choice);
		if (!providerId || !model) throw new Error('请先在设置中选择模型。');
		return { providerId, model, reasoning };
	}
	async function prepareSelection(selection: RunContext['model'], signal: AbortSignal): Promise<RunContext['model']> {
		if (!models?.prepareModel) return selection;
		await models.prepareModel(selection, signal);
		signal.throwIfAborted();
		return selectedModel(selection);
	}
	function restoredModel(selection: RunContext['model']): RunContext['model'] {
		if (selection.reasoning && thinkingOptions && !thinkingOptions(selection).levels.includes(selection.reasoning)) {
			throw new ResumeThinkingUnavailable(selection.reasoning);
		}
		return selection;
	}
	function launch(conversationId: string, taskId: string, run: (signal: AbortSignal, steering: Steering, managed: ManagedRun) => Promise<RunState>, rewritesHistory = false) {
		if (disposed) throw new Error('插件已关闭。');
		// 先读回后台任务历史，本轮才能判断有没有可看的输出。
		void shellJobs?.listSaved(conversationId);
		const key = conversationId.toLowerCase();
		// 分支保留历史任务编号，避免两个中断副本共用停止入口。
		if (active.has(taskId) || conversationIsBusy(key)) throw new Error('已有任务正在运行。');
		if (deleting.has(key) || archiving.has(key)) throw new Error('对话正在删除或归档。');
		const controller = new AbortController();
		const steering: Steering = { accepting: true, pending: new Map(), changed: new AbortController(),
			recordRejection: (messageId, reason) => conversations.append(key, [{ type: 'queue-reject', messageId, reason }]) };
		const managed = { taskId, conversationId: key, controller, steering, accepts: false };
		active.set(taskId, managed);
		activity.changed();
		// 这段任务发起的所有模型请求都记入该对话的日志文件。
		const result = logScope.run(conversationId.toLowerCase(), () => withPreparedModels(models, () => run(controller.signal, steering, managed)));
		return { taskId, result: result.finally(() => {
			rejectSteering(steering, steering.pending.keys());
			active.delete(taskId);
			if (activity.activeRun(conversationId)) activity.changed();
			else activity.indexChanged(conversationId, rewritesHistory);
		}) };
	}
	const savedModes = new Map<string, ExecutionMode>();
	const savedMode = (id: string) => localState?.savedExecutionMode(id) ?? savedModes.get(id);
	const modeFor = (id: string) => savedMode(id) ?? 'ask';
	const canWarmConversation = (id: string, expectedMode?: ExecutionMode) => {
		const key = id.toLowerCase();
		if (disposed || deleting.has(key) || archiving.has(key) || conversationIsBusy(key)) return false;
		if (expectedMode !== undefined && savedMode(id) !== undefined && savedMode(id) !== expectedMode) return false;
		return true;
	};
	async function saveMode(id: string, mode: ExecutionMode, check?: () => void) {
		if (localState) await localState.saveExecutionMode(mode, id, false, check);
		else savedModes.set(id, mode);
		models?.cancelCacheWarming?.('permission-invalid', id);
	}
	const saveApprovalMode: SaveApprovalMode = async (id, taskId, mode) => {
		await saveMode(id, mode);
		activity.modeChanged(id, taskId, mode);
	};
	const subagents = createSubagentController(settings, conversations,
		(task, model, signal, observer, executionMode, child) => logScope.run(task.request.conversationId.toLowerCase(),
				() => runTask(task, app, settings, runtime, conversations, model, signal, observer, {
					executionMode: savedMode(task.request.conversationId) ?? executionMode, child, models, subagents, skills, management, localState, annotations, saveApprovalMode, uiLanguage: getUiLanguage?.(), ...memoryV2RunOptions(),
					restored: child.restored && { run: child.restored, conversation: child.snapshot },
				})), (model, restored) => restored ? restoredModel(modelChoice(model)) : selectedModel(model), models,
		shellJobs && ((id, agents) => shellJobs.stopSubagents(id, agents)),
		{ root: (request) => wakeConversation(request), async workspace(id) {
			const workspace = await projectLocation(id);
			await checkWorkspace(workspace, localState?.memoryScope);
			return workspace;
		} });
	/** 父对话空闲时用一条来稿新起一轮；忙碌时交给现有的一轮，不打断。 */
	async function wakeConversation(request: TaskRequest): Promise<'started' | 'busy' | 'unavailable'> {
		const key = request.conversationId.toLowerCase();
		if (disposed || deleting.has(key) || archiving.has(key) || waking.has(key)) return 'unavailable';
		if (activeFor(request.conversationId)) return 'busy';
		waking.add(key);
		try {
			const [summary, snapshot] = await Promise.all([conversations.getSummary(request.conversationId), conversations.load(request.conversationId)]);
			if (!summary || summary.archived || disposed || deleting.has(key) || archiving.has(key)) return 'unavailable';
			if (activeFor(request.conversationId)) return 'busy';
			let selection: RunContext['model'];
			try { selection = initialSelection(snapshot.runs.at(-1)?.model); } catch { return 'unavailable'; }
			const mode = modeFor(request.conversationId);
			const task = mainTask(request);
			const bridge = activity.start(request.conversationId, request.conversationId, '子助手来稿', request, selection);
			try {
				const run = launch(request.conversationId, task.id, (signal, steering, managed) => runTask(task, app, settings, runtime,
					conversations, selection, signal, activityObserver(bridge.observer, request.conversationId),
					{ steering, managed, management, executionMode: mode, models, subagents, skills, localState, annotations, saveApprovalMode, uiLanguage: getUiLanguage?.(), ...memoryV2RunOptions(), canWarmConversation }));
				void run.result.then((state) => bridge.finish(state), () => bridge.finish());
				return 'started';
			} catch {
				bridge.finish();
				return 'unavailable';
			}
		} finally {
			waking.delete(key);
		}
	}
	const activeFor = (id: string) => {
		const item = [...active.values()].find(({ conversationId }) => conversationId === id.toLowerCase());
		return item && { ...item, accepts: item.accepts && item.steering.accepting && !item.controller.signal.aborted };
	};
	function activityObserver(observer: RunObserver, conversationId: string): RunObserver {
		return { ...observer, onEvent(event) {
			observer.onEvent?.(event);
			activity.observeReply(conversationId, event);
		} };
	}
	async function archive(id: string, archived: boolean, expected?: ConversationSummary, check?: () => void, grouped = false) {
		const key = id.toLowerCase();
		if (disposed || deleting.has(key) || archiving.has(key) || waking.has(key)) throw new Error('对话当前不可用。');
		archiving.add(key);
		try {
			if (archived) {
				await subagents.controls.load(id);
				if (conversationIsBusy(key) || subagents.busy(id) || shellJobs?.list(id).some(({ status }) => status === 'running' || status === 'stopping')) {
					throw new Error('运行中的对话不能归档。');
				}
				models?.cancelCacheWarming?.('session-switched', id);
			}
			await conversations.setArchived(id, archived, expected, check);
		} finally {
			archiving.delete(key);
			if (!grouped) activity.indexChanged(id);
		}
	}
	async function renameConversation(id: string, title: string, expected?: ConversationSummary, check?: () => void) {
		if (disposed || deleting.has(id.toLowerCase())) throw new Error('对话当前不可用。');
		await conversations.rename(id, title, expected, check);
		activity.indexChanged(id);
	}
	async function deleteLockedConversation(id: string, expected?: ConversationSummary, signal?: AbortSignal, check?: () => void, removed?: () => void) {
		signal?.throwIfAborted();
		const stop = async () => { check?.(); await shellJobs?.stopConversation(id, true); };
		if (conversations.prepareDeletion && shellJobs?.list(id).some(job => job.content === undefined || job.saveFailed)) {
			const before = expected ?? (await conversations.list(id))[0];
			if (!before) throw new MissingConversationError('对话不存在。');
			expected = await conversations.prepareDeletion(id, before, stop, shellJobs?.pendingCommands?.(id));
		} else await stop();
		signal?.throwIfAborted();
		check?.();
		mediaVideos?.forget(id);
		const workspace = localState ? await conversations.workspaceRecord?.(id).catch(() => undefined) : undefined;
		try { await conversations.delete(id, expected, signal, check, removed); }
		catch (error) { mediaVideos?.restore(id); throw error; }
		localState?.forgetWorkspaceReceipt(id, workspace?.workspace.version);
		activity.forgetReply(id);
		activity.conversationDeleted(id);
		subagents.forget(id);
		shellJobs?.forgetConversation(id);
		models?.resetPrefixSession?.(id);
		let memoryUpdateFailed = false;
		await notifyMemoryV2Conversation(id, true, () => { memoryUpdateFailed = true; });
		await onConversationDeleted?.(id, memoryUpdateFailed);
	}
	async function removeConversation(id: string, expected?: ConversationSummary) {
		if (disposed) throw new Error('插件已关闭。');
		const key = id.toLowerCase();
		if (conversationIsBusy(key) || subagents.busy(id)) throw new Error('请先停止这段对话中的任务。');
		if (deleting.has(key) || archiving.has(key)) throw new Error('对话正在删除或归档。');
		deleting.add(key);
		try {
			await deleteLockedConversation(id, expected);
		} catch (error) {
			// 停止命令可能已经追加审计。保留会话时，让所有窗口重新读取实际落盘的版本。
			activity.indexChanged(id);
			throw error;
		} finally {
			deleting.delete(key);
		}
	}
	async function removeConversationBatch(targets: ConversationSummary[], signal: AbortSignal, commit?: ConversationCommit) {
		if (disposed) throw new Error('插件已关闭。');
		signal.throwIfAborted();
		const keys = targets.map(({ id }) => id.toLowerCase());
		if (keys.some(key => deleting.has(key) || archiving.has(key))) throw new Error('A listed conversation is being deleted or archived.');
		keys.forEach(key => deleting.add(key));
		const deletedIds: string[] = [];
		try {
			for (const { id } of targets) await subagents.controls.load(id);
			if (targets.some(({ id }) => conversationIsBusy(id.toLowerCase()) || subagents.busy(id))) {
				throw new Error('A listed conversation is running. Stop its task first.');
			}
			const current = new Map<string, ConversationSummary>();
			for (const row of await conversations.list(targets.length === 1 ? targets[0]!.id : undefined)) current.set(row.id, row);
			if (targets.some(row => !sameConversation(current.get(row.id), row))) {
				throw new Error('A conversation changed during approval. Recheck the full deletion list.');
			}
			for (const row of targets) {
				try {
					const removed = () => {
						deletedIds.push(row.id);
						commit?.record({ kind: 'deleted', ids: [...deletedIds] });
					};
					await deleteLockedConversation(row.id, row, signal, commit?.check, removed);
					if (deletedIds.at(-1) !== row.id) removed();
				} catch (error) {
					activity.indexChanged(row.id);
					return { deletedIds, failure: `${row.id}: ${error instanceof Error ? error.message : String(error)}` };
				}
			}
			return { deletedIds };
		} finally {
			keys.forEach(key => deleting.delete(key));
		}
	}
	async function forkFrom(id: string, taskId?: string, commit?: ConversationCommit) {
		if (removingWorkspace || deleting.has(id.toLowerCase())) throw new Error('工作区或对话正在删除。');
		workspaceChanges++;
		try {
			const source = await conversations.workspaceRecord?.(id);
			const workspace = source?.workspace ?? vaultWorkspace(workspaceVault());
			const inherited = { workspace, locked: true as const };
			commit?.check();
			const branch = await conversations.fork(id, taskId, commit?.check, workspace.mode === 'directory' ? inherited : undefined);
			commit?.record({ kind: 'conversation', id: branch.id, forked: true, pending: 'workspace' });
			// 分叉同样触发原会话来源与依赖复核，不能沿用未经重新核验的旧来源资格。
			await notifyMemoryV2Conversation(id, false);
			try {
				if (localState && conversations.saveWorkspace) {
					const confirm = () => {
						if (workspaceSigned(workspace, localState)) return;
						if (!source || localState.workspaceReceipt(id) === workspaceReceipt(source)) {
							localState.saveWorkspaceReceipt(branch.id, workspaceReceipt(inherited));
						}
					};
					commit?.check();
					if (branch.workspace === workspace) confirm();
					else await conversations.saveWorkspace(branch.id, inherited, async () => confirm, commit?.check);
					branch.workspace = workspace;
				}
				return branch;
			} catch (error) {
				activity.indexChanged(branch.id);
				throw error;
			}
		} finally {
			workspaceChanges--;
		}
	}
	const modelRoute = (model: RunContext['model']) => queuedModelDestination(model, models?.modelConnection);
	const management = createConversationManagement({ store: conversations, activity, active: activeFor, mode: modeFor, saveMode, archive,
		deleteBatch: removeConversationBatch, rename: renameConversation, fork: forkFrom,
		selection: async (model, signal) => withPreparedModels(models, () => prepareSelection(initialSelection(model), signal)),
		route: modelRoute, routed: Boolean(models?.modelConnection),
		async deliver(delivery, sourceSignal, commit) {
			const { request, model, mode, source, title, route, targetTaskId, evidence } = delivery;
			const target = request.conversationId;
			const key = target.toLowerCase();
			const [rows, snapshot] = await Promise.all([conversations.list(), conversations.load(target)]);
			const summary = rows.find(({ id }) => id === target);
			sourceSignal.throwIfAborted();
			const unsavedSideParent = target === source && request.conversationSource?.sideChat === true;
			if (deleting.has(key) || archiving.has(key) || summary?.archived || (!summary && !delivery.creation && !unsavedSideParent)) {
				throw new Error('Target conversation cannot receive messages now.');
			}
			if (!delivery.creation) await checkWorkspace(await projectLocation(target), localState?.memoryScope);
			modelChoice(model);
			if (!sameQueuedDestination(route, modelRoute(model))) throw new Error('Target recipient changed. Resubmit.');
			const running = activeFor(target);
			if (!targetTaskId && snapshot.runs.at(-1)?.state.taskId !== delivery.expectedTurnId) {
				throw new Error('Latest target turn changed. Resubmit.');
			}
			commit?.check();
			if (targetTaskId) {
				if (!running?.accepts || running.taskId !== targetTaskId || !sameQueuedDestination(route, running.route)) {
					throw new Error('Current target turn changed. Message not delivered.');
				}
				const message = { id: randomUUID(), request, destination: route };
				const delivered = acceptSteering(running.steering, message, true, evidence, delivery.activeDestination);
				commit?.record({ kind: 'delivery', id: target, status: 'accepted' });
				activity.delivery(source, message.id, title, delivered);
				// 跨对话投递的结果也要留证，否则只有一条 UI 动态。
				await conversations.append(source, [{ type: 'delivery', source, target, targetTaskId, status: 'accepted', deliveryId: message.id }]);
				return { taskId: targetTaskId, status: 'accepted', deliveryId: message.id };
			}
			if (running) throw new Error('Target started another turn. Resubmit.');
			if (!delivery.creation && modeFor(target) !== mode) throw new Error('Target execution mode changed. Resubmit.');
			if (delivery.creation) {
				try {
					await conversations.createEmpty(target, title, commit?.check, () => {
						commit?.record({ kind: 'delivery', id: target, status: 'created' });
					});
					commit?.check();
					await saveMode(target, mode, commit?.check);
				} finally { activity.indexChanged(target); }
				sourceSignal.throwIfAborted();
				commit?.check();
			}
			const task = mainTask(request);
			const eventBridge = activity.start(target, source, title, request, model);
			try {
				const run = launch(target, task.id, (signal, steering, managed) => runTask(task, app, settings, runtime, conversations, model,
					signal, activityObserver(eventBridge.observer, target), { steering, managed, management, delivery, rememberConversation: false,
						executionMode: mode, models, subagents, skills, localState, annotations, saveApprovalMode, uiLanguage: getUiLanguage?.(), ...memoryV2RunOptions() }));
				commit?.record({ kind: 'delivery', id: target, status: 'started' });
				void run.result.then(
					(state) => eventBridge.finish(state),
					() => eventBridge.finish(),
				);
				await conversations.append(source, [{ type: 'delivery', source, target, targetTaskId: task.id, status: 'started', deliveryId: request.instruction }]);
				return { taskId: task.id, status: 'started' };
			} catch (error) {
				eventBridge.finish();
				throw error;
			}
		},
	});
	function acceptSteering(steering: Steering, message: QueuedMessage, forwarded?: true, evidence?: ReviewEvidence, targetDestination?: SavedRun['destination'], memoryGrant?: TaskMemoryGrant, requestOverride?: TaskRequest) {
		return new Promise<void>((resolve, reject) => {
			const sourceRequest = requestOverride ?? message.request;
			const baseRequest = steering.workspace?.mode === 'directory'
				? { ...sourceRequest, workspace: steering.workspace, imageSourcePath: undefined, skillNotePaths: [] }
				: forwarded || sourceRequest.skillNotePaths || !skills ? sourceRequest
					: { ...sourceRequest, skillNotePaths: skills.notePaths(sourceRequest.refs, '') };
			const request = memoryGrant ? { ...baseRequest, memoryGrant } : baseRequest;
			steering.pending.set(message.id, { message, request, resolve, reject, forwarded, evidence, targetDestination });
			const changed = steering.changed;
			steering.changed = new AbortController();
			changed.abort();
		});
	}
	const workspaceVault = () => (app.vault.adapter as FileSystemAdapter).getBasePath();
	const projectLocation = (id: string) => readWorkspace(conversations, id, workspaceVault(), localState);
	/** 打开旧会话后共用的 MCP 准备入口：只准备当前有效范围里曾加载过、仍授权且工作区有效的服务；不改 lastOpened、不阻塞打开。 */
	async function prepareConversation(snapshot: ConversationSnapshot): Promise<void> {
		if (disposed || !mcp || !snapshot.runs.length) return;
		const key = snapshot.id.toLowerCase();
		if (deleting.has(key) || archiving.has(key)) return;
		if (snapshot.workspaceStatus?.error) return;
		if (localState) {
			try {
				const workspace = await projectLocation(snapshot.id);
				if (workspace.mode === 'directory') {
					await checkWorkspace(workspace, localState.memoryScope);
					if (!commandExecutionAvailable(settings.shellPreference)) return;
					if (!workspaceSigned(workspace, localState)
						&& localState.workspaceReceipt?.('version-' + workspace.version) !== workspaceReceipt({ workspace })) return;
				}
			} catch { return; }
		}
		const identities = savedMcpIdentities(snapshot);
		if (!identities.length) return;
		try { mcp.prepareSaved(identities); } catch { /* 提前准备失败不影响打开会话。 */ }
	}
	let workspaceWrites = Promise.resolve();
	let workspaceChanges = 0;
	let removingWorkspace = false;
	function manageWorkspace<T>(change: () => Promise<T>): Promise<T> {
		const next = workspaceWrites.then(() => {
			if (disposed) throw new Error('插件已关闭。');
			return change();
		});
		workspaceWrites = next.then(() => {}, () => {});
		return next;
	}
	const groupChanged = () => new Error('工作区或对话已变化，请重新打开菜单核对。');
	const groupCatalog = (rows: readonly import('../types').ConversationSummary[]) => collectWorkspaceGroups(workspaceVault(),
		localState?.workspaceGroups() ?? [], rows.flatMap(row => row.workspacePath ? [row.workspacePath] : []));
	function currentGroup(expected: WorkspaceGroup, rows: readonly import('../types').ConversationSummary[]) {
		const group = groupCatalog(rows).find(item => item.id === expected.id);
		if (!group || group.pinned !== expected.pinned || JSON.stringify(group.folders) !== JSON.stringify(expected.folders)
			|| JSON.stringify(group.previousFolders) !== JSON.stringify(expected.previousFolders)) throw groupChanged();
		return group;
	}
	function groupConversations(group: WorkspaceGroup, rows: import('../types').ConversationSummary[]) {
		if (group.id === workspaceVault()) throw new Error('库根工作区为内置工作区。');
		const paths = new Set(workspaceGroupPaths(currentGroup(group, rows)));
		return rows.filter(row => row.workspacePath && paths.has(row.workspacePath));
	}
	// 打开会话时已成功回放一次。锁定状态和当前工作区仍从磁盘复查，只有缺少锁定依据或需要错误提示时才需要旧工作区信息。
	const workspaceStatus = localState && conversations.workspaceRecord && conversations.saveWorkspace
		? async (id: string, opened?: ConversationSnapshot) => {
			const [record, lockedBefore] = await Promise.all([conversations.workspaceRecord!(id).catch(() => undefined),
				conversations.workspaceLocked?.(id).catch(() => false)]);
			const snapshot = record || (lockedBefore && opened) ? undefined : await conversations.load(id);
			const locked = Boolean(lockedBefore || record?.locked || snapshot?.runs.length || snapshot?.queue?.length || snapshot?.hasGoal || snapshot?.subagents?.length);
			try {
				const workspace = await projectLocation(id);
				await checkWorkspace(workspace, localState.memoryScope);
				if (workspace.mode === 'directory' && !commandExecutionAvailable(settings.shellPreference)) throw new Error('此环境不支持工作区命令执行。');
				return { workspace, locked };
			} catch (error) {
				const workspace = record?.workspace ?? (snapshot ?? await conversations.load(id)).runs.at(-1)?.request.workspace ?? vaultWorkspace(workspaceVault());
				return { workspace, locked, error: error instanceof Error ? error.message : String(error) };
			}
		} : undefined;
	return {
		activity,
		...(localState && workspaceStatus && {
			workspaceStatus,
			...(commandExecutionAvailable(settings.shellPreference) && {
				previewWorkspace: (path: string) => prepareWorkspace(path, workspaceVault(), app.vault.configDir, localState.memoryScope, localState.signWorkspace),
				addWorkspace: (path: string) => manageWorkspace(async () => {
					const { workspace } = await prepareWorkspace(path, workspaceVault(), app.vault.configDir, localState.memoryScope, localState.signWorkspace);
					const groups = groupCatalog(await conversations.list());
					if (workspace.mode === 'vault' || groups.some(group => workspaceGroupPaths(group).includes(workspace.path))) {
						throw new Error('此工作区已添加。');
					}
					await localState.setWorkspaceGroup(workspace.path, { id: workspace.path, folders: [workspace.path] });
					activity.indexChanged();
					return workspace;
				}),
				editWorkspaceGroup: (expected: WorkspaceGroup, folders: string[]) => manageWorkspace(async () => {
					if (expected.id === workspaceVault() || !folders.length || new Set(folders).size !== folders.length) throw groupChanged();
					const rows = await conversations.list();
					const group = currentGroup(expected, rows);
					const reserved = new Set(groupCatalog(rows).filter(other => other.id !== group.id).flatMap(workspaceGroupPaths));
					for (const path of folders) {
						if (group.folders.includes(path)) continue;
						const { workspace } = await prepareWorkspace(path, workspaceVault(), app.vault.configDir, localState.memoryScope, localState.signWorkspace);
						if (workspace.mode !== 'directory' || reserved.has(workspace.path)) throw new Error('此文件夹已属于其他工作区。');
						if (workspace.path !== path) throw new Error('目录实际位置已变化，请重新选择。');
					}
					const previousFolders = workspaceGroupPaths(group).filter(path => !folders.includes(path));
					await localState.setWorkspaceGroup(group.id, { ...group, folders: [...folders], previousFolders: previousFolders.length ? previousFolders : undefined });
					activity.indexChanged();
				}),
			}),
			pinWorkspaceGroup: (expected: WorkspaceGroup) => manageWorkspace(async () => {
				const group = currentGroup(expected, await conversations.list());
				await localState.setWorkspaceGroup(group.id, { ...group, pinned: group.pinned ? undefined : true });
				activity.indexChanged();
			}),
			workspaceConversations: async (group: WorkspaceGroup) => groupConversations(group, await conversations.list()),
			deleteWorkspaceGroup: (group: WorkspaceGroup, expected: import('../types').ConversationSummary[]) => manageWorkspace(async () => {
				if (workspaceChanges) throw groupChanged();
				removingWorkspace = true;
				const locked: string[] = [];
				try {
					const targets = new Map(expected.map(row => [row.id, row]));
					const verify = async () => {
						const rows = groupConversations(group, await conversations.list());
						if (rows.length !== targets.size || rows.some(row => !targets.has(row.id) || !sameConversation(row, targets.get(row.id)!))) throw groupChanged();
						return rows;
					};
					const rows = await verify();
					for (const row of rows) {
						const key = row.id.toLowerCase();
						if (deleting.has(key) || archiving.has(key)) throw groupChanged();
						locked.push(key);
						deleting.add(key);
					}
					for (const { id } of rows) await subagents.controls.load(id);
					if (locked.some(key => conversationIsBusy(key) || subagents.busy(key))) throw new Error('请先停止该工作区中正在运行的任务。');
					await verify();
					for (const row of rows) await deleteLockedConversation(row.id, row);
					await localState.setWorkspaceGroup(group.id);
					activity.indexChanged();
				} finally {
					for (const key of locked) deleting.delete(key);
					removingWorkspace = false;
				}
			}),
			async changeWorkspace(id: string, workspace: Workspace, expectedVersion?: string) {
				if (removingWorkspace) throw groupChanged();
				if (disposed || deleting.has(id.toLowerCase()) || conversationIsBusy(id.toLowerCase()) || subagents.busy(id)) {
					throw new Error('请先停止此对话的运行。');
				}
				const record = { workspace };
				workspaceChanges++;
				await conversations.saveWorkspace!(id, record, async (previous, locked) => {
					if (previous?.workspace.version !== expectedVersion || conversationIsBusy(id.toLowerCase())) {
						throw new Error('对话状态已变化，请重新打开工作区选择。');
					}
					if (locked) throw new Error('工作区已锁定，请新建对话。');
					if (previous?.workspace.mode === 'directory') {
						await checkWorkspace(previous.workspace, localState.memoryScope).catch(() => { throw new Error('原工作区不可用，请新建对话。'); });
					}
					const verified = await prepareWorkspace(workspace.path, workspaceVault(), app.vault.configDir, localState.memoryScope, localState.signWorkspace);
					if (verified.workspace.path !== workspace.path || verified.workspace.mode !== workspace.mode || workspace.device !== localState.memoryScope) {
						throw new Error('目录实际位置已变化，请重新选择。');
					}
					if (!workspaceSigned(workspace, localState)) throw new Error('工作区确认已失效，请重新选择目录。');
					return () => {
						// 确认凭据在 version 的签名里，随对话记录保存，不再写入钥匙串。
					};
				}).finally(() => { workspaceChanges--; });
				activity.indexChanged(id);
			},
		}),
		setConversationArchived: archive,
		subagents: subagents.controls,
		isBusy(id) {
			return id === undefined ? active.size > 0 || runningSideChats.size > 0 || subagents.busy()
				: conversationIsBusy(id.toLowerCase()) || subagents.busy(id)
					|| [...runningSideChats.values()].includes(id.toLowerCase()) || archiving.has(id.toLowerCase()) || deleting.has(id.toLowerCase());
		},
		async createConversation(rememberConversation = true) {
			const id = randomUUID();
			if (rememberConversation) await conversations.setLastOpened(id);
			return id;
		},
		listConversations: (onlyId, read) => conversations.list(onlyId, read),
		historyPage: conversations.historyPage?.bind(conversations),
		prepareConversation,
		async openConversation(id, onSelected, options = {}) {
			const recent = id ?? await conversations.lastOpened();
			const latest = recent === undefined && conversations.mostRecent ? await conversations.mostRecent() : undefined;
			const listed = recent !== undefined || latest ? undefined : conversations.mostRecent ? [] : await conversations.list();
			const selected = recent ?? latest?.id ?? listed?.[0]?.id;
			if (listed) onSelected?.(selected, listed);
			if (!selected) return null;
			let summary: Promise<ConversationSummary | undefined> | undefined;
			try {
				const saved = await conversations.load(selected, !listed && onSelected ? row => { summary = row; } : undefined);
				if (id) {
					if (!saved.runs.length && !saved.queue?.length && !saved.hasGoal && !saved.emptySaved) throw new MissingConversationError('对话不存在。');
					await conversations.setLastOpened(id);
				}
				if (!saved.kind && workspaceStatus) saved.workspaceStatus = await workspaceStatus(selected, saved);
				if (options.prepare !== false) await prepareConversation(saved);
				return saved;
			} finally {
				// 读取失败时仍保留已选中的编号，供界面恢复列表。
				if (!listed) onSelected?.(selected, undefined, summary ? await summary : latest);
			}
		},
		async forkConversation(id, taskId, rememberConversation = true) {
			if (disposed) throw new Error('插件已关闭。');
			const key = id.toLowerCase();
			if (conversationIsBusy(key)) throw new Error('请先停止正在运行的任务。');
			if (deleting.has(key)) throw new Error('对话正在删除。');
			const branch = await forkFrom(id, taskId);
			if (rememberConversation) await conversations.setLastOpened(branch.id);
			return branch;
		},
		renameConversation,
		deleteConversation: removeConversation,
		createSideChat(parentRuns, options) {
			if (disposed) throw new Error('插件已关闭。');
			const id = randomUUID();
			const runs = structuredClone(parentRuns);
			// The parent may have moved since its latest saved turn. Capture the conversation's current choice when opening.
			const openedWorkspace = projectLocation(options.parentId);
			void openedWorkspace.catch(() => {});
			const parentCount = runs.length;
			const sideSnapshot: ConversationSnapshot = { id, runs, workspace: options.workspace ?? runs.at(-1)?.request.workspace };
			const parent = runs.at(-1)?.request;
			const kind = options.kind ?? parent?.conversationKind;
			const scoped = createSideRuntime(id, options.parentId, options.model);
			let mode = options.mode;
			const referenceCount = sideReferenceCount(runs, sideSnapshot.workspace);
			const approvedConnections = new Map<string, string | undefined>();
			let parentDestination = activeFor(options.parentId)?.destination;
			for (let i = parentCount - 1; !parentDestination && i >= 0; i--) parentDestination = runs[i]!.destination;
			if (parentDestination) approvedConnections.set(parentDestination.address, parentDestination.fingerprint);
			shellJobs?.markTemporary(id);
			mediaVideos?.markTemporary(id);
			const parentScope = parent?.skillScope ?? skills?.scope(parent?.refs);
			const parentPaths = parent?.skillNotePaths ?? skills?.notePaths(parent?.refs);
			let running: AbortController | undefined;
			let settling: Promise<RunState> | undefined;
			let cleanup: Promise<void> | undefined;
			let closed = false;
			function close(): Promise<void> {
				if (cleanup) return cleanup;
				closed = true;
				running?.abort();
				runs.length = 0;
				scoped.clear();
				approvedConnections.clear();
				mediaVideos?.forget(id);
				closeSideChats.delete(close);
				cleanup = Promise.allSettled([settling, shellJobs?.stopConversation(id)]).then(async () => {
					try { await shellJobs?.stopConversation(id); }
					finally { shellJobs?.forgetConversation(id); }
				});
				return cleanup;
			}
			closeSideChats.add(close);
			return {
				id,
				kind,
				get workspace() { return sideSnapshot.workspace; },
				skillScope: parentScope,
				executionMode: () => mode,
				readPlanDraft: (taskId) => scoped.store.readPlanDraft(id, taskId),
				submit(draft, observer = {}) {
					const { instruction, refs = [], chatQuotes, skillScope, skillNotePaths, skillMentions, imageSourcePath, model: choice } = draft;
					if (closed) throw new Error('侧聊已关闭。');
					if (running) throw new Error('侧聊正在回答。');
					if ('target' in draft && draft.target) throw new Error('请在普通聊天中指定工具或子 Agent。');
					if (!instruction.trim()) throw new Error('请输入问题。');
					const model = initialSelection(choice);
					const checkDestination = () => {
						if (draft.queued && (!draft.queued.destination
							|| !sameQueuedDestination(draft.queued.destination, queuedModelDestination(model, models?.modelConnection)))) {
							throw new Error('侧聊的接收方与排队记录不一致。请切换到原模型，或在主聊天确认接收方后发送。');
						}
					};
					if (!models?.prepareModel || draft.queued && !draft.queued.destination) checkDestination();
					const allowedRefs = refs.filter((ref) => !isAbsolute(ref.path) || (sideSnapshot.workspace?.mode === 'directory'
						&& withinWorkspace(sideSnapshot.workspace.path, ref.path)) || (ref.kind === 'file' && wasSharedRef(ref)));
					const notePaths = skills?.notePaths(allowedRefs, '');
					const task = createTask({ conversationId: id, conversationKind: kind, sideChatParentId: scoped.parent, instruction, skillMentions, imageLinkEnd: draft.imageLinkEnd,
						approvedPlanTaskId: draft.approvedPlanTaskId, approvedPlanRevision: draft.approvedPlanRevision, approvedPlanMode: draft.approvedPlanMode,
						imageSourcePath,
						skillScope: skillScope ?? (notePaths?.length ? skills?.scope(allowedRefs, '') : parentScope),
						skillNotePaths: skillNotePaths ?? (notePaths?.length ? notePaths : parentPaths), refs: allowedRefs, chatQuotes });
					const request = task.request;
					const controller = new AbortController();
					running = controller;
					runningSideChats.set(controller, options.parentId.toLowerCase());
					// 侧聊不单独存档，它的请求记录归到所属对话。
					const logOwner = scoped.parent.toLowerCase();
					const queueId = draft.queued?.id;
					const recordQueue = (phase: 'accepted' | 'consumed') => !queueId ? Promise.resolve() : conversations.append(scoped.parent, [{
						type: 'audit', taskId: task.id, audit: { kind: 'side-queue', at: Date.now(), messageId: queueId, sideId: id, phase },
					}]);
					let consumed = false;
					async function consume() {
						if (!consumed && queueId) {
							if (conversations.consumeSideQueue) await conversations.consumeSideQueue(scoped.parent, queueId, task.id, id);
							else await recordQueue('consumed');
							consumed = true;
						}
						confirmPrepared?.();
					}
					let confirmPrepared: (() => void) | undefined;
					let rejectPreparation: ((error: unknown) => void) | undefined;
					const prepared = models?.prepareModel || queueId || (draft.queued && models?.modelConnection) ? new Promise<void>((resolve, reject) => {
						confirmPrepared = resolve;
						rejectPreparation = reject;
					}) : undefined;
					void prepared?.catch(() => {});
					const result = logScope.run(logOwner, () => withPreparedModels(models, async () => {
						const inherited = await openedWorkspace;
						await checkWorkspace(inherited, localState?.memoryScope);
						sideSnapshot.workspace = inherited;
						request.workspace = inherited;
						request.refs = refs.filter((ref) => !isAbsolute(ref.path) || (inherited.mode === 'directory'
							&& withinWorkspace(inherited.path, ref.path)) || (ref.kind === 'file' && wasSharedRef(ref)));
						if (queueId) {
							const queued = (await conversations.getQueued(scoped.parent)).find(({ id }) => id === queueId);
							if (queued?.request.workspace?.version && queued.request.workspace.version !== inherited.version) {
								throw new Error('排队消息属于另一个工作区。请在当前工作区重新发送。');
							}
						}
						if (models?.prepareModel) {
							model.reasoning = (await prepareSelection(model, controller.signal)).reasoning;
							checkDestination();
							if (!draft.queued) confirmPrepared?.();
						}
						await recordQueue('accepted');
						const side: SideRuntime = {
							...scoped, referenceCount,
							async recordFileChange(receipt) {
								await conversations.append(scoped.parent, [{ type: 'side-file', recordId: randomUUID(), receipt, workspace: sideSnapshot.workspace }]);
								activity.indexChanged(scoped.parent, true);
							},
							ownMessages: () => runs.slice(parentCount).flatMap(({ state }) => state.messages),
							async confirmDestination(outgoing, address, fingerprint) {
								if (!models?.modelConnection || (approvedConnections.has(address) && approvedConnections.get(address) === fingerprint)) {
									await consume();
									return;
								}
								if (!await observer.confirmResume?.({ address, request: outgoing, source: request }, controller.signal)) {
									throw new Error('未批准向此地址发送侧聊上下文。');
								}
							controller.signal.throwIfAborted();
							approvedConnections.set(address, fingerprint);
							await consume();
						},
					};
					// 侧聊记忆与主对话一致：沿用主对话最近一次授权，按侧聊自己的任务与模型重新绑定，只能收窄。
					// 沿用的本对话范围以数据库授权记录登记的会话为准，快照里的会话编号不一致时不加载。
					if (memoryV2Active()) {
						let parentGrant: TaskRequest['memoryV2Grant'] | undefined;
						for (let i = parentCount - 1; i >= 0 && !parentGrant; i--) parentGrant = runs[i]!.request.memoryV2Grant;
						if (parentGrant?.conversationId !== request.sideChatParentId) parentGrant = undefined;
						if (parentGrant) await captureV2ForRequest(request, 'submit', queuedModelDestination(model, models?.modelConnection),
							{ taskId: task.id, parentGrant, workspace: inherited });
					}
					return runTask(task, app, settings, runtime, conversations, model, controller.signal,
							observer,
							{ sideSnapshot, side, skills, models, localState, annotations, executionMode: mode, management, uiLanguage: getUiLanguage?.(), ...memoryV2RunOptions(),
								async saveApprovalMode(id, taskId, next) {
									await saveApprovalMode(id, taskId, next);
									mode = next;
								} });
					})).then(async (state) => {
						if (draft.queued) {
							if (state.status === 'failed' || state.status === 'cancelled') rejectPreparation?.(new Error(state.error ?? '侧聊未接受排队消息。'));
							else await consume();
						}
						const messages = state.messages.flatMap(({ role, usage, reportedUsage, metrics, estimatedUsage, usageStatus, local }) =>
							role === 'assistant' && !local && (usage || reportedUsage || metrics || estimatedUsage)
								? [{ role, content: '', usage, reportedUsage, metrics, estimatedUsage, usageStatus } as const] : []);
						if (messages.length || state.auxiliaryUsage?.length) {
							await conversations.append(scoped.parent, [{ type: 'side-usage', recordId: task.id, messages, auxiliaryUsage: state.auxiliaryUsage }]);
							activity.indexChanged(scoped.parent, true);
						}
						// 关闭后，已取消的请求可以收尾，不能恢复已清空的对话。
						if (!closed && state.messages.some(({ role }) => role === 'user')) {
							const planDraft = await scoped.store.readPlanDraft(id, task.id);
							if (!closed) runs.push({ request, model, state, planDraft, finalized: true });
						}
						return state;
					}, (error: unknown) => {
						rejectPreparation?.(error);
						throw error;
					}).finally(() => { runningSideChats.delete(controller); running = undefined; settling = undefined; });
					settling = result;
					return { taskId: task.id, request, model, prepared, result };
				},
				stop: () => running?.abort(),
				close,
			};
		},
		onInteractiveTurnEnd(listener) {
			turnEndListeners.add(listener);
			return () => { turnEndListeners.delete(listener); };
		},
		runHook(instruction, { model, mode, skillIds, maxIterations, filePath, signal }) {
			return withPreparedModels(models, async () => {
				if (disposed) throw new Error('插件已关闭。');
				signal.throwIfAborted();
				const initial = initialSelection(model);
				const selection = models?.prepareModel ? await prepareSelection(initial, signal) : initial;
				const checkModel = guardModelConnection(settings, selection, models?.modelConnection, models?.modelType);
				const conversationId = randomUUID();
				const cwd = (app.vault.adapter as FileSystemAdapter).getBasePath();
				const task = mainTask({ conversationId, instruction, refs: [], skillNotePaths: filePath ? [filePath] : [] });
				task.request.workspace = vaultWorkspace(cwd);
				task.request.skillScope = skills?.scope([], '');
				const transcript = trackRun(undefined, task, {});
				const reviewModels = models && meteredService(models, 'review', transcript.recordUsage, transcript.previewUsage);
				const ctx = await createRunContext(task, {
					cwd, vaultRoot: cwd, model: selection, signal, checkModel, observer: transcript.observed,
					writingRules: await buildWritingRulesPrompt(app.vault),
					reviewTool: reviewModels && (async (approval, signal, id) => {
						checkModel();
						const allowed = await reviewToolApproval(reviewModels, selection, task.request, approval, signal, undefined, undefined, id);
						checkModel();
						return allowed;
					}),
				}, app.vault.configDir, () => (settings.modelOverrides[selection.providerId]?.[selection.model]?.capabilities?.tools
					?? models?.modelCapabilities?.(selection.providerId, selection.model).tools) !== false, false, mode,
					localState && ((path, command, scope) => localState.isCommandApproved(path, command, undefined, scope)));
				ctx.reasoningLevels = thinkingOptions?.(selection).levels;
				ctx.hookToolBudget = maxIterations;
				ctx.uiLanguage = getUiLanguage?.();
				ctx.record = transcript.record;
				ctx.recordUnfinishedRequest = receipt => transcript.recordUsage({ kind: 'main-attempt', ...receipt });
				if (localState) ctx.directoryRules = createDirectoryRules(app.vault, () => localState.directoryRulesTrusted());
				if (skills) ctx.skillRun = createSkillRun(skills, task.request, models?.contextLimits?.(selection)?.contextWindow,
					signal, task.id, undefined, conversationId, skillIds);
				const agent = runtime.createAgent(ctx);
				return transcript.withDetails(await agent.loop.run(ctx, agent.state));
			});
		},
		submit(request, observer = {}, replaceFromTaskId, { model, rememberConversation, executionMode, goal, requireExistingConversation, interactiveTitle } = {}) {
			const selection = initialSelection(model);
			const memoryDeniedAtCapture = memoryGrantWasDenied(request) || request.memoryGrant?.allowed===false || request.memoryV2Disabled;
			const hasLegacySnapshot = request.memoryGrant !== undefined;
			const task = mainTask(request, replaceFromTaskId !== undefined);
			retainDenial(task.request,request);
			// Queued/UI turns carry the exact snapshot captured at submission. Never widen a background task.
			if (rememberConversation !== false && !task.request.reading && conversations.retrieval && !request.goalRound && !request.conversationSource
				&& !request.subagentNotice && !request.selection && request.intent !== 'review' && !goal) {
				task.request.reading = conversations.retrieval.capture(modelRoute(selection), workspaceKey(request.workspace));
			}
			delete task.request.memoryGrant;
			if (replaceFromTaskId && subagents.busy(request.conversationId)) throw new Error('请先停止这段对话的子任务。');
			if (replaceFromTaskId !== undefined) models?.cancelCacheWarming?.('session-switched', request.conversationId);
			const submitted = launch(request.conversationId, task.id, async (signal, steering, managed) => {
				if (requireExistingConversation && !(await conversations.list(request.conversationId)).some(row =>
					row.id === request.conversationId && !row.archived && !row.kind)) throw new MissingConversationError('目标对话已删除、归档或不可用。');
				const location = await projectLocation(request.conversationId);
				await checkWorkspace(location, localState?.memoryScope);
				if (memoryV2Active()) {
					if (task.request.memoryV2Grant) {
						// 真实输入入口已建立唯一权威授权：先补齐任务/工作区绑定，再按实际入口、目标、接收方与当前权限复核。
						await bindExistingV2Grant(task.request, task.id, location);
					} else if (!hasLegacySnapshot && !memoryDeniedAtCapture) {
						// 旧版快照与拒绝均不能变成新的记忆授权。只有新输入可以在此首次捕获。
						await captureV2ForRequest(task.request, 'submit', modelRoute(selection), { taskId: task.id, workspace: location, replace: true });
					} else markUnavailable(task.request);
					await revalidateV2Request(task.request, task.id, selection, location, entryForRequest(task.request as never));
				}
				steering.memoryV2Grant = task.request.memoryV2Grant;
				const resolved = models?.prepareModel ? await prepareSelection(selection, signal) : selection;
				return runTask(task, app, settings, runtime, conversations, resolved, signal, activityObserver(observer, task.request.conversationId), {
					replaceFromTaskId, steering, managed, management, rememberConversation, executionMode: executionMode ?? savedMode(task.request.conversationId),
					models, subagents, skills, goal, localState, annotations, saveApprovalMode, interactive: interactiveTitle !== undefined, uiLanguage: getUiLanguage?.(), ...memoryV2RunOptions(), knowledge, canWarmConversation,
					onReplaceFrom: async id => notifyMemoryV2Conversation(id, false),
				});
			}, replaceFromTaskId !== undefined);
			return observeInteractiveTurn(submitted, request, interactiveTitle);
		},
		submitQueued(message, observer, onStarted, { model, rememberConversation, executionMode, confirmQueuedDestination, interactiveTitle } = {}) {
			const initial = initialSelection(model);
			const task = mainTask(message.request, true);
			retainDenial(task.request,message.request);
			let accepted = false;
			const submitted = launch(message.request.conversationId, task.id, async (signal, steering, managed) => {
				const current = await projectLocation(message.request.conversationId);
				await checkWorkspace(current, localState?.memoryScope);
				if (message.request.workspace?.version && message.request.workspace.version !== current.version) {
					throw new Error('排队消息属于另一个工作区。请在当前工作区重新发送。');
				}
				const selection = models?.prepareModel ? await prepareSelection(initial, signal) : initial;
				let address: string | undefined;
				if (models?.modelConnection) {
					const destination = queuedModelDestination(selection, models.modelConnection);
					if (!destination) throw new Error('无法确认排队消息的模型地址，请检查模型设置。');
					if (!sameQueuedDestination(message.destination, destination)) {
						if (!await confirmQueuedDestination?.(message.destination, destination, signal)) {
							signal.throwIfAborted();
							throw new Error('排队消息的接收方已变更或未保存。请选择继续队列并确认发送。');
						}
						signal.throwIfAborted();
						modelChoice(selection);
						if (!sameQueuedDestination(destination, queuedModelDestination(selection, models.modelConnection))) {
							throw new Error('确认后模型地址再次变更，请重新确认。');
						}
					}
					address = destination.baseUrl;
				}
				if (memoryV2Active()) {
					if (message.request.memoryV2Grant) {
						let bound = await memoryV2!.getGrant(message.request.memoryV2Grant.id).catch(() => undefined);
						if (!bound) {
							markUnavailable(task.request);
							steering.memoryV2Grant = undefined;
						} else {
							if (bound.taskId && bound.taskId !== task.id) {
								throw new Error('排队消息的授权已绑定到另一个任务，请重新发送。');
							}
							let workspaceKey: string | undefined;
							if (message.request.conversationKind !== 'dialog' && current) {
								workspaceKey = await memoryV2!.resolveWorkspace(current).then(item => item.key).catch(() => undefined);
							}
							bound = await memoryV2!.bindGrantTask({ actor: memoryOwnerContext() }, bound.id, task.id, workspaceKey ? { workspaceKey } : {});
							// 不修改队列中的原始消息对象，避免触碰队列一致性校验；任务快照保存绑定结果。
							task.request.memoryV2Grant = bound;
							await revalidateV2Request(task.request, task.id, selection, current);
							steering.memoryV2Grant = task.request.memoryV2Grant;
						}
					} else {
						// 旧排队消息没有快照时不补授权；V2 选择下按无权限处理。
						markUnavailable(task.request);
						steering.memoryV2Grant = undefined;
					}
				} else {
					steering.memoryV2Grant = undefined;
				}
				const pdfPaths = pdfSources(task.request);
				const pdfAvailable = Boolean(models && settings.pdfModel && isPdfAnalysisModelAvailable(settings, settings.pdfModel, models));
				const imageFallback = Boolean(imageAttachmentSources(task.request).length
					&& models?.modelCapabilities?.(selection.providerId, selection.model).imageInput === false);
				const filePaths = fileAttachmentSources(task.request, !pdfAvailable, imageFallback);
				if (pdfAvailable && pdfPaths.length) {
					const pdf = settings.pdfModel;
					if (pdf && models?.prepareModel) await models.prepareModel(pdf, signal);
					signal.throwIfAborted();
					checkQueuedPdfDestination(message, settings.pdfModel, models?.modelConnection);
				}
				if (filePaths.length) {
					signal.throwIfAborted();
					checkQueuedFileDestination(message, settings);
				}
				return runTask(task, app, settings, runtime, conversations, selection, signal, activityObserver(observer, task.request.conversationId), {
					managed, management, queued: { message, address, onStarted() { accepted = true; onStarted(); } }, steering, rememberConversation,
					executionMode: executionMode ?? savedMode(task.request.conversationId), models, subagents, skills, localState, annotations, saveApprovalMode,
					interactive: interactiveTitle !== undefined, uiLanguage: getUiLanguage?.(), ...memoryV2RunOptions(), knowledge, canWarmConversation,
				});
			});
			return observeInteractiveTurn(submitted, message.request, interactiveTitle, () => accepted);
		},
		canSteer(conversationId, taskId) {
			const running = active.get(taskId);
			return running?.conversationId === conversationId.toLowerCase()
				&& running.steering.accepting && !running.controller.signal.aborted;
		},
		async steer(taskId, message) {
			const { conversationId } = message.request;
			const running = active.get(taskId);
			if (running && running.conversationId !== conversationId.toLowerCase() || running?.steering.pending.has(message.id)) {
				throw new Error('当前任务无法接受这条插话。');
			}
			const workspace = running?.steering.workspace ?? (message.request.workspace?.version ? await projectLocation(conversationId) : undefined);
			if (workspace?.mode === 'directory') await checkWorkspace(workspace, localState?.memoryScope);
			if (message.request.workspace?.version && message.request.workspace.version !== workspace?.version) {
				throw new Error('排队消息属于另一个工作区。请在当前工作区重新发送。');
			}
			try {
				if (message.request.selection) throw new Error('选区问答已停用，请新建普通提问。');
				if (message.request.target || message.request.intent || message.request.knowledgeLookup) throw new Error('这条消息需要单独发送。');
				if (pdfSources(message.request).length || fileAttachmentSources(message.request, false).length) {
					throw new Error('含文档附件的消息需作为独立任务重新发送。');
				}
				if (videoSources(message.request, transcodableVideo).some((source) => videoModelFor(settings, videoSourceKind(source)))) {
					throw new Error('含视频的消息需作为独立任务重新发送。');
				}
				if (!running || !running.steering.accepting || running.controller.signal.aborted) throw new Error('当前任务无法接受这条插话。');
				if (models?.modelConnection && (!message.destination || !sameQueuedDestination(message.destination, running.steering.destination))) {
					throw new Error('当前任务的接收方与排队记录不一致。请重新发送。');
				}
				if (workspace?.mode === 'directory' && message.request.refs.some(ref => !ref.pastedImage && !isAbsolute(ref.path))) {
					throw new Error('通用工作区的资料需要完整路径，请重新添加。');
				}
				running.steering.workspace = workspace;
				const destination = running.steering.destination ?? message.destination;
				// 不修改队列中原始消息对象，避免消费校验发现请求快照变化；插话请求使用独立副本。
				const steeringRequest: TaskRequest = { ...message.request };
				retainDenial(steeringRequest,message.request);
				delete steeringRequest.memoryGrant;
				if (memoryV2Active()) {
					const existingQueued = message.request.memoryV2Grant;
					const narrowGrantIds = existingQueued ? [existingQueued.id] : [];
					await captureV2ForRequest(steeringRequest, 'steer', destination, {
						taskId, parentGrant: running.steering.memoryV2Grant,
						workspace: running.steering.workspace ?? workspace, narrowGrantIds, replace: true,
						...(existingQueued ? {} : { queueGrantMissing: true }),
					});
					// 实时收窄立即生效并作为后续插话的父约束。
					running.steering.memoryV2Grant = steeringRequest.memoryV2Grant;
				}
				await acceptSteering(running.steering, message, undefined, undefined, undefined, undefined, steeringRequest);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				try { await conversations.rejectQueued(conversationId, message.id, reason); }
				catch { throw new Error(reason + ' 无法保存队列变更。'); }
				throw error;
			}
		},
		resume(conversationId, taskId, observer = {}, { model, rememberConversation, executionMode } = {}) {
			return launch(conversationId, taskId, async (signal, steering, managed) => {
				await checkWorkspace(await projectLocation(conversationId), localState?.memoryScope);
				const conversation = await conversations.load(conversationId);
				const run = conversation.runs.at(-1);
				if (!canResumeRun(run) || run.state.taskId !== taskId) throw new Error('无法从此处继续任务，请先核对已保存的进度。');
				if (run.request.workspace) await checkWorkspace(run.request.workspace, localState?.memoryScope);
				const selection = modelChoice(model);
				if (selection.providerId !== run.model.providerId || selection.model !== run.model.model) {
					throw new Error(`请先选择原任务使用的模型 ${run.model.model}。`);
				}
				if (models?.prepareModel) {
					await models.prepareModel(run.model, signal);
					signal.throwIfAborted();
					modelChoice(run.model);
				}
				const refs = run.request.refs.filter(wasSharedRef);
				const task = { ...createTask({ ...run.request, refs }), id: taskId };
				const location = await projectLocation(conversationId);
				steering.memoryV2Grant = task.request.memoryV2Grant;
				await revalidateV2Request(task.request, task.id, restoredModel(run.model), location);
				steering.memoryV2Grant = task.request.memoryV2Grant;
				return runTask(task, app, settings, runtime, conversations, restoredModel(run.model), signal, activityObserver(observer, task.request.conversationId), {
					managed, restored: { run, conversation }, steering, rememberConversation,
					executionMode: executionMode ?? savedMode(task.request.conversationId), models, subagents, skills, localState, annotations, saveApprovalMode, uiLanguage: getUiLanguage?.(), ...memoryV2RunOptions(), knowledge, canWarmConversation,
				});
			});
		},
		cancel(taskId) {
			const running = active.get(taskId);
			running?.controller.abort();
			return Promise.resolve();
		},
		pause(taskId) {
			active.get(taskId)?.controller.abort(pauseRun);
		},
		dispose() {
			disposed = true;
			restoreEnqueue?.();
			models?.cancelCacheWarming?.('unload');
			turnEndListeners.clear();
			for (const { controller } of active.values()) controller.abort(pauseRun);
			closeSideChats.forEach((close) => { void close(); });
			subagents.dispose();
			void shellJobs?.dispose();
			mediaVideos?.dispose();
		},
	};
}
