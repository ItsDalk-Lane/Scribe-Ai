import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';
import { nodeEntries } from './node-entries-plugin.mjs';

test('bundled calendar rules agree with the Node entry at month ends, leap days and inclusive cutoffs', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-calendar-entry-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const outfile = path.join(root, 'calendar.cjs');
	const result = await esbuild.build({
		stdin: { resolveDir: process.cwd(), contents: 'export { RRule } from "rrule";' },
		bundle: true, platform: 'node', format: 'cjs', target: 'es2021', minify: true, metafile: true,
		plugins: [nodeEntries], outfile,
	});
	assert.ok(Object.keys(result.metafile.inputs).some(file => file.endsWith('/rrule/dist/esm/index.js')));
	const require = createRequire(import.meta.url);
	const start = new Date('2024-01-31T08:00:00Z');
	for (const expression of ['FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=5', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=3',
		'FREQ=DAILY;UNTIL=20240229T080000Z']) {
		const dates = Rule => {
			const rule = new Rule({ ...Rule.parseString(expression), dtstart: start });
			const cutoff = new Date('2024-02-29T08:00:00Z');
			return [rule.all(), rule.before(cutoff, true), rule.after(cutoff, false)];
		};
		assert.deepEqual(dates(require(outfile).RRule), dates(require('rrule').RRule), expression);
	}
});

test('only reviewed ES imports use the local SDK module entry, respecting require, exports and nested packages', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'scribe-node-entries-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	async function fixture(name, fields = {}, parent = root) {
		const directory = path.join(parent, 'node_modules', name);
		const pkg = { name, main: './dist-cjs/index.js', module: './dist-es/index.js', sideEffects: false, ...fields };
		await mkdir(path.join(directory, 'dist-cjs'), { recursive: true });
		await mkdir(path.join(directory, 'dist-es'), { recursive: true });
		await writeFile(path.join(directory, 'package.json'), JSON.stringify(pkg));
		await writeFile(path.join(directory, 'dist-cjs/index.js'), 'module.exports = "node";');
		await writeFile(path.join(directory, 'dist-es/index.js'), 'export default "module";');
		return directory;
	}
	const owner = await fixture('owner');
	await writeFile(path.join(owner, 'dist-cjs/index.js'), 'export { default } from "@aws-sdk/example";');
	await fixture('@aws-sdk/example', {}, owner);
	await fixture('@aws-sdk/example');
	await fixture('@smithy/conditional', { exports: { '.': { node: './dist-cjs/index.js', default: './dist-es/index.js' } } });
	await fixture('@smithy/side-effects', { sideEffects: true });
	await fixture('unrelated');
	const result = await esbuild.build({
		absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs',
		metafile: true, plugins: [nodeEntries], write: false,
		stdin: { resolveDir: root, contents: [
			'import child from "owner";',
			'import other from "unrelated";',
			'import conditional from "@smithy/conditional";',
			'import sideEffects from "@smithy/side-effects";',
			'console.log(child, other, conditional, sideEffects, require("@aws-sdk/example"), import("@aws-sdk/example"));',
		].join('\n') },
	});
	const files = Object.keys(result.metafile.inputs).filter(file => file.startsWith('node_modules/'));
	assert.deepEqual(files.sort(), [
		'node_modules/owner/dist-cjs/index.js',
		'node_modules/owner/node_modules/@aws-sdk/example/dist-es/index.js',
		'node_modules/@aws-sdk/example/dist-cjs/index.js',
		'node_modules/@aws-sdk/example/dist-es/index.js',
		'node_modules/@smithy/conditional/dist-cjs/index.js',
		'node_modules/@smithy/side-effects/dist-cjs/index.js',
		'node_modules/unrelated/dist-cjs/index.js',
	].sort());
});
