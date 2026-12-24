import type { PromptSection } from './promptXml';

/** 子 Agent 目录按行记录条目；每行由条目内容本身标识，用于增量追加与撤销/变更时逐条复核。 */
export const agentLines = (text?: string): string[] => text
	? text.split('\n').map((line) => line.trimEnd()).filter(Boolean)
	: [];

/** 只保留当前仍存在的条目，其余条目撤下，不改写仍有效的旧条目。 */
export function filterAgentsSection(section: PromptSection, current: ReadonlySet<string>): PromptSection | null {
	if (section.tag !== 'available-subagents') return section;
	const lines = agentLines(section.text).filter((line) => current.has(line));
	return lines.length ? { ...section, text: lines.join('\n') } : null;
}

/** 相对已交付过的条目，这次只需追加的新增或改版条目。 */
export function agentsUpdateLines(currentText: string | undefined, recorded: readonly PromptSection[]): string[] {
	const current = agentLines(currentText);
	if (!current.length) return [];
	const delivered = new Set(recorded.flatMap((section) => agentLines(section.text)));
	return current.filter((line) => !delivered.has(line));
}
