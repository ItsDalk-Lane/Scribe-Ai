import type { ScribeSettings } from '../types';
import { DEFAULT_KNOWLEDGE_SEARCH_LIMIT, MAX_KNOWLEDGE_SEARCH_LIMIT, type KnowledgeSearchMode } from './knowledge';

/** 本地知识库在聊天侧的检索偏好，独立于索引配置保存。 */
export interface KnowledgeRetrievalSettings {
	/** 允许模型在本轮主动检索知识库；关闭后只有明确的界面操作才会查询。 */
	allowModelSearch: boolean;
	/** 模型未指定时采用的检索方式。 */
	defaultMode: KnowledgeSearchMode;
	/** 每次检索返回的结果数量（1–20）。 */
	resultLimit: number;
}

export const DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS: KnowledgeRetrievalSettings = {
	allowModelSearch: true,
	defaultMode: 'fast',
	resultLimit: DEFAULT_KNOWLEDGE_SEARCH_LIMIT,
};

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function normalizeKnowledgeRetrievalSettings(raw: unknown): KnowledgeRetrievalSettings {
	const value = record(raw);
	const limit = value.resultLimit;
	return {
		allowModelSearch: typeof value.allowModelSearch === 'boolean'
			? value.allowModelSearch
			: DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS.allowModelSearch,
		defaultMode: value.defaultMode === 'deep' || value.defaultMode === 'fast'
			? value.defaultMode
			: DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS.defaultMode,
		resultLimit: typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_KNOWLEDGE_SEARCH_LIMIT
			? limit
			: DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS.resultLimit,
	};
}

/** 后续阶段（工具调用、斜杠命令等）从这里读取可持久化的检索偏好。 */
export function readKnowledgeRetrievalSettings(settings: Pick<ScribeSettings, 'knowledge'> | undefined): KnowledgeRetrievalSettings {
	return normalizeKnowledgeRetrievalSettings(settings?.knowledge);
}