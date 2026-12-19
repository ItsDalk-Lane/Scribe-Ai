import { stateSearch } from './calculationScale';

// 用途只影响说明和示例，不决定可用接口、执行路径或直接交付资格。
// 只有声明 source 时才有 data。回执只记录执行过的能力名，不采集参数或中间数据。
const capabilities = {
	index: {
		match: /关联|连接|对照|查表|联结|映射|匹配|唯一键|\b(?:joins?|lookup|match|link|unique key)\b/iu,
		usage: 'data.index(rows,key) → Map of unique rows (duplicates fail)',
		example: 'const byId=data.index(rows,"id"); byId.has(id) → boolean, byId.get(id) → row or undefined',
		rule: 'Build unique lookups with data.index before joining. Match key types. For required matches use data.assert(byId.has(id),"missing key"). For optional matches handle misses as requested. Never pass a record to assert.',
	},
	field: {
		match: /别名|同义|大小写|字段名|列名|表头|\b(?:aliases|alias|headers?|case.insensitive|column names?)\b/iu,
		usage: 'Use row.key for known fields. Only for aliases data.field(row,...aliases) ignores case/spaces/_/-, ambiguous fails',
		example: 'data.field(x,"a","b")',
		rule: 'Use data.field for variant headers only.',
	},
	items: {
		match: /嵌套|子项|展开|数组|\b(?:nested|flatten|arrays?)\b/iu,
		usage: 'data.items(rowsArray,...path) flattens required fields across an array of parents',
		example: 'data.items(rows,"a","b")',
		rule: 'data.items returns children only. If grouping by a parent key, group parents before flattening inside each group.',
	},
	group: {
		match: /分组|同一|按[^。\n]{1,24}(?:汇总|分别|统计)|每(?:个|种|组|类)|各自|\b(?:group(?:ed|ing)?|per|each)\b/iu,
		usage: 'data.group(rows,key) → Map of arrays',
		example: 'for(const [k,xs] of data.group(rows,r=>r.k)){...}',
		rule: 'Use data.group instead of building a Map of arrays by hand. For joined fields group matched results after lookup. Keep a direct accumulator if only scalar totals are needed and groups would waste memory.',
	},
	select: {
		match: /并列|择优|同分|优先|其次|次选|最[优佳]|选[取出][^。！\n]{0,48}最[大小多少高低长短先]|\b(?:best|optimi[sz]e|ties?|tied|tie.break\w*|least|lowest|highest|largest|smallest|minimi[sz]e|maximi[sz]e)\b/iu,
		usage: 'data.select(rows,...keyFns) → {items,counts} for ONE contest. items = final winners, counts[i] = ties through key i. Minimize each key (negate for max), strings/arrays lexicographic',
		example: 'const {items,counts}=data.select(xs,x=>-x.a,x=>x.b,x=>x.c); counts[i] counts ties after keys 0..i',
		rule: 'Pass ALL eligible competitors directly to data.select, one key per priority. Read each tie count from counts and winners from items. No separate optimum scan. Use sort for full ordering.',
	},
	selector: {
		match: /组合|候选|搜索|路径|枚举|分配|方案|排列|\b(?:combinations?|candidates?|paths?|search|enumerate|assignments?)\b/iu,
		usage: 'data.selector(...keyFns) for streams, add(row) then finish()',
		example: 'const pick=data.selector(x=>x.a,x=>-x.b); /* in the loop: pick.add(candidate) */ const {items,counts}=pick.finish();',
		rule: 'For small bounded search use a direct loop with one data.selector instead of storing, sorting or hand-comparing candidates. For large work group by typed lookup keys, preserve multiplicity and rank only necessary contenders. Array keys compare lexicographically. Return only requested counts.',
	},
	assert: {
		match: /断言|校验|检查|核验|验证|\b(?:assert|validate|verify|check)\b/iu,
		usage: 'data.assert(boolean,message) requires true',
		example: 'data.assert(ok,"reason")',
		rule: 'Use data.assert for critical assumptions.',
	},
};

export type CalculationMethod = keyof typeof capabilities;
export const calculationMethods = Object.keys(capabilities) as CalculationMethod[];
export const calculationUsage = calculationMethods.map(name => capabilities[name].usage).join('. ') + '. For group/index, key is a field name or a scalar function. Use identical types for keys and lookups. Convert arithmetic keys to numbers BEFORE grouping. Preserve identifier strings.';

export const manualCalculationUsage = 'For exactly one integer field per text file, await tools.IntegerStats({path,pattern,field}) returns sum/min/max, tied file paths and exceptions. Check complete.';

export function calculationGuide(instruction: string) {
	// 按状态递推时，逐条记录择优会丢失后续仍需要的候选。只推荐可安全组合的操作。
	const generated = stateSearch(instruction);
	const relevant = calculationMethods.filter(name => !(generated && (name === 'select' || name === 'selector'))
		&& capabilities[name].match.test(instruction)
		&& (name !== 'selector' || capabilities.select.match.test(instruction)));
	// 生成候选和已持有数组是两种用法。只示范一种，避免先收集再枚举、重复排名。
	const streamed = relevant.includes('selector');
	const groupedChoice = relevant.includes('group') && relevant.includes('select');
	const nestedChoice = groupedChoice && !streamed && relevant.includes('items');
	const suggested = relevant.filter(name => !(streamed && name === 'select'));
	// 把分区键与排序键分开。展示组合用法时仍保留其他独立方法的示例。
	const examples = suggested.flatMap(name => {
		if (nestedChoice && name === 'items') return [];
		if (nestedChoice && name === 'group') return ['For a parent key: for(const [k,parents] of data.group(rows,"k")){const xs=data.items(parents,"children").filter(x=>x.ok);const {items,counts}=data.select(xs,x=>-x.a,x=>x.b)}'];
		if (groupedChoice && !streamed && name === 'select') return [];
		if (name === 'group' && !groupedChoice && relevant.includes('index')) return ['For a lookup-side key: const matched=facts.filter(r=>byId.has(r.id)); for(const [k,xs] of data.group(matched,r=>byId.get(r.id).k)){...}'];
		if (groupedChoice && !streamed && name === 'group') return ['for(const [k,xs] of data.group(rows,"k")){const {items,counts}=data.select(xs,x=>-x.a,x=>x.b)} counts[i] counts ties after keys 0..i'];
		return [capabilities[name].example];
	});
	const rules = suggested.map(name => capabilities[name].rule);
	if (generated) rules.push('Optimize over complete alternatives, preserving multiplicity. Prefer simple enumeration when bounded and small.');
	if (groupedChoice) {
		rules.push('For a winner per group, select INSIDE each group. A grouping key is never a priority.');
	}
	return {
		examples: examples.join('. '),
		guidance: (suggested.length ? 'Reuse matching built-ins before writing custom JS. ' : '') + rules.join(' '),
	};
}

// 只引用已经授权展示的统一顶层字段，不把样本值、路径或推断出的关系写进可执行代码。
export function nestedArrayHint(table: string, shape: unknown) {
	if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return;
	const paths = Object.keys(shape).filter(key => Array.isArray((shape as Record<string, unknown>)[key]));
	const key = paths.length === 1 && paths[0];
	if (!key || !/^[\p{L}_][\p{L}\p{N}_]{0,39}$/u.test(key)) return;
	return ' To flatten across all parents only, use data.items(data.tables.' + table + ',' + JSON.stringify(key) + ').';
}
