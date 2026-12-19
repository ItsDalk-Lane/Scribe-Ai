import { toolCompletionIssues } from '../../types';
import { objectSchema } from '../defineTool';

const text = { type: 'string' } as const;
const bytes = { type: 'integer', minimum: 0 } as const;
const flag = { type: 'boolean' } as const;
const paths = { type: 'array', items: text } as const;
const finished = ['success', 'failed', 'timed-out', 'stopped', 'start-failed'] as const;

const execution = objectSchema({
	exitCode: { type: ['integer', 'null'] }, stdoutBytes: bytes, stderrBytes: bytes, truncated: flag,
	cwd: text, sandbox: text, readOnly: flag, destructive: flag, spillFailed: flag,
	completionIssues: { type: 'array', items: { enum: toolCompletionIssues } },
	outputPaths: objectSchema({ stdout: text, stderr: text }, []),
}, ['exitCode', 'stdoutBytes', 'stderrBytes', 'truncated', 'cwd', 'sandbox']);

// 前台保留退出状态与输出事实。移交后台只交付同一进程的任务编号。
export const commandResult = {
	oneOf: [
		objectSchema({ jobId: text }, ['jobId']),
		objectSchema({ content: text, shellStatus: { enum: finished }, execution, changedPaths: paths },
			['content', 'shellStatus', 'execution']),
	],
} as const;

export const jobState = objectSchema({ id: text, status: { enum: ['running', 'stopping', ...finished] } }, ['id', 'status']);
export const jobOutput = objectSchema({
	...jobState.properties, output: text, paths, incomplete: flag,
	lostOutput: { type: 'array', items: objectSchema({ channel: text, bytes }, ['channel', 'bytes']) },
}, ['id', 'status', 'output']);
