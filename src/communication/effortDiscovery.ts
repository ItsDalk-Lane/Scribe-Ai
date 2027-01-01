import { spec, type EffortRecord } from './effortDocuments';

export interface EffortSite {
	provider: string;
	endpoint: string;
	protocol: 'openai-completions' | 'openai-responses';
	origin: string;
}

// 已核实的整站迁移。运行时禁止跟随重定向，公开目录也不能自行授权新的跨站地址。
const movedSites = new Map([['https://docs.x.ai', 'https://docs.grok.com']]);
const prefixes = ['docs', 'api-docs', 'developers', 'developer', 'dev', 'platform', 'inference-docs'];

/** 只由内置官方 API 推导允许的文档主机，不从用户地址或目录推导信任范围。 */
export function officialEffortSite(provider: string, endpoint: string, protocol: string, doc: string): EffortSite | undefined {
	if (protocol !== 'openai-completions' && protocol !== 'openai-responses') return;
	const service = URL.parse(endpoint);
	const site = URL.parse(doc);
	if (!service || !site || [service, site].some(url => url.protocol !== 'https:' || url.username || url.password
		|| url.port || url.search || url.hash || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/u.test(url.hostname))) return;
	const domain = service.hostname.replace(/^(?:api|inference|integrate|router)\./u, '');
	if (!domain.includes('.') || (service.hostname !== site.hostname && !prefixes.some(p => site.hostname === p + '.' + domain))) return;
	return { provider, endpoint, protocol, origin: movedSites.get(site.origin) ?? site.origin };
}

export const indexPath = '/llms.txt';
export function effortPath(path: unknown): path is string {
	return typeof path === 'string' && /^\/(?:[a-z0-9-]+\/){0,7}(?:reasoning|thinking)(?:-(?:effort|levels|mode|models))?\.md$/u.test(path)
		&& !/\/(?:examples?|cookbook|fine-tuning|agents?|training|evals?|tutorials?|blog|legacy|archive)\//u.test(path);
}

/** 只认同源的公开说明页。缓存只保留相对路径，读回时再次检查。 */
export function indexPaths(markdown: string, origin: string): string[] | undefined {
	const paths = new Set<string>();
	let listed = false;
	for (const [, href] of markdown.matchAll(/^[*-] \[[^\]\n]+\]\(([^)\s]+)\)/gmu)) {
		if (!href) continue;
		listed = true;
		const path = href.startsWith(origin + '/') ? href.slice(origin.length) : href;
		if (effortPath(path)) paths.add(path);
	}
	if (!listed) return;
	// 不截取可能互相矛盾的一组页面。超出范围时只短期记住本次没有可用的索引。
	return paths.size <= 3 ? [...paths] : [];
}

function cells(line: string) {
	return line.slice(1, -1).split('|').map(value => value.trim()
		.replace(/^\*\*([^*]+)\*\*$/u, '$1')
		.replace(/\x60([^\x60]+)\x60/gu, '$1')
		.replace(/"([a-z]+)"/gu, '$1'));
}

function columns(names: string[], heading: string) {
	const fields = names.map(field => field.toLowerCase());
	// 同义表头也可能重复。例如同时给出 Default 和 Default level 时不能只读第一列。
	const indices = (matches: (name: string) => boolean) => fields.flatMap((field, i) => matches(field) ? [i] : []);
	const ids = indices(name => /^(?:model id|api (?:string|id)|模型 id|模型标识)$/u.test(name));
	const models = ids.length ? ids : indices(name => /^(?:model|模型)$/u.test(name));
	const defaults = indices(name => /^(?:default(?: effort| level| reasoning effort)?|默认(?:值|档位)?)$/u.test(name));
	const levels = indices(name => /^(?:(?:supported )?(?:reasoning|thinking)[ ._](?:effort|levels?)|reasoning parameter|推理(?:档位|强度))$/u.test(name)
		|| (/^(?:(?:supported )?(?:levels|efforts)|levels supported|支持的档位)$/u.test(name)
			&& /^(?:reasoning|thinking)(?: (?:effort|levels))?$|^推理(?:档位|强度)$/iu.test(heading)));
	if (models.length !== 1 || levels.length !== 1 || defaults.length > 1
		|| fields.some(field => /\b(?:mapping|alias|example|recommendation|recommended)\b|建议|映射|示例/iu.test(field))) return;
	return { model: models[0]!, levels: levels[0]!, defaults: defaults[0], label: fields[levels[0]!] };
}

function rowRecord(values: string[], keys: NonNullable<ReturnType<typeof columns>>, parameter: string, declared: boolean) {
	const { model, levels, defaults, label } = keys;
	const field = values[levels] ?? '';
	const prefix = /^(reasoning[._]effort)\s*:\s*/iu.exec(field);
	if (!prefix && label !== parameter && !declared) return [];
	if ((prefix && prefix[1] !== parameter) || (label === 'reasoning parameter' && !prefix)
		|| (label && /^reasoning[._]effort$/u.test(label) && label !== parameter)) return [];
	if (/\b(?:maps?|mapped|alias|ignored|fallback|agent count|deprecated|unsupported|disabled by default|recommended|treated as)\b|映射|已弃用|不支持|推荐/iu.test(values.join(' '))) return [];
	const options: string[] = [];
	const marked: string[] = [];
	for (const entry of field.slice(prefix?.[0].length ?? 0).split(/\s*[,/、，]\s*/u)) {
		const item = /^([a-z]+)(?:\s*(\((?:the )?default\)|[（(]默认[）)]))?$/iu.exec(entry);
		if (!item?.[1] || options.includes(item[1])) return [];
		options.push(item[1]);
		if (item[2]) marked.push(item[1]);
	}
	if (defaults !== undefined) marked.push(values[defaults] ?? '');
	return spec(values[model], options, marked);
}

/** 按表头而非厂商解释每行。代码示例、无默认值、重复型号和含糊的自由文本均不作证据。 */
export function effortTables(page: string, protocol: EffortSite['protocol']): EffortRecord[] {
	const parameter = protocol === 'openai-responses' ? 'reasoning.effort' : 'reasoning_effort';
	const rows: EffortRecord[] = [];
	const lines = page.replace(/<!--[\s\S]*?(?:-->|$)/gu, '').split('\n');
	let heading = '', fence = '', declared = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? '';
		const marker = /^\s*(\x60{3,}|~{3,})/u.exec(line)?.[1];
		if (marker) {
			declared = false;
			if (!fence) fence = marker;
			else if (line.trim() === fence) fence = '';
			continue;
		}
		if (fence) continue;
		if (line.startsWith('#')) {
			heading = line.replace(/^#+ +/u, '').trim();
			declared = false;
		}
		if (!line.startsWith('|') && line.trim()) declared = line.includes('\x60' + parameter + '\x60')
			&& !/unsupported|not supported|deprecated|不支持|弃用/iu.test(line);
		const separator = lines[i + 1] ?? '';
		if (!line.startsWith('|') || !line.endsWith('|') || !/^\|(?:\s*:?-+:?\s*\|)+$/u.test(separator)
			|| /\b(?:examples?|training|fine-tuning|deprecated|legacy)\b|示例|训练|已弃用/iu.test(heading)) continue;
		const names = cells(line);
		const keys = columns(names, heading);
		if (!keys || cells(separator).length !== names.length) continue;
		i++;
		while (lines[i + 1]?.startsWith('|') && lines[i + 1]?.endsWith('|')) {
			const values = cells(lines[++i] ?? '');
			if (values.length === names.length) rows.push(...rowRecord(values, keys, parameter, declared));
		}
		declared = false;
	}
	return rows;
}
