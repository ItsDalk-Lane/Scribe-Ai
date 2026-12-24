export {
	MemoryError,
	MemoryConflictError,
	type MemoryCategory,
	type MemoryStatus,
	type MemoryScope,
	type MemorySourceKind,
	type MemorySourceRef,
	type ModelChoice,
	type MemoryEvidence,
	type MemoryExperience,
	type MemoryEntry,
	type MemoryContentInput,
	type MemorySaveInput,
	type MemoryUpdatePatch,
	type MemoryWriteExpectation,
	type MemoryQuery,
	type MemoryChangeSet,
	type MemoryWithdrawResult,
	type MemoryErrorCode,
} from './types';

export {
	DEFAULT_MEMORY_ROOT,
	MEMORY_PRIVATE_DIRECTORY,
	MEMORY_MARKER_KEY,
	MEMORY_MARKER_VERSION,
	ENTRY_ID_PATTERN,
	WORKSPACE_SCOPE_ID_PATTERN,
	safeMemoryRelativePath,
	validateMemoryRoot,
	validateEntryId,
	validateScope,
	normalizeWorkspacePath,
	normalizeMemoryRootList,
	workspaceScopeId,
	workspaceScope,
	assertCategoryScope,
	scopeDirectory,
	memoryEntryPath,
	parseMemoryPath,
	isWithinMemoryRoot,
	shouldExcludeMemoryFromNoteIndex,
	memoryIndexExclusion,
} from './paths';

export {
	parseMemoryMarkdown,
	serializeMemoryMarkdown,
	coreHashOf,
	sha256Text,
	type MemoryEntryContent,
} from './markdown';

export {
	createMemoryFileDrive,
	createMemoryVaultDrive,
	type MemoryDrive,
	type MemoryFileText,
	type MemoryVaultFile,
	type MemoryVaultLike,
} from './drive';

export {
	createFileMemoryJournal,
	createMemoryJournalStore,
	emptyJournalState,
	journalCursor,
	validateJournalState,
	type MemoryJournalStore,
	type MemoryJournalState,
	type MemoryLocation,
	type MemoryTombstone,
	type MemoryExclusion,
	type MemoryUndoRecord,
	type MemoryPendingOperation,
} from './journal';

export {
	createConversationSourceRef,
	checkConversationSource,
	type ConversationSourceCheck,
	evidenceKey,
	independentSourceKey,
	activeEvidence,
	independentSourceCount,
	mergeEvidence,
	normalizeEvidence,
	sanitizeSourceRef,
	type ConversationSourceQuery,
	type ConversationSourceStore,
} from './sources';

export {
	openMemoryStore,
	type MemoryStore,
	type MemoryStoreOptions,
} from './store';
export {
	DEFAULT_MEMORY_SETTINGS,
	DEFAULT_MEMORY_RETROSPECTIVE_SETTINGS,
	DEFAULT_MEMORY_CONSOLIDATION_SETTINGS,
	DEFAULT_MEMORY_RECALL_SETTINGS,
	normalizeMemorySettings,
	normalizeMemoryRetrospectiveSettings,
	normalizeMemoryConsolidationSettings,
	normalizeMemoryRecallSettings,
	memoryRoots,
	planMemoryRootChange,
	setMemoryEnabled,
	updateMemoryRetrospectiveSettings,
	updateMemoryRecallSettings,
	updateMemoryConsolidationSettings,
	sameMemoryModelChoice,
	type MemorySettings,
	type MemoryRetrospectiveSettings,
	type MemoryConsolidationSettings,
	type MemoryRecallSettings,
} from './settings';

export {
	RECALL_ABSOLUTE,
	RECALL_RELATIVE,
	RECALL_LIMIT,
	memoryTokens,
	entrySearchText,
	entryConclusion,
	lexicalScore,
	rankMemoryEntries,
	nearDuplicateMemory,
	cosineSimilarity,
	type ScoredMemory,
	type RankingOptions,
} from './search';

export {
	RESIDENT_BUDGETS,
	MEMORY_REMINDER_INTRO,
	estimateMemoryTokens,
	buildResidentMemory,
	fitMemoryReminder,
	memoryReminderMessage,
	memoryRef,
	memoryTrace,
	type MemoryEntryRef,
	type MemoryTrace,
	type ResidentMemoryResult,
	type FitReminderOptions,
	type FitReminderResult,
} from './render';

export {
	createLocalMemoryEmbedder,
	memoryEmbeddingText,
	memoryContentHash,
	memoryVectorKey,
	MemoryVectorIndex,
	type MemoryEmbedder,
} from './vector';

export {
	createLongTermMemoryService,
	memoryWorkspacePath,
	type LongTermMemoryService,
	type LongTermMemoryServiceOptions,
	type MemoryRun,
	type MemoryRecallInput,
	type MemoryValidationOptions,
	type MemorySearchProjection,
	type StoredMemoryAnchor,
	type MaterializedMemoryAnchor,
	type ExplicitMemoryReadRequest,
	type ExplicitMemoryReadResult,
} from './runtime';

export {
	type MemorySourceAuthorizer,
	type MemorySourceDecision,
	type MemorySourceSnapshot,
} from './sourceAccess';

export {
	memoryRecipientBinding,
	freezeMemoryGrant,
} from './grant';

export {
	analyzeUserMemoryInstruction,
	isTemporaryMemoryInstruction,
	isDurableMemoryInstruction,
	quoteAppearsInInstruction,
	performExplicitMemoryWrite,
	saveMemoryCandidate,
	type ExplicitMemoryAction,
	type ExplicitMemoryWriteInput,
	type ExplicitMemoryWriteRequest,
	type ExplicitMemoryWriteResult,
	type MemoryCandidateSaveInput,
} from './writes';

export {
	createMemoryRetrospectiveService,
	withMemoryCommitObserver,
	type MemoryRetrospectiveService,
	type MemoryRetrospectiveServiceOptions,
	type MemoryRetrospectiveStatus,
	type RetrospectiveHistoryRequest,
	type RetrospectiveHistoryPreview,
	type RetrospectiveHistoryPreviewItem,
	type RetrospectiveHistoryEnqueueResult,
	type RetrospectiveCommitEntry,
	type RetrospectiveConversationReader,
	type RetrospectiveConversationSnapshot,
	type RetrospectiveModels,
} from './retrospective';

export {
	createFileRetrospectiveStateStore,
	createMemoryRetrospectiveStateStore,
	emptyRetrospectiveState,
	validateRetrospectiveState,
	type MemoryRetrospectiveState,
	type MemoryRetrospectiveStateStore,
	type RetrospectiveJob,
	type RetrospectiveDiagnostic,
	type RetrospectiveUsage,
} from './retrospectiveState';

export {
	SKILL_SUGGESTION_MIN_INDEPENDENT_SOURCES,
	INDUCTION_MIN_INDEPENDENT_SOURCES,
	SUGGESTION_TTL_MS,
	CONSOLIDATION_CHANGE_LIMIT,
	emptyConsolidationState,
	validateConsolidationState,
	pruneConsolidationState,
	createFileConsolidationStateStore,
	createMemoryConsolidationStateStore,
	type MemorySuggestionKind,
	type MemorySuggestionStatus,
	type MemoryEntryRef as ConsolidationEntryRef,
	type MemoryDraft,
	type MemoryDiffField,
	type MemoryDiffPreview,
	type SkillSuggestionTarget,
	type MemorySuggestion,
	type MemoryMergeRecord,
	type MemoryChangeType,
	type MemoryChangeEvent,
	type MemoryConsolidationState,
	type MemoryConsolidationStateStore,
} from './consolidationState';

export {
	createMemoryConsolidationService,
	type MemoryConsolidationService,
	type MemoryConsolidationServiceOptions,
	type ConsolidationRunResult,
	type SuggestionListOptions,
	type SuggestionListResult,
	type SuggestionConfirmRequest,
	type SuggestionConfirmResult,
	type SuggestionConfirmFailureReason,
	type SuggestionActionResult,
	type UndoMergeResult,
	type ConsolidationChangesOptions,
	type ConsolidationChangesResult,
	type ConsolidationStatus,
	type ConsolidationCleanupResult,
} from './consolidation';

export {
	createMemoryConsolidationTrigger,
	type MemoryConsolidationTrigger,
	type MemoryConsolidationTriggerOptions,
} from './consolidationTrigger';

export {
	createMemorySkillPort,
	MemorySkillPortConflictError,
	type MemorySkillPort,
	type MemorySkillDraftReview,
	type MemorySkillReviewRequest,
	type MemorySkillReviewResult,
	type MemorySkillTargetSummary,
	type SkillPortConflictCode,
} from './skillPort';

export {
	previewLegacyTopics,
	importLegacyTopics,
	type LegacyTopicPreview,
	type LegacyTopicScan,
	type LegacyImportResult,
} from './legacyImport';

export {
	memoryContentHash as memoryConsolidationHash,
	memoryDraftFromEntry,
	memoryDraftHash,
	buildMemoryDiff,
	suggestSkillName,
	validateSkillDraft,
} from './consolidationRules';
