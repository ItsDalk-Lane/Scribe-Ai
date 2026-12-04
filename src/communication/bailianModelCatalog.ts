import type { ModelCatalogDetails, ModelCatalogModelType, ModelCatalogResult, Transport } from '../types';
import { BAILIAN_TOKEN_PLAN_BASE_URL } from './extraProviders';

const TYPES: ReadonlyMap<string, ModelCatalogModelType> = new Map([
	['文本生成', 'text'], ['图片生成', 'image'], ['视频生成', 'video'], ['语音合成', 'speech-synthesis'],
	['语音识别', 'speech-recognition'], ['实时语音对话', 'audio'],
]);

function readPlanModels(markdown: string): Map<string, ModelCatalogDetails> {
	const details = new Map<string, ModelCatalogDetails>();
	// The help center's Markdown export uses HTML tables inside this section.
	const section = markdown.split(/^## 支持的模型(?:[ \t]+<[^\n]*>)?[ \t]*$/mu)[1]?.split(/^## /mu, 1)[0] ?? '';
	for (const [, title, table] of section.matchAll(/<Tab title="([^"]+)">([\s\S]*?)<\/Tab>/gu)) {
		if (!table || !/模型\s*ID/u.test(table) || !table.includes('模型能力')) continue;
		for (const [row] of table.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gu)) {
			const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gu)].map(([, cell]) => cell!.replace(/<[^>]*>/gu, ' ').trim());
			const id = /^([\w][\w./-]*)(?:\s*（|$)/u.exec(cells[0] ?? '')?.[1];
			if (!id || cells.length !== 2) continue;
			const labels = new Set(cells[1]!.split(/[、\s]+/u));
			const type = title === '领域模型' ? 'other' : [...labels].map((label) => TYPES.get(label)).find(Boolean);
			if (!type) continue;
			details.set(id, { type, ...(labels.has('推理模型') && { reasoning: true }),
				...(type === 'text' && labels.has('视觉理解') && { inputModalities: ['text', 'image'] }) });
		}
	}
	if (![...details.values()].some(({ type }) => type === 'text')) throw new Error('Invalid Bailian Token Plan model tables');
	return details;
}

/** Public plan documentation can enrich any ID returned by the account. Without the account list, offer only the common models. */
export async function fetchBailianTokenPlanCatalog(providerId: string, baseUrl: string, protocol: string,
	fetch: Transport['fetch'], signal: AbortSignal): Promise<ModelCatalogResult | undefined> {
	if (providerId !== 'bailian-token-plan' || baseUrl !== BAILIAN_TOKEN_PLAN_BASE_URL || protocol !== 'openai-completions') return;
	const read = async (edition: string) => {
		const response = await fetch(new URL(`https://help.aliyun.com/zh/model-studio/token-plan-${edition}-overview.md`), {
			headers: { accept: 'text/markdown' }, redirect: 'error', signal,
		});
		if (response.ok && /^text\/markdown\b/iu.test(response.headers.get('content-type') ?? '')) return readPlanModels(await response.text());
		await response.body?.cancel();
		return undefined;
	};
	const [personal, team] = await Promise.all(['personal', 'team'].map((edition) => read(edition).catch(() => undefined)));
	signal.throwIfAborted();
	if (!personal && !team) return;
	const details = new Map([...personal ?? [], ...team ?? []]);
	const common = [...personal ?? []].filter(([id, { type }]) => team?.get(id)?.type === type);
	return { source: 'docs', models: common.filter(([, { type }]) => type === 'text').map(([id]) => id),
		specializedModels: common.filter(([, { type }]) => type !== 'text').map(([id]) => id), details };
}
