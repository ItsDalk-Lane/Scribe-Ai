import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** Adapt pi-ai networking and Node built-ins to the Obsidian plugin host. */
export function createNodeFetchPlugin() {
	const nodeFetchPath = path.resolve('src/communication/nodeFetch.ts');
	const confirmationPath = path.resolve('src/communication/modelRequestConfirmation.ts');
	let bedrockPatches = 0;
	let retryPatches = 0;
	return {
		name: 'scribe-node-fetch',
		setup(build) {
			build.onStart(() => { bedrockPatches = 0; retryPatches = 0; });
			build.onLoad({ filter: /node_modules[\\/]@earendil-works[\\/]pi-ai[\\/].*\.(?:js|mjs)$/ }, async (args) => {
				const source = await readFile(args.path, 'utf8');
				// esbuild hands plugins native separators, which are backslashes on Windows.
				const file = args.path.replaceAll('\\', '/');
				if (file.endsWith('/@earendil-works/pi-ai/dist/env-api-keys.js')) {
					// The renderer routes import() through Chromium, while the plugin's require loads Node built-ins.
					const dynamicImport = 'const dynamicImport = (specifier) => import(__rewriteRelativeImportExtension(specifier));';
					if (source.split(dynamicImport).length !== 2) throw new Error('Review Node built-in loading after upgrading pi-ai.');
					return { contents: source.replace(dynamicImport,
						'const dynamicImport = (specifier) => Promise.resolve().then(() => require(specifier));'), loader: 'js' };
				}
				// The SDK also reads model URLs and keys directly during payload preparation.
				if (file.endsWith('/@earendil-works/pi-ai/dist/utils/provider-env.js')) {
					const signature = 'export function getProviderEnvValue(name, env) {';
					if (!source.includes(signature)) throw new Error('Review provider environment handling after upgrading pi-ai.');
					return { contents: source.replace(signature,
						signature + '\n    if (!/^(?:https?|all|no)_proxy$/i.test(name)) return env?.[name] || undefined;'), loader: 'js' };
				}
				if (file.endsWith('/@earendil-works/pi-ai/dist/api/bedrock-converse-stream.js')) {
					const client = 'const client = new BedrockRuntimeClient(config);';
					bedrockPatches += source.split(client).length - 1;
					const configuredClient = 'const client = new BedrockRuntimeClient(options.maxRetries === undefined ? config : { ...config, maxAttempts: options.maxRetries + 1 });';
					const middleware = `client.middlewareStack.add((next) => async (args) => {
						const observe = await __scribeConfirmBedrock(args.request, options.signal);
						try {
							const pending = next(args);
							void pending.catch(() => {});
							await observe?.({ phase: 'dispatched' });
							const result = await pending;
							const response = result.response;
							await observe?.({ phase: 'response', status: response?.statusCode, providerRequestId: response?.headers?.['x-amzn-requestid'] });
							return result;
						} catch (error) {
							await observe?.({ phase: options.signal?.aborted ? 'cancelled' : 'error', message: String(error),
								code: typeof error?.code === 'string' ? error.code : error?.name,
								status: error?.$metadata?.httpStatusCode, providerRequestId: error?.$metadata?.requestId });
							throw error;
						}
					}, { step: 'finalizeRequest', priority: 'low', name: 'scribeConfirmDestination' });`;
					return {
						contents: `import { confirmBedrockRequest as __scribeConfirmBedrock } from ${JSON.stringify(confirmationPath)};\n${source.replace(client, `${configuredClient}\n${middleware}`)}`,
						loader: 'js',
					};
				}
				let observed = source;
				const hook = `import { recordSdkRetry as __scribeRetry } from ${JSON.stringify(confirmationPath)};\n`;
				const replaceRetry = (needle, replacement) => {
					if (!observed.includes(needle)) throw new Error('Review retry audit after upgrading pi-ai.');
					retryPatches++;
					observed = observed.replace(needle, replacement);
				};
				if (file.endsWith('/@earendil-works/pi-ai/dist/utils/provider-retry.js')) {
					replaceRetry('await abortableSleep(getRetryDelayMs(error, retryIndex, options.maxRetryDelayMs), options.signal);',
						'const delayMs = getRetryDelayMs(error, retryIndex, options.maxRetryDelayMs);\n' +
						'await __scribeRetry(options.signal, retryIndex, maxRetries, delayMs, error);\n' +
						'await abortableSleep(delayMs, options.signal);');
					observed = hook + observed;
				}
				if (file.endsWith('/@earendil-works/pi-ai/dist/api/openai-codex-responses.js')) {
					replaceRetry('await sleep(delayMs, options?.signal);',
						'await __scribeRetry(options?.signal, attempt, maxRetries, delayMs, errorText, response.status);\n' +
						'await sleep(delayMs, options?.signal);');
					replaceRetry('const delayMs = BASE_DELAY_MS * 2 ** attempt;\n                        await sleep(delayMs, options?.signal);',
						'const delayMs = BASE_DELAY_MS * 2 ** attempt;\n' +
						'await __scribeRetry(options?.signal, attempt, maxRetries, delayMs, lastError);\n' +
						'await sleep(delayMs, options?.signal);');
					observed = hook + observed;
				}
				const patched = observed.replace(/(await|return) fetch\(/g, '$1 __scribeNodeFetch(');
				if (patched === observed) return observed === source ? undefined : { contents: observed, loader: 'js' };
				return {
					contents: `import { nodeFetch as __scribeNodeFetch } from ${JSON.stringify(nodeFetchPath)};\n${patched}`,
					loader: 'js',
				};
			});
			build.onEnd(() => {
				if (bedrockPatches !== 1) {
					throw new Error(`Expected 1 Bedrock request hook, found ${bedrockPatches}; review the pinned SDK before building.`);
				}
				if (retryPatches !== 3) throw new Error(`Expected 3 SDK retry audit hooks, found ${retryPatches}.`);
			});
		},
	};
}
