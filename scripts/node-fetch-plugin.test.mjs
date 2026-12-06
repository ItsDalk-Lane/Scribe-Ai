import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createNodeFetchPlugin } from './node-fetch-plugin.mjs';

// Backslashes in these names give the plugin the Windows separators esbuild hands it, on every platform.
const cases = [
	['@earendil-works\\pi-ai\\dist\\api\\bedrock-converse-stream.js', 'const client = new BedrockRuntimeClient(config);\n', 'await __scribeConfirmBedrock(args.request, options.signal);'],
	['@earendil-works\\pi-ai\\dist\\utils\\provider-env.js', 'export function getProviderEnvValue(name, env) {\n}\n', 'if (!/^(?:https?|all|no)_proxy$/i.test(name)) return env?.[name] || undefined;'],
	['@earendil-works\\pi-ai\\dist\\env-api-keys.js',
		'const dynamicImport = (specifier) => import(__rewriteRelativeImportExtension(specifier));',
		'const dynamicImport = (specifier) => Promise.resolve().then(() => require(specifier));'],
	['@earendil-works\\pi-ai\\dist\\api\\openai-completions.js', 'return fetch(url);\n', 'return __scribeNodeFetch(url);'],
	['@earendil-works\\pi-ai\\dist\\utils\\provider-retry.js',
		'await abortableSleep(getRetryDelayMs(error, retryIndex, options.maxRetryDelayMs), options.signal);',
		'await __scribeRetry(options.signal, retryIndex, maxRetries, delayMs, error);'],
	['@earendil-works\\pi-ai\\dist\\api\\openai-codex-responses.js',
		'await sleep(delayMs, options?.signal);\nconst delayMs = BASE_DELAY_MS * 2 ** attempt;\n                        await sleep(delayMs, options?.signal);',
		'await __scribeRetry(options?.signal, attempt, maxRetries, delayMs, lastError);'],
];

function setup() {
	const loads = [];
	let finish = () => {};
	createNodeFetchPlugin().setup({
		onStart() {},
		onLoad({ filter }, load) { loads.push({ filter, load }); },
		onEnd(done) { finish = done; },
	});
	assert.equal(loads.length, 1);
	return { filter: loads[0].filter, load: loads[0].load, finish: () => finish() };
}

function sdkFile(t, name, source) {
	const root = mkdtempSync(join(tmpdir(), 'scribe-node-fetch-test-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = join(root, 'node_modules', name);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, source);
	return file;
}

test('patches the SDK behind the Windows separators esbuild hands to plugins', async (t) => {
	const { filter, load, finish } = setup();
	for (const [name, source, expected] of cases) {
		const file = sdkFile(t, name, source);
		assert.ok(filter.test(file), `${name} must reach the plugin`);
		const { contents } = await load({ path: file });
		assert.ok(contents.includes(expected), `${name} must be patched`);
		if (name.includes('bedrock-converse-stream')) assert.match(contents, /maxAttempts: options\.maxRetries \+ 1/u);
	}
	finish();
});

test('fails the build when the Bedrock request hook is not applied', async (t) => {
	const { filter, load, finish } = setup();
	const file = sdkFile(t, cases[0][0], 'const runtime = new BedrockRuntimeClient(config);\n');
	assert.ok(filter.test(file));
	await load({ path: file });
	assert.throws(finish, /Expected 1 Bedrock request hook, found 0/);
});
