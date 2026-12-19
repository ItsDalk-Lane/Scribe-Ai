import { isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { App } from 'obsidian';
import { fileFingerprint, MAX_TEXT_BYTES, readToolFile } from '../tools/support/fileAccess';
import { isSensitiveFile } from '../tools/support/fileBackups';
import { authorizedLineRange, isWithinPath, resolveToolPath } from '../tools/support/pathUtils';
import type { Message, ModelRequest, NoteRef, ResumeReview, RunCheckpoint, RunContext, RunObserver, SavedRun, TaskRequest, ToolCall } from '../types';
import { readEvidence } from './context/toolResultBudget';

export const pauseRun = Symbol('pause run');

export function wasSharedRef(ref: NoteRef): boolean {
	return !isAbsolute(ref.path) || ref.addedExternal === true;
}

export class ResumeThinkingUnavailable extends Error {
	constructor(readonly level: string) {
		super(`Saved thinking level is unavailable: ${level}`);
	}
}

export function canResumeRun(run: SavedRun | undefined): run is SavedRun {
	return Boolean(run && !run.request.selection && !run.finalized && run.state.status === 'interrupted'
		&& (run.step?.phase !== 'tool' || run.state.pendingCalls.length === 0));
}

export function pendingNoteCreation(run: SavedRun): { call: ToolCall; path: string } | undefined {
	const { step, state, lastApproval } = run;
	if (step?.phase !== 'approval' || !lastApproval?.fileCreate || !lastApproval.target || lastApproval.callId !== step.call?.id
		|| state.pendingCalls.length !== 1 || (lastApproval.phase !== 'request' && lastApproval.outcome !== 'aborted')) return;
	const call = state.pendingCalls.find(({ name, id }) => name === 'Write' && id === lastApproval.callId);
	return call && { call, path: lastApproval.target };
}

function completedFileOperations(messages: readonly Message[]) {
	const reads = messages.filter(({ role, toolName, isError, skipped }) => role === 'tool' && toolName === 'Read' && isError === false && !skipped);
	const writes = messages.filter(({ role, toolName, isError, skipped }) => role === 'tool' && isError === false && !skipped
		&& (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit'));
	return { reads: reads.length, writes: writes.length, paths: [...new Set(writes.flatMap(({ noteChange }) => noteChange ? [noteChange.path] : []))] };
}

/** 已完成的库内笔记操作只在原路径仍获准且版本一致时复用。 */
export async function createResumeEvidence(ctx: RunContext, app: App, messages: readonly Message[]) {
	const root = await realpath(ctx.cwd);
	const toolContext = { ...ctx, app };
	// 续做边界由已保存的消息确定。重新交付工具结果也不会把它移到边界之后。
	const previousIds = new Set(messages.flatMap(({ toolCallId }) => toolCallId ? [toolCallId] : []));
	const before = completedFileOperations(messages);
	const records = new Map(messages.flatMap((message) => {
		const { fileRead, noteChange, isError, skipped, toolCallId: id } = message;
		if (message.role !== 'tool' || isError !== false || skipped || !id) return [];
		if (fileRead && isWithinPath(root, fileRead.path) && /\.md$/iu.test(fileRead.path)) {
			return [[id, { path: fileRead.path, fingerprint: fileRead.fingerprint, message }] as const];
		}
		return noteChange && 'after' in noteChange
			? [[id, { path: noteChange.path, fingerprint: fileFingerprint(noteChange.after), message }] as const] : [];
	}));
	const checked = new Map<string, { stamp: string; fingerprint: string }>();
	const delivered = new Set<string>();
	async function fingerprint(path: string) {
		try {
			const target = await resolveToolPath(toolContext, path, 'read');
			const stat = target.stat;
			if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_TEXT_BYTES || !target.vaultPath
				|| target.vaultPath !== target.requestedVaultPath || isSensitiveFile(toolContext, target) || authorizedLineRange(toolContext, target)) return;
			const key = target.absolutePath;
			const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
			const cached = checked.get(key);
			if (cached?.stamp === stamp) return { path: key, fingerprint: cached.fingerprint };
			const fingerprint = fileFingerprint(await readToolFile(toolContext, target));
			checked.set(key, { stamp, fingerprint });
			return { path: key, fingerprint };
		} catch { ctx.signal.throwIfAborted(); }
		return undefined;
	}
	return {
		progress(current: readonly Message[]): string | undefined {
			const after = completedFileOperations(current.filter(({ toolCallId }) => toolCallId && !previousIds.has(toolCallId)));
			if (!before.reads && !before.writes && !after.reads && !after.writes) return;
			const written = after.paths.length && after.paths.length <= 3 && after.paths.every((path) => path.length <= 100)
				? `. Written: ${after.paths.map((path) => JSON.stringify(path)).join(', ')}` : '';
			return [
				'App-recorded execution phases. Clearly separate pre-interruption work, reused receipts, and post-resume actions.',
				`Before interruption: ${before.reads} successful read(s), ${before.writes} successful write(s). Replayed results and handoff evidence are pre-interruption records; note that when citing them.`,
				`After resume: ${after.reads} new successful read(s), ${after.writes} new successful write(s)${written}. Reuse verified receipts and finish remaining items.`,
			].join('\n');
		},
		async versions() {
			return new Map(await Promise.all([...records].map(async ([id, record]) =>
				[id, (await fingerprint(record.path))?.fingerprint === record.fingerprint] as const)));
		},
		project(message: Message, versions: ReadonlyMap<string, boolean>): Message {
			const id = message.toolCallId;
			if (!id || !versions.has(id)) return message;
			if (!versions.get(id)) return { ...message, fileRead: undefined, noteChange: undefined,
				content: 'This operation previously succeeded, but the file version or authorization has changed. Re-read under current permissions only if current content is actually needed.' };
			if (message.fileRead) return message;
			const first = message.content.split('\n', 1)[0]!;
			const change = message.noteChange;
			const after = change && 'after' in change ? change.after : undefined;
			return { ...message, content: first + (after !== undefined && after.length <= 180 ? `\nSaved body: ${JSON.stringify(after)}` : '')
				+ '\nThe application re-verified that the written version matches; use this receipt directly.' };
		},
		accept(outgoing: readonly Message[]) {
			const sections = outgoing.flatMap(({ promptSections }) => promptSections?.map(({ text }) => text) ?? []);
			for (const [id, { message }] of records) {
				const line = message.content.split('\n', 1)[0]!;
				if (outgoing.some((row) => row.toolCallId === id && row.content.startsWith(line)) || sections.some((text) => text.includes(line))) delivered.add(id);
			}
		},
		async skipRead(call: ToolCall) {
			if (call.name !== 'Read' || !delivered.size) return;
			const { file_path: path, offset = 1, limit } = (call.input ?? {}) as Record<string, unknown>;
			if (typeof path !== 'string' || !/\.md$/iu.test(path) || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
				|| limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) return;
			const current = await fingerprint(path);
			if (!current) return;
			const start = Math.max(1, offset) - 1;
			for (const id of delivered) {
				const record = records.get(id)!;
				if (record.fingerprint !== current.fingerprint || (await fingerprint(record.path))?.path !== current.path) continue;
				const page = record.message.fileRead;
				if (page && start === page.start && Math.min(page.lineCount, limit === undefined ? Infinity : start + limit) === page.end
					&& (readEvidence(record.message, ctx.task.request.instruction)?.requested || /跳过重复操作|无需重读|不要重读/u.test(ctx.task.request.instruction))) {
					return 'The specified range was already read successfully and the application verified the file version is unchanged. Use the delivered record and evidence directly.';
				}
				const change = record.message.noteChange;
				if (!page && change && 'after' in change && start === 0 && limit === undefined && change.after.length <= 180) {
					return 'The application verified the file still matches the saved version. Use the delivered write receipt and body directly.';
				}
			}
			return undefined;
		},
	};
}

export function createResumeReview(
	source: TaskRequest,
	confirm: NonNullable<RunObserver['confirmResume']>,
	signal: AbortSignal,
	checkModel: () => void,
	save: (event: RunCheckpoint) => Promise<void>,
) {
	const cancelled = new AbortController();
	const reviewSignal = AbortSignal.any([signal, cancelled.signal]);
	const checkpoints: RunCheckpoint[] = [];
	let request: ModelRequest | undefined;
	let address: string | undefined;
	let decision: Promise<void> | undefined;
	let committed = false;
	const commit = async () => {
		if (committed) return;
		reviewSignal.throwIfAborted();
		for (const event of checkpoints) await save(event);
		checkpoints.length = 0;
		committed = true;
	};

	const review: ResumeReview = {
		prepare(input) { request = input; },
		async beforeSend(destination) {
			reviewSignal.throwIfAborted();
			checkModel();
			if (address !== undefined && destination !== address) {
				throw new Error('续做的发送地址已改变，请重新确认。');
			}
			if (!decision) {
				if (!request) throw new Error('无法确认续做请求。');
				address = destination;
				const preview = { address, request, source };
				decision = (async () => {
					if (!await confirm(preview, reviewSignal)) cancelled.abort(pauseRun);
					reviewSignal.throwIfAborted();
					checkModel();
					// 只有确认发送后才提交续做进度，关闭确认不会推进或结束原任务。
				await commit();
				})();
			}
			await decision;
			reviewSignal.throwIfAborted();
			checkModel();
		},
	};
	return {
		signal: reviewSignal,
		review,
		get committed() { return committed; },
		commit,
		async record(event: RunCheckpoint) {
			if (committed) await save(event);
			else checkpoints.push(event);
		},
	};
}
