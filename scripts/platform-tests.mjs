import { tap } from 'node:test/reporters';

// The Linux run covers every file. Its only permitted skips have a dedicated native job.
export const macos = {
	'orchestration/tests/sessionController.test.ts': [
		'workspace AC-14: macOS command approval keeps direct and aliased private targets outside the sandbox permission',
	],
	'skills/library/library.test.ts': [
		'macOS 受限命令保护内置文件与管理记录，个人技能的本地脚本照常执行',
	],
	'tools/tests/nodeAppBackend.test.ts': [
		'Node 后端通过进程管道使用声明过的工具，并可由任务取消',
	],
	'tools/tests/searchShell.test.ts': [
		'macOS Bash restricts vault commands until a single escalation is approved in every mode',
		'只读沙箱的实际限制与命令、开始、结束及返回结果一致，仍然串行调度',
	],
	'tools/tests/workspaceTools.test.ts': [
		'Node 轻应用的上游查询沿用 MCP 审批，拒绝后不发送也不写视图',
	],
};

export const powershell = {
	'tools/tests/searchShell.test.ts': [
		'PowerShell reports both live streams and returns the approved command result',
		'PowerShell background results and their read state survive reopening',
		'PowerShell hands off its running process and collected output',
		'PowerShell preserves both ends of long stdout and stderr on failure',
	],
};

export const required = {
	linux: [
		'video service converts an attachment, requires a media receipt, and restores the saved result',
		'workspace AC-18: local video really transcodes and saves its report only in the vault plugin data',
		'Bash without a native vault boundary requires approval before running',
	],
	darwin: Object.values(macos).flat(),
	win32: Object.values(powershell).flat(),
};

export function testPattern(platform) {
	const titles = required[platform].map(title => title.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
	return `^(?:${titles.join('|')})$`;
}

// Inspect Node's structured events, so neither a skip nor a renamed test can count as a pass.
export async function* checkCoverage(source, platform) {
	const missing = new Set(required[platform]);
	if (!missing.size) throw new Error(`No platform coverage configured for ${platform}`);
	const allowedSkips = new Set(platform === 'linux' ? [...required.darwin, ...required.win32] : []);
	const problems = [];
	for await (const event of source) {
		yield event;
		if (event.type !== 'test:pass') continue;
		const { name, skip, todo } = event.data;
		if (skip || todo) {
			if (todo || !allowedSkips.has(name)) problems.push('Unexpected skip or TODO: ' + name);
		} else if (required[platform].includes(name) && !missing.delete(name)) {
			problems.push('Duplicate platform test: ' + name);
		}
	}
	for (const name of missing) problems.push('Missing passing test: ' + name);
	if (problems.length) throw new Error(problems.join('\n'));
}

export default async function* platformReporter(source) {
	yield* tap(checkCoverage(source, process.platform));
}
