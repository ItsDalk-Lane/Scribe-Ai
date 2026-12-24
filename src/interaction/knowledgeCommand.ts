export interface KnowledgeCommandQuery {
	query: string;
	mode?: 'fast' | 'deep';
	/** 问题在原始参数文本中的起始位置，用于沿用技能提及偏移。 */
	start: number;
}

/** 解析 `/knowledge [fast|deep] <问题>`；没有问题时返回 undefined，等待用户补充。 */
export function parseKnowledgeQuery(args: string): KnowledgeCommandQuery | undefined {
	const trimmed = args.trim();
	if (!trimmed) return undefined;
	const leading = args.search(/\S/u);
	const start = leading < 0 ? 0 : leading;
	const match = /^(deep|fast)(?:\s+([\s\S]+))?$/iu.exec(trimmed);
	if (match) {
		const rest = match[2] ?? '';
		const query = rest.trim();
		if (!query) return undefined;
		const afterMode = trimmed.slice(match[1]!.length);
		const whitespace = afterMode.length - afterMode.trimStart().length;
		return {
			query,
			mode: match[1]!.toLowerCase() === 'deep' ? 'deep' : 'fast',
			start: start + match[1]!.length + whitespace,
		};
	}
	return { query: trimmed, start };
}