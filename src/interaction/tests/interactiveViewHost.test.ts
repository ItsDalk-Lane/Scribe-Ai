import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function loopbackRequest(url: string, method = 'GET'): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(url, { method }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk: string) => { body += chunk; });
			res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
		});
		req.on('error', reject);
		req.end();
	});
}
import type { DiscoveredSkill } from '../../skills/discovery';
import { ensureConversationViewDirectory, viewDirectoryPath } from '../../orchestration/storage/interactiveViews';
import {
	buildInteractiveViewDocument,
	parseVendorManifest,
	parseViewHeight,
	VIEW_HEADER_CSP,
	VIEW_MAX_HEIGHT,
	VIEW_MIN_HEIGHT,
} from '../interactiveViewDocument';
import { createInteractiveViewHost, ViewHostError } from '../interactiveViewHost';

const sampleManifest = JSON.stringify({
	version: 1,
	resources: [
		{ url: 'https://unpkg.com/@floating-ui/core@1.7.3/dist/floating-ui.core.umd.min.js', file: 'floating-ui-core-1.7.3.min.js' },
		{ url: 'https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js', file: 'd3-7.9.0.min.js' },
	],
});

void test('builds view document with visualize stylesheet, theme tokens, vendor rewrites and optional calendar', () => {
	const vendor = parseVendorManifest(sampleManifest);
	const html = buildInteractiveViewDocument({
		fragment: '<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script><viz-calendar></viz-calendar>',
		theme: { mode: 'dark', vars: { '--color-background-primary': 'rgb(30, 30, 30)', '--color-text-primary': 'rgb(220, 220, 220)' } },
		css: ':root { --foreground: var(--color-text-primary); }',
		kitHtml: '<!--__INLINE_VISUALIZATION_FRAGMENT__--><script src="https://unpkg.com/@floating-ui/core@1.7.3/dist/floating-ui.core.umd.min.js"></script>',
		vendor,
		vendorBasePath: '/__scribe__/v/tok/vendor',
		calendarScriptPath: '/__scribe__/v/tok/assets/calendar.js',
	});

	assert.match(html, /^<!doctype html><html data-theme="dark"/u);
	assert.match(html, /color-scheme:dark;--color-background-primary:rgb\(30, 30, 30\)/u);
	assert.match(html, /--visualize-paint-gutter: 5px/u);
	assert.match(html, /src="\/__scribe__\/v\/tok\/vendor\/d3-7\.9\.0\.min\.js"/u);
	assert.match(html, /src="\/__scribe__\/v\/tok\/vendor\/floating-ui-core-1\.7\.3\.min\.js"/u);
	assert.match(html, /src="\/__scribe__\/v\/tok\/assets\/calendar\.js"/u);
	assert.doesNotMatch(html, /__INLINE_VISUALIZATION_FRAGMENT__/u);
	assert.match(html, /connect-src 'none'/u);
	assert.match(html, /https:\/\/cdn\.jsdelivr\.net/u);
	assert.match(html, /window\.zcode=/u);

	const withoutCalendar = buildInteractiveViewDocument({
		fragment: '<div class="card">plain</div>',
		theme: { mode: 'light', vars: {} },
		css: '',
		kitHtml: '',
		vendor,
		vendorBasePath: '/__scribe__/v/tok/vendor',
		calendarScriptPath: '/__scribe__/v/tok/assets/calendar.js',
	});
	assert.doesNotMatch(withoutCalendar, /calendar\.js/u);
});

void test('parses and clamps guest height messages while ignoring unrelated console output', () => {
	assert.equal(parseViewHeight('__scribe_view__ {"type":"height","height":420.2}'), 421);
	assert.equal(parseViewHeight('__scribe_view__ {"type":"height","height":12}'), VIEW_MIN_HEIGHT);
	assert.equal(parseViewHeight('__scribe_view__ {"type":"height","height":99999}'), VIEW_MAX_HEIGHT);
	assert.equal(parseViewHeight('normal log'), undefined);
	assert.equal(parseViewHeight('__scribe_view__ {bad json'), undefined);
});

void test('loopback view host serves token-gated documents and bundled vendor libs and cleans up on release', async (t) => {
	const vault = await mkdtemp(join(tmpdir(), 'scribe-view-host-'));
	t.after(async () => { await rm(vault, { recursive: true, force: true }); });
	const relDir = await ensureConversationViewDirectory(vault, 'conv-host');
	await writeFile(join(viewDirectoryPath(vault, 'conv-host'), 'demo.html'), '<div class="card">Hello</div>', 'utf8');

	const skillFiles: Record<string, string> = {
		'assets/visualize.css': ':root { --foreground: #111; }',
		'assets/visualize.html': '<!--__INLINE_VISUALIZATION_FRAGMENT__--><script src="https://unpkg.com/@floating-ui/core@1.7.3/dist/floating-ui.core.umd.min.js"></script>',
		'assets/vendor/manifest.json': sampleManifest,
		'assets/vendor/floating-ui-core-1.7.3.min.js': 'window.FloatingUICore = {};',
		'assets/vendor/d3-7.9.0.min.js': 'window.d3 = { version: "7.9.0" };',
		'assets/calendar.js': 'window.vizCalendarLoaded = true;',
	};
	let installedSkills: DiscoveredSkill[] = [{
		id: 'managed:visualize',
		name: 'visualize',
		description: 'viz',
		sourceLabel: 'GitHub',
		enabled: true,
		manual: true,
		implicit: true,
	}];

	const host = createInteractiveViewHost(vault, {
		list: async () => installedSkills,
		read: async (_skill: DiscoveredSkill, file = 'SKILL.md') => {
			const content = skillFiles[file];
			if (content === undefined) throw new Error(`missing ${file}`);
			return content;
		},
		subscribe: () => () => {},
	});
	t.after(() => host.dispose());

	const prepared = await host.prepare({
		conversationId: 'conv-host',
		referencePath: `${relDir}/demo.html`,
		theme: { mode: 'light', vars: { '--color-background-primary': 'rgb(255, 255, 255)' } },
	});
	assert.match(prepared.url, /^http:\/\/127\.0\.0\.1:\d+\/__scribe__\/v\/[a-f0-9]{48}$/u);

	const page = await loopbackRequest(prepared.url);
	assert.equal(page.status, 200);
	assert.equal(page.headers['content-security-policy'], VIEW_HEADER_CSP);
	assert.equal(page.headers['cache-control'], 'no-store');
	assert.match(page.body, /<div class="card">Hello<\/div>/u);

	const vendorResp = await loopbackRequest(`${prepared.url}/vendor/d3-7.9.0.min.js`);
	assert.equal(vendorResp.status, 200);
	assert.equal(vendorResp.body, 'window.d3 = { version: "7.9.0" };');

	// 未列在 manifest 的文件、错误口令和非 GET/HEAD 请求均被拒绝。
	assert.equal((await loopbackRequest(`${prepared.url}/vendor/unlisted.js`)).status, 404);
	assert.equal((await loopbackRequest(`${prepared.origin}/__scribe__/v/${'0'.repeat(48)}`)).status, 404);
	assert.equal((await loopbackRequest(prepared.url, 'POST')).status, 405);

	prepared.release();
	assert.equal((await loopbackRequest(prepared.url)).status, 404);

	// 卸载 visualize 技能时明确报 missing-skill。
	installedSkills = [];
	const missingHost = createInteractiveViewHost(vault, {
		list: async () => [],
		read: async () => '',
		subscribe: () => () => {},
	});
	t.after(() => missingHost.dispose());
	await assert.rejects(
		() => missingHost.prepare({ conversationId: 'conv-host', referencePath: `${relDir}/demo.html`, theme: { mode: 'light', vars: {} } }),
		(error: unknown) => error instanceof ViewHostError && error.code === 'missing-skill',
	);
});
