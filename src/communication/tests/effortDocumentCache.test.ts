import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelCatalogDetails, Transport } from '../../types';
import { createPublicCatalogCache } from '../publicCatalogCache';
import { fillDocumentEfforts } from '../providerCapabilityEvidence';
import { readEffortSite } from '../modelCatalog';
import { effortTables, indexPaths } from '../effortDiscovery';

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

const google = 'https://generativelanguage.googleapis.com/v1beta';
const protocol = 'google-generative-ai';
const table = ['| Model | Default Thinking | Levels Supported |', '| - | - | - |',
	'| example | On (high) | low, high |', '| other | On (medium) | low, medium |'].join('\n');
const markdown = (text: string) => new Response(text, { headers: { 'content-type': 'text/markdown' } });

void test('公开文档按服务商、地址、协议与完整型号匹配，禁止补入未列型号、空列表、冲突和非文本模型', async () => {
	const cache = createPublicCatalogCache();
	let hits = 0;
	const fetch: Transport['fetch'] = async () => { hits++; return markdown(table); };
	const blocked: ModelCatalogDetails[] = [{ type: 'embedding' }, { reasoning: false }, { connectionProtocol: 'openai-responses' },
		{ supportedEfforts: [] }, { reportedThinkingLevels: [] }, { evidence: { supportedEfforts: { source: 'provider', conflict: true } } },
		{ supportedEfforts: ['medium'], defaultEffort: 'medium' }];
	for (const detail of blocked) {
		const data = new Map([['example', detail]]);
		await fillDocumentEfforts('google', google, protocol, ['example'], data, cache, fetch);
		assert.equal(data.get('example'), detail);
	}
	const data = new Map<string, ModelCatalogDetails>();
	await fillDocumentEfforts('google', google + '/proxy', protocol, ['example'], data, cache, fetch);
	await fillDocumentEfforts('google', google, 'openai-completions', ['example'], data, cache, fetch);
	await fillDocumentEfforts('gateway', google, protocol, ['example'], data, cache, fetch);
	assert.equal(hits, 0);
	data.set('example', { supportedEfforts: ['high'], evidence: { supportedEfforts: { source: 'provider' } } });
	await fillDocumentEfforts('google', google, protocol, ['example', 'example-copy'], data, cache, fetch);
	assert.deepEqual([...data.keys()], ['example']);
	assert.deepEqual(data.get('example')?.supportedEfforts, ['high']);
	assert.equal(data.get('example')?.defaultEffort, 'high');
	assert.equal(data.get('example')?.evidence?.supportedEfforts?.source, 'provider');
	data.set('other', { defaultEffort: 'medium' });
	await fillDocumentEfforts('google', google, protocol, ['other'], data, cache, fetch);
	assert.deepEqual(data.get('other')?.supportedEfforts, ['low', 'medium']);
	data.set('example', { defaultEffort: 'off' });
	await fillDocumentEfforts('google', google, protocol, ['example'], data, cache, fetch);
	assert.equal(data.get('example')?.supportedEfforts, undefined);
	assert.equal(hits, 1);
});

void test('分页面来源只读取官方索引列出的匹配项。快照须实证，私有名字绝不拼进网址，空结果短期复用', async () => {
	let now = Date.now();
	const cache = createPublicCatalogCache({ now: () => now });
	const root = 'https://developers.openai.com/api/docs/models';
	const urls: string[] = [];
	const pages = new Map([
		[root + '.md', '[A](/api/docs/models/example.md) [B](/api/docs/models/unknown.md) [C](/api/docs/models/not-listed.md) [D](https://example.invalid/x.md)'],
		[root + '/example.md', ['Model ID: `example`', 'Reasoning.effort supports: low, medium (default), high.',
			'- Output modalities: text', '- Default snapshot: `example-2099-01-01`'].join('\n')],
		[root + '/unknown.md', 'Model ID: `unknown`\n- Output modalities: text'],
	]);
	const fetch: Transport['fetch'] = async input => {
		const url = new Request(input).url;
		urls.push(url);
		return markdown(pages.get(url) ?? '');
	};
	const refresh = async () => {
		const result = new Map<string, ModelCatalogDetails>();
		await fillDocumentEfforts('openai', 'https://api.openai.com/v1', 'openai-responses',
			['example-2099-01-01', 'example-2099-02-02', 'unknown', 'private-name', '../../path', 'x'], result, cache, fetch);
		assert.deepEqual([...result.keys()], ['example-2099-01-01']);
		assert.equal(result.get('example-2099-01-01')?.defaultEffort, 'medium');
	};
	await refresh();
	await refresh();
	assert.deepEqual(urls, [...pages.keys()]);
	now += 86400000;
	await refresh();
	assert.deepEqual(urls.slice(3), [root + '.md', root + '/unknown.md']);
});

void test('没有核实当前路由的同名资料不得阻止补查，也不能把公开菜单里额外的低档当作官网支持', async () => {
	const cache = createPublicCatalogCache();
	const other = { source: 'pi' as const, effortRoute: JSON.stringify(['google', google + '/proxy', protocol, 'example']) };
	const data = new Map<string, ModelCatalogDetails>([['example', {
		supportedEfforts: ['minimal', 'low'], defaultEffort: 'low',
		evidence: { supportedEfforts: other, defaultEffort: other },
	}], ['other', {
		supportedEfforts: ['minimal', 'low', 'medium'],
		evidence: { supportedEfforts: { source: 'pi', effortRoute: JSON.stringify(['google', google, protocol, 'other']) } },
	}]]);
	await fillDocumentEfforts('google', google, protocol, ['example', 'other'], data, cache, async () => markdown(table));
	assert.equal(data.get('example')?.defaultEffort, 'high');
	assert.deepEqual(data.get('example')?.supportedEfforts, ['low', 'high']);
	assert.deepEqual(data.get('other')?.supportedEfforts, ['low', 'medium']);
	assert.equal(data.get('other')?.defaultEffort, 'medium');
});

void test('共用同一份文档时可单独取消，最后一位取消则停止下载，不缓存被取消的结果', async () => {
	const cache = createPublicCatalogCache();
	let hits = 0;
	const ready = deferred<AbortSignal>(), result = deferred<Response>();
	const fetch: Transport['fetch'] = async (_, init) => {
		hits++;
		ready.resolve(init!.signal!);
		return result.promise;
	};
	const controller = new AbortController();
	const get = (signal?: AbortSignal) => cache.efforts!.lookup('google', new Set(['example']), fetch, signal);
	const first = get(controller.signal);
	const second = get();
	const signal = await ready.promise;
	controller.abort();
	await assert.rejects(first, { name: 'AbortError' });
	assert.equal(signal.aborted, false);
	result.resolve(markdown(table));
	assert.equal((await second).get('example')?.original, 'high');
	assert.equal(hits, 1);
	cache.clear();
	const active = deferred<AbortSignal>();
	const another = new AbortController();
	const pending = cache.efforts!.lookup('google', new Set(['example']), async (_, init) => {
		active.resolve(init!.signal!);
		return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('cancelled'))));
	}, another.signal);
	const last = await active.promise;
	another.abort();
	await assert.rejects(pending, { name: 'AbortError' });
	assert.equal(last.aborted, true);
	assert.equal((await cache.efforts!.lookup('google', new Set(['example']), async () => markdown(table))).size, 1);
});

void test('无效缓存、超限、冒充文档、重复或网络错误都不产生默认值，短期不重试，恢复后可补查', async () => {
	for (const invalid of [() => markdown(table + '\n| example | On (low) | low, high |'),
		() => markdown('x'.repeat(524289) + table), () => new Response(table, { headers: { 'content-type': 'text/html' } }),
		() => markdown('Login'), () => { throw new Error('offline'); }]) {
		let hits = 0, now = Date.now();
		const cache = createPublicCatalogCache({
			now: () => now,
			files: { read: async () => undefined, write: async () => {}, maintain: async () => {},
				readEfforts: async () => [{ key: 'google', checked: now, rows: [{ model: 'example', supported: ['fake'], original: 'fake' }] }],
				writeEfforts: async () => { throw new Error('disk full'); } },
		});
		const get = () => cache.efforts!.lookup('google', new Set(['example']), async () => ++hits === 1 ? invalid() : markdown(table));
		assert.equal((await get()).size, 0);
		assert.equal((await get()).size, 0);
		assert.equal(hits, 1);
		now += 15 * 60000;
		assert.equal((await get()).get('example')?.original, 'high');
		assert.equal((await get()).size, 1);
		assert.equal(hits, 2);
	}
});

const chat = 'openai-completions';
const responses = 'openai-responses';
function siteFor(id: string, api = chat, doc = 'https://docs.' + id + '.test/models', extra = {}) {
	const baseUrl = 'https://api.' + id + '.test/v1';
	return readEffortSite(id, { [id]: { id, doc, api: baseUrl, ...extra } }, baseUrl, api);
}

void test('两种未登记服务商共用官方索引与表格发现，型号区分大小写，账户外条目不进入目录，重建缓存零补查', async () => {
	let saved: unknown;
	const options = { files: { read: async () => undefined, write: async () => {}, maintain: async () => {},
		readEfforts: async () => saved, writeEfforts: async (data: unknown) => { saved = data; } } };
	const visited: string[] = [];
	const fetch: Transport['fetch'] = async (url, init) => {
		const req = new Request(url, init);
		visited.push(req.url);
		assert.equal(req.redirect, 'error');
		assert.equal(req.credentials, 'omit');
		const headers: string[] = [];
		req.headers.forEach((_, name) => headers.push(name));
		assert.deepEqual(headers, ['accept']);
		if (req.url.endsWith('/llms.txt')) return markdown([
			'- [Other](https://elsewhere.test/guide/reasoning.md)',
			'- [Example](/examples/reasoning.md)',
			'- [Secret](/docs/secret.md)',
			'- [Alt](/guide/reasoning.md?token=x)',
			'- [Reasoning](' + new URL(req.url).origin + '/guide/reasoning.md)',
			'- [Thinking](/guide/reasoning.md)',
		].join('\n'));
		return markdown(req.url.includes('alpha') ? ['## Reasoning effort', 'The `reasoning_effort` parameter controls depth.', '| Model | API string | Levels |', '| :- | :- | :- |',
			'| Test | `org/One` | `"low"`, `"high"`, `"max"` (the default) |', '| Second | other | low, high (default) |'].join('\n')
			: ['### Summary table', '| Model | `reasoning` parameter | Behavior |', '|---|---|---|',
				'| `org/One` | `reasoning.effort`: `"low"` / `"medium"` (default) / `"high"` | Controls reasoning depth |'].join('\n'));
	};
	for (let cycle = 0; cycle < 2; cycle++) {
		const cache = createPublicCatalogCache(options);
		for (const id of ['alpha', 'beta']) {
			const api = id === 'alpha' ? chat : responses;
			const data = new Map<string, ModelCatalogDetails>();
			await fillDocumentEfforts(id, 'https://api.' + id + '.test/v1', api, ['org/One', 'org/one', 'private-name'], data,
				cache, fetch, undefined, siteFor(id, api));
			assert.deepEqual([...data.keys()], ['org/One']);
			assert.equal(data.get('org/One')?.defaultEffort, api === chat ? 'max' : 'medium');
			assert.deepEqual(data.get('org/One')?.supportedEfforts, api === chat ? ['low', 'high', 'max'] : ['low', 'medium', 'high']);
			assert.equal(data.get('org/One')?.evidence?.defaultEffort?.source, 'docs');
		}
	}
	assert.deepEqual(visited, ['alpha', 'beta'].flatMap(id => ['/llms.txt', '/guide/reasoning.md'].map(path => 'https://docs.' + id + '.test' + path)));
	assert.doesNotMatch(JSON.stringify(saved), /private-name|elsewhere|Controls reasoning depth|token=/u);
});

void test('文档发现不接受跨站、仿冒地址、不同产品、不同协议和缺少身份依据的目录', () => {
	for (const doc of ['http://docs.alpha.test', 'https://docs.alpha.test.evil.test/', 'https://evil.test@docs.alpha.test',
		'https://docs.alpha.test:8080', 'https://docs.alpha.test/?token=secret', 'https://127.0.0.1', 'https://evil.alpha.test']) {
		assert.equal(siteFor('alpha', chat, doc), undefined);
	}
	for (const extra of [{ id: 'other' }, { api: 'https://api.alpha.test/plan' }, { npm: '@ai-sdk/anthropic' }, { api: undefined }]) {
		assert.equal(siteFor('alpha', chat, undefined, extra), undefined);
	}
	assert.equal(siteFor('alpha', 'anthropic-messages'), undefined);
	assert.ok(siteFor('alpha', chat, undefined, { api: undefined, npm: '@ai-sdk/alpha' }));
});

void test('只接受本协议完整声明。推荐值、异名映射、示例、未指明参数和未知值不能被当作档位', () => {
	const rows = (body: string, label = 'reasoning_effort', heading = '# Reasoning effort') =>
		[heading, '| Model ID | ' + label + ' | Default | Notes |', '|:---|---|---|---|', body].join('\n');
	const row = '| org/Next | low, medium, high | high | text |';
	assert.deepEqual(effortTables(rows(row), chat), [{ model: 'org/Next', supported: ['low', 'medium', 'high'], original: 'high' }]);
	for (const body of [rows(row, 'reasoning.effort'), rows(row, 'Levels'), rows(row, 'reasoning_effort', '# Examples'),
		rows(row).replace('Notes', 'Default effort').replace('text', 'low'), rows(row).replace('Notes', 'API string'),
		rows(row.replace('org/Next', 'org/*Next')), rows(row.replace('text', 'medium maps to high')),
		rows(row.replace('text', 'controls agent count')), rows(row.replace('text', 'high recommended')),
		rows(row.replace('low,', 'low (default),')), rows(row.replace('medium', 'dynamic')),
		rows(row.replace('high | high', 'high | ')), rows(row.replace('high | high', 'high | max')),
		'~~~md\n' + rows(row) + '\n~~~', '<!--\n' + rows(row) + '\n-->']) {
		assert.deepEqual(effortTables(body, chat), [], body);
	}
	assert.deepEqual(effortTables(rows(row), responses), []);
	assert.equal(effortTables(rows(row, 'reasoning.effort'), responses).length, 1);
	assert.deepEqual(indexPaths(['a', 'b', 'c', 'd'].map(s => '- [Doc](/' + s + '/reasoning.md)').join('\n'), 'https://docs.example.test'), []);
});

void test('索引中的跨站地址和缓存污染不能授权外部访问。冲突、页面缺失和服务端档位矛盾均不补默认值', async () => {
	const site = siteFor('alpha')!;
	const root = site.origin;
	const index = ['- [A](/one/reasoning.md)', '- [B](/two/reasoning.md)', '- [C](//evil.test/reasoning.md)',
		'- [D](/%2E%2E/reasoning.md)', '- [E](/path/../reasoning.md)', '- [F](/v1/thinking.md#extra)'].join('\n');
	const page = ['# Effort', '| Model | reasoning_effort | Default |', '| --- | --- | --- |', '| example | low, high | high |'].join('\n');
	let unexpected = 0;
	await fillDocumentEfforts('beta', site.endpoint, chat, ['example'], new Map(), createPublicCatalogCache(),
		async () => { unexpected++; return markdown(index); }, undefined, site);
	assert.equal(unexpected, 0);
	for (const condition of ['missing', 'conflict', 'provider']) {
		const cache = createPublicCatalogCache({ files: {
			read: async () => undefined, write: async () => {}, maintain: async () => {}, writeEfforts: async () => {},
			readEfforts: async () => [{ key: root + '/llms.txt#' + chat, checked: Date.now(), rows: [], index: ['https://evil.test/reasoning.md'] }],
		} });
		const visited: string[] = [];
		const data = new Map<string, ModelCatalogDetails>();
		if (condition === 'provider') data.set('example', {
			supportedEfforts: ['low', 'medium', 'high'], evidence: { supportedEfforts: { source: 'provider' } },
		});
		await fillDocumentEfforts('alpha', site.endpoint, chat, ['example'], data, cache, async input => {
			const url = new Request(input).url;
			visited.push(url);
			if (url.endsWith('llms.txt')) return markdown(index);
			if (url.includes('/one/')) return markdown(page);
			if (condition === 'missing') throw new Error('offline');
			return markdown(condition === 'conflict' ? page.replace('high | high', 'high | low') : '# No applicable declarations');
		}, undefined, site);
		assert.deepEqual(visited, [root + '/llms.txt', root + '/one/reasoning.md', root + '/two/reasoning.md']);
		assert.equal(data.get('example')?.defaultEffort, undefined);
	}
});
