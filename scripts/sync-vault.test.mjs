import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('vault sync requires all installer files and replaces a link without modifying its target', { skip: process.platform === 'win32' }, t => {
	const root = mkdtempSync(join(tmpdir(), 'scribe-sync-test-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const scripts = join(root, 'scripts');
	const target = join(root, 'vault', 'plugin');
	mkdirSync(scripts);
	mkdirSync(target, { recursive: true });
	const sync = join(scripts, 'sync-vault.mjs');
	copyFileSync(new URL('./sync-vault.mjs', import.meta.url), sync);
	const old = join(root, 'old.js');
	writeFileSync(old, 'old bundle');
	symlinkSync(old, join(target, 'main.js'));
	writeFileSync(join(target, 'data.json'), 'local settings');
	writeFileSync(join(root, 'main.js'), 'new bundle');
	writeFileSync(join(root, 'manifest.json'), 'new manifest');
	const run = () => spawnSync(process.execPath, [sync], { encoding: 'utf8',
		env: { ...process.env, SCRIBE_VAULT_PLUGIN_DIR: target } });
	const incomplete = run();
	assert.ifError(incomplete.error);
	assert.notEqual(incomplete.status, 0);
	assert.deepEqual(readdirSync(target).sort(), ['data.json', 'main.js']);
	assert.equal(lstatSync(join(target, 'main.js')).isSymbolicLink(), true);
	writeFileSync(join(root, 'styles.css'), 'new styles');
	const complete = run();
	assert.equal(complete.status, 0, complete.stderr);
	assert.deepEqual(readdirSync(target).sort(), ['data.json', 'main.js', 'manifest.json', 'styles.css']);
	assert.equal(readFileSync(join(target, 'main.js'), 'utf8'), 'new bundle');
	assert.equal(readFileSync(old, 'utf8'), 'old bundle');
	assert.equal(readFileSync(join(target, 'data.json'), 'utf8'), 'local settings');
});
