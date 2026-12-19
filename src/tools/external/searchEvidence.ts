import { browserRequest } from '../toolDiscovery';

/** 页面操作用搜索定位入口。资料检索保留较长的证据，两个模式都能从原结果展开。 */
export function searchBudget(instruction: string) {
	return browserRequest(instruction) === 'focus' && !/研究|比较|对比|综合|引用|综述|多来源|\b(?:research|compare|citations?|sources)\b/iu.test(instruction)
		? 1_600 : 6_000;
}

function excerpt(chars: string[], limit: number, terms: string[]): string {
	if (chars.length <= limit) return chars.join('');
	const text = chars.join('').toLowerCase();
	let start = 0;
	for (const term of terms) {
		const index = text.indexOf(term);
		if (index < 0) continue;
		const position = [...text.slice(0, index)].length;
		start = Math.max(0, Math.min(position - Math.floor(limit / 3), chars.length - limit));
		break;
	}
	return (start > 0 ? '…' : '') + chars.slice(start, start + limit).join('') + (start + limit < chars.length ? '…' : '');
}

export function searchPreview<T extends { summary: string }>(query: string, rows: T[], totalChars = 6_000) {
	const lengths = rows.map(row => [...row.summary]);
	const size = lengths.reduce((sum, chars) => sum + chars.length, 0);
	if (size <= totalChars) return;
	// 短摘要用不完的额度由长摘要共享，优先保留命中查询短语的连续原文。
	const terms = query.toLowerCase().replace(/(?:^|\s)-?(?:site|lang|after|before):\S+/gu, ' ')
		.match(/"[^"]+"|[\p{L}\p{N}]{2,}/gu)?.map(token => token.replace(/"/gu, '')).sort((a, b) => b.length - a.length) ?? [];
	const ordered = lengths.map(chars => chars.length).sort((a, b) => a - b);
	let amount = totalChars;
	let cap = totalChars;
	for (const [index, length] of ordered.entries()) {
		cap = Math.floor(amount / (rows.length - index));
		if (length > cap) break;
		amount -= length;
	}
	const shortened: number[] = [];
	const results = rows.map((row, i) => {
		const chars = lengths[i]!;
		if (chars.length <= cap) return row;
		shortened.push(i + 1);
		return { ...row, summary: excerpt(chars, cap, terms) };
	});
	return { results, shortened, hint: 'shortened lists 1-based excerpt indices. Use the original query with expand:[index] in this task to expand cached summaries without network access.' };
}
