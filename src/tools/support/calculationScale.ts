import type { ParsedData } from './structuredData';

const subset = /子集|幂集|可选可不选|\b(?:subsets?|power set|take or skip)\b/iu;
const permutation = /全排列|\bpermutations?\b/iu;

export function stateSearch(text: string) {
	return subset.test(text) || permutation.test(text)
		|| /动态规划|状态转移|最短路|最小代价|\b(?:dynamic programming|state transitions?|shortest paths?)\b/iu.test(text);
}

// 比较的是候选数量，不是文件字节数，也不是沙箱的硬性限额。
// 估计只提供给模型选择算法，不能用来跳过输入、截断搜索或判定答案正确。
export function workEstimate(text: string, n: number, partitions?: number[]) {
	if (!Number.isSafeInteger(n) || n < 1) return '';
	const sizes = partitions ?? [n];
	let cost: number;
	let basis: string;
	if (subset.test(text)) {
		basis = 'subsets';
		cost = sizes.reduce((sum, size) => sum + 2 ** size, 0);
	} else if (permutation.test(text)) {
		basis = 'permutations';
		cost = 0;
		for (const size of sizes) {
			let factorial = 1;
			for (let i = 2; i <= size && Number.isSafeInteger(factorial); i++) factorial *= i;
			cost += factorial;
		}
	} else if (/有序对|有序组合|笛卡尔积|\b(?:ordered pairs?|cartesian product)\b/iu.test(text)) return '';
	else if (/三元组|三数组合|\b(?:triples|triplets)\b/iu.test(text)) {
		basis = 'unordered triples';
		cost = sizes.reduce((sum, size) => sum + size * (size - 1) * (size - 2) / 6, 0);
	} else if (/两两|配对|成对|每对|二元组|(?:选|取|找)(?:择|出)?两|\bpairs?\b/iu.test(text)) {
		basis = 'unordered pairs';
		cost = sizes.reduce((sum, size) => sum + size * (size - 1) / 2, 0);
	} else return '';
	const estimate = Number.isSafeInteger(cost) ? String(cost) : '>9e15';
	let plan = 'Prefer an exact scan with bounded memory or compact states.';
	if (!cost) plan = 'Check actual sizes.';
	else if (cost <= 4096) plan = 'Use a simple exact loop or traversal at this scale. Avoid indexing or state machinery unless it simplifies the code.';
	else if (cost > 100_000) plan = stateSearch(text)
		? 'Avoid enumeration. Compare work per stage × reachable states. Merge equivalent states with multiplicity or prune exactly.'
		: 'Avoid full cross products. If lookup keys exist use data.group once and reuse buckets for counts and selection.';
	if (!Number.isSafeInteger(cost)) plan += ' If counts may exceed safe integers, use BigInt internally and return safe numbers or exact decimal text.';
	return ' At n=' + n + (partitions ? ' within groups' : '') + ', ' + basis + '=' + estimate + ' before filters. ' + plan;
}

const fieldName = /^[\p{L}_][\p{L}\p{N}_]{0,39}$/u;

// 同形状的已授权预览合并后计量。原始值只用于计数，不列出样例、极值、分组名称或额外的列名。
export function observedScale(instruction: string, firstRecord: unknown) {
	const fields = firstRecord && typeof firstRecord === 'object' && !Array.isArray(firstRecord)
		? Object.keys(firstRecord).filter(key => fieldName.test(key)).slice(0, 12) : [];
	const nested = fields.filter(key => Array.isArray((firstRecord as Record<string, unknown>)[key])).slice(0, 3);
	const mentioned = fields.filter(key => instruction.includes(key) && !nested.includes(key)).slice(0, 6);
	const arrays = new Map(nested.map(key => [key, 0]));
	const integers = new Set(mentioned);
	const numericStrings = new Set<string>();
	// 只统计用户指定的分区列，避免把度量值的去重数当作分组大小。
	const partitionKeys = mentioned.filter(key => new RegExp('(?:按|以|每个?|各|组内|\\b(?:group(?:ed)? by|per|each)\\s+)\\s*' + key
		+ '(?![a-zA-Z0-9_])', 'iu').test(instruction));
	const groups = new Map(partitionKeys.map(key => [key, new Map<unknown, number>()]));
	let count = 0;
	return {
		add(data: ParsedData) {
			for (const { value } of data.rows) {
				count++;
				const row = value as Record<string, unknown> | null;
				for (const [key, total] of arrays) {
					const a = row?.[key];
					if (Array.isArray(a)) arrays.set(key, total + a.length);
					else arrays.delete(key);
				}
				for (const key of integers) {
					const raw = row?.[key];
					const v = typeof raw === 'string' && /^(?:0|[1-9]\d*)$/u.test(raw) ? Number(raw) : raw;
					if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) integers.delete(key);
					else if (typeof raw === 'string') numericStrings.add(key);
				}
				for (const [key, bins] of groups) {
					const v = row?.[key];
					if ((typeof v !== 'string' && typeof v !== 'number') || bins.size >= 256 && !bins.has(v)) {
						groups.delete(key);
					} else bins.set(v, (bins.get(v) ?? 0) + 1);
				}
			}
		},
		describe(singleShape = true) {
			if (!count) return '';
			const lines: string[] = [];
			if (arrays.size) lines.push('Nested item totals ' + JSON.stringify(Object.fromEntries(arrays)));
			const numeric = [...integers].filter(key => numericStrings.has(key));
			const plain = [...integers].filter(key => !numericStrings.has(key));
			if (numeric.length) lines.push('Numeric strings in ' + numeric.join(',') + '. Convert with Number before arithmetic, comparisons or numeric grouping. Keep IDs as strings');
			if (plain.length) lines.push('Nonnegative integers ' + plain.join(','));
			const grouped = partitionKeys.length > 0 || /分组|每组|组内|按[^。\n]{1,32}分别|\b(?:group|per group|each group)\b/iu.test(instruction);
			const partitions = grouped ? [...groups].filter(([, bins]) => bins.size < count) : [];
			for (const [key, bins] of partitions.slice(0, 2)) {
				lines.push(key + ' has ' + bins.size + ' distinct values, largest group ' + Math.max(...bins.values()));
			}
			// 粒度不明时只列观测值，避免把父行、分区或不同来源误当作同一候选集合。
			const partition = partitions.length === 1 ? partitions[0] : undefined;
			const estimate = singleShape && !nested.length && (!grouped || partition)
				? workEstimate(instruction, count, partition && [...partition[1].values()]) : '';
			return (lines.length ? ' ' + lines.join('. ') + '.' : '')
				+ (estimate && partition ? ' If grouped by ' + partition[0] + ',' : '') + estimate;
		},
	};
}
