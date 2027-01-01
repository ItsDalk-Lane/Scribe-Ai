/** 维护脚本和手动刷新共用的纯解析器。索引只接受官方目录内的公开路径。 */
export const effortDocuments = {
	google: 'https://aistudio.google.com/docs/thinking.md',
	cerebras: 'https://inference-docs.cerebras.ai/capabilities/reasoning.md',
	groq: 'https://console.groq.com/docs/reasoning.md',
	openai: 'https://developers.openai.com/api/docs/models.md',
};
export const effortNames = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const effortModelId = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/u;

export interface EffortRecord {
	model: string;
	supported: string[];
	original: string;
	required?: boolean;
}

export function spec(model: string | undefined, options: string[], defaults: string[], required = false): EffortRecord[] {
	if (!model || !effortModelId.test(model) || defaults.length !== 1) return [];
	const original = defaults[0];
	if (!original || !options.includes(original) || !options.every(x => effortNames.includes(x) || ['none', 'default'].includes(x))) return [];
	const supported = effortNames.filter(level => options.includes(level));
	return supported.length ? [{ model, supported, original, ...(required && { required }) }] : [];
}

export function googleEfforts(page: string): EffortRecord[] {
	// 只取官方离散档位表。预算、图像生成和关闭状态不用于建议文本推理档位。
	const table = page.split('| Model | Default Thinking | Levels Supported |')[1]?.split('\n\n')[0] ?? '';
	return [...table.matchAll(/^\| ([a-z0-9.-]+) \| On \(([a-z]+)\) \| ([a-z, ]+) \|$/gmu)]
		.flatMap(([, model, original = '', options = '']) => /image|nano-banana/u.test(model ?? '') ? [] : spec(model, options.split(', '), [original]));
}

export function cerebrasEfforts(page: string): EffortRecord[] {
	return page.split(/^### /mu).slice(1).flatMap(section => {
		const model = /^\[\x60([a-z0-9.-]+)\x60\]\(https:\/\/inference-docs\.cerebras\.ai\//mu.exec(section)?.[1];
		const table = section.split('| Value | Behavior |')[1]?.split('\n\n')[0] ?? '';
		const options: string[] = [], defaults: string[] = [];
		for (const [, cell = '', description = ''] of table.matchAll(/^\| (.+?) \| (.+?) \|$/gmu)) {
			if (/not supported|equivalently/iu.test(description)) continue;
			const values = [...cell.matchAll(/\x60([a-z]+)\x60/gu)].map(m => m[1] ?? '');
			options.push(...values);
			if (cell.endsWith(' (default)')) defaults.push(...values);
		}
		return spec(model, options, defaults, section.includes('always enables reasoning'));
	});
}

export function groqEfforts(page: string): EffortRecord[] {
	return page.split(/^### /mu).filter(section => section.startsWith('[Options for Reasoning Effort (')).flatMap(section => {
		const ids = [...section.matchAll(/https:\/\/console\.groq\.com\/docs\/model\/([a-z0-9./_-]+)\)/gu)];
		if (ids.length !== 1) return [];
		const options: string[] = [], defaults: string[] = [];
		for (const [, value = '', description = ''] of section.matchAll(/^\| ([a-z]+) +\| (.+?) *\|$/gmu)) {
			options.push(value);
			if (/this is the default\b|^use the default behavior/iu.test(description)) defaults.push(value);
		}
		return spec(ids[0]?.[1], options, defaults, /always reasons/u.test(section));
	});
}

export function openaiEfforts(page: string, id: string): EffortRecord[] {
	if (!page.includes('Model ID: `' + id + '`') || !/^- Output modalities: text$/mu.test(page)) return [];
	const clean = page.replaceAll('`', '');
	const matches = [...clean.matchAll(/reasoning\.effort supports:?\s+([a-z,()\s]+)\./giu)];
	if (matches.length !== 1) return [];
	const options = (matches[0]?.[1] ?? '').replace(/\s+/gu, ' ').split(/, (?:and )?| and /u);
	const defaults = options.filter(s => s.endsWith(' (default)')).map(s => s.split(' ')[0] ?? '');
	const snapshot = /^- Default snapshot: ([a-z0-9.-]+)$/mu.exec(clean)?.[1];
	const alias = /^The ([a-z0-9.-]+) alias routes requests to /mu.exec(clean)?.[1];
	return [...new Set([id, snapshot, alias])].flatMap(model =>
		spec(model, options.map(s => s.replace(/ \(default\)$/u, '')), defaults));
}

export function openaiPageIds(index: string): string[] {
	return [...new Set([...index.matchAll(/\]\(\/api\/docs\/models\/([a-z0-9.-]+)\.md\)/gu)]
		.map(m => m[1] ?? '').filter(id => id !== 'all' && effortModelId.test(id)))].sort();
}
