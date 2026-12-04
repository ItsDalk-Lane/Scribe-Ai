import { execFile, spawn } from 'node:child_process';

// Per process, so that many test files running in parallel never trip it: a runaway is one process growing without bound.
export const MEMORY_LIMIT_MB = 4096;

// The command and every descendant with its resident memory in KB, read from the process table.
function processTree(rootPid) {
	return new Promise((resolve) => {
		execFile('ps', ['-axo', 'pid=,ppid=,rss='], (error, stdout) => {
			const children = new Map();
			const resident = new Map();
			if (!error) {
				for (const row of stdout.trim().split('\n')) {
					const [pid, ppid, rss] = row.trim().split(/\s+/).map(Number);
					children.set(ppid, [...(children.get(ppid) ?? []), pid]);
					resident.set(pid, rss);
				}
			}
			const tree = [];
			for (const queue = [rootPid]; queue.length;) {
				const pid = queue.pop();
				tree.push({ pid, rssKB: resident.get(pid) ?? 0 });
				queue.push(...(children.get(pid) ?? []));
			}
			resolve(tree);
		});
	});
}

// Runs a command with inherited stdio and kills its whole process tree once any single process exceeds the limit.
// A failed assertion that inspects a DOM object grows outside the V8 heap, where no heap cap applies.
export function runWithMemoryWatchdog(command, args, limitMB = MEMORY_LIMIT_MB) {
	const child = spawn(command, args, { stdio: 'inherit' });
	return new Promise((resolve, reject) => {
		let killed = false;
		// shortcut: samples every 250 ms, so a runaway overshoots the limit briefly; tighten only if that matters.
		const timer = setInterval(async () => {
			const running = () => child.exitCode === null && child.signalCode === null;
			if (!running()) return;
			const tree = await processTree(child.pid);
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
