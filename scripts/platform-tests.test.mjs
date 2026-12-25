import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { checkCoverage, required, testPattern } from './platform-tests.mjs';

const pass = (name) => ({ type: 'test:pass', data: { name } });
const skip = (name) => ({ type: 'test:pass', data: { name, skip: true } });
const check = (events, platform) => Array.fromAsync(checkCoverage(events, platform));

test('Linux requires both video tests and native-boundary fallback, allowing only delegated skips', async () => {
	const linux = required.linux.map(pass);
	const events = [...linux, ...required.darwin.map(skip), ...required.win32.map(skip)];
	assert.equal(linux.length, 3);
	assert.deepEqual(await check(events, 'linux'), events);
	await assert.rejects(check([...events, skip('new test')], 'linux'), /Unexpected skip/);
	await assert.rejects(check([skip(required.linux[0]), ...linux.slice(1)], 'linux'), /Missing passing test/);
});

test('native suites require distinct passing tests, including when a filter matches nothing', async () => {
	for (const [platform, count] of [['darwin', 6], ['win32', 4]]) {
		const filter = new RegExp(testPattern(platform), 'u');
		const selected = Object.values(required).flat().filter(name => filter.test(name));
		assert.equal(selected.length, count);
		const events = selected.map(pass);
		assert.deepEqual(await check(events, platform), events);
		await assert.rejects(check([], platform), /Missing passing test/);
		await assert.rejects(check([events[1], ...events.slice(1)], platform), /Duplicate platform test/);
		await assert.rejects(check([skip(selected[0]), ...events.slice(1)], platform), /Unexpected skip/);
	}
});

test('every Linux Node version has matching macOS and Windows jobs and verifies video tools before testing', () => {
	const { build, platform } = parse(readFileSync(new URL('../.github/workflows/lint.yml', import.meta.url), 'utf8')).jobs;
	const steps = build.steps;
	const index = steps.findIndex(step => step.run === 'npm test');
	assert.equal(steps[index].env.SCRIBE_CHECK_PLATFORM_TESTS, '1');
	for (const tool of ['ffmpeg', 'ffprobe']) {
		assert.ok(steps.slice(0, index).some(step => step.run?.includes(tool + ' -version')));
	}
	for (const node of build.strategy.matrix['node-version']) {
		const jobs = platform.strategy.matrix.include.filter(job => job.node === node);
		assert.ok(jobs.some(job => job.suite === 'macos' && job.os.startsWith('macos-')));
		assert.ok(jobs.some(job => job.suite === 'powershell' && job.os.startsWith('windows-')));
	}
});
