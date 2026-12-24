import { selectUiText } from './uiLanguage';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import { isBuiltInThinkingLevel } from '../orchestration/settings/thinking';
import type { ConfiguredModelType, ContextCompaction, ModelConnectionIssue, ShellStatus, ToolReviewStatus } from '../types';
import type { ModelCapabilityIcon } from './modelCapabilityIcons';
import type { ContextRowKind } from './chatMetrics';

export interface UiText {
	openChatCommand: string;
	generalTab: string;
	personalizationTab: string;
	chatLocation: string;
	chatLocationDescription: string;
	shellPreference: string;
	toolConcurrency: string;
	toolConcurrencyDescription: string;
	shellPreferenceDescription: string;
	shellAuto: string;
	customInstructions: string;
	editInstructions: string;
	instructionsPlaceholder: string;
	viewInstructionsSource: string;
	unsavedInstructions: string;
	discardInstructions: string;
	continueEditing: string;
	writingRuleSaved: string;
	writingRuleReadFailed: string;
	writingRuleChanged: string;
	rightSidebar: string;
	leftSidebar: string;
	editorTab: string;
	modelsTab: string;
	advancedTab: string;
	diagnostics: string;
	noDiagnostics: string;
	phaseDone: string;
	phaseError: string;
	dataDirectory: string;
	appData: string;
	appLogs: string;
	openDirectory: string;
	logRetentionDays: string;
	logRetentionDescription: string;
	conversationArchiveDays: string;
	conversationArchiveDescription: string;
	disableArchive: string;
	spillCleanupDays: string;
	spillCleanupDaysDescription: string;
	days: string;
	keepForever: string;
	clearCache: string;
	clearCacheDescription: string;
	cacheCleared: string;
	cacheClearFailed: string;
	modelsTitle: string;
	modelsDescription: string;
	addProvider: string;
	customEndpoint: string;
	customEndpointDescription: string;
	localModel: string;
	localModelDescription: string;
	localService: string;
	customAddress: string;
	noProvidersYet: string;
	noProvidersMatch: string;
	removeProvider: string;
	removeProviderConfirm: string;
	remove: string;
	cancel: string;
	noModelsAdded: string;
	credentialReady: string;
	credentialMissing: string;
	includeProviderModels: string;
	editCredential: string;
	configureModel: string;
	removeModel: string;
	removeModelConfirm: string;
	pickProvider: string;
	allProviders: string;
	categoryDomestic: string;
	categoryGlobal: string;
	categoryAggregator: string;
	categoryOther: string;
	providerVariant: string;
	providerEndpoints: string;
	configureProviderDescription: string;
	providerName: string;
	providerNameEmptyHint: string;
	baseUrl: string;
	protocol: string;
	protocolAuto: string;
	modelProtocolUnknown: string;
	modelProtocolAuto: string;
	modelProtocolAutomatic: string;
	modelAddressUnknown: string;
	modelAddressFromAuth: string;
	modelConnectionIssues: Record<ModelConnectionIssue, string>;
	baseUrlNone: string;
	baseUrlRequired: string;
	models: string;
	fetchModels: string;
	fetchModelsDescription: string;
	modelsFromProvider: string;
	modelsFromPi: string;
	modelsFromModelsDev: string;
	modelsFromBundled: string;
	modelsFromDocs: string;
	modelsFromArkPlan: string;
	modelsStale: string;
	modelsPartial: string;
	modelsMissingCapabilities: string;
	modelsDevFetchFailed: string;
	modelsDevFetchTimeout: string;
	modelsDevStaleFallback: string;
	modelLimitUnknown: string;
	modelLimitUnknownPlaceholder: string;
	selectedModels: string;
	addModel: string;
	refreshing: string;
	testConnection: string;
	testingConnection: string;
	connectionSucceeded: string;
	connectionFailed: string;
	testConnectionDescription: string;
	save: string;
	saveFailed: string;
	modelList: string;
	modelListDescription: string;
	modelId: string;
	contextWindow: string;
	contextWindowEstimated: string;
	contextWindowPlaceholder: string;
	maxOutputTokens: string;
	maxOutputTokensPlaceholder: string;
	inputModality: string;
	outputModality: string;
	capabilities: string;
	modelCapabilityLabels: Record<ModelCapabilityIcon, string>;
	capabilityReasoning: string;
	capabilityTools: string;
	capabilityStructuredOutput: string;
	capabilityConnectionUnsupported: string;
	capabilityStatus: { supported: string; unsupported: string; unknown: string; conflict: string; manual: string; jsonOnly: string; videoUrl: string };
	capabilityStructured: string;
	thinkingLevel: string;
	thinkingLevelNames: Record<ModelThinkingLevel, string>;
	addThinkingLevel: string;
	removeThinkingLevel: string;
	customThinkingLevel: string;
	invalidThinkingLevel: string;
	thinkingReorder: string;
	thinkingMoveEarlier: string;
	thinkingMoveLater: string;
	chatChooseProvider: string;
	chatVisionModel: string;
	chatChooseModel: string;
	chatNoModelSelected: string;
	chatResumeThinkingUnavailable: string;
	modalityText: string;
	modalityImage: string;
	enterModelId: string;
	add: string;
	searchAvailableModels: string;
	noModelsMatch: string;
	noModelsDiscovered: string;
	loadingModels: string;
	modelCatalogUnavailable: string;
	modelCatalogReadFailed: string;
	modelCatalogFetchFailed: string;
	back: string;
	modelConfiguration: string;
	modelType: string;
	modelTypeLabels: Record<ConfiguredModelType, string>;
	modelTypeConfirmed: string;
	modelTypeManual: string;
	modelRestoreAutomatic: string;
	modelRestoreFieldAutomatic: string;
	modelTypeUnavailable: string;
	defaults: string;
	modelConfigSaveNote: string;
	invalidModelConfiguration: string;
	duplicateModelId: string;
	searchProviders: string;
	noMatchingProviders: string;
	configureProvider: string;
	modelCount: string;
	modelsCount: string;
	credential: string;
	credentialLink: string;
	credentialLinked: string;
	credentialUnlink: string;
	subscriptionLogin: string;
	oauthLogin: string;
	oauthLoggingIn: string;
	oauthLoginSucceeded: string;
	oauthLoginFailed: string;
	oauthLoginCancelled: string;
	oauthOpenPage: string;
	oauthDeviceCode: string;
	proxyUrl: string;
	proxyDescription: string;
	model: string;
	modelDescription: string;
	taskPlaceholder: string;
	submit: string;
	noExecution: string;
	chatContextLabel: string;
	chatAddContext: string;
	chatExecutionMode: string;
	chatFileBackups: string;
	chatBackupFolderUnavailable: string;
	chatModeAsk: string;
	chatModeAskDescription: string;
	chatModeAutoReview: string;
	chatModeAutoReviewDescription: string;
	chatModeFullAccess: string;
	chatModeFullAccessDescription: string;
	chatModeFullAccessWarning: string;
	chatModeFullAccessConfirm: string;
	chatModeFullAccessDisclosure: string;
	chatModeLocked: string;
	chatPickVaultItem: string;
	chatSearchReferences: string;
	chatNoReferences: string;
	chatNoReferenceText: string;
	chatSelectionPreview: string;
	chatRemoveQuotes: string;
	chatAddSelection: string;
	chatQuotedText: string;
	chatAddExternalPath: string;
	chatPickExternalFile: string;
	chatPickExternalFolder: string;
	chatExternalPickerFailed: string;
	chatAbsolutePath: string;
	chatInvalidPath: string;
	chatFile: string;
	chatFolder: string;
	chatConversation: string;
	chatHistory: string;
	chatRecentConversations: string;
	chatConversationTitle: string;
	chatRenameConversation: string;
	chatArchiveConversation: string;
	chatUnarchiveConversation: string;
	chatArchived: string;
	chatNoArchivedConversations: string;
	chatArchiveBusy: string;
	chatArchiveUnsaved: string;
	chatArchiveError: string;
	chatDeleteConversation: string;
	chatCopyConversationId: string;
	chatCopyConversationPath: string;
	chatOpenConversationFolder: string;
	chatConversationFolderUnavailable: string;
	chatDeleteConfirm: string;
	chatRemovalNeverAsk: string;
	confirmChatRemoval: string;
	confirmChatRemovalDescription: string;
	chatRenameError: string;
	chatDeleteError: string;
	chatNewTab: string;
	chatTabs: string;
	chatCloseTab: string;
	chatMoreTabs: string;
	chatTabRunning: string;
	chatTabAttention: string;
	chatTabError: string;
	chatUntitled: string;
	chatLoadingHistory: string;
	chatNoSavedConversations: string;
	chatHistoryError: string;
	chatInterrupted: string;
	chatLastStep: string;
	chatStepStarting: string;
	chatStepModel: string;
	chatStepTool: string;
	chatStepApproval: string;
	chatStepResult: string;
	chatModelMissing: string;
	chatSubmitDisclosure: string;
	chatGoalReviewDisclosure: string;
	chatModelChanged: string;
	chatStop: string;
	chatResume: string;
	chatResumeReview: string;
	chatResumeAddress: string;
	chatResumeDisclosure: string;
	chatResumeScope: string;
	chatResumeContents: string;
	chatResumeRules: string;
	chatRunning: string;
	chatReconnecting: string;
	chatMcpWaiting: string;
	chatMcpTimedOut: string;
	chatMcpUnavailable: string;
	chatMcpRecovered: string;
	chatMcpReasonDisabled: string;
	chatMcpReasonRevoked: string;
	chatMcpReasonAuth: string;
	chatMcpReasonFailed: string;
	chatMcpReasonChanged: string;
	chatMcpReasonTimedOut: string;
	chatMcpReasonRecovered: string;
	chatMcpReasonSeparator: string;
	chatWaitingForConnection: string;
	chatRetryConnection: string;
	chatStopped: string;
	chatFailed: string;
	chatRunLimit: string;
	chatDeliveryUnverified: string;
	chatTurn: string;
	chatYou: string;
	chatAssistant: string;
	chatSubagentReport: string;
	chatTranscript: string;
	chatEmptyHeading: string;
	chatExpandMessage: string;
	chatCollapseMessage: string;
	chatLatest: string;
	chatTurnNavigator: string;
	chatHeadingNavigator: string;
	chatJumpToTurn: string;
	chatThinking: string;
	chatThinkingPending: string;
	chatThinkingDuration: string;
	chatResolved: string;
	chatTimelineApproval: string;
	chatMailboxWaiting: string;
	chatSubagentQueued: string;
	chatSubagentAwaitingReport: string;
	chatTimelineAutoReview: string;
	chatTimelineWaitingConnection: string;
	chatTimelineContextRetry: string;
	chatTimelineUsage: string;
	chatToolGroupRead: string;
	chatToolGroupSearch: string;
	chatToolGroupEdit: string;
	chatToolGroupWrite: string;
	chatToolGroupRun: string;
	chatToolGroupGeneric: string;
	chatOpenToolTarget: string;
	chatResponding: string;
	chatWorkingThinking: string;
	chatWorkingSeconds: string;
	chatWorkingMinutes: string;
	chatWorkingHours: string;
	chatCopyReply: string;
	chatCitationUnavailable: string;
	chatCopiedReply: string;
	chatCopyFailed: string;
	chatToolArguments: string;
	chatToolOutput: string;
	chatSkillLoaded: string;
	chatSkillResourceRead: string;
	chatSkillReading: string;
	chatSkillFailed: string;
	chatSkillContent: string;
	chatSkillResource: string;
	chatSkillTask: string;
	chatSkillNoTask: string;
	chatSkillUnavailable: string;
	chatSkillUnknown: string;
	chatShellRecentOutput: string;
	chatShellRecentErrors: string;
	chatBackgroundJobs: string;
	chatBackgroundRunning: string;
	chatBackgroundStopping: string;
	chatBackgroundCountOne: string;
	chatBackgroundCountOther: string;
	chatBackgroundSectionLive: string;
	chatBackgroundSettledCount: string;
	chatBackgroundClear: string;
	chatBackgroundExpand: string;
	chatBackgroundCollapse: string;
	chatBackgroundStop: string;
	chatBackgroundConfirm: string;
	chatBackgroundConfirmAction: string;
	chatBackgroundStopFailed: string;
	chatBackgroundStopFailedLabel: string;
	chatBackgroundExitCode: string;
	chatBackgroundDurationSeconds: string;
	chatBackgroundDurationMinutes: string;
	chatBackgroundDurationHours: string;
	chatBackgroundDurationLive: string;
	chatBackgroundDurationDone: string;
	chatBackgroundNoOutput: string;
	chatBackgroundOutput: string;
	chatBackgroundLoadFailed: string;
	chatBackgroundSaveFailed: string;
	chatBackgroundRetrySave: string;
	chatBackgroundReadSaveFailed: string;
	chatBackgroundApproval: string;
	chatToolSkipped: string;
	chatShellNotApproved: string;
	chatShellNotRun: string;
	chatShellReview: Record<ToolReviewStatus, string>;
	chatShellStatus: Record<ShellStatus, string>;
	chatToolNoChanges: string;
	chatToolMoreText: string;
	chatToolLessText: string;
	chatApprovalHeading: string;
	chatApprovalCreate: string;
	chatApprovalEdit: string;
	chatApprovalAccess: string;
	chatApprovalPathDisclosure: string;
	chatApprovalLabel: string;
	chatApprovalAllow: string;
	chatApprovalAllowDetail: string;
	chatApprovalAlways: string;
	chatApprovalAlwaysDetail: string;
	chatApprovalAllowSwitch: string;
	chatApprovalSwitchDetail: string;
	chatApprovalDenyDetail: string;
	chatApprovalTellModel: string;
	chatApprovalTellPlaceholder: string;
	chatApprovalKeyboardHint: string;
	chatApprovalConfirm: string;
	chatWorkingFolder: string;
	chatShellDisclosure: string;
	chatBefore: string;
	chatAfter: string;
	chatDiffChanges: string;
	chatDiffOldLine: string;
	chatDiffNewLine: string;
	chatDiffRemoved: string;
	chatDiffAdded: string;
	chatDiffNoNewline: string;
	chatDiffEmpty: string;
	chatDiffFullText: string;
	chatDiffFullPreview: string;
	chatCommand: string;
	chatVaultReference: string;
	chatAddActiveNote: string;
	chatCopyMessage: string;
	chatMessageCopied: string;
	chatEditFromHere: string;
	chatCancelEdit: string;
	chatForkReply: string;
	chatForkFailed: string;
	sideChatOpen: string;
	sideChatTitle: string;
	chatConversationMessageFrom: string;
	chatLinkedDeleted: string;
	chatLinkedArchived: string;
	chatLinkedWaiting: string;
	chatLinkedSent: string;
	chatLinkedSending: string;
	chatLinkedSendFailed: string;
	sideChatAskSelection: string;
	sideChatClose: string;
	sideChatPlaceholder: string;
	sideChatOpenFailed: string;
	queueCount: string;
	queueSending: string;
	queueEnterHint: string;
	queueImage: string;
	queueFile: string;
	queueEdit: string;
	queueSave: string;
	queueCancel: string;
	queueDelete: string;
	queueReorder: string;
	queueMoveUp: string;
	queueMoveDown: string;
	queueReorderFailed: string;
	queueSteer: string;
	queueSteerUnavailable: string;
	queueSelectionUnavailable: string;
	queueSideChat: string;
	queueActionPending: string;
	queueMessageChanged: string;
	queueEditAttachment: string;
	queueEditFailed: string;
	queueDeleteFailed: string;
	queueSteerFailed: string;
	queueResume: string;
	queueSendFailed: string;
	queueStartFailed: string;
	sideChatBusy: string;
	sideChatExternalFolder: string;
	chatProcessSummary: string;
	chatProcessFailed: string;
	chatProcessFiles: string;
	chatActivitySummary: string;
	chatSpeedValue: string;
	chatActivityStats: string;
	chatModelDuration: string;
	chatToolDuration: string;
	chatFirstDelta: string;
	chatSpeed: string;
	chatMetricSeconds: string;
	chatMetricMinutes: string;
	chatSessionUsage: string;
	chatRunUsage: string;
	chatProviderModel: string;
	chatCacheHit: string;
	chatUncachedInput: string;
	chatCacheRead: string;
	chatCacheWrite: string;
	chatOutputTokens: string;
	chatUsageRequests: string;
	chatMainRequests: string;
	chatReviewRequests: string;
	chatSummaryRequests: string;
	chatRetryRequests: string;
	chatContextUsed: string;
	chatContextStats: string;
	chatContextCategories: Record<ContextRowKind, string>;
	chatContextCompaction: string;
	chatContextCompacted: string;
	chatCompactionReason: string;
	chatCompactionReasons: Record<ContextCompaction['reason'], string>;
	chatCompactionDroppedHistory: string;
	chatCompactionDroppedCurrent: string;
	chatCompactionShortenedTools: string;
	chatCompactionSummary: string;
	chatCompactionSummaries: Record<ContextCompaction['summary'], string>;
	chatCompactionThrough: string;
	chatCompactionMessage: string;
	chatPromptTokens: string;
	chatWindowCapacity: string;
	chatRemainingCapacity: string;
	chatMetricsRunning: string;
	chatApprove: string;
	chatDeny: string;
}

// 宿主语言可以在运行中切换。每张表第一次使用时才建立，切回原语言仍使用同一个对象。
let english: UiText | undefined;
const EN = (): UiText => english ??= {
	openChatCommand: 'Open agent chat',
	generalTab: 'General',
	personalizationTab: 'Personalization',
	chatLocation: 'Chat location',
	chatLocationDescription: 'Where a new chat view opens. Changes apply after closing the current chat view.',
	toolConcurrency: 'Concurrent tool calls',
	toolConcurrencyDescription: 'How many independent read-only tools may run at once in one turn. 1 runs everything in order. Applies to the next batch.',
	shellPreference: 'Command shell',
	shellPreferenceDescription: 'Which shell the agent runs commands with on Windows. Other systems always use Bash. Applies to new chats.',
	shellAuto: 'Choose automatically',
	customInstructions: 'Custom instructions',
	editInstructions: 'Edit',
	instructionsPlaceholder: 'Add custom instructions…',
	viewInstructionsSource: 'View source',
	unsavedInstructions: 'Save your changes before leaving?',
	discardInstructions: 'Discard changes',
	continueEditing: 'Continue editing',
	writingRuleSaved: 'Instructions saved. They apply from the next question.',
	writingRuleReadFailed: 'Could not read AGENTS.md. Reopen the editor to retry.',
	writingRuleChanged: 'AGENTS.md changed outside this editor. Copy your edits, then reopen the editor to see the latest version.',
	rightSidebar: 'Right sidebar',
	leftSidebar: 'Left sidebar',
	editorTab: 'Editor tab',
	modelsTab: 'Models',
	advancedTab: 'Advanced',
	diagnostics: 'Diagnostic log',
	dataDirectory: 'Data directory',
	appData: 'Plugin data',
	appLogs: 'Diagnostic logs',
	openDirectory: 'Open folder',
	logRetentionDays: 'Log retention',
	logRetentionDescription: 'Log files with no new entries for this long are removed at the next plugin start.',
	conversationArchiveDays: 'Compress inactive chats',
	conversationArchiveDescription: 'Compress chats after this much time without new entries. Messages and usage traces stay available. Checked at startup and every six hours.',
	disableArchive: 'Do not compress',
	days: 'days',
	keepForever: 'Keep forever',
	clearCache: 'Clear cache',
	clearCacheDescription: 'Remove diagnostic logs and unused temporary files. The size includes files still in use.',
	cacheCleared: 'Cleared logs and unused temporary files.',
	cacheClearFailed: 'Could not clear all cache files. Close running tasks and try again.',
	spillCleanupDays: 'Spill cleanup period (days)',
	spillCleanupDaysDescription: 'At startup, remove unused temporary files older than this many days. Set 0 to keep them.',
	noDiagnostics: 'No connection records yet.',
	phaseDone: 'Done',
	phaseError: 'Error',
	modelsTitle: 'Models and providers',
	modelsDescription: 'Set up the provider and model used by the agent.',
	addProvider: 'Add a provider',
	customEndpoint: 'Custom endpoint',
	customEndpointDescription: 'Any OpenAI/Anthropic-compatible server',
	localModel: 'Local model',
	localService: 'Local service',
	customAddress: 'Custom address',
	localModelDescription: 'Ollama / LM Studio / llama.cpp on this machine',
	noProvidersYet: 'No providers yet — click + Add a provider to start.',
	noProvidersMatch: 'No providers match your search.',
	removeProvider: 'Remove provider',
	removeProviderConfirm: 'Remove {provider}? This also removes its model selection.',
	remove: 'Remove',
	cancel: 'Cancel',
	noModelsAdded: 'No models added',
	credentialReady: 'Credential configured',
	credentialMissing: 'Credential not configured',
	includeProviderModels: 'Enable chat and embedding models from this provider',
	editCredential: 'Edit credential',
	configureModel: 'Configure model',
	removeModel: 'Remove model',
	removeModelConfirm: 'Remove {model} from this provider?',
	pickProvider: 'Pick a provider to configure.',
	allProviders: 'All providers',
	categoryDomestic: 'China official',
	categoryGlobal: 'Global official',
	categoryAggregator: 'Aggregators',
	categoryOther: 'Other',
	providerVariant: 'Endpoint',
	providerEndpoints: '{count} endpoints',
	configureProviderDescription: 'Select a credential and choose which model to use.',
	providerName: 'Provider name',
	providerNameEmptyHint: 'This will use the default name "{label}".',
	baseUrl: 'Base URL',
	protocol: 'API protocol',
	protocolAuto: 'Follow each model\'s protocol',
	modelProtocolUnknown: 'Protocol unconfirmed',
	modelProtocolAuto: 'Select automatically',
	modelProtocolAutomatic: '{protocol} (automatic)',
	modelAddressUnknown: 'Enter the base URL for this protocol',
	modelAddressFromAuth: 'Determined by the Azure connection',
	modelConnectionIssues: {
		'unknown-provider': 'The model provider is unavailable.',
		'missing-protocol': 'The model’s API protocol is unconfirmed. Select a protocol to connect.',
		'unsupported-protocol': 'This API protocol is unsupported. Select a different protocol.',
		'missing-address': 'Enter the base URL for this protocol.',
		'invalid-address': 'Use HTTPS for a remote service, or HTTP for a loopback address.',
		'incompatible-address': 'The base URL does not match the API protocol or OpenCode plan. Correct or clear it.',
	},
	baseUrlNone: 'Models of this provider use different addresses, so there is no single default.',
	baseUrlRequired: 'Fill in the base URL first',
	models: 'Models',
	fetchModels: 'Fetch models',
	fetchModelsDescription: 'Find model candidates for this connection and combine available catalog data.',
	modelsFromProvider: 'Primary catalog from the provider',
	modelsFromPi: 'Primary catalog from Pi',
	modelsFromModelsDev: 'Primary catalog from Models.dev',
	modelsFromBundled: 'Model list from the bundled catalog',
	modelsFromDocs: 'Primary catalog from the provider’s public documentation',
	modelsFromArkPlan: 'Public Ark plan catalog. See the Ark console for account access.',
	modelsStale: 'Latest list could not be confirmed',
	modelsPartial: 'Partial catalog',
	modelsMissingCapabilities: 'Some models have no capability data',
	modelsDevFetchFailed: 'Third-party model catalog failed to load; some model specs may be missing',
	modelsDevFetchTimeout: 'Third-party model catalog timed out; some model specs may be missing',
	modelsDevStaleFallback: 'Third-party model catalog refresh failed; using cached specs',
	modelLimitUnknown: 'Unknown',
	modelLimitUnknownPlaceholder: 'Unknown (not reported)',
	selectedModels: 'Selected models',
	addModel: 'Add model',
	refreshing: 'Loading…',
	testConnection: 'Test chat connection',
	testingConnection: 'Testing chat connection…',
	connectionSucceeded: 'Connection succeeded',
	connectionFailed: 'Connection failed',
	testConnectionDescription: 'This sends one short message using the selected model.',
	save: 'Save',
	saveFailed: 'Failed to save changes',
	modelList: 'Model list',
	modelListDescription: 'Uncheck a model to remove it from your selection.',
	modelId: 'Model ID',
	contextWindow: 'Context window',
	contextWindowEstimated: 'Estimated',
	contextWindowPlaceholder: 'e.g. 128000',
	maxOutputTokens: 'Max output tokens',
	maxOutputTokensPlaceholder: 'e.g. 65536',
	inputModality: 'Input modality',
	outputModality: 'Output modality',
	capabilities: 'Capabilities',
	modelCapabilityLabels: { eye: 'Vision', ear: 'Audio input', video: 'Video input', 'file-text': 'PDF input', lightbulb: 'Reasoning', wrench: 'Tools', braces: 'Structured output' },
	capabilityStatus: { supported: 'Supported', unsupported: 'Unsupported', unknown: 'Unconfirmed', conflict: 'Conflicting sources',
		manual: 'Manual setting', jsonOnly: 'JSON is advertised. JSON Schema is unconfirmed.', videoUrl: 'This connection accepts HTTPS video links.' },
	capabilityReasoning: 'Reasoning',
	capabilityTools: 'Tool calling',
	capabilityStructuredOutput: 'Structured output',
	capabilityConnectionUnsupported: 'Unavailable on this connection.',
	capabilityStructured: 'Structured output',
	thinkingLevel: 'Thinking level',
	thinkingLevelNames: { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum' },
	addThinkingLevel: 'Add a thinking level',
	removeThinkingLevel: 'Remove {level}',
	customThinkingLevel: 'Custom English level',
	invalidThinkingLevel: 'Enter a new level in English using letters, numbers, hyphens or underscores.',
	thinkingReorder: 'Reorder {level}',
	thinkingMoveEarlier: 'Move left',
	thinkingMoveLater: 'Move right',
	chatChooseProvider: 'Choose a provider',
	chatVisionModel: 'Vision',
	chatChooseModel: 'Choose a model',
	chatNoModelSelected: 'No model selected',
	chatResumeThinkingUnavailable: 'The saved thinking level ({level}) is unavailable.',
	modalityText: 'Text',
	modalityImage: 'Image',
	enterModelId: 'Enter a model ID',
	add: 'Add',
	searchAvailableModels: 'Search available models…',
	noModelsMatch: 'No models match the current filters.',
	noModelsDiscovered: 'No models in the saved list. Enter a model ID above.',
	loadingModels: 'Loading models…',
	modelCatalogUnavailable: 'Select Fetch models to find candidates for this connection or add a model by ID.',
	modelCatalogReadFailed: 'Could not show model candidates. Select Fetch models to try again.',
	modelCatalogFetchFailed: 'Could not get a model list for this connection. Check the address, protocol, and credential, or add a model by ID.',
	back: 'Back',
	modelConfiguration: 'Model configuration',
	modelType: 'Model type',
	modelTypeLabels: { text: 'Text', image: 'Image', video: 'Video', 'speech-synthesis': 'Speech synthesis',
		'speech-recognition': 'Speech recognition', embedding: 'Embedding', rerank: 'Reranking', audio: 'Audio', other: 'Other' },
	modelTypeConfirmed: 'Determined from the current model data.',
	modelTypeManual: 'The model type is unconfirmed. Select the matching type.',
	modelRestoreAutomatic: 'Restore automatic',
	modelRestoreFieldAutomatic: 'Restore automatic for {field}',
	modelTypeUnavailable: 'Scribe Ai has no integration for this model type on this connection.',
	defaults: 'Defaults',
	modelConfigSaveNote: 'Saving updates the model connection and token limits.',
	invalidModelConfiguration: 'Enter a model ID and valid integer limits.',
	duplicateModelId: 'This model ID is already in the list.',
	searchProviders: 'Search providers or models',
	noMatchingProviders: 'No providers or models match your search.',
	configureProvider: 'Configure provider',
	modelCount: '{count} model',
	modelsCount: '{count} models',
	credential: 'API key',
	credentialLink: 'Link',
	credentialLinked: 'Linked',
	credentialUnlink: 'Unlink',
	subscriptionLogin: 'Sign in with subscription',
	oauthLogin: 'Sign in with OAuth',
	oauthLoggingIn: 'Signing in…',
	oauthLoginSucceeded: 'Signed in. Save the provider to use this account.',
	oauthLoginFailed: 'Sign-in failed',
	oauthLoginCancelled: 'Sign-in cancelled',
	oauthOpenPage: 'Complete sign-in in your browser.',
	oauthDeviceCode: 'Device code',
	proxyUrl: 'Proxy URL',
	proxyDescription: 'Optional proxy URL for model requests.',
	model: 'Model',
	modelDescription: 'Choose a model from this provider’s catalog.',
	taskPlaceholder: 'Describe the task to complete',
	submit: 'Submit',
	noExecution: 'No execution records yet',
	chatContextLabel: 'Attached context',
	chatAddContext: 'Add context',
	chatExecutionMode: 'Execution mode',
	chatFileBackups: 'File backups',
	chatBackupFolderUnavailable: 'Could not open the backup folder.',
	chatModeAsk: 'Ask for approval',
	chatModeAskDescription: 'Read ordinary files directly. Approve file writes, chat changes, and commands that need broader access.',
	chatModeAutoReview: 'Approve for me',
	chatModeAutoReviewDescription: 'Have your selected model review file writes, chat changes, unshared external reads, and commands that need broader access.',
	chatModeFullAccess: 'Full access',
	chatModeFullAccessDescription: 'Access files with your computer account’s permissions and run commands without a sandbox.',
	chatModeFullAccessWarning: 'Full access warning',
	chatModeFullAccessConfirm: 'Enable full access',
	chatModeFullAccessDisclosure: 'Scribe Ai can access files your computer account can reach, including Obsidian configuration and private plugin data. Commands run without a sandbox or individual approval and can change files or use the network. The assistant can delete chats on your request without another approval. Built-in file tools require a current backup before changing or deleting protected files. Commands have no such check. This chat saves the mode, and new chats and tabs inherit it.',
	chatModeLocked: 'You can change modes when the current task and queue finish.',
	chatPickVaultItem: 'Select a vault file or folder',
	chatSearchReferences: 'Search files, folders or chats',
	chatNoReferences: 'No matching references',
	chatNoReferenceText: 'This chat has no text to reference.',
	chatSelectionPreview: 'Selected text preview',
	chatRemoveQuotes: 'Remove quotes',
	chatAddSelection: 'Add to chat',
	chatQuotedText: 'Selected text ({n})',
	chatAddExternalPath: 'Path outside the vault',
	chatPickExternalFile: 'Choose external file',
	chatPickExternalFolder: 'Choose external folder',
	chatExternalPickerFailed: 'The system picker could not open. Enter the full path instead.',
	chatAbsolutePath: 'Full path to file or folder',
	chatInvalidPath: 'Enter the full path to an existing item of the selected type.',
	chatFile: 'File',
	chatFolder: 'Folder',
	chatConversation: 'Conversation',
	chatHistory: 'Chat history',
	chatRecentConversations: 'Recent chats',
	chatConversationTitle: 'Chat title',
	chatRenameConversation: 'Rename chat',
	chatArchiveConversation: 'Archive chat',
	chatUnarchiveConversation: 'Unarchive chat',
	chatArchived: 'Archived',
	chatNoArchivedConversations: 'No archived chats',
	chatArchiveBusy: 'Finish running tasks and queued messages in this chat before archiving.',
	chatArchiveUnsaved: 'This chat has no saved messages to archive.',
	chatArchiveError: 'Could not update the chat’s archive status.',
	chatDeleteConversation: 'Delete chat',
	chatCopyConversationId: 'Copy conversation ID',
	chatCopyConversationPath: 'Copy conversation path',
	chatOpenConversationFolder: 'Open conversation folder',
	chatConversationFolderUnavailable: 'Could not open the conversation folder.',
	chatDeleteConfirm: 'Permanently delete “{title}” and all of its messages? This cannot be undone. Its side chat will also close and any unsent side-chat draft will be lost.',
	chatRemovalNeverAsk: 'Don’t ask again',
	confirmChatRemoval: 'Ask before deleting or archiving chats',
	confirmChatRemovalDescription: 'Show a confirmation before deleting or archiving a chat. Turn off to delete or archive right away.',
	chatRenameError: 'Could not save the chat title.',
	chatDeleteError: 'Could not delete the chat.',
	chatNewTab: 'New tab',
	chatTabs: 'Conversation tabs',
	chatCloseTab: 'Close tab',
	chatMoreTabs: 'More tabs',
	chatTabRunning: 'Running',
	chatTabAttention: 'Needs attention',
	chatTabError: 'Task failed',
	chatUntitled: 'Untitled conversation',
	chatLoadingHistory: 'Loading conversation…',
	chatNoSavedConversations: 'No saved chats',
	chatHistoryError: 'Could not load the saved conversation.',
	chatInterrupted: 'Interrupted',
	chatLastStep: 'Last saved step',
	chatStepStarting: 'Preparing the task',
	chatStepModel: 'Waiting for the model',
	chatStepTool: 'Running a tool',
	chatStepApproval: 'Waiting for approval',
	chatStepResult: 'Tool result received',
	chatModelMissing: 'Select a model in settings to start a task.',
	chatGoalReviewDisclosure: 'When a criterion needs judgment, the same model reviews its evidence in a separate, metered request.',
	chatSubmitDisclosure: 'Submitting sends your instructions to {provider}. It may also send chat history and material read by tools.',
	chatModelChanged: 'The model changed. Check the destination and submit again.',
	chatStop: 'Stop task',
	chatResume: 'Resume task',
	chatResumeReview: 'Review before resuming',
	chatResumeAddress: 'Destination',
	chatResumeDisclosure: 'Resuming uses the saved task. The first request is shown below. Later requests to this address may include more saved chat history and new tool results.',
	chatResumeScope: 'Files and folders attached to the saved task',
	chatResumeContents: 'Contents of the first request',
	chatResumeRules: 'Task rules',
	chatRunning: 'Running',
	chatReconnecting: 'Reconnecting to the model',
	chatMcpWaiting: 'Waiting for external tool services to reconnect',
	chatMcpTimedOut: 'Some external tool services timed out and are temporarily unavailable',
	chatMcpUnavailable: 'Some external tool services are unavailable for this turn',
	chatMcpRecovered: 'External tool services reconnected',
	chatMcpReasonDisabled: 'disabled',
	chatMcpReasonRevoked: 'access revoked',
	chatMcpReasonAuth: 'sign-in required',
	chatMcpReasonFailed: 'connection failed',
	chatMcpReasonChanged: 'definition or connection changed',
	chatMcpReasonTimedOut: 'still reconnecting after timeout',
	chatMcpReasonRecovered: 'reconnected',
	chatMcpReasonSeparator: ', ',
	chatWaitingForConnection: 'Model service unavailable. Progress is saved.',
	chatRetryConnection: 'Retry connection',
	chatStopped: 'Stopped',
	chatFailed: 'Task failed',
	chatRunLimit: 'The task stopped early',
	chatDeliveryUnverified: 'Completion unverified',
	chatTurn: 'Round',
	chatYou: 'You',
	chatAssistant: 'Assistant',
	chatSubagentReport: 'Returned results',
	chatTranscript: 'Conversation messages',
	chatEmptyHeading: 'What can I help with?',
	chatExpandMessage: 'Show more',
	chatCollapseMessage: 'Show less',
	chatLatest: 'Jump to latest',
	chatTurnNavigator: 'Jump within conversation',
	chatHeadingNavigator: 'Jump to heading',
	chatJumpToTurn: 'Jump to turn {n}',
	chatThinking: 'Thinking',
	chatThinkingPending: 'Thinking…',
	chatThinkingDuration: 'Thought for {n} s',
	chatResolved: 'Resolved',
	chatTimelineApproval: 'Waiting for approval',
	chatMailboxWaiting: 'Waiting for subagent messages',
	chatSubagentQueued: 'Queued',
	chatSubagentAwaitingReport: 'Waiting for submission',
	chatTimelineAutoReview: 'AI review in progress',
	chatTimelineWaitingConnection: 'Waiting to reconnect',
	chatTimelineContextRetry: 'Retrying with a shorter history',
	chatTimelineUsage: '{n} tok',
	chatToolGroupRead: 'Read {count} files',
	chatToolGroupSearch: 'Ran {count} searches',
	chatToolGroupEdit: 'Made {count} edits',
	chatToolGroupWrite: 'Wrote {count} files',
	chatToolGroupRun: 'Ran {count} commands',
	chatToolGroupGeneric: 'Called {name} {count} times',
	chatOpenToolTarget: 'Open {target}',
	chatResponding: 'Writing a reply…',
	chatWorkingThinking: 'Thinking…',
	chatWorkingSeconds: '{s}s',
	chatWorkingMinutes: '{m}m {s}s',
	chatWorkingHours: '{h}h {m}m {s}s',
	chatCopyReply: 'Copy reply',
	chatCitationUnavailable: 'Could not open the cited note.',
	chatCopiedReply: 'Reply copied',
	chatCopyFailed: 'Could not copy the reply',
	chatToolArguments: 'Call arguments',
	chatToolOutput: 'Tool output',
	chatSkillLoaded: 'Loaded skill {name}',
	chatSkillResourceRead: 'Read skill resource ({name})',
	chatSkillReading: 'Reading skill…',
	chatSkillFailed: 'Could not read the skill',
	chatSkillContent: 'Skill content',
	chatSkillResource: 'Skill resource',
	chatSkillTask: 'Task description',
	chatSkillNoTask: 'No task description was provided.',
	chatSkillUnavailable: 'The saved skill content could not be restored.',
	chatSkillUnknown: 'Unknown skill',
	chatShellRecentOutput: 'Recent output',
	chatShellRecentErrors: 'Recent error output',
	chatBackgroundJobs: 'Background tasks',
	chatBackgroundRunning: 'Running',
	chatBackgroundStopping: 'Stopping',
	chatBackgroundCountOne: '{count} background task',
	chatBackgroundCountOther: '{count} background tasks',
	chatBackgroundSectionLive: 'Running',
	chatBackgroundSettledCount: 'Finished {count}',
	chatBackgroundClear: 'Clear',
	chatBackgroundExpand: 'Show live output of {label}',
	chatBackgroundCollapse: 'Hide live output of {label}',
	chatBackgroundStop: 'Stop task {label}',
	chatBackgroundConfirm: 'Click again to confirm',
	chatBackgroundConfirmAction: 'Confirm stop',
	chatBackgroundStopFailed: 'Could not stop the background task.',
	chatBackgroundStopFailedLabel: 'Stop failed',
	chatBackgroundExitCode: 'exit code {code}',
	chatBackgroundDurationSeconds: '{seconds}s',
	chatBackgroundDurationMinutes: '{minutes}m {seconds}s',
	chatBackgroundDurationHours: '{hours}h {minutes}m',
	chatBackgroundDurationLive: 'Running for {duration}',
	chatBackgroundDurationDone: 'Took {duration}',
	chatBackgroundNoOutput: '(no output)',
	chatBackgroundOutput: 'Output',
	chatBackgroundLoadFailed: 'Could not load saved background tasks.',
	chatBackgroundSaveFailed: 'The task result could not be saved.',
	chatBackgroundRetrySave: 'Retry saving',
	chatBackgroundReadSaveFailed: 'Could not save the read state.',
	chatBackgroundApproval: 'This command will run in the background. Use its task ID to check output or stop it.',
	chatToolSkipped: 'Skipped',
	chatShellNotApproved: 'Not run (not approved)',
	chatShellNotRun: 'Not run',
	chatShellReview: { approved: 'AI review approved', denied: 'AI review did not approve', incomplete: 'AI review incomplete' },
	chatShellStatus: { success: 'Succeeded', failed: 'Failed', 'timed-out': 'Timed out', stopped: 'Stopped by user', 'start-failed': 'Failed to start' },
	chatToolNoChanges: 'No differences in the proposed text',
	chatToolMoreText: 'Show full recorded text',
	chatToolLessText: 'Show preview only',
	chatApprovalHeading: 'Approval needed',
	chatApprovalCreate: 'Create file',
	chatApprovalEdit: 'Edit file',
	chatApprovalAccess: 'Access files outside the vault',
	chatApprovalPathDisclosure: 'Access is granted for this operation only.',
	chatApprovalLabel: 'Permission needed',
	chatApprovalAllow: 'Allow',
	chatApprovalAllowDetail: 'Only this time',
	chatApprovalAlways: 'Always allow this command',
	chatApprovalAlwaysDetail: 'Remember this exact command for this workspace, folder, interpreter, sandbox and run options',
	chatApprovalAllowSwitch: 'Allow and switch to',
	chatApprovalSwitchDetail: 'Applies to the rest of this task and future turns in this chat.',
	chatApprovalDenyDetail: 'Decline this time',
	chatApprovalTellModel: 'Tell the model what to do next…',
	chatApprovalTellPlaceholder: 'Describe what the model should do next',
	chatApprovalKeyboardHint: 'Use Tab / arrow keys to choose, Enter to confirm',
	chatApprovalConfirm: 'Confirm',
	chatWorkingFolder: 'Working folder',
	chatShellDisclosure: 'After approval, the command can read and write files outside the vault within your computer account’s permissions. It can also access the network. The working folder only determines where the command starts.',
	chatBefore: 'Before',
	chatAfter: 'After',
	chatDiffChanges: 'Changes',
	chatDiffOldLine: 'Old',
	chatDiffNewLine: 'New',
	chatDiffRemoved: 'Removed',
	chatDiffAdded: 'Added',
	chatDiffNoNewline: 'No final newline',
	chatDiffEmpty: 'Empty file',
	chatDiffFullText: 'View full text',
	chatDiffFullPreview: 'Review the full before and after text for this change.',
	chatCommand: 'Command',
	chatVaultReference: 'Note or folder',
	chatAddActiveNote: 'Add active note',
	chatCopyMessage: 'Copy',
	chatMessageCopied: 'Copied',
	chatEditFromHere: 'Edit from here',
	chatCancelEdit: 'Cancel',
	chatForkReply: 'Branch',
	chatForkFailed: 'Could not branch the conversation.',
	sideChatOpen: 'Open side chat',
	sideChatTitle: 'Side chat',
	chatConversationMessageFrom: 'Sent by Scribe Ai from another chat',
	chatLinkedDeleted: 'Chat deleted',
	chatLinkedArchived: 'Chat archived',
	chatLinkedWaiting: 'Waiting for a reply…',
	chatLinkedSent: 'Sent a message to a chat',
	chatLinkedSending: 'Sending a message to a chat',
	chatLinkedSendFailed: 'Could not send the message',
	sideChatAskSelection: 'Ask in side chat',
	sideChatClose: 'Close side chat',
	sideChatPlaceholder: 'Ask a side question',
	sideChatOpenFailed: 'Could not open side chat in the right sidebar.',
	queueCount: '{n} queued messages',
	queueSending: 'Sending…',
	queueEnterHint: 'Press Enter in the message field to add a message to the queue.',
	queueImage: 'Queued message image',
	queueFile: 'Queued file {name}',
	queueEdit: 'Edit queued message',
	queueSave: 'Save queued message',
	queueCancel: 'Cancel edit',
	queueDelete: 'Delete queued message',
	queueReorder: 'Reorder queued message',
	queueMoveUp: 'Move up',
	queueMoveDown: 'Move down',
	queueReorderFailed: 'Could not reorder the queue. Try again.',
	queueSteer: 'Send into current task',
	queueSteerUnavailable: 'You can only send into a running task',
	queueSelectionUnavailable: 'Selection questions were retired. Remove this item from the queue.',
	queueSideChat: 'Ask in side chat',
	queueActionPending: 'An action on this message is in progress…',
	queueMessageChanged: 'This queued message has changed.',
	queueEditAttachment: 'Messages with non-text content cannot be edited yet',
	queueEditFailed: 'Could not edit. The message may have started sending.',
	queueDeleteFailed: 'Could not delete. The message may have started sending.',
	queueSteerFailed: 'Could not send into the current task. Try again.',
	queueResume: 'Continue queue',
	queueSendFailed: 'Could not save the message to the queue.',
	queueStartFailed: 'Could not start the next queued message. Try continuing the queue again.',
	sideChatBusy: 'Side chat is already answering. Try again when it finishes.',
	sideChatExternalFolder: 'Side chat can only receive individual files from outside the vault.',
	chatProcessSummary: 'Steps {messages} · Tool calls {tools}',
	chatProcessFailed: '{failed} failed',
	chatProcessFiles: '{files} files changed',
	chatActivitySummary: 'Turns {rounds} · Steps {messages}',
	chatSpeedValue: '{n} tok/s',
	chatActivityStats: 'Conversation activity',
	chatModelDuration: 'Model time',
	chatToolDuration: 'Tool time',
	chatFirstDelta: 'Average time to first token',
	chatSpeed: 'Output speed',
	chatMetricSeconds: '{s}s',
	chatMetricMinutes: '{m}m {s}s',
	chatSessionUsage: 'Conversation usage',
	chatRunUsage: 'Task usage',
	chatProviderModel: 'Provider / model',
	chatCacheHit: 'Cache hit',
	chatUncachedInput: 'Uncached input',
	chatCacheRead: 'Cache read',
	chatCacheWrite: 'Cache write',
	chatOutputTokens: 'Output',
	chatUsageRequests: 'Model requests',
	chatMainRequests: 'Working model requests',
	chatReviewRequests: 'Review requests',
	chatSummaryRequests: 'Summary requests',
	chatRetryRequests: 'Retries (included above)',
	chatContextUsed: '{n}%',
	chatContextStats: 'Context {n}% used',
	chatContextCategories: {
		mcpTools: 'MCP tools', systemTools: 'System tools', systemPrompt: 'System prompt', memoryFiles: 'Memory files',
		skills: 'Skills', mcpInstructions: 'MCP server instructions', messages: 'Messages',
		reserve: 'Autocompaction buffer', available: 'Free space',
	},
	chatContextCompaction: 'Context compression',
	chatContextCompacted: 'Compressed',
	chatCompactionReason: 'Latest compression reason',
	chatCompactionReasons: { budget: 'Input nearing the limit', overflow: 'Model reported too much input' },
	chatCompactionDroppedHistory: 'Earlier messages omitted',
	chatCompactionDroppedCurrent: 'Task messages omitted',
	chatCompactionShortenedTools: 'Tool results shortened',
	chatCompactionSummary: 'Summary status',
	chatCompactionSummaries: { none: 'None generated', saved: 'Generated and saved', reused: 'Reused', failed: 'Generation failed' },
	chatCompactionThrough: 'Task summary through',
	chatCompactionMessage: 'Message {n}',
	chatPromptTokens: 'Prompt tok',
	chatWindowCapacity: 'Model context window',
	chatRemainingCapacity: 'Remaining capacity',
	chatMetricsRunning: 'Task is running.',
	chatApprove: 'Allow once',
	chatDeny: 'Decline',
};

let simplifiedChinese: UiText | undefined;
const ZH_CN = (): UiText => simplifiedChinese ??= {
	openChatCommand: '打开 Agent 对话',
	generalTab: '通用',
	personalizationTab: '个性化',
	chatLocation: '聊天界面位置',
	chatLocationDescription: '新建聊天界面时的打开位置。关闭当前聊天视图后，改动在下次打开时生效。',
	toolConcurrency: '工具并发上限',
	toolConcurrencyDescription: '同一轮里最多同时执行多少个独立的只读工具。设为 1 即全部按顺序执行。对下一批生效。',
	shellPreference: '命令行',
	shellPreferenceDescription: 'Windows 上助手用哪个命令行执行命令。其他系统固定使用 Bash。对新开的聊天生效。',
	shellAuto: '自动选择',
	customInstructions: '自定义指令',
	editInstructions: '编辑',
	instructionsPlaceholder: '添加自定义指令…',
	viewInstructionsSource: '查看源代码',
	unsavedInstructions: '离开前要保存修改吗？',
	discardInstructions: '放弃保存',
	continueEditing: '继续编辑',
	writingRuleSaved: '自定义指令已保存，下次提问生效。',
	writingRuleReadFailed: '无法读取 AGENTS.md。重新打开编辑器后再试。',
	writingRuleChanged: 'AGENTS.md 在编辑器外被修改。请复制你刚才的编辑，再重新打开编辑器查看新版。',
	rightSidebar: '右侧边栏',
	leftSidebar: '左侧边栏',
	editorTab: '编辑器标签页',
	modelsTab: '模型',
	advancedTab: '高级',
	diagnostics: '诊断日志',
	dataDirectory: '数据目录',
	appData: '应用数据',
	appLogs: '应用日志',
	openDirectory: '打开目录',
	logRetentionDays: '日志保留期',
	logRetentionDescription: '超过这个天数没有新记录的日志文件，会在插件下次启动时删除。',
	conversationArchiveDays: '闲置对话压缩',
	conversationArchiveDescription: '对话超过所选时间没有新记录时自动无损压缩，保留全部消息和用量轨迹。插件启动时和运行期间每 6 小时检查一次。',
	disableArchive: '不自动压缩',
	days: '天',
	keepForever: '永久保留',
	clearCache: '清除缓存',
	clearCacheDescription: '清除诊断日志和已确认无引用的临时文件。显示的总大小包含仍需保留的文件。',
	cacheCleared: '已清除日志和可安全删除的临时文件。',
	cacheClearFailed: '部分缓存文件无法删除，请停止正在运行的任务后再试。',
	spillCleanupDays: '临时结果清理周期（天）',
	spillCleanupDaysDescription: '启动时清理超过保留天数且已确认无引用的临时文件。设为 0 可关闭自动清理。',
	noDiagnostics: '暂无连接记录。',
	phaseDone: '完成',
	phaseError: '错误',
	modelsTitle: '模型与服务商',
	modelsDescription: '配置 Agent 使用的服务商和模型。',
	addProvider: '添加服务商',
	customEndpoint: '自定义端点',
	customEndpointDescription: '任意 OpenAI / Anthropic 兼容服务',
	localModel: '本地模型',
	localService: '本地服务',
	customAddress: '自定义地址',
	localModelDescription: '本机运行的 Ollama / LM Studio / llama.cpp',
	noProvidersYet: '尚未添加服务商，点击“添加服务商”开始。',
	noProvidersMatch: '没有匹配的服务商。',
	removeProvider: '移除服务商',
	removeProviderConfirm: '移除 {provider}？同时会清除其模型选择。',
	remove: '移除',
	cancel: '取消',
	noModelsAdded: '尚未添加模型',
	credentialReady: '凭据已配置',
	credentialMissing: '凭据未配置',
	includeProviderModels: '启用此服务商的聊天与嵌入模型',
	editCredential: '编辑凭据',
	configureModel: '配置模型',
	removeModel: '移除模型',
	removeModelConfirm: '从此服务商移除 {model}？',
	pickProvider: '选择要配置的服务商。',
	allProviders: '全部服务商',
	categoryDomestic: '国内官方',
	categoryGlobal: '国外官方',
	categoryAggregator: '聚合平台',
	categoryOther: '其它',
	providerVariant: '版本 / 端点',
	providerEndpoints: '{count} 个端点',
	configureProviderDescription: '选择凭据并设置要使用的模型。',
	providerName: '供应商名称',
	providerNameEmptyHint: '已清空，将使用默认名称“{label}”。',
	baseUrl: 'Base URL',
	protocol: 'API 协议',
	protocolAuto: '跟随各模型自带协议',
	modelProtocolUnknown: '协议未确认',
	modelProtocolAuto: '自动选择协议',
	modelProtocolAutomatic: '{protocol}（自动）',
	modelAddressUnknown: '填写此协议对应的 Base URL',
	modelAddressFromAuth: '由 Azure 连接配置决定',
	modelConnectionIssues: {
		'unknown-provider': '找不到模型服务商。',
		'missing-protocol': '无法确认此模型的 API 协议，请选择协议。',
		'unsupported-protocol': '插件尚未接通此 API 协议，请重新选择。',
		'missing-address': '请填写此协议对应的 Base URL。',
		'invalid-address': '远端服务请使用 HTTPS，本机回环地址可用 HTTP。',
		'incompatible-address': 'Base URL 与所选协议或 OpenCode 套餐不匹配，请更正地址或清空以自动选择。',
	},
	baseUrlNone: '该服务商各模型地址不一致，没有统一的默认地址。',
	baseUrlRequired: '请先填写 Base URL',
	models: '模型',
	fetchModels: '获取模型',
	fetchModelsDescription: '查询当前连接的候选模型，并合并可用的目录资料。',
	modelsFromProvider: '目录主要来自服务商',
	modelsFromPi: '目录主要来自 Pi',
	modelsFromModelsDev: '目录主要来自 Models.dev',
	modelsFromBundled: '模型列表来自插件内置目录',
	modelsFromDocs: '目录主要来自服务商公开文档',
	modelsFromArkPlan: '方舟公开套餐目录，账号可用范围以方舟控制台为准',
	modelsStale: '本次未能确认目录更新',
	modelsPartial: '目录部分可用',
	modelsMissingCapabilities: '部分模型缺少能力资料',
	modelsDevFetchFailed: '第三方模型库获取失败，部分模型资料可能缺失',
	modelsDevFetchTimeout: '第三方模型库获取超时，部分模型资料可能缺失',
	modelsDevStaleFallback: '第三方模型库刷新失败，已使用上次缓存资料',
	modelLimitUnknown: '未知',
	modelLimitUnknownPlaceholder: '未知（未获取到资料）',
	selectedModels: '已选模型',
	addModel: '添加模型',
	refreshing: '加载中…',
	testConnection: '测试聊天连接',
	testingConnection: '正在测试聊天连接…',
	connectionSucceeded: '连接成功',
	connectionFailed: '连接失败',
	testConnectionDescription: '将使用所选模型发送一条短消息。',
	save: '保存',
	saveFailed: '保存更改失败',
	modelList: '模型列表',
	modelListDescription: '取消勾选可从当前选择中移除模型。',
	modelId: '模型 ID',
	contextWindow: '上下文窗口',
	contextWindowEstimated: '估算',
	contextWindowPlaceholder: '例如 128000',
	maxOutputTokens: '最大输出 Token',
	maxOutputTokensPlaceholder: '例如 65536',
	inputModality: '输入模态',
	outputModality: '输出模态',
	capabilities: '能力',
	modelCapabilityLabels: { eye: '视觉', ear: '音频', video: '视频', 'file-text': 'PDF 输入', lightbulb: '推理', wrench: '工具', braces: '结构化输出' },
	capabilityStatus: { supported: '已确认支持', unsupported: '已确认不支持', unknown: '资料未确认', conflict: '资料来源有冲突',
		manual: '手动设置', jsonOnly: '目录声明支持 JSON，固定 JSON Schema 未确认。', videoUrl: '此连接接受 HTTPS 视频链接。' },
	capabilityReasoning: '推理/思考',
	capabilityTools: '工具调用',
	capabilityStructuredOutput: '结构化输出',
	capabilityConnectionUnsupported: '此连接暂不支持该能力。',
	capabilityStructured: '结构化输出',
	thinkingLevel: '推理档位',
	thinkingLevelNames: { off: '关闭', minimal: '极低', low: '轻度', medium: '中', high: '高', xhigh: '极高', max: '最高' },
	addThinkingLevel: '添加推理档位',
	removeThinkingLevel: '移除 {level}',
	customThinkingLevel: '输入自定义英文档位',
	invalidThinkingLevel: '请输入尚未添加的英文档位，可使用字母、数字、连字符或下划线。',
	thinkingReorder: '调整 {level} 的位置',
	thinkingMoveEarlier: '左移',
	thinkingMoveLater: '右移',
	chatChooseProvider: '选择服务商',
	chatVisionModel: '视觉',
	chatChooseModel: '选择模型',
	chatNoModelSelected: '未选择模型',
	chatResumeThinkingUnavailable: '原任务使用的「{level}」推理档位已不可用。',
	modalityText: '文本',
	modalityImage: '图片',
	enterModelId: '输入模型 ID',
	add: '添加',
	searchAvailableModels: '搜索可用模型…',
	noModelsMatch: '没有符合当前筛选条件的模型。',
	noModelsDiscovered: '已保存的列表里没有模型，可以在上方输入模型 ID。',
	loadingModels: '正在加载模型…',
	modelCatalogUnavailable: '请选择「获取模型」查找当前连接的候选模型，或手动添加模型 ID。',
	modelCatalogReadFailed: '无法显示候选模型。请选择「获取模型」重试。',
	modelCatalogFetchFailed: '无法获取这个连接的模型列表。请检查地址、协议与凭据，或手动添加模型 ID。',
	back: '返回',
	modelConfiguration: '模型配置',
	modelType: '模型类型',
	modelTypeLabels: { text: '文本', image: '图片', video: '视频', 'speech-synthesis': '语音合成',
		'speech-recognition': '语音识别', embedding: '嵌入', rerank: '重排', audio: '音频', other: '其他' },
	modelTypeConfirmed: '根据当前模型资料确定。',
	modelTypeManual: '模型类型尚未确认，请选择适用的类型。',
	modelRestoreAutomatic: '恢复自动',
	modelRestoreFieldAutomatic: '将{field}恢复为自动',
	modelTypeUnavailable: 'Scribe Ai 尚未接入此连接下的该类型模型。',
	defaults: '默认值',
	modelConfigSaveNote: '保存后更新模型连接和令牌限制。',
	invalidModelConfiguration: '请输入模型 ID 和有效的整数限制。',
	duplicateModelId: '列表中已存在这个模型 ID。',
	searchProviders: '搜索服务商或模型',
	noMatchingProviders: '没有匹配的服务商或模型。',
	configureProvider: '配置服务商',
	modelCount: '{count} 个模型',
	modelsCount: '{count} 个模型',
	credential: 'API 秘钥',
	credentialLink: '链接',
	credentialLinked: '已链接',
	credentialUnlink: '删除链接',
	subscriptionLogin: '用订阅账号登录',
	oauthLogin: '用 OAuth 登录',
	oauthLoggingIn: '正在登录…',
	oauthLoginSucceeded: '已登录。保存服务商后即可使用此账号。',
	oauthLoginFailed: '登录失败',
	oauthLoginCancelled: '已取消登录',
	oauthOpenPage: '请在浏览器中完成登录。',
	oauthDeviceCode: '设备码',
	proxyUrl: '代理服务器 URL',
	proxyDescription: '模型请求的可选代理服务器 URL。',
	model: '模型',
	modelDescription: '从该服务商的模型目录中选择。',
	taskPlaceholder: '描述要完成的任务',
	submit: '提交',
	noExecution: '暂无执行记录',
	chatContextLabel: '已添加的资料',
	chatAddContext: '添加参考资料',
	chatExecutionMode: '执行模式',
	chatFileBackups: '文件备份',
	chatBackupFolderUnavailable: '无法打开备份所在的文件夹。',
	chatModeAsk: '请求批准',
	chatModeAskDescription: '直接读取普通文件。文件写入、对话改动和需要额外权限的命令由你批准。',
	chatModeAutoReview: '帮我批准',
	chatModeAutoReviewDescription: '由当前模型审核文件写入、对话改动、未共享的库外读取，以及需要额外权限的命令。',
	chatModeFullAccess: '完全访问',
	chatModeFullAccessDescription: '以当前电脑账户的权限访问文件，命令在沙箱外直接运行。',
	chatModeFullAccessWarning: '完全访问警告',
	chatModeFullAccessConfirm: '启用完全访问',
	chatModeFullAccessDisclosure: 'Scribe Ai 可以访问当前电脑账户有权访问的文件，包括 Obsidian 配置和插件私有数据。命令在沙箱外直接运行，可更改文件或联网。助手会直接执行你要求的对话删除。内置文件工具在修改或删除敏感文件前检查备份，命令不受此项检查。当前聊天会保存此模式，新聊天和标签页会沿用它。',
	chatModeLocked: '当前任务和队列结束后可切换模式。',
	chatPickVaultItem: '选择库内文件或文件夹',
	chatSearchReferences: '搜索文件、文件夹或历史对话',
	chatNoReferences: '没有匹配的参考资料',
	chatNoReferenceText: '这段对话没有可引用的文字。',
	chatSelectionPreview: '选区预览',
	chatRemoveQuotes: '移除引文',
	chatAddSelection: '添加到对话',
	chatQuotedText: '{n} 个已选文本片段',
	chatAddExternalPath: '库外路径',
	chatPickExternalFile: '选择库外文件',
	chatPickExternalFolder: '选择库外文件夹',
	chatExternalPickerFailed: '无法打开系统选择窗口，可以手动输入完整路径。',
	chatAbsolutePath: '文件或文件夹的完整路径',
	chatInvalidPath: '请输入实际存在且类型正确的完整路径。',
	chatFile: '文件',
	chatFolder: '文件夹',
	chatConversation: '对话',
	chatHistory: '历史对话',
	chatRecentConversations: '最近对话',
	chatConversationTitle: '对话标题',
	chatRenameConversation: '编辑标题',
	chatArchiveConversation: '归档对话',
	chatUnarchiveConversation: '取消归档',
	chatArchived: '已归档',
	chatNoArchivedConversations: '暂无已归档的对话',
	chatArchiveBusy: '请先处理这段对话中正在运行的任务和排队消息。',
	chatArchiveUnsaved: '这段对话没有可归档的消息。',
	chatArchiveError: '无法更新对话的归档状态。',
	chatDeleteConversation: '删除对话',
	chatCopyConversationId: '复制对话ID',
	chatCopyConversationPath: '复制对话路径',
	chatOpenConversationFolder: '打开对话文件夹',
	chatConversationFolderUnavailable: '无法打开对话所在的文件夹。',
	chatDeleteConfirm: '永久删除「{title}」及其全部消息？删除后无法撤销。如果开着这段对话的侧聊，它也会关闭，未发送的侧聊草稿将丢失。',
	chatRemovalNeverAsk: '不再询问',
	confirmChatRemoval: '删除或归档对话前询问',
	confirmChatRemovalDescription: '删除或归档对话前先弹窗确认。关闭后点击删除或归档会直接执行。',
	chatRenameError: '无法保存对话标题。',
	chatDeleteError: '无法删除对话。',
	chatNewTab: '新建标签页',
	chatTabs: '对话标签页',
	chatCloseTab: '关闭标签页',
	chatMoreTabs: '更多标签页',
	chatTabRunning: '正在运行',
	chatTabAttention: '需要处理',
	chatTabError: '任务失败',
	chatUntitled: '未命名对话',
	chatLoadingHistory: '正在加载对话…',
	chatNoSavedConversations: '暂无已保存的对话',
	chatHistoryError: '无法加载已保存的对话。',
	chatInterrupted: '已中断',
	chatLastStep: '上次停在',
	chatStepStarting: '准备任务',
	chatStepModel: '等待模型回复',
	chatStepTool: '正在处理工具请求',
	chatStepApproval: '等待你确认',
	chatStepResult: '已收到工具结果',
	chatModelMissing: '请先在设置里选择模型。',
	chatGoalReviewDisclosure: '需要判断时，相关证据会发给本次模型另行复核，计入用量。',
	chatSubmitDisclosure: '提交会向 {provider} 发送当前指令，也可能附带对话历史和工具读取的资料。',
	chatModelChanged: '模型已更换。请确认发送对象，再提交任务。',
	chatStop: '停止任务',
	chatResume: '继续任务',
	chatResumeReview: '查看续做资料',
	chatResumeAddress: '发送地址',
	chatResumeDisclosure: '续做使用已保存的任务。下方是第一条请求的内容。任务继续后，还可能将本聊天的其他历史和新取得的资料发送到同一地址。',
	chatResumeScope: '原任务附上的文件和文件夹',
	chatResumeContents: '第一条请求将发送的内容',
	chatResumeRules: '任务规则',
	chatRunning: '正在运行',
	chatReconnecting: '正在重连模型服务',
	chatMcpWaiting: '正在等待外部工具服务重新连接',
	chatMcpTimedOut: '部分外部工具服务重连超时，本次暂缺',
	chatMcpUnavailable: '部分外部工具服务暂不可用，本次暂缺',
	chatMcpRecovered: '外部工具服务已恢复连接',
	chatMcpReasonDisabled: '已停用',
	chatMcpReasonRevoked: '权限已撤回',
	chatMcpReasonAuth: '需要登录',
	chatMcpReasonFailed: '连接故障',
	chatMcpReasonChanged: '定义或连接已变化',
	chatMcpReasonTimedOut: '超时后仍在重连',
	chatMcpReasonRecovered: '已恢复连接',
	chatMcpReasonSeparator: '、',
	chatWaitingForConnection: '模型服务暂未恢复，任务进度已保留',
	chatRetryConnection: '重试连接',
	chatStopped: '已停止',
	chatFailed: '任务失败',
	chatRunLimit: '任务提前结束',
	chatDeliveryUnverified: '尚未确认完成',
	chatTurn: '轮次',
	chatYou: '你',
	chatAssistant: '助手',
	chatSubagentReport: '任务结果',
	chatTranscript: '对话消息',
	chatEmptyHeading: '有什么可以帮你？',
	chatExpandMessage: '展开消息',
	chatCollapseMessage: '收起消息',
	chatLatest: '回到最新消息',
	chatTurnNavigator: '对话跳转',
	chatHeadingNavigator: '标题跳转',
	chatJumpToTurn: '跳转到第 {n} 轮',
	chatThinking: '思考',
	chatThinkingPending: '思考中…',
	chatThinkingDuration: '思考了 {n} 秒',
	chatResolved: '已解决',
	chatTimelineApproval: '等待批准',
	chatMailboxWaiting: '等待子助手来信',
	chatSubagentQueued: '排队中',
	chatSubagentAwaitingReport: '等待主动交稿',
	chatTimelineAutoReview: 'AI 审核中',
	chatTimelineWaitingConnection: '等待重连',
	chatTimelineContextRetry: '正在缩短对话记录并重试',
	chatTimelineUsage: '{n} tok',
	chatToolGroupRead: '读取了 {count} 个文件',
	chatToolGroupSearch: '搜索了 {count} 次',
	chatToolGroupEdit: '修改了 {count} 次',
	chatToolGroupWrite: '写入了 {count} 个文件',
	chatToolGroupRun: '执行了 {count} 条命令',
	chatToolGroupGeneric: '调用了 {name} {count} 次',
	chatOpenToolTarget: '打开 {target}',
	chatResponding: '正在回复…',
	chatWorkingThinking: '正在思考…',
	chatWorkingSeconds: '{s}秒',
	chatWorkingMinutes: '{m}分{s}秒',
	chatWorkingHours: '{h}时{m}分{s}秒',
	chatCopyReply: '复制回复',
	chatCitationUnavailable: '无法打开这篇来源笔记。',
	chatCopiedReply: '已复制回复',
	chatCopyFailed: '无法复制回复',
	chatToolArguments: '调用参数',
	chatToolOutput: '工具输出',
	chatSkillLoaded: '已加载技能 {name}',
	chatSkillResourceRead: '已读取技能资料（{name}）',
	chatSkillReading: '正在读取技能…',
	chatSkillFailed: '读取技能失败',
	chatSkillContent: '技能内容',
	chatSkillResource: '技能资料',
	chatSkillTask: '任务描述',
	chatSkillNoTask: '本次未提供任务描述。',
	chatSkillUnavailable: '无法恢复当时读取的技能内容。',
	chatSkillUnknown: '未知技能',
	chatShellRecentOutput: '最近输出',
	chatShellRecentErrors: '最近错误输出',
	chatBackgroundJobs: '后台任务',
	chatBackgroundRunning: '运行中',
	chatBackgroundStopping: '正在停止',
	chatBackgroundCountOne: '{count} 个后台任务',
	chatBackgroundCountOther: '{count} 个后台任务',
	chatBackgroundSectionLive: '进行中',
	chatBackgroundSettledCount: '已结束 {count}',
	chatBackgroundClear: '清空',
	chatBackgroundExpand: '展开 {label} 的实时输出',
	chatBackgroundCollapse: '收起 {label} 的实时输出',
	chatBackgroundStop: '停止任务 {label}',
	chatBackgroundConfirm: '再次点击确认停止',
	chatBackgroundConfirmAction: '确认停止',
	chatBackgroundStopFailed: '无法停止后台任务。',
	chatBackgroundStopFailedLabel: '停止失败',
	chatBackgroundExitCode: '退出码 {code}',
	chatBackgroundDurationSeconds: '{seconds}秒',
	chatBackgroundDurationMinutes: '{minutes}分{seconds}秒',
	chatBackgroundDurationHours: '{hours}小时{minutes}分',
	chatBackgroundDurationLive: '已运行 {duration}',
	chatBackgroundDurationDone: '耗时 {duration}',
	chatBackgroundNoOutput: '（无输出）',
	chatBackgroundOutput: '输出',
	chatBackgroundLoadFailed: '无法读取已保存的后台任务。',
	chatBackgroundSaveFailed: '这项后台任务的结果未能保存。',
	chatBackgroundRetrySave: '重试保存',
	chatBackgroundReadSaveFailed: '未能记下已读状态。',
	chatBackgroundApproval: '此命令将在后台运行。你可以按任务编号查看输出或停止任务。',
	chatToolSkipped: '已跳过',
	chatShellNotApproved: '未执行（未批准）',
	chatShellNotRun: '未执行',
	chatShellReview: { approved: 'AI 审核通过', denied: 'AI 审核未批准', incomplete: 'AI 审核未完成' },
	chatShellStatus: { success: '成功', failed: '失败', 'timed-out': '超时', stopped: '手动停止', 'start-failed': '启动失败' },
	chatToolNoChanges: '请求替换的内容没有差别',
	chatToolMoreText: '查看已记录的全文',
	chatToolLessText: '收起全文',
	chatApprovalHeading: '等待确认',
	chatApprovalCreate: '创建文件',
	chatApprovalEdit: '修改文件',
	chatApprovalAccess: '访问库外资料',
	chatApprovalPathDisclosure: '允许后，只能在本次操作中访问这个位置。',
	chatApprovalLabel: '需要权限',
	chatApprovalAllow: '允许',
	chatApprovalAllowDetail: '仅允许这一次',
	chatApprovalAlways: '始终允许此命令',
	chatApprovalAlwaysDetail: '仅记住此工作区、目录、解释器、沙箱及运行选项下的完整命令',
	chatApprovalAllowSwitch: '允许，并切换为',
	chatApprovalSwitchDetail: '用于本轮后续工具和此对话的新轮次。',
	chatApprovalDenyDetail: '这次先拒绝',
	chatApprovalTellModel: '告诉模型接下来应该怎么做…',
	chatApprovalTellPlaceholder: '输入你希望模型接下来做的事',
	chatApprovalKeyboardHint: '使用 Tab / 上下键选择，回车确认',
	chatApprovalConfirm: '确认',
	chatWorkingFolder: '工作目录',
	chatShellDisclosure: '确认后，命令可按你的电脑账户权限读取和写入库外文件，也可联网。工作目录只决定命令从哪里开始运行。',
	chatBefore: '修改前',
	chatAfter: '修改后',
	chatDiffChanges: '改动内容',
	chatDiffOldLine: '原行',
	chatDiffNewLine: '新行',
	chatDiffRemoved: '删除',
	chatDiffAdded: '新增',
	chatDiffNoNewline: '文末无换行',
	chatDiffEmpty: '空文件',
	chatDiffFullText: '查看全文',
	chatDiffFullPreview: '改动较大，请核对下方的完整原文和新内容。',
	chatCommand: '执行命令',
	chatVaultReference: '笔记/文件夹',
	chatAddActiveNote: '添加活动笔记',
	chatCopyMessage: '复制',
	chatMessageCopied: '已复制',
	chatEditFromHere: '从这条编辑',
	chatCancelEdit: '取消',
	chatForkReply: '分支',
	chatForkFailed: '无法创建会话分支。',
	sideChatOpen: '打开侧聊',
	sideChatTitle: '侧聊',
	chatConversationMessageFrom: '由 Scribe Ai 从另一个聊天发出',
	chatLinkedDeleted: '聊天已删除',
	chatLinkedArchived: '聊天已归档',
	chatLinkedWaiting: '等待回复…',
	chatLinkedSent: '已向聊天发送消息',
	chatLinkedSending: '正在向聊天发送消息',
	chatLinkedSendFailed: '消息未送达',
	sideChatAskSelection: '在侧聊中提问',
	sideChatClose: '关闭侧聊',
	sideChatPlaceholder: '输入侧聊问题',
	sideChatOpenFailed: '无法在右侧边栏打开侧聊。',
	queueCount: '{n} 条排队消息',
	queueSending: '发送中…',
	queueEnterHint: '在输入框按 Enter 可将消息加入队列。',
	queueImage: '排队消息图片',
	queueFile: '排队文件 {name}',
	queueEdit: '编辑排队消息',
	queueSave: '保存排队消息',
	queueCancel: '取消编辑',
	queueDelete: '删除排队消息',
	queueReorder: '调整排队消息顺序',
	queueMoveUp: '上移',
	queueMoveDown: '下移',
	queueReorderFailed: '调整排队顺序失败，请重试。',
	queueSteer: '插话发送',
	queueSteerUnavailable: '仅运行中可插话发送',
	queueSelectionUnavailable: '选区问答已停用，请移出队列。',
	queueSideChat: '在侧聊提问',
	queueActionPending: '这条消息的操作正在处理…',
	queueMessageChanged: '这条排队消息已变更。',
	queueEditAttachment: '包含非文本内容，暂不支持编辑',
	queueEditFailed: '编辑失败：这条消息可能已经开始发送。',
	queueDeleteFailed: '删除失败：这条消息可能已经开始发送。',
	queueSteerFailed: '插话发送失败，请重试。',
	queueResume: '继续队列',
	queueSendFailed: '无法保存排队消息。',
	queueStartFailed: '无法开始下一条排队消息，请重新继续队列。',
	sideChatBusy: '侧聊正在回答，请等它答完后再试。',
	sideChatExternalFolder: '侧聊一次只能读取手动附上的库外文件，无法转交库外文件夹。',
	chatProcessSummary: '{messages} 步 · {tools} 次工具调用',
	chatProcessFailed: '{failed} 次失败',
	chatProcessFiles: '修改 {files} 个文件',
	chatActivitySummary: '{rounds} 轮 · {messages} 步',
	chatSpeedValue: '{n} tok/秒',
	chatActivityStats: '会话活动',
	chatModelDuration: '大模型耗时',
	chatToolDuration: '工具耗时',
	chatFirstDelta: '平均首字延迟',
	chatSpeed: '输出速度',
	chatMetricSeconds: '{s} 秒',
	chatMetricMinutes: '{m} 分 {s} 秒',
	chatSessionUsage: '会话用量',
	chatRunUsage: '本次任务用量',
	chatProviderModel: '提供方 / 模型',
	chatCacheHit: '缓存命中',
	chatUncachedInput: '未命中输入',
	chatCacheRead: '缓存读取',
	chatCacheWrite: '缓存写入',
	chatOutputTokens: '输出',
	chatUsageRequests: '模型请求次数',
	chatMainRequests: '工作模型请求',
	chatReviewRequests: '审核请求',
	chatSummaryRequests: '摘要请求',
	chatRetryRequests: '其中重试',
	chatContextUsed: '{n}%',
	chatContextStats: '上下文已用 {n}%',
	chatContextCategories: {
		mcpTools: 'MCP工具', systemTools: '系统工具', systemPrompt: '系统提示', memoryFiles: '记忆文件',
		skills: '技能', mcpInstructions: 'MCP 服务器说明', messages: '消息',
		reserve: '自动压缩缓冲区', available: '可用空间',
	},
	chatContextCompaction: '上下文压缩',
	chatContextCompacted: '已压缩',
	chatCompactionReason: '最近一次压缩的原因',
	chatCompactionReasons: { budget: '发送内容接近上限', overflow: '模型报告发送内容超出上限' },
	chatCompactionDroppedHistory: '省略的历史消息',
	chatCompactionDroppedCurrent: '省略的任务内消息',
	chatCompactionShortenedTools: '缩短的工具结果',
	chatCompactionSummary: '摘要状态',
	chatCompactionSummaries: { none: '未生成', saved: '已生成并保存', reused: '已复用', failed: '生成失败' },
	chatCompactionThrough: '任务摘要覆盖到',
	chatCompactionMessage: '第 {n} 条记录',
	chatPromptTokens: '提示词 tok 总数',
	chatWindowCapacity: '模型窗口容量',
	chatRemainingCapacity: '剩余容量',
	chatMetricsRunning: '任务正在运行。',
	chatApprove: '仅允许本次',
	chatDeny: '拒绝',
};

let traditionalChinese: UiText | undefined;
const ZH_TW = (): UiText => traditionalChinese ??= {
	openChatCommand: '開啟 Agent 對話',
	generalTab: '一般',
	personalizationTab: '個人化',
	chatLocation: '聊天介面位置',
	chatLocationDescription: '新建聊天介面時的開啟位置。關閉目前聊天檢視後，變更在下次開啟時生效。',
	toolConcurrency: '工具並發上限',
	toolConcurrencyDescription: '同一輪裡最多同時執行多少個獨立的唯讀工具。設為 1 即全部按順序執行。對下一批生效。',
	shellPreference: '命令列',
	shellPreferenceDescription: 'Windows 上助手用哪個命令列執行命令。其他系統固定使用 Bash。對新開的聊天生效。',
	shellAuto: '自動選擇',
	customInstructions: '自訂指令',
	editInstructions: '編輯',
	instructionsPlaceholder: '新增自訂指令…',
	viewInstructionsSource: '查看原始碼',
	unsavedInstructions: '離開前要儲存變更嗎？',
	discardInstructions: '捨棄變更',
	continueEditing: '繼續編輯',
	writingRuleSaved: '自訂指令已儲存，下次提問生效。',
	writingRuleReadFailed: '無法讀取 AGENTS.md。重新開啟編輯器後再試。',
	writingRuleChanged: 'AGENTS.md 在編輯器外被修改。請複製剛才的編輯，再重新開啟編輯器查看新版。',
	rightSidebar: '右側邊欄',
	leftSidebar: '左側邊欄',
	editorTab: '編輯器分頁',
	modelsTab: '模型',
	advancedTab: '進階',
	diagnostics: '診斷日誌',
	dataDirectory: '資料目錄',
	appData: '應用資料',
	appLogs: '應用日誌',
	openDirectory: '開啟目錄',
	logRetentionDays: '日誌保留期',
	logRetentionDescription: '超過這個天數沒有新記錄的日誌檔案，會在此外掛下次啟動時刪除。',
	conversationArchiveDays: '閒置對話壓縮',
	conversationArchiveDescription: '對話超過所選時間沒有新記錄時自動無損壓縮，保留全部訊息和用量軌跡。外掛啟動時和執行期間每 6 小時檢查一次。',
	disableArchive: '不自動壓縮',
	days: '天',
	keepForever: '永久保留',
	clearCache: '清除快取',
	clearCacheDescription: '清除診斷日誌和已確認無引用的暫存檔。顯示的總大小包含仍需保留的檔案。',
	cacheCleared: '已清除日誌和可安全刪除的暫存檔。',
	cacheClearFailed: '部分快取檔案無法刪除，請停止正在執行的工作後再試。',
	spillCleanupDays: '暫存結果清理週期（天）',
	spillCleanupDaysDescription: '啟動時清理超過保留天數且已確認無引用的暫存檔。設為 0 可關閉自動清理。',
	noDiagnostics: '尚無連線記錄。',
	phaseDone: '完成',
	phaseError: '錯誤',
	modelsTitle: '模型與服務商',
	modelsDescription: '設定 Agent 使用的服務商和模型。',
	addProvider: '新增服務商',
	customEndpoint: '自訂端點',
	customEndpointDescription: '任意 OpenAI / Anthropic 相容服務',
	localModel: '本機模型',
	localService: '本機服務',
	customAddress: '自訂地址',
	localModelDescription: '本機執行的 Ollama / LM Studio / llama.cpp',
	noProvidersYet: '尚未新增服務商，點擊「新增服務商」開始。',
	noProvidersMatch: '沒有符合的服務商。',
	removeProvider: '移除服務商',
	removeProviderConfirm: '移除 {provider}？同時會清除其模型選擇。',
	remove: '移除',
	cancel: '取消',
	noModelsAdded: '尚未新增模型',
	credentialReady: '憑證已設定',
	credentialMissing: '憑證未設定',
	includeProviderModels: '啟用此服務商的聊天與嵌入模型',
	editCredential: '編輯憑證',
	configureModel: '設定模型',
	removeModel: '移除模型',
	removeModelConfirm: '從此服務商移除 {model}？',
	pickProvider: '選擇要設定的服務商。',
	allProviders: '全部服務商',
	categoryDomestic: '國內官方',
	categoryGlobal: '國外官方',
	categoryAggregator: '聚合平台',
	categoryOther: '其它',
	providerVariant: '版本 / 端點',
	providerEndpoints: '{count} 個端點',
	configureProviderDescription: '選擇憑證並設定要使用的模型。',
	providerName: '供應商名稱',
	providerNameEmptyHint: '已清空，將使用預設名稱「{label}」。',
	baseUrl: 'Base URL',
	protocol: 'API 協定',
	protocolAuto: '跟隨各模型自帶協定',
	modelProtocolUnknown: '協定未確認',
	modelProtocolAuto: '自動選擇協定',
	modelProtocolAutomatic: '{protocol}（自動）',
	modelAddressUnknown: '填寫此協定對應的 Base URL',
	modelAddressFromAuth: '由 Azure 連線設定決定',
	modelConnectionIssues: {
		'unknown-provider': '找不到模型服務商。',
		'missing-protocol': '無法確認此模型的 API 協定，請選擇協定。',
		'unsupported-protocol': '外掛尚未接通此 API 協定，請重新選擇。',
		'missing-address': '請填寫此協定對應的 Base URL。',
		'invalid-address': '遠端服務請使用 HTTPS，本機迴環位址可用 HTTP。',
		'incompatible-address': 'Base URL 與所選協定或 OpenCode 方案不符，請更正網址或清空以自動選擇。',
	},
	baseUrlNone: '該服務商各模型地址不一致，沒有統一的預設地址。',
	baseUrlRequired: '請先填寫 Base URL',
	models: '模型',
	fetchModels: '取得模型',
	fetchModelsDescription: '查詢目前連線的候選模型，並合併可用的目錄資料。',
	modelsFromProvider: '目錄主要來自服務商',
	modelsFromPi: '目錄主要來自 Pi',
	modelsFromModelsDev: '目錄主要來自 Models.dev',
	modelsFromBundled: '模型清單來自外掛內建目錄',
	modelsFromDocs: '目錄主要來自服務商公開文件',
	modelsFromArkPlan: '方舟公開方案目錄，帳號可用範圍以方舟控制台為準',
	modelsStale: '本次未能確認目錄更新',
	modelsPartial: '目錄部分可用',
	modelsMissingCapabilities: '部分模型缺少能力資料',
	modelsDevFetchFailed: '第三方模型庫取得失敗，部分模型資料可能缺失',
	modelsDevFetchTimeout: '第三方模型庫取得逾時，部分模型資料可能缺失',
	modelsDevStaleFallback: '第三方模型庫重新整理失敗，已使用上次快取資料',
	modelLimitUnknown: '未知',
	modelLimitUnknownPlaceholder: '未知（未取得資料）',
	selectedModels: '已選模型',
	addModel: '新增模型',
	refreshing: '載入中…',
	testConnection: '測試聊天連線',
	testingConnection: '正在測試聊天連線…',
	connectionSucceeded: '連線成功',
	connectionFailed: '連線失敗',
	testConnectionDescription: '將使用所選模型傳送一則短訊息。',
	save: '儲存',
	saveFailed: '儲存變更失敗',
	modelList: '模型列表',
	modelListDescription: '取消勾選可從目前選擇中移除模型。',
	modelId: '模型 ID',
	contextWindow: '上下文視窗',
	contextWindowEstimated: '估算',
	contextWindowPlaceholder: '例如 128000',
	maxOutputTokens: '最大輸出 Token',
	maxOutputTokensPlaceholder: '例如 65536',
	inputModality: '輸入模態',
	outputModality: '輸出模態',
	capabilities: '能力',
	modelCapabilityLabels: { eye: '視覺', ear: '音訊', video: '影片', 'file-text': 'PDF 輸入', lightbulb: '推理', wrench: '工具', braces: '結構化輸出' },
	capabilityStatus: { supported: '已確認支援', unsupported: '已確認不支援', unknown: '資料未確認', conflict: '資料來源有衝突',
		manual: '手動設定', jsonOnly: '目錄聲明支援 JSON，固定 JSON Schema 尚未確認。', videoUrl: '此連線接受 HTTPS 影片連結。' },
	capabilityReasoning: '推理/思考',
	capabilityTools: '工具調用',
	capabilityStructuredOutput: '結構化輸出',
	capabilityConnectionUnsupported: '此連線暫不支援這項能力。',
	capabilityStructured: '結構化輸出',
	thinkingLevel: '推理檔位',
	thinkingLevelNames: { off: '關閉', minimal: '極低', low: '輕度', medium: '中', high: '高', xhigh: '極高', max: '最高' },
	addThinkingLevel: '新增推理檔位',
	removeThinkingLevel: '移除 {level}',
	customThinkingLevel: '輸入自訂英文檔位',
	invalidThinkingLevel: '請輸入尚未新增的英文檔位，可使用字母、數字、連字號或底線。',
	thinkingReorder: '調整 {level} 的位置',
	thinkingMoveEarlier: '左移',
	thinkingMoveLater: '右移',
	chatChooseProvider: '選擇服務商',
	chatVisionModel: '視覺',
	chatChooseModel: '選擇模型',
	chatNoModelSelected: '未選擇模型',
	chatResumeThinkingUnavailable: '原任務使用的「{level}」推理檔位已無法使用。',
	modalityText: '文字',
	modalityImage: '圖片',
	enterModelId: '輸入模型 ID',
	add: '新增',
	searchAvailableModels: '搜尋可用模型…',
	noModelsMatch: '沒有符合目前篩選條件的模型。',
	noModelsDiscovered: '已儲存的清單裡沒有模型，可在上方輸入模型 ID。',
	loadingModels: '正在載入模型…',
	modelCatalogUnavailable: '請選取「取得模型」查詢目前連線的候選模型，或手動新增模型 ID。',
	modelCatalogReadFailed: '無法顯示候選模型。請選取「取得模型」重試。',
	modelCatalogFetchFailed: '無法取得這個連線的模型清單。請檢查位址、協定與憑證，或手動新增模型 ID。',
	back: '返回',
	modelConfiguration: '模型設定',
	modelType: '模型類型',
	modelTypeLabels: { text: '文字', image: '圖片', video: '影片', 'speech-synthesis': '語音合成',
		'speech-recognition': '語音辨識', embedding: '嵌入', rerank: '重排', audio: '音訊', other: '其他' },
	modelTypeConfirmed: '根據目前的模型資料確定。',
	modelTypeManual: '模型類型尚未確認，請選取適用的類型。',
	modelRestoreAutomatic: '恢復自動',
	modelRestoreFieldAutomatic: '將{field}恢復為自動',
	modelTypeUnavailable: 'Scribe Ai 尚未整合這個連線下的該類型模型。',
	defaults: '預設值',
	modelConfigSaveNote: '儲存後更新模型連線和權杖限制。',
	invalidModelConfiguration: '請輸入模型 ID 和有效的整數限制。',
	duplicateModelId: '清單中已存在這個模型 ID。',
	searchProviders: '搜尋服務商或模型',
	noMatchingProviders: '沒有符合的服務商或模型。',
	configureProvider: '設定服務商',
	modelCount: '{count} 個模型',
	modelsCount: '{count} 個模型',
	credential: 'API 密鑰',
	credentialLink: '連結…',
	credentialLinked: '已連結',
	credentialUnlink: '刪除連結',
	subscriptionLogin: '用訂閱帳號登入',
	oauthLogin: '用 OAuth 登入',
	oauthLoggingIn: '正在登入…',
	oauthLoginSucceeded: '已登入。儲存服務商後即可使用此帳號。',
	oauthLoginFailed: '登入失敗',
	oauthLoginCancelled: '已取消登入',
	oauthOpenPage: '請在瀏覽器中完成登入。',
	oauthDeviceCode: '裝置碼',
	proxyUrl: '代理伺服器 URL',
	proxyDescription: '模型請求的可選代理伺服器 URL。',
	model: '模型',
	modelDescription: '從此服務商的模型目錄中選擇。',
	taskPlaceholder: '描述要完成的任務',
	submit: '提交',
	noExecution: '尚無執行記錄',
	chatContextLabel: '已加入的資料',
	chatAddContext: '加入參考資料',
	chatExecutionMode: '執行模式',
	chatFileBackups: '檔案備份',
	chatBackupFolderUnavailable: '無法開啟備份所在的資料夾。',
	chatModeAsk: '請求批准',
	chatModeAskDescription: '直接讀取一般檔案。檔案寫入、對話變更和需要額外權限的指令由你批准。',
	chatModeAutoReview: '幫我批准',
	chatModeAutoReviewDescription: '由目前的模型審核檔案寫入、對話變更、未分享的庫外讀取，以及需要額外權限的指令。',
	chatModeFullAccess: '完全存取',
	chatModeFullAccessDescription: '以目前電腦帳戶的權限存取檔案，指令在沙箱外直接執行。',
	chatModeFullAccessWarning: '完全存取警告',
	chatModeFullAccessConfirm: '啟用完全存取',
	chatModeFullAccessDisclosure: 'Scribe Ai 可以存取目前電腦帳戶有權存取的檔案，包括 Obsidian 設定和外掛私有資料。指令在沙箱外直接執行，可變更檔案或連網。助手會直接執行你要求的對話刪除。內建檔案工具在變更或刪除敏感檔案前檢查備份，指令不受這項檢查。目前對話會儲存此模式，新對話和分頁會沿用它。',
	chatModeLocked: '目前任務及佇列結束後可切換模式。',
	chatPickVaultItem: '選擇庫內檔案或資料夾',
	chatSearchReferences: '搜尋檔案、資料夾或歷史對話',
	chatNoReferences: '沒有符合的參考資料',
	chatNoReferenceText: '這段對話沒有可引用的文字。',
	chatSelectionPreview: '選取文字預覽',
	chatRemoveQuotes: '移除引文',
	chatAddSelection: '新增至對話',
	chatQuotedText: '{n} 個已選文字片段',
	chatAddExternalPath: '庫外路徑',
	chatPickExternalFile: '選擇庫外檔案',
	chatPickExternalFolder: '選擇庫外資料夾',
	chatExternalPickerFailed: '無法開啟系統選擇視窗，可以手動輸入完整路徑。',
	chatAbsolutePath: '檔案或資料夾的完整路徑',
	chatInvalidPath: '請輸入實際存在且類型正確的完整路徑。',
	chatFile: '檔案',
	chatFolder: '資料夾',
	chatConversation: '對話',
	chatHistory: '歷史對話',
	chatRecentConversations: '最近對話',
	chatConversationTitle: '對話標題',
	chatRenameConversation: '編輯標題',
	chatArchiveConversation: '封存對話',
	chatUnarchiveConversation: '取消封存',
	chatArchived: '已封存',
	chatNoArchivedConversations: '暫無已封存的對話',
	chatArchiveBusy: '請先處理這段對話中正在執行的工作和排隊訊息。',
	chatArchiveUnsaved: '這段對話沒有可封存的訊息。',
	chatArchiveError: '無法更新對話的封存狀態。',
	chatDeleteConversation: '刪除對話',
	chatCopyConversationId: '複製對話ID',
	chatCopyConversationPath: '複製對話路徑',
	chatOpenConversationFolder: '開啟對話資料夾',
	chatConversationFolderUnavailable: '無法開啟對話所在的資料夾。',
	chatDeleteConfirm: '永久刪除「{title}」及其全部訊息？刪除後無法復原。如果開著這段對話的側聊，它也會關閉，未送出的側聊草稿將遺失。',
	chatRemovalNeverAsk: '不再詢問',
	confirmChatRemoval: '刪除或封存對話前詢問',
	confirmChatRemovalDescription: '刪除或封存對話前先彈窗確認。關閉後點擊刪除或封存會直接執行。',
	chatRenameError: '無法儲存對話標題。',
	chatDeleteError: '無法刪除對話。',
	chatNewTab: '新建分頁',
	chatTabs: '對話分頁',
	chatCloseTab: '關閉分頁',
	chatMoreTabs: '更多分頁',
	chatTabRunning: '執行中',
	chatTabAttention: '需要處理',
	chatTabError: '工作失敗',
	chatUntitled: '未命名對話',
	chatLoadingHistory: '正在載入對話…',
	chatNoSavedConversations: '暫無已儲存的對話',
	chatHistoryError: '無法載入已儲存的對話。',
	chatInterrupted: '已中斷',
	chatLastStep: '上次停在',
	chatStepStarting: '準備任務',
	chatStepModel: '等待模型回覆',
	chatStepTool: '正在處理工具請求',
	chatStepApproval: '等待你確認',
	chatStepResult: '已收到工具結果',
	chatModelMissing: '請先在設定裡選擇模型。',
	chatGoalReviewDisclosure: '需要判斷時，相關證據會傳給本次模型另行複核，計入用量。',
	chatSubmitDisclosure: '提交會向 {provider} 傳送目前的指令，也可能附上對話紀錄和工具讀取的資料。',
	chatModelChanged: '模型已更換。請確認傳送對象，再提交任務。',
	chatStop: '停止任務',
	chatResume: '繼續任務',
	chatResumeReview: '查看續做資料',
	chatResumeAddress: '傳送地址',
	chatResumeDisclosure: '續做使用已儲存的任務。下方是第一個請求的內容。任務繼續後，還可能將本對話的其他紀錄和新取得的資料傳送到同一地址。',
	chatResumeScope: '原任務附上的檔案和資料夾',
	chatResumeContents: '第一個請求將傳送的內容',
	chatResumeRules: '任務規則',
	chatRunning: '執行中',
	chatReconnecting: '正在重新連線至模型服務',
	chatMcpWaiting: '正在等待外部工具服務重新連線',
	chatMcpTimedOut: '部分外部工具服務重新連線逾時，本次暫缺',
	chatMcpUnavailable: '部分外部工具服務暫不可用，本次暫缺',
	chatMcpRecovered: '外部工具服務已恢復連線',
	chatMcpReasonDisabled: '已停用',
	chatMcpReasonRevoked: '權限已撤銷',
	chatMcpReasonAuth: '需要登入',
	chatMcpReasonFailed: '連線故障',
	chatMcpReasonChanged: '定義或連線已變更',
	chatMcpReasonTimedOut: '逾時後仍在重新連線',
	chatMcpReasonRecovered: '已恢復連線',
	chatMcpReasonSeparator: '、',
	chatWaitingForConnection: '模型服務尚未恢復，已保留任務進度',
	chatRetryConnection: '重試連線',
	chatStopped: '已停止',
	chatFailed: '任務失敗',
	chatRunLimit: '任務提前結束',
	chatDeliveryUnverified: '尚未確認完成',
	chatTurn: '輪次',
	chatYou: '你',
	chatAssistant: '助理',
	chatSubagentReport: '任務結果',
	chatTranscript: '對話訊息',
	chatEmptyHeading: '有什麼可以幫你？',
	chatExpandMessage: '展開訊息',
	chatCollapseMessage: '收起訊息',
	chatLatest: '回到最新訊息',
	chatTurnNavigator: '對話跳轉',
	chatHeadingNavigator: '標題跳轉',
	chatJumpToTurn: '跳轉到第 {n} 輪',
	chatThinking: '思考',
	chatThinkingPending: '思考中…',
	chatThinkingDuration: '思考了 {n} 秒',
	chatResolved: '已解決',
	chatTimelineApproval: '等待核准',
	chatMailboxWaiting: '等待子助手來信',
	chatSubagentQueued: '排隊中',
	chatSubagentAwaitingReport: '等待主動交稿',
	chatTimelineAutoReview: 'AI 審核中',
	chatTimelineWaitingConnection: '等待重新連線',
	chatTimelineContextRetry: '正在縮短對話記錄並重試',
	chatTimelineUsage: '{n} tok',
	chatToolGroupRead: '讀取了 {count} 個檔案',
	chatToolGroupSearch: '搜尋了 {count} 次',
	chatToolGroupEdit: '修改了 {count} 次',
	chatToolGroupWrite: '寫入了 {count} 個檔案',
	chatToolGroupRun: '執行了 {count} 條指令',
	chatToolGroupGeneric: '呼叫了 {name} {count} 次',
	chatOpenToolTarget: '開啟 {target}',
	chatResponding: '正在回覆…',
	chatWorkingThinking: '正在思考…',
	chatWorkingSeconds: '{s}秒',
	chatWorkingMinutes: '{m}分{s}秒',
	chatWorkingHours: '{h}時{m}分{s}秒',
	chatCopyReply: '複製回覆',
	chatCitationUnavailable: '無法開啟這篇來源筆記。',
	chatCopiedReply: '已複製回覆',
	chatCopyFailed: '無法複製回覆',
	chatToolArguments: '呼叫參數',
	chatToolOutput: '工具輸出',
	chatSkillLoaded: '已載入技能 {name}',
	chatSkillResourceRead: '已讀取技能資料（{name}）',
	chatSkillReading: '正在讀取技能…',
	chatSkillFailed: '讀取技能失敗',
	chatSkillContent: '技能內容',
	chatSkillResource: '技能資料',
	chatSkillTask: '任務描述',
	chatSkillNoTask: '本次未提供任務描述。',
	chatSkillUnavailable: '無法還原當時讀取的技能內容。',
	chatSkillUnknown: '未知技能',
	chatShellRecentOutput: '最近輸出',
	chatShellRecentErrors: '最近錯誤輸出',
	chatBackgroundJobs: '背景任務',
	chatBackgroundRunning: '執行中',
	chatBackgroundStopping: '正在停止',
	chatBackgroundCountOne: '{count} 個背景任務',
	chatBackgroundCountOther: '{count} 個背景任務',
	chatBackgroundSectionLive: '進行中',
	chatBackgroundSettledCount: '已結束 {count}',
	chatBackgroundClear: '清空',
	chatBackgroundExpand: '展開 {label} 的即時輸出',
	chatBackgroundCollapse: '收起 {label} 的即時輸出',
	chatBackgroundStop: '停止任務 {label}',
	chatBackgroundConfirm: '再次點擊確認停止',
	chatBackgroundConfirmAction: '確認停止',
	chatBackgroundStopFailed: '無法停止背景任務。',
	chatBackgroundStopFailedLabel: '停止失敗',
	chatBackgroundExitCode: '退出碼 {code}',
	chatBackgroundDurationSeconds: '{seconds}秒',
	chatBackgroundDurationMinutes: '{minutes}分{seconds}秒',
	chatBackgroundDurationHours: '{hours}小時{minutes}分',
	chatBackgroundDurationLive: '已執行 {duration}',
	chatBackgroundDurationDone: '耗時 {duration}',
	chatBackgroundNoOutput: '（無輸出）',
	chatBackgroundOutput: '輸出',
	chatBackgroundLoadFailed: '無法讀取已儲存的背景任務。',
	chatBackgroundSaveFailed: '這項背景任務的結果未能儲存。',
	chatBackgroundRetrySave: '重試儲存',
	chatBackgroundReadSaveFailed: '未能記下已讀狀態。',
	chatBackgroundApproval: '此命令將在背景執行。你可以按任務編號查看輸出或停止任務。',
	chatToolSkipped: '已跳過',
	chatShellNotApproved: '未執行（未批准）',
	chatShellNotRun: '未執行',
	chatShellReview: { approved: 'AI 審核通過', denied: 'AI 審核未批准', incomplete: 'AI 審核未完成' },
	chatShellStatus: { success: '成功', failed: '失敗', 'timed-out': '逾時', stopped: '手動停止', 'start-failed': '啟動失敗' },
	chatToolNoChanges: '請求取代的內容沒有差別',
	chatToolMoreText: '查看已記錄的全文',
	chatToolLessText: '收起全文',
	chatApprovalHeading: '等待確認',
	chatApprovalCreate: '建立檔案',
	chatApprovalEdit: '修改檔案',
	chatApprovalAccess: '存取庫外資料',
	chatApprovalPathDisclosure: '允許後，只能在這次操作中存取這個位置。',
	chatApprovalLabel: '需要權限',
	chatApprovalAllow: '允許',
	chatApprovalAllowDetail: '僅允許這一次',
	chatApprovalAlways: '始終允許此命令',
	chatApprovalAlwaysDetail: '僅記住此工作區、目錄、直譯器、沙箱及執行選項下的完整命令',
	chatApprovalAllowSwitch: '允許，並切換為',
	chatApprovalSwitchDetail: '用於本輪後續工具和此對話的新輪次。',
	chatApprovalDenyDetail: '這次先拒絕',
	chatApprovalTellModel: '告訴模型接下來應該怎麼做…',
	chatApprovalTellPlaceholder: '輸入你希望模型接下來做的事',
	chatApprovalKeyboardHint: '使用 Tab / 上下鍵選擇，按 Enter 確認',
	chatApprovalConfirm: '確認',
	chatWorkingFolder: '工作目錄',
	chatShellDisclosure: '確認後，命令可依你的電腦帳戶權限讀取和寫入庫外檔案，也可連網。工作目錄只決定命令從哪裡開始執行。',
	chatBefore: '修改前',
	chatAfter: '修改後',
	chatDiffChanges: '變更內容',
	chatDiffOldLine: '原行',
	chatDiffNewLine: '新行',
	chatDiffRemoved: '刪除',
	chatDiffAdded: '新增',
	chatDiffNoNewline: '文末無換行',
	chatDiffEmpty: '空檔案',
	chatDiffFullText: '查看全文',
	chatDiffFullPreview: '變更較大，請核對下方完整的原文和新內容。',
	chatCommand: '執行命令',
	chatVaultReference: '筆記／資料夾',
	chatAddActiveNote: '新增使用中的筆記',
	chatCopyMessage: '複製',
	chatMessageCopied: '已複製',
	chatEditFromHere: '從這則編輯',
	chatCancelEdit: '取消',
	chatForkReply: '分支',
	chatForkFailed: '無法建立對話分支。',
	sideChatOpen: '開啟側聊',
	sideChatTitle: '側聊',
	chatConversationMessageFrom: '由 Scribe Ai 從另一個聊天發出',
	chatLinkedDeleted: '聊天已刪除',
	chatLinkedArchived: '聊天已封存',
	chatLinkedWaiting: '等待回覆…',
	chatLinkedSent: '已向聊天傳送訊息',
	chatLinkedSending: '正在向聊天傳送訊息',
	chatLinkedSendFailed: '訊息未送達',
	sideChatAskSelection: '在側聊中提問',
	sideChatClose: '關閉側聊',
	sideChatPlaceholder: '輸入側聊問題',
	sideChatOpenFailed: '無法在右側邊欄開啟側聊。',
	queueCount: '{n} 則排隊訊息',
	queueSending: '傳送中…',
	queueEnterHint: '在輸入框按 Enter 可將訊息加入佇列。',
	queueImage: '排隊訊息圖片',
	queueFile: '排隊檔案 {name}',
	queueEdit: '編輯排隊訊息',
	queueSave: '儲存排隊訊息',
	queueCancel: '取消編輯',
	queueDelete: '刪除排隊訊息',
	queueReorder: '調整排隊訊息順序',
	queueMoveUp: '上移',
	queueMoveDown: '下移',
	queueReorderFailed: '調整排隊順序失敗，請重試。',
	queueSteer: '插話傳送',
	queueSteerUnavailable: '僅執行中可插話傳送',
	queueSelectionUnavailable: '選取文字問答已停用，請移出佇列。',
	queueSideChat: '在側聊提問',
	queueActionPending: '這則訊息的操作正在處理…',
	queueMessageChanged: '這則排隊訊息已變更。',
	queueEditAttachment: '包含非文字內容，暫不支援編輯',
	queueEditFailed: '編輯失敗：這則訊息可能已經開始傳送。',
	queueDeleteFailed: '刪除失敗：這則訊息可能已經開始傳送。',
	queueSteerFailed: '插話傳送失敗，請重試。',
	queueResume: '繼續佇列',
	queueSendFailed: '無法儲存排隊訊息。',
	queueStartFailed: '無法開始下一則排隊訊息，請重新繼續佇列。',
	sideChatBusy: '側聊正在回答，請等它答完後再試。',
	sideChatExternalFolder: '側聊一次只能讀取手動附上的庫外檔案，無法轉交庫外資料夾。',
	chatProcessSummary: '{messages} 步 · {tools} 次工具呼叫',
	chatProcessFailed: '{failed} 次失敗',
	chatProcessFiles: '修改 {files} 個檔案',
	chatActivitySummary: '{rounds} 輪 · {messages} 步',
	chatSpeedValue: '{n} tok/秒',
	chatActivityStats: '對話活動',
	chatModelDuration: '模型耗時',
	chatToolDuration: '工具耗時',
	chatFirstDelta: '平均首字延遲',
	chatSpeed: '輸出速度',
	chatMetricSeconds: '{s} 秒',
	chatMetricMinutes: '{m} 分 {s} 秒',
	chatSessionUsage: '對話用量',
	chatRunUsage: '本次任務用量',
	chatProviderModel: '服務商／模型',
	chatCacheHit: '快取命中',
	chatUncachedInput: '未命中輸入',
	chatCacheRead: '快取讀取',
	chatCacheWrite: '快取寫入',
	chatOutputTokens: '輸出',
	chatUsageRequests: '模型請求次數',
	chatMainRequests: '工作模型請求',
	chatReviewRequests: '審核請求',
	chatSummaryRequests: '摘要請求',
	chatRetryRequests: '其中重試',
	chatContextUsed: '{n}%',
	chatContextStats: '上下文已用 {n}%',
	chatContextCategories: {
		mcpTools: 'MCP工具', systemTools: '系統工具', systemPrompt: '系統提示', memoryFiles: '記憶檔案',
		skills: '技能', mcpInstructions: 'MCP 伺服器說明', messages: '訊息',
		reserve: '自動壓縮緩衝區', available: '可用空間',
	},
	chatContextCompaction: '上下文壓縮',
	chatContextCompacted: '已壓縮',
	chatCompactionReason: '最近一次壓縮的原因',
	chatCompactionReasons: { budget: '傳送內容接近上限', overflow: '模型回報傳送內容超出上限' },
	chatCompactionDroppedHistory: '省略的歷史訊息',
	chatCompactionDroppedCurrent: '省略的任務內訊息',
	chatCompactionShortenedTools: '縮短的工具結果',
	chatCompactionSummary: '摘要狀態',
	chatCompactionSummaries: { none: '未產生', saved: '已產生並儲存', reused: '已重複使用', failed: '產生失敗' },
	chatCompactionThrough: '任務摘要涵蓋到',
	chatCompactionMessage: '第 {n} 則紀錄',
	chatPromptTokens: '提示詞 tok 總數',
	chatWindowCapacity: '模型視窗容量',
	chatRemainingCapacity: '剩餘容量',
	chatMetricsRunning: '任務正在執行。',
	chatApprove: '僅允許本次',
	chatDeny: '拒絕',
};

export function uiText(): UiText {
	return selectUiText([EN, ZH_CN, ZH_TW])();
}

export function thinkingLabel(text: UiText, level: string): string {
	return isBuiltInThinkingLevel(level) ? text.thinkingLevelNames[level] : level;
}
