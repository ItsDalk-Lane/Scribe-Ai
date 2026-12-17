import type { MatchCursor, ToolContext, ToolResult } from '../../types';

type Page = Parameters<NonNullable<ToolContext['programmaticSearchPage']>>[0];
type Gap = { tool: string; step: number; nextOffset?: number; checkpoint?: MatchCursor };

function queryKey(tool: string, args: Record<string, unknown>) {
	return tool + JSON.stringify(Object.entries(args).filter(([field]) => field !== 'offset')
		.sort(([a], [b]) => a.localeCompare(b)));
}

/** 沙盒外独立记录未取完的页。只允许同一查询的正确续页消除缺口，脚本返回值不能代替覆盖信息。 */
export function readCoverage() {
	const gaps = new Map<string, Gap>();
	const visited = new Set<string>();
	let failed = 0;
	return {
		matchCursor(input: unknown) {
			const args = input as Record<string, unknown>;
			if (!args.offset) return;
			const prior = gaps.get(queryKey('MatchLines', args));
			return prior?.nextOffset === args.offset ? prior.checkpoint : undefined;
		},
		observe(tool: string, step: number, input: unknown, result: ToolResult, page?: Page, matches?: ToolContext['programmaticMatches']) {
			if (matches?.resume && !matches.verified) {
				throw new Error('按行续页时匹配内容、文件或可见范围发生变化，请从第一页重新核验。');
			}
			if (result.isError) { failed++; return; }
			const args = input as Record<string, unknown>;
			const read = tool === 'Read';
			// 用户指定的小范围读取按该范围判断。额外的字节截断必须另行标明。
			const nextOffset = page?.nextOffset;
			const clipped = result.execution?.truncated || page?.partial || (page && !page.complete && nextOffset === undefined)
				|| (read && !page);
			if (clipped) gaps.set('partial-' + step, { tool, step });
			if (page || read) {
				const key = queryKey(tool, args);
				const offset = typeof args.offset === 'number' ? args.offset : read ? 1 : 0;
				if (tool === 'SearchPages' || tool === 'MatchLines') {
					// 顺序取证只记本次查询的下一页。重查第一页时不沿用上一批已经访问过的页。
					const prior = gaps.get(key);
					const expected = prior?.nextOffset ?? 0;
					if (offset !== 0 && offset !== expected) {
						if (!prior) gaps.set(key, { tool, step, nextOffset: 0 });
						return nextOffset;
					}
					if (nextOffset === undefined) gaps.delete(key);
					else gaps.set(key, { tool, step, nextOffset, checkpoint: matches?.next });
					return nextOffset;
				}
				const id = key + ':' + offset;
				visited.add(id);
				gaps.delete(id);
				if (nextOffset !== undefined && !visited.has(key + ':' + nextOffset)) {
					gaps.set(key + ':' + nextOffset, { tool, step, nextOffset });
				}
			}
			return nextOffset;
		},
		summary() {
			if (!failed && !gaps.size) return;
			// 每次只返回前五处缺口。文件身份与定位信息留在工具内部。
			const pending: Gap[] = [];
			for (const { tool, step, nextOffset } of gaps.values()) {
				pending.push({ tool, step, ...(nextOffset !== undefined && { nextOffset }) });
				if (pending.length === 5) break;
			}
			return { failed, gaps: gaps.size, pending,
				guidance: pending.some(gap => gap.tool === 'SearchPages')
					? '存在失败、截断或未读完的页。SearchPages 请从头用 for await 遍历，其他查询用 offset=nextOffset 继续。'
					: '存在失败、截断或未读完的页。全量结论前先补查。同一查询用 offset=nextOffset 继续。' };
		},
	};
}
