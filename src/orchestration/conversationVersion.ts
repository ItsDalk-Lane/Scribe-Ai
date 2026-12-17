import type { ConversationSummary } from '../types';

// 版本只随交给调用方的那一行存活，不进入 API 回执、持久化数据或下一次列表。
const versions = new WeakMap<ConversationSummary, string>();

export function recordConversationVersion(row: ConversationSummary, version: string) {
	// 正文和独立目标可能同时存在，两者都属于操作时看到的版本。
	versions.set(row, (versions.get(row) ?? '') + version);
}

export function withConversationMetadata(row: ConversationSummary, changes: Partial<Pick<ConversationSummary, 'title' | 'archived'>>) {
	const updated = { ...row, ...changes };
	const version = versions.get(row);
	if (version !== undefined) versions.set(updated, version);
	return updated;
}

export function sameConversation(current: ConversationSummary | undefined, expected: ConversationSummary) {
	return current !== undefined && current.id === expected.id && current.title === expected.title && current.kind === expected.kind
		&& current.archived === expected.archived && current.workspacePath === expected.workspacePath
		&& current.updatedAt === expected.updatedAt && current.status === expected.status
		&& current.latestReply === expected.latestReply
		&& (!versions.has(expected) || versions.get(current) === versions.get(expected));
}

export function mergeSummary(rows: ConversationSummary[], id: string, next?: ConversationSummary) {
	const index = rows.findIndex(row => row.id === id);
	const previous = rows[index];
	if (!previous && !next) return rows;
	if (next && sameConversation(previous, next) && previous?.unreadResult === next.unreadResult) return rows;
	const result = rows.slice();
	if (previous && next && previous.updatedAt === next.updatedAt) {
		result[index] = next;
		return result;
	}
	if (previous) result.splice(index, 1);
	if (next) {
		const at = result.findIndex(row => row.updatedAt < next.updatedAt
			|| (row.updatedAt === next.updatedAt && row.id.localeCompare(next.id) > 0));
		result.splice(at < 0 ? result.length : at, 0, next);
	}
	return result;
}
