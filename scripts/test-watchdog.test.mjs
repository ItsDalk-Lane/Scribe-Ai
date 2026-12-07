import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { descendants, runWithMemoryWatchdog } from './test-watchdog.mjs';

// Holds `mb` MB for a while and reports its pid. Nothing here prints.
const holder = (pidFile, mb) => `
	const { appendFileSync } = require('node:fs');
	new Uint8Array(${mb} * 1024 * 1024).fill(1);
	appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
	setTimeout(() => process.exit(0), 1500);
`;
// Grows in steps and caps itself. It also exits on its own in case the watchdog regresses.
const leaf = (pidFile) => `
	const { appendFileSync } = require('node:fs');
	appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
	const blocks = [];
	setInterval(() => {
		if (blocks.length < 16) blocks.push(new Uint8Array(32 * 1024 * 1024).fill(1));
	}, 20);
	setTimeout(() => process.exit(0), 8000);
`;
// Spawns the given child scripts, then exits on its own, again so that a regression cannot hang the suite.
const middle = (pidFile, children, exitCode, afterMs) => `
	const { appendFileSync } = require('node:fs');
	const { spawn } = require('node:child_process');
	appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
	for (const source of ${JSON.stringify(children)}) spawn(process.execPath, ['-e', source], { stdio: 'inherit' });
	setTimeout(() => process.exit(${exitCode}), ${afterMs});
`;

const isGone = (pid) => {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return error.code === 'ESRCH';
	}
};

const pidsOf = (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'scribe-test-watchdog-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, 'pids');
};

test('kills the whole process tree once a single process exceeds the limit', { timeout: 20000 }, async (t) => {
	// Only the leaf allocates, so the limit can only be crossed if descendants are watched.
	const pidFile = pidsOf(t);
	const exitCode = await runWithMemoryWatchdog(process.execPath, ['-e', middle(pidFile, [leaf(pidFile)], 0, 8000)], 300);
	assert.notEqual(exitCode, 0);
	for (const pid of readFileSync(pidFile, 'utf8').trim().split('\n').map(Number)) {
		// The leaf is reaped by launchd once its parent is gone, which can lag the kill by a moment.
		for (let i = 0; i < 100 && !isGone(pid); i++) await setTimeout(50);
		assert.ok(isGone(pid), `process ${pid} must have been killed`);
	}
});

test('leaves the run alone while only the total is large, and passes the exit code through', async (t) => {
	// Four holders add up to well above the limit, yet none comes near it on its own.
	const pidFile = pidsOf(t);
	const children = Array.from({ length: 4 }, () => holder(pidFile, 100));
	const exitCode = await runWithMemoryWatchdog(process.execPath, ['-e', middle(pidFile, children, 3, 1500)], 300);
	assert.equal(exitCode, 3);
	assert.equal(readFileSync(pidFile, 'utf8').trim().split('\n').length, 5, 'every process must have started');
});

test('a process older than its recorded parent is not part of the tree', () => {
	// Windows keeps the parent PID after that parent exits, and can hand the PID to a process in the tree.
	const tree = descendants([[10, 1, 500, 300], [11, 10, 600, 400], [12, 11, 700, 200], [13, 11, 800, 500]], 10);
	assert.deepEqual(tree, [{ pid: 10, rssKB: 500 }, { pid: 11, rssKB: 600 }, { pid: 13, rssKB: 800 }]);
	// macOS and Linux report no creation time, so every recorded parent is trusted.
	assert.deepEqual(descendants([[10, 1, 500], [11, 10, 600], [12, 11, 700]], 10).map(({ pid }) => pid), [10, 11, 12]);
});
