import { execFile, spawn } from 'node:child_process';
import path from 'node:path';

// Per process, so that many test files running in parallel never trip it: a runaway is one process growing without bound.
export const MEMORY_LIMIT_MB = 4096;

// Every process as PID, parent PID and resident KB, read from the process table. Windows has no ps, so its table adds
// the creation time: a process keeps the PID of an exited parent, which the tree may have been handed since.
const windows = process.platform === 'win32';
const [tableCommand, tableArgs] = windows
	? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
		['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("Get-CimInstance Win32_Process | ForEach-Object "
			+ "{ '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, [int]($_.WorkingSetSize / 1KB), "
			+ '$_.CreationDate.ToUniversalTime().Ticks }', 'utf16le').toString('base64')]]
	: ['ps', ['-axo', 'pid=,ppid=,rss=']];

// The command and every descendant with its resident memory in KB. A table that cannot be read leaves the memory unknown.
function processTree(rootPid) {
	return new Promise((resolve) => {
		execFile(tableCommand, tableArgs, { windowsHide: windows }, (error, stdout) => {
			resolve(error ? [{ pid: rootPid, rssKB: 0 }]
				: descendants(stdout.trim().split('\n').map(row => row.trim().split(/\s+/).map(Number)), rootPid));
		});
	});
}

// Only Windows reports a creation time. A child is never older than its parent, unlike a process that still names
// an exited parent whose PID the tree has since been handed.
export function descendants(rows, rootPid) {
	const children = new Map();
	const resident = new Map();
	const created = new Map();
	for (const [pid, ppid, rss, born] of rows) {
		children.set(ppid, [...(children.get(ppid) ?? []), { pid, born }]);
		resident.set(pid, rss);
		created.set(pid, born);
	}
	const tree = [];
	for (const queue = [{ pid: rootPid }]; queue.length;) {
		const { pid } = queue.pop();
		tree.push({ pid, rssKB: resident.get(pid) ?? 0 });
		queue.push(...(children.get(pid) ?? []).filter(({ born }) => born === undefined || born >= created.get(pid)));
	}
	return tree;
}

// Runs a command with inherited stdio and kills its whole process tree once any single process exceeds the limit.
// A failed assertion that inspects a DOM object grows outside the V8 heap, where no heap cap applies.
export function runWithMemoryWatchdog(command, args, limitMB = MEMORY_LIMIT_MB) {
	const child = spawn(command, args, { stdio: 'inherit' });
	return new Promise((resolve, reject) => {
		let killed = false;
		let sampling = false;
		// shortcut: samples every 250 ms, so a runaway overshoots the limit briefly; tighten only if that matters.
		const timer = setInterval(async () => {
			const running = () => child.exitCode === null && child.signalCode === null;
			// Reading the Windows table takes about half a second, so a tick never repeats a sample still in flight.
			if (sampling || !running()) return;
			sampling = true;
			const tree = await processTree(child.pid);
			sampling = false;
			if (!running() || !tree.some(({ rssKB }) => rssKB > limitMB * 1024)) return;
			killed = true;
			// The runner goes first so that it cannot spawn replacement test processes.
			for (const pid of [child.pid, ...tree.map(({ pid: treePid }) => treePid)]) {
				try {
					process.kill(pid, 'SIGKILL');
				} catch {
					// Already gone.
				}
			}
		}, 250);
		child.on('error', (error) => {
			clearInterval(timer);
			reject(error);
		});
		child.on('exit', (code) => {
			clearInterval(timer);
			if (killed) {
				console.error(`A test process exceeded the ${limitMB} MB memory limit, so the whole test run was killed. `
					+ 'A failing assertion that compares a DOM object makes Node build an unbounded diff. '
					+ 'Assert on primitives instead, e.g. assert.ok(!element, "message").');
			}
			resolve(code ?? 1);
		});
	});
}
