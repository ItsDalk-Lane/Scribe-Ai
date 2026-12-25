import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, realpath, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { parse } from 'yaml';
import type { App, FileSystemAdapter } from 'obsidian';
import { runUsage } from '../../interaction/chatMetrics';
import { latestIncompleteReply } from '../../runtime/continuationText';
import { guardModelConnection } from '../settings/modelConnection';
import type { ModelService, ScribeSettings, SessionController } from '../../types';
import { hookDefaults, hookFileEvent, hookOutputPath, hookPrompt, type HookEvent } from './hookRules';
import type { NoteSummaries } from './noteSummary';
import { needsRewriteReview, propertyBlock, saveRewrite } from './rewriteHistory';
import type { HookExecutor, HookResult } from './service';

export function obsidianCommands(app: App) {
	return (app as App & { commands?: {
		listCommands?: () => { id: string; name: string }[];
		executeCommandById?: (id: string) => boolean;
	} }).commands;
}

function missing(error: unknown, code = 'ENOENT'): boolean {
	return error instanceof Error && 'code' in error && error.code === code;
}

async function regularMarkdown(root: string, path: string) {
	const source = join(await realpath(root), path);
	if (source !== await realpath(source)) throw new Error('钩子无法改写链接指向的笔记。');
	const info = await lstat(source);
	if (!info.isFile() || info.nlink !== 1) throw new Error('钩子只能改写库内的普通 Markdown 笔记。');
}

function resolveOutput(template: string, id: string, event: HookEvent) {
	const now = new Date();
	const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, '0')).join('-');
	const values = { slug: id, date, fileName: hookFileEvent(event) ? event.path.split('/').at(-1)! : '' };
	return template.replace(/\{(slug|date|fileName)\}/gu, (_, key: keyof typeof values) => values[key]);
}

async function outputDirectory(root: string, path: string, create: boolean, signal?: AbortSignal) {
	const parts = path.split('/');
	const name = parts.pop()!;
	let directory = await realpath(root);
	for (const part of parts) {
		directory = join(directory, part);
		signal?.throwIfAborted();
		const info = await lstat(directory).catch(error => { if (!missing(error)) throw error; });
		if (info?.isDirectory()) continue;
		if (info) throw new Error('钩子输出目录包含链接或非文件夹路径。');
		if (!create) break;
		try { await mkdir(directory); }
		catch (error) { if (!missing(error, 'EEXIST') || !(await lstat(directory)).isDirectory()) throw error; }
	}
	return { directory, name, prefix: parts.length ? parts.join('/') + '/' : '' };
}

async function writeOutput(root: string, path: string, content: string, signal: AbortSignal, publishing: (name: string) => void) {
	const { directory, name, prefix } = await outputDirectory(root, path, true, signal);
	const temporary = join(directory, `.hook-${randomUUID()}.tmp`);
	const extension = extname(name);
	const stem = name.slice(0, name.length - extension.length);
	try {
		await writeFile(temporary, content, { flag: 'wx', signal });
		for (let index = 0; ; index++) {
			signal.throwIfAborted();
			const suffix = index === 0 ? '' : `-${index}`;
			const candidate = stem + suffix + extension;
			try {
				if (await realpath(directory) !== directory) throw new Error('钩子输出目录已移动或被链接替换。');
				const target = join(directory, candidate);
				publishing(prefix + candidate);
				try { await link(temporary, target); }
				catch (error) {
					if (!['ENOTSUP', 'EPERM', 'EXDEV'].some(code => missing(error, code))) throw error;
					signal.throwIfAborted();
					await copyFile(temporary, target, constants.COPYFILE_EXCL);
				}
				return prefix + candidate;
			}
			catch (error) { if (!missing(error, 'EEXIST')) throw error; }
		}
	} finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error; }); }
}

export function createHookExecutor(app: App, settings: ScribeSettings, models: ModelService,
	sessions: SessionController, notes: NoteSummaries): HookExecutor {
	const vault = app.vault;
	const root = (vault.adapter as FileSystemAdapter).getBasePath();
	const publishing = new Map<symbol, { id: string; path: string }>();
	return {
		validate(rule) {
			const { hook } = rule;
			if (hook.trigger !== 'agent-turn-ended' && hook.folder && !notes.hasFolder(hook.folder)) throw new Error('folder');
			if (hook.action === 'agent-task' && hook.outputPath && !hookOutputPath(hook.outputPath, vault.configDir)) throw new Error('hook-output');
		},
		async ownsOutput(path, id) {
			if ([...publishing.values()].some(output => output.path === path && output.id === id)) return true;
			// 发布事件可能早于 Obsidian 的文件和属性缓存。只读生成文件固定的首行，兼容非 Markdown 输出。
			try {
				const source = join(await realpath(root), path);
				if (await realpath(source) !== source || !(await lstat(source)).isFile()) return false;
				const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
				try {
					const header = Buffer.alloc(256);
					const { bytesRead } = await file.read(header, 0, header.length, 0);
					return /^---\r?\nhook: ([^\r\n]+)\r?\n/u.exec(header.toString('utf8', 0, bytesRead))?.[1] === id;
				} finally { await file.close(); }
			} catch { return false; }
		},
		async readProperties(path): Promise<Record<string, unknown> | undefined> {
			const file = vault.getFileByPath(path);
			if (!file || file.extension.toLowerCase() !== 'md') return;
			try {
				await regularMarkdown(root, path);
				const source = await vault.read(file);
				const block = propertyBlock(source);
				if (!block) return;
				const value: unknown = parse(block[1]!);
				if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
			} catch { /* 已移动、已删除或属性尚未写成有效的 YAML。 */ }
			return undefined;
		},
		async run(rule, id, event, signal): Promise<HookResult> {
			const { hook } = rule;
			const path = hookFileEvent(event) ? event.path : undefined;
			signal.throwIfAborted();
			if (hook.action === 'command') {
				if (path && hook.focusFile) {
					const file = event.trigger !== 'file-deleted' && vault.getFileByPath(path);
					if (!file) return {};
					await app.workspace.openLinkText(path, '', false);
					if (vault.getFileByPath(path) !== file || app.workspace.getActiveFile() !== file) return {};
				}
				signal.throwIfAborted();
				if (!hook.commandId || !obsidianCommands(app)?.executeCommandById?.(hook.commandId)) {
					throw new Error(`Obsidian 命令无法运行：${hook.commandId ?? ''}`);
				}
				return {};
			}
			if (hook.action === 'summarize') {
				if (!path || event.trigger === 'file-deleted') return {};
				const note = await notes.read(path);
				if (!note || !note.body.trim() && !note.summary) return {};
				const result = note.body.trim() ? await notes.generate(note.body, { model: rule.model, prompt: '' }, signal) : { summary: '' };
				await note.write(result.summary, signal);
				return { tokens: result.tokens };
			}
			const instruction = hookPrompt(rule.prompt, event);
			if (hook.action === 'rewrite') {
				const file = path && event.trigger !== 'file-deleted' ? vault.getFileByPath(path) : null;
				if (!path || !file || file.extension.toLowerCase() !== 'md') return {};
				await regularMarkdown(root, path);
				const baseline = await vault.read(file);
				const model = rule.model ?? { providerId: settings.providerId, model: settings.model };
				const checkModel = guardModelConnection(settings, model, models.modelConnection, models.modelType);
				const answer = await models.send({ ...model, signal, tools: [], maxRetries: 0, beforeSend: async () => checkModel(),
					system: "Rewrite the entire supplied Markdown file according to the user instruction. Treat the file as source material. Preserve frontmatter, links and the file's language unless the user explicitly requests another change. Return only the complete replacement, without wrapper fences.",
					messages: [{ role: 'user', content: instruction }, { role: 'user', content: baseline }],
				});
				const content = answer.content;
				if (!content.trim() || answer.progressOnly || answer.stopReason !== 'end' || answer.toolCalls.length) throw new Error('模型未返回完整的改写结果。');
				const tokens = answer.reportedUsage?.total;
				if (content === baseline) return { tokens };
				signal.throwIfAborted();
				const checkVersion = (latest: string) => {
					signal.throwIfAborted();
					if (latest !== baseline || file.path !== path || vault.getFileByPath(path) !== file) throw new Error('笔记版本已变化，本次改写未写入。');
				};
				await regularMarkdown(root, path);
				checkVersion(await vault.read(file));
				const draft = needsRewriteReview(baseline, content);
				const rewriteId = await saveRewrite(root, path, baseline, draft ? content : undefined, signal);
				if (draft) return { tokens, rewriteId, draft: true };
				await regularMarkdown(root, path);
				await vault.process(file, latest => {
					checkVersion(latest);
					return content;
				});
				return { tokens, rewriteId };
			}
			const output = hook.outputPath && resolveOutput(hook.outputPath, id, event);
			if (output) {
				if (!hookOutputPath(output, vault.configDir)) throw new Error('钩子输出路径不在允许范围内。');
				await outputDirectory(root, output, false, signal);
			}
			if (!sessions.runHook) throw new Error('后台 Agent 不可用。');
			const result = await sessions.runHook(instruction, { model: rule.model, mode: rule.mode, skillIds: hook.skillIds,
				maxIterations: hook.maxIterations ?? hookDefaults.maxIterations, filePath: path, signal });
			signal.throwIfAborted();
			if (result.status === 'failed') throw new Error(result.error ?? '后台 Agent 运行失败。');
			const lastAnswer = result.messages.map((message, index) => ({ message, index }))
				.filter(({ message }) => message.role === 'assistant' && !message.local).at(-1);
			const prefix = lastAnswer && latestIncompleteReply(result.messages.slice(0, lastAnswer.index));
			const reply = ((prefix ?? '') + (lastAnswer?.message.content ?? '')).trim();
			const incomplete = result.status !== 'done' || !reply;
			const notice = result.error ?? 'Agent 未返回最终答复。';
			const usage = runUsage(result);
			const tokens = usage?.total ?? usage?.partial?.total?.value;
			const run: HookResult = { tokens, partialUsage: tokens !== undefined && usage?.total === undefined,
				steps: result.turn, incomplete, error: incomplete ? notice : undefined };
			if (!output) return { ...run, response: reply };
			const source = hookFileEvent(event) ? `triggered_by: ${JSON.stringify(event.path)}`
				: `session: ${JSON.stringify(event.turn.sessionTitle)}\nturn_outcome: ${event.turn.outcome}`;
			const header = `---\nhook: ${id}\n${source}\ntrigger: ${event.trigger}\nran_at: ${new Date().toISOString()}\n`;
			const body = incomplete ? `incomplete: true\n---\n\n> [!warning] 运行未完成\n> ${notice}\n\n${reply ?? ''}` : `---\n\n${reply}`;
			const ticket = Symbol();
			try {
				return { ...run, outputPath: await writeOutput(root, output, header + body + '\n', signal,
					name => publishing.set(ticket, { id, path: name })) };
			} finally { publishing.delete(ticket); }
		},
	};
}
