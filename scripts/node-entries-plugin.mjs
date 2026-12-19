import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const resolver = createRequire(import.meta.url);

// Keep esbuild's Node resolution for require(), subpaths, conditional exports,
// and unrelated packages. Resolve from each importer so nested versions survive.
export const nodeEntries = {
	name: 'scribe-node-entries',
	setup(build) {
		const manifests = new Map();
		build.onStart(() => { manifests.clear(); });
		build.onResolve({ filter: /^(?:@(?:aws-sdk|smithy)\/[^/]+|rrule)$/ }, async ({ path, kind, resolveDir }) => {
			if (kind !== 'import-statement' && kind !== 'dynamic-import') return;
			let manifest;
			try {
				manifest = resolver.resolve(path + '/package.json', { paths: [resolveDir] });
			} catch (error) {
				if (error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || error.code === 'MODULE_NOT_FOUND') return;
				throw error;
			}
			if (!manifests.has(manifest)) manifests.set(manifest, readFile(manifest, 'utf8').then(JSON.parse));
			const pkg = await manifests.get(manifest);
			if (pkg.exports || pkg.name !== path) return;
			const reviewed = path === 'rrule'
				? pkg.main === 'dist/es5/rrule.js' && pkg.module === 'dist/esm/index.js' && pkg.sideEffects === undefined
				: pkg.main === './dist-cjs/index.js' && pkg.module === './dist-es/index.js' && pkg.sideEffects === false;
			if (!reviewed) return;
			// Both entry names above are literal files in this exact version of the package.
			return { path: resolve(dirname(manifest), pkg.module), sideEffects: pkg.sideEffects, watchFiles: [manifest] };
		});
		build.onEnd(() => { manifests.clear(); });
	},
};
