import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

function releaseFixture(t, failUi, command = 'build:release') {
	const root = mkdtempSync(join(tmpdir(), 'scribe-ui-release-test-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
	mkdirSync(join(root, 'scripts'));
	const record = stage => `import { appendFileSync } from 'node:fs'; appendFileSync('stages.txt', ${JSON.stringify(stage + '\n')});\n`;
	const stages = join(root, 'stages.txt');
	writeFileSync(stages, '');
	writeFileSync(join(root, 'scripts', 'check-release.mjs'), record('metadata'));
	writeFileSync(join(root, 'scripts', 'check-ui-style.mjs'), record('ui') + `
		import assert from 'node:assert/strict';
		assert.deepEqual(process.argv.slice(2), ${JSON.stringify(command === 'build' ? ['--source-build'] : [])});
		${failUi ? 'console.error("Fixture UI violation"); process.exitCode = 23;' : ''}
	`);
	writeFileSync(join(root, 'esbuild.config.mjs'), record('bundle') + `
		import assert from 'node:assert/strict';
		import { writeFileSync } from 'node:fs';
		assert.equal(process.argv[2], 'production');
		writeFileSync('main.js', 'module.exports = "fixture";\\n');
	`);

	// npm resolves this local stand-in on both POSIX and Windows without installing TypeScript.
	const bin = join(root, 'node_modules', '.bin');
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, 'tsc'), '#!/usr/bin/env node\nrequire("node:fs").appendFileSync("stages.txt", "typecheck\\n");\n',
		{ mode: 0o755 });
	writeFileSync(join(bin, 'tsc.cmd'), '@node "%~dp0tsc" %*\r\n');

	const result = spawnSync('npm run ' + command, { cwd: root, encoding: 'utf8', shell: true });
	assert.ifError(result.error);
	return { result, stages: readFileSync(stages, 'utf8'), bundle: join(root, 'main.js') };
}

test('the release build stops before type checking or emitting a bundle when the UI check fails', t => {
	const { result, stages, bundle } = releaseFixture(t, true);
	assert.equal(result.status, 23, result.stdout + result.stderr);
	assert.match(result.stderr, /Fixture UI violation/u);
	assert.equal(existsSync(bundle), false, 'the release bundle was emitted before the UI check passed');
	assert.equal(stages, 'metadata\nui\n');
});

test('the release build emits a bundle after its metadata, UI and type checks pass in order', t => {
	const { result, stages, bundle } = releaseFixture(t, false);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(stages, 'metadata\nui\ntypecheck\nbundle\n');
	assert.equal(readFileSync(bundle, 'utf8'), 'module.exports = "fixture";\n');
});

test('the standalone build gates the same production bundle without invoking vault sync', t => {
	for (const failUi of [true, false]) {
		const { result, stages, bundle } = releaseFixture(t, failUi, 'build');
		assert.equal(result.status, failUi ? 23 : 0, result.stdout + result.stderr);
		assert.equal(existsSync(bundle), !failUi);
		assert.equal(stages, failUi ? 'metadata\nui\n' : 'metadata\nui\ntypecheck\nbundle\n');
	}
});

test('CI and release artifacts run the browser state gate before publication', () => {
	const workflow = name => parse(readFileSync(new URL('../.github/workflows/' + name, import.meta.url), 'utf8'));
	const state = 'npm run check:ui:states';
	assert.ok(workflow('lint.yml').jobs.build.steps.some(({ run, if: condition }) => run === state && condition === undefined));
	const releases = workflow('release-artifacts.yml').jobs['build-and-attest'].steps;
	const stateIndex = releases.findIndex(({ run, if: condition }) => run === state && condition === undefined);
	assert.ok(stateIndex >= 0 && stateIndex < releases.findIndex(({ run }) => run === 'npm run build:release'));
	for (const steps of [workflow('lint.yml').jobs.build.steps, releases]) {
		const release = steps.findIndex(({ run }) => run === 'npm run build:release');
		const comparison = steps.findIndex(({ run, if: condition }) => run === 'bash scripts/check-source-build.sh' && condition === undefined);
		assert.ok(release >= 0 && comparison > release);
		if (steps === releases) assert.ok(comparison < steps.findIndex(({ uses }) => uses?.startsWith('actions/attest@')));
	}
});
