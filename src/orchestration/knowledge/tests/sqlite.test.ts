import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { builtinModules, createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { loadNodeSqlite, type SqliteModule } from '../index';
import { tempDir } from './helpers';

interface EsbuildBuildResult {
	outputFiles: { text: string }[];
}

interface EsbuildLike {
	build(options: Record<string, unknown>): Promise<EsbuildBuildResult>;
}

function loadEsbuild(): EsbuildLike {
	return createRequire(join(process.cwd(), 'package.json'))('esbuild') as EsbuildLike;
}

void test('SQLite 加载顺序：getBuiltinModule 优先，失败后回退 require，全部不可用返回 undefined', async () => {
	const fake = { DatabaseSync: class {} } as unknown as SqliteModule;
	const calls: string[] = [];
	const viaBuiltin = await loadNodeSqlite({
		getBuiltinModule: (id) => { calls.push('builtin:' + id); return fake; },
		requireModule: (id) => { calls.push('require:' + id); return fake; },
	});
	assert.equal(viaBuiltin, fake);
	assert.deepEqual(calls, ['builtin:node:sqlite']);

	calls.length = 0;
	const fallbackRequire = await loadNodeSqlite({
		getBuiltinModule: (id) => { calls.push('builtin:' + id); throw new Error('denied'); },
		requireModule: (id) => { calls.push('require:' + id); return fake; },
	});
	assert.equal(fallbackRequire, fake);
	assert.deepEqual(calls, ['builtin:node:sqlite', 'require:node:sqlite']);

	calls.length = 0;
	const invalidBuiltin = await loadNodeSqlite({
		getBuiltinModule: () => { calls.push('builtin'); return {}; },
		requireModule: () => { calls.push('require'); return fake; },
	});
	assert.equal(invalidBuiltin, fake);
	assert.deepEqual(calls, ['builtin', 'require']);

	assert.equal(await loadNodeSqlite({
		getBuiltinModule: () => undefined,
		requireModule: () => { throw new Error('missing'); },
	}), undefined);
	assert.equal(await loadNodeSqlite({ getBuiltinModule: null, requireModule: null }), undefined);
	assert.equal(await loadNodeSqlite({ getBuiltinModule: () => ({}), requireModule: () => ({}) }), undefined);

	// 当前 Node 环境下默认探测路径与强制 require 路径都应可用。
	const viaDefault = await loadNodeSqlite();
	assert.equal(typeof viaDefault?.DatabaseSync, 'function');
	const viaRequireOnly = await loadNodeSqlite({ getBuiltinModule: null });
	assert.equal(typeof viaRequireOnly?.DatabaseSync, 'function');
});

void test('CJS 打包产物支持 getBuiltinModule、require 与不可用隔离路径，且不含动态 import node:sqlite', async (t) => {
	const work = await tempDir(t, 'scribe-sqlite-bundle-');
	const esbuild = loadEsbuild();
	const built = await esbuild.build({
		stdin: {
			contents: "export { loadNodeSqlite } from './src/orchestration/knowledge/sqlite'; export { openKnowledgeDatabase } from './src/orchestration/knowledge/open';",
			resolveDir: process.cwd(),
			loader: 'ts',
			sourcefile: 'knowledge-sqlite-entry.ts',
		},
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'es2021',
		external: ['obsidian', 'electron', ...builtinModules],
		write: false,
		logLevel: 'silent',
	});
	const bundleText = built.outputFiles[0]!.text;
	assert.equal(/import\(\s*["']node:sqlite["']\s*\)/u.test(bundleText), false);
	assert.equal(bundleText.includes('getBuiltinModule'), true);
	assert.equal(bundleText.includes('createRequire'), true);
	const bundlePath = join(work, 'knowledge-bundle.cjs');
	await writeFile(bundlePath, bundleText, 'utf8');

	const runMode = (mode: string): void => {
		const vaultRoot = join(work, 'vault-' + mode);
		const script = `
			'use strict';
			const assert = require('node:assert/strict');
			const { access, mkdir } = require('node:fs/promises');
			const path = require('node:path');
			const [mode, bundlePath, vaultRoot] = process.argv.slice(1);
			(async () => {
				await mkdir(vaultRoot, { recursive: true });
				if (mode !== 'getBuiltinModule') process.getBuiltinModule = undefined;
				const bundle = require(bundlePath);
				if (mode === 'unavailable') {
					const loaded = await bundle.loadNodeSqlite({ getBuiltinModule: null, requireModule: null });
					assert.equal(loaded, undefined);
					const opened = await bundle.openKnowledgeDatabase({
						vaultRoot,
						loadSqlite: () => bundle.loadNodeSqlite({ getBuiltinModule: null, requireModule: null }),
					});
					assert.equal(opened.status, 'unavailable');
					assert.equal(opened.diagnostic.code, 'database-unavailable');
					let created = false;
					try { await access(path.join(vaultRoot, '.scribe-ai')); created = true; } catch {}
					assert.equal(created, false);
					return;
				}
				const loaded = await bundle.loadNodeSqlite();
				assert.equal(typeof loaded?.DatabaseSync, 'function');
				const opened = await bundle.openKnowledgeDatabase({ vaultRoot });
				assert.equal(opened.status, 'ready');
				assert.equal(opened.database.getStats().documents, 0);
				opened.database.close();
				await access(path.join(vaultRoot, '.scribe-ai', 'knowledge', 'knowledge.sqlite'));
			})().catch((error) => { console.error(error); process.exit(1); });
		`;
		const child = spawnSync(process.execPath, ['-e', script, mode, bundlePath, vaultRoot], { encoding: 'utf8' });
		assert.equal(child.status, 0, `${mode} 路径失败：${child.stderr || child.stdout}`);
	};
	runMode('getBuiltinModule');
	runMode('require');
	runMode('unavailable');
});