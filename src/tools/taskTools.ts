import { hostReceipt } from './support/hostReceipt';
import { clearTimeout, setTimeout } from 'node:timers';
import type { ToolDefinition } from '../types';
import type { ShellJobs, ShellJobView } from './external/shellJobs';
import { defineTool, objectSchema, omitUnsetOptions, type InferSchema } from './defineTool';
import { jobOutput, jobState } from './external/shellResults';
import { nonEmptyText } from './support/toolInput';

const jobId = { type: 'string', description: 'Job ID returned by a background command in the original chat.' } as const;
const unavailable = 'Background job not found in this chat.';
const statusLabels: Record<ShellJobView['status'], string> = {
	running: 'running', stopping: 'stopping', success: 'succeeded', failed: 'failed',
	'timed-out': 'timed out', stopped: 'stopped', 'start-failed': 'failed to start',
};

function jobFieldError(field: string): string {
	if (field === 'wait_ms') return 'wait_ms must be an integer from 0 to 120000.';
	if (field === 'final') return 'final must be a boolean.';
	return 'job_id must be nonempty text.';
}

function jobWarning(job: ShellJobView) {
	return job.execution?.completionIssues?.length ? { incomplete: true } : {};
}

function jobStatus(job: InferSchema<typeof jobState>): string {
	return `Background job ID: ${job.id}. Status: ${statusLabels[job.status]}.`;
}

export function taskTools(jobs: ShellJobs): ToolDefinition[] {
	return [defineTool({
		name: 'ShellJobOutput',
		isVisible: (ctx) => jobs.hasJobs(ctx.task.request.conversationId),
		description: 'Check a background command in this chat by ID for status, new output or saved head and tail. No automatic completion notice. Use wait_ms to await completion instead of polling. Subagents can only inspect their own jobs. Set final after completion for all retained output.',
		isReadOnly: true,
		effects: ['history-read'],
		// The ring may hold 256 KiB; the shared 12,500-token model budget does the final bound.
		maxResultSizeChars: 300_000,
		inputSchema: objectSchema({
			job_id: jobId, final: { type: 'boolean', description: 'Return all retained output once the job ends.' },
			wait_ms: { type: 'integer', minimum: 0, maximum: 120_000, description: 'Milliseconds to wait for completion. Omit to return the current status immediately.' },
		}, ['job_id']),
		reportUnknownFields: true,
		outputSchema: jobOutput,
		adaptLegacyInput: omitUnsetOptions,
		fieldError: jobFieldError,
		resultError: 'command',
		prepare(args, ctx) {
			const id = nonEmptyText(args.job_id, 'job_id').trim();
			const wait = args.wait_ms ?? 0;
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
						return { id: saved.id, status: saved.status, output: saved.content, ...jobWarning(saved) };
					}
					const paths = jobs.outputPaths(owner, id, subagentId);
					const lost = jobs.outputLosses(owner, id, subagentId);
					const state = { id: job.id, status: job.status, paths, ...jobWarning(job), ...(lost.length && { lostOutput: lost }) };
					if (args.final) return { ...state, output: job.content ?? 'Final results are available when the job finishes.' };
					const output = jobs.read(owner, id, 'model', subagentId);
					if (!output) throw new Error(unavailable);
					const added = [output.stdout, output.stderr && `Standard error\n${output.stderr}`].filter(Boolean).join('\n');
					return { ...state, output: added || 'No new output.' };
				},
			};
		},
		render(job) {
			const complete = job.paths?.length ? `\nFull output: ${job.paths.join('; ')}` : '';
			const warning = job.incomplete ? '\nPost-command recording or processing was incomplete. Check the result before retrying to avoid duplicate execution.' : '';
			const content = `${jobStatus(job)}${warning}\n${job.output}${complete}`;
			return job.lostOutput ? hostReceipt({ content, execution: { lostOutput: job.lostOutput, truncated: true } }) : content;
		},
	}), defineTool({
		name: 'ShellJobStop',
		isVisible: (ctx) => jobs.hasJobs(ctx.task.request.conversationId),
		description: 'Stop a background command from this chat by ID and return its final status. Subagents can only stop their own jobs. Finished jobs return their existing status.',
		isReadOnly: false,
		effects: ['subprocess'],
		inputSchema: objectSchema({ job_id: jobId }, ['job_id']),
		reportUnknownFields: true,
		outputSchema: jobState,
		fieldError: jobFieldError,
		resultError: 'command',
		prepare(args, ctx) {
			const id = nonEmptyText(args.job_id, 'job_id').trim();
			return {
				independent: true,
				async run() {
					const owner = ctx.task.request.conversationId;
					const job = await jobs.stop(owner, id, ctx.subagentId) ?? await jobs.getSaved(owner, id, ctx.subagentId);
					if (!job) throw new Error(unavailable);
					return { id: job.id, status: job.status };
				},
			};
		},
		render: jobStatus,
	})];
}
