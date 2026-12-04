import { clearTimeout, setTimeout } from 'node:timers';
import type { ToolDefinition } from '../types';
import type { ShellJobs, ShellJobView } from './external/shellJobs';
import { fileToolInput, requiredText } from './support/fileAccess';

const jobId = { type: 'string', description: '原聊天中后台命令返回的任务编号。' };
const unavailable = '在当前聊天找不到此后台任务。';
const statusLabels: Record<ShellJobView['status'], string> = {
	running: '正在运行', stopping: '正在停止', success: '成功', failed: '失败',
	'timed-out': '超时', stopped: '已停止', 'start-failed': '启动失败',
};

function jobStatus(job: ShellJobView): string {
	return `后台任务编号：${job.id}。状态：${statusLabels[job.status]}。`;
}

export function taskTools(jobs: ShellJobs): ToolDefinition[] {
	return [{
		name: 'ShellJobOutput',
		isVisible: (ctx) => jobs.hasJobs(ctx.task.request.conversationId),
		description: '按编号查看本聊天的后台命令状态、新增输出或已保存的首尾结果。任务结束不会主动通知，用 wait_ms 阻塞等待结束再取结果，避免连续轮询。子 Agent 只能查看自己发起的命令。结束后可用 final 查看完整保留结果。',
		isReadOnly: true,
		// The ring may hold 256 KiB; the shared 12,500-token model budget does the final bound.
		maxResultSizeChars: 300_000,
		inputSchema: {
			type: 'object',
			properties: { job_id: jobId, final: { type: 'boolean', description: '为 true 时取任务结束后的完整保留结果。' },
				wait_ms: { type: 'integer', minimum: 0, maximum: 120_000, description: '等待任务结束的毫秒数，省略则立即返回当前状态。' } },
			required: ['job_id'],
			additionalProperties: false,
		},
		prepare(input, ctx) {
			const args = fileToolInput(input, ['job_id', 'final', 'wait_ms']);
			const id = requiredText(args, 'job_id').trim();
			if (args.final !== undefined && typeof args.final !== 'boolean') throw new Error('final 必须是布尔值。');
			const wait = args.wait_ms === undefined ? 0 : args.wait_ms;
			if (typeof wait !== 'number' || !Number.isSafeInteger(wait) || wait < 0 || wait > 120_000) {
				throw new Error('wait_ms 必须是 0 至 120000 之间的整数。');
			}
			const owner = ctx.task.request.conversationId;
			const { subagentId } = ctx;
			return {
				async run() {
					const settled = (view: ShellJobView) => view.status !== 'running' && view.status !== 'stopping';
					const live = jobs.get(owner, id, subagentId);
					// 后台任务结束没有面向模型的通知，这里提供一次阻塞等待。
					if (wait > 0 && live && !settled(live)) {
						await new Promise<void>((resolve) => {
							const done = () => { clearTimeout(timer); unlisten(); ctx.signal.removeEventListener('abort', done); resolve(); };
							const unlisten = jobs.subscribe(owner, () => {
								const current = jobs.get(owner, id, subagentId);
								if (!current || settled(current)) done();
							});
							const timer = setTimeout(done, wait);
							ctx.signal.addEventListener('abort', done, { once: true });
							if (ctx.signal.aborted) done();
						});
					}
					const job = jobs.get(owner, id, subagentId);
					if (!job) {
						const saved = await jobs.getSaved(owner, id, subagentId);
						if (!saved) throw new Error(unavailable);
						return `${jobStatus(saved)}\n${saved.content}`;
					}
					const paths = jobs.outputPaths(owner, id, subagentId);
					const complete = paths.length ? `\n完整输出：${paths.join('；')}` : '';
					const lost = jobs.outputLosses(owner, id, subagentId);
					// 全文被丢弃时，结构化记下丢了多少，而不是让调用方以为输出完整。
					const facts = lost.length ? { execution: { lostOutput: lost, truncated: true } } : undefined;
					const wrap = (content: string) => facts ? { content, ...facts } : content;
					if (args.final === true) return wrap(`${jobStatus(job)}\n${job.content ?? '任务结束后可查看最终结果。'}${complete}`);
					const output = jobs.read(owner, id, 'model', subagentId);
					if (!output) throw new Error(unavailable);
					const added = [output.stdout, output.stderr && `错误输出\n${output.stderr}`].filter(Boolean).join('\n');
					return wrap(`${jobStatus(job)}\n${added || '暂无新增输出。'}${complete}`);
				},
			};
		},
	}, {
		name: 'ShellJobStop',
		isVisible: (ctx) => jobs.hasJobs(ctx.task.request.conversationId),
		description: '按编号停止本聊天发起的后台命令，并返回最终状态。子 Agent 只能停止自己发起的命令。已结束的任务只返回原有状态。',
		isReadOnly: false,
		inputSchema: { type: 'object', properties: { job_id: jobId }, required: ['job_id'], additionalProperties: false },
		prepare(input, ctx) {
			const args = fileToolInput(input, ['job_id']);
			const id = requiredText(args, 'job_id').trim();
			return {
				independent: true,
				async run() {
					const owner = ctx.task.request.conversationId;
					const job = await jobs.stop(owner, id, ctx.subagentId) ?? await jobs.getSaved(owner, id, ctx.subagentId);
					if (!job) throw new Error(unavailable);
					return jobStatus(job);
				},
			};
		},
	}];
}
