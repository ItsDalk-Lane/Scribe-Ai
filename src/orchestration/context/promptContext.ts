import { deleteToolName } from '../../tools/backupTools';
import { Buffer } from 'node:buffer';
import { platform } from 'node:os';
import type { App } from 'obsidian';
import { normalizeVaultRelativePath, resolveToolPath, toolAbsolutePath } from '../../tools/support/pathUtils';
import type { Message, ModelRequest, ReportedUsage, RunContext, SavedRun, ToolCall } from '../../types';
import { runProgressFilename, SCRIBE_DATA_DIRECTORY } from '../storage/paths';
import { promptMessage } from './promptXml';
import type { PromptSection } from './promptXml';

export interface PromptCheckpoint {
	/** Only the delivered original of a bounded, whole selected note. Never replayed in a prompt checkpoint. */
	selectedNoteText?: string;
	after: number;
	key: string;
	section: PromptSection;
}

const selectedNoteKey = 'selected-note-receipt';

export function isSelectedNoteReceipt({ key }: PromptCheckpoint): boolean {
	return key === selectedNoteKey;
}

const projectTags = new Set(['project-context', 'project-rules', 'available-skills', 'available-subagents', 'mcp-context']);
const sessionTags = new Set(['session-context', 'session-snapshot', 'memory-index']);
const journalTags = new Set([...projectTags, ...sessionTags, 'system-reminder', 'skill-instructions', 'subagent-state', 'subagent-assignment', 'collaboration-update']);
const maxBytes = 64 * 1024;

function validSource(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false;
	const item = value as Record<string, unknown>;
	return typeof item.path === 'string' && item.path.length <= 4_096
		&& (item.kind === undefined || (typeof item.kind === 'string' && ['file', 'memory', 'mcp', 'skill', 'runtime'].includes(item.kind)))
		&& (item.version === undefined || (typeof item.version === 'string' && item.version.length <= 240))
		&& typeof item.fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(item.fingerprint)
		&& (item.mtimeMs === undefined || (Number.isFinite(item.mtimeMs) && Number(item.mtimeMs) >= 0));
}

export function isPromptCheckpoint(value: unknown): value is PromptCheckpoint {
	if (!value || typeof value !== 'object') return false;
	const { after, key, section, selectedNoteText } = value as PromptCheckpoint;
	return Number.isSafeInteger(after) && after >= 0 && typeof key === 'string' && key.length <= 240
		&& typeof section?.text === 'string' && Buffer.byteLength(section.text) <= maxBytes && journalTags.has(section.tag)
		&& (selectedNoteText === undefined || (key === selectedNoteKey && section.source?.kind === 'file' && typeof selectedNoteText === 'string' && Buffer.byteLength(selectedNoteText) <= 8192))
		&& (section.source === undefined || validSource(section.source))
		&& (section.sources === undefined || (Array.isArray(section.sources) && section.sources.length <= 64
			&& section.sources.every(validSource)))
		&& (section.catalog === undefined || (Array.isArray(section.catalog) && section.catalog.length <= 512
			&& section.catalog.every((item: unknown) => {
				if (!item || typeof item !== 'object') return false;
				const entry = item as { id?: unknown; version?: unknown; projectScoped?: unknown };
				return typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= 4_096
					&& typeof entry.version === 'string' && /^[a-f0-9]{32,64}$/u.test(entry.version)
					&& (entry.projectScoped === undefined || typeof entry.projectScoped === 'boolean');
			})))
		&& (section.scopePath === undefined || (key === 'active-note' && typeof section.scopePath === 'string'
			&& section.scopePath.length <= 4_096 && relativeVaultPath(section.scopePath)));
}

export function isPromptVisible(message: Message): boolean {
	return !message.subagentActivity && (message.role !== 'assistant'
		|| Boolean(message.content || message.rawAssistant || message.toolCalls?.length));
}

/** 阶段性进度说明仅用于界面展示，送回模型上下文时剥离其正文与总结标记，保留配对的工具调用与签名。 */
export function omitProgressUpdate(message: Message): Message {
	if (message.role !== 'assistant' || !message.progressUpdate) return message;
	const { segmentSummary: _summary, rawAssistant, ...rest } = message;
	if (!rawAssistant) return { ...rest, content: '' };
	const keepGoogleSignature = rawAssistant.protocol === 'google-generative-ai' || rawAssistant.protocol === 'google-vertex';
	const content = rawAssistant.content.flatMap((block): NonNullable<Message['rawAssistant']>['content'] => {
		if (block.type !== 'text') return [block];
		return keepGoogleSignature && block.textSignature ? [{ ...block, text: '' }] : [];
	});
	return { ...rest, content: '', rawAssistant: content.length ? { ...rawAssistant, content } : undefined };
}

/** Match persisted raw indices to messages still sent to the model after filtering UI rows. */
export function checkpointAnchor(messages: Message[], after: number): number {
	let anchor = Math.min(after, messages.length);
	while (anchor > 0 && !isPromptVisible(messages[anchor - 1]!)) anchor--;
	if (anchor === 0) return anchor;
	for (let index = anchor; index < messages.length; index++) {
		const next = messages[index]!;
		if (!isPromptVisible(next)) continue;
		if (next.role !== 'tool') break;
		anchor = index + 1;
	}
	return anchor;
}

export function insertPromptCheckpoints(messages: Message[], checkpoints: PromptCheckpoint[], include: (item: PromptCheckpoint) => boolean): Message[] {
	if (!checkpoints.length) return messages;
	const byPosition = new Map<number, PromptSection[]>();
	for (const item of checkpoints) if (include(item)) {
		const anchor = checkpointAnchor(messages, item.after);
		const sections = byPosition.get(anchor) ?? [];
		sections.push(item.section);
		byPosition.set(anchor, sections);
	}
	if (!byPosition.size) return messages;
	const result: Message[] = [];
	const insert = (index: number) => {
		const sections = byPosition.get(index);
		if (sections?.length) result.push(promptMessage(...sections));
	};
	insert(0);
	messages.forEach((message, index) => {
		result.push(message);
		insert(index + 1);
	});
	return result;
}

export function contextDate(now: Date): string {
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function createRunPromptContext(
	history: SavedRun[], restored: SavedRun | undefined,
	save: (checkpoint: PromptCheckpoint) => Promise<void>,
) {
	const noteReceipts = (run: SavedRun | undefined) => (run?.promptCheckpoints ?? [])
		.filter(isSelectedNoteReceipt).flatMap(({ section }) => section.source?.kind === 'file' ? [section.source] : []);
	const previousNotes = noteReceipts(restored ?? history.at(-1));
	const past = history.flatMap(({ promptCheckpoints }) => promptCheckpoints ?? []).filter((item) => !isSelectedNoteReceipt(item));
	const committed = (restored?.promptCheckpoints ?? []).filter((item) => !isSelectedNoteReceipt(item));
	// 每条已落盘检查点属于哪一轮：按「原任务 + 位置」核对已交付上下文时要用，本轮新组装的还没有归属。
	const owners = new WeakMap<PromptCheckpoint, string>();
	for (const run of history) for (const item of run.promptCheckpoints ?? []) owners.set(item, run.state.taskId);
	for (const item of committed) owners.set(item, restored!.state.taskId);
	const sentNotes = new Set(noteReceipts(restored).map(({ path, fingerprint }) => JSON.stringify([path, fingerprint])));
	const noteOffers = new WeakMap<Message, PromptSection[]>();
	const deliveredNotes = (restored?.promptCheckpoints ?? []).filter(isSelectedNoteReceipt);
	const versionOf = (section: PromptSection) => JSON.stringify(section);
	const latest = new Map([...past, ...committed].map((checkpoint) => [checkpoint.key, versionOf(checkpoint.section)]));
	// 按实际派发顺序推进检查点。写盘失败时保留余下的整条队列，后续只重试保存。
	const pending: PromptCheckpoint[] = [];
	let writing = Promise.resolve();
	const drain = async () => {
		while (pending.length) {
			try { await save(pending[0]!); }
			catch { break; }
			pending.shift();
		}
	};
	const persist = () => writing = writing.then(drain);
	const directories = new Set<string>();
	const deliveredRules = new Map<string, string>();
	const directoryKey = 'directory:';
	const known = new Set([...past, ...committed].filter(({ key }) => key.startsWith(directoryKey)).map(({ key }) => key.slice(directoryKey.length)));

	return {
		committed,
		past,
		directories,
		deliveredRules,
		known,
		previousNotes, deliveredNotes,
		async flush() {
			await persist();
			return !pending.length;
		},
		offerNotes(message: Message, sections: PromptSection[]) {
			if (sections.length) noteOffers.set(message, sections);
		},
		async acceptNotes(messages: Message[]) {
			for (const message of messages) for (const section of noteOffers.get(message) ?? []) {
				const source = section.source;
				if (!source) continue;
				const entry = JSON.stringify([source.path, source.fingerprint]);
				if (sentNotes.has(entry)) continue;
				const checkpoint: PromptCheckpoint = { after: 0, key: selectedNoteKey, section: { tag: 'system-reminder', text: '', source },
					selectedNoteText: section.text.slice(section.text.indexOf('\n') + 1) };
				pending.push(checkpoint);
				deliveredNotes.push(checkpoint);
				sentNotes.add(entry);
			}
			if (pending.length) await persist();
		},
		ownerOf: (item: PromptCheckpoint) => owners.get(item),
		updates(values: PromptCheckpoint[]) {
			return values.filter((item) => isPromptCheckpoint(item) && latest.get(item.key) !== versionOf(item.section));
		},
		async record(items: PromptCheckpoint[]) {
			for (const item of items) {
				if (latest.get(item.key) === versionOf(item.section)) continue;
				pending.push(item);
				committed.push(item);
				latest.set(item.key, versionOf(item.section));
			}
			if (pending.length) await persist();
		},
		/** 同样内容在新位置再交付一次（例如 MCP 参考块的增量与此前某一块一字不差）：检查点照常落盘，不受“与最近一次相同就不记”的去重影响。 */
		async repeat(item: PromptCheckpoint) {
			if (committed.some((saved) => saved.key === item.key && saved.after === item.after && saved.section.text === item.section.text)) return;
			pending.push(item);
			committed.push(item);
			await persist();
		},
	};
}

export type RunPromptContext = ReturnType<typeof createRunPromptContext>;

function localWeekdayAndZone(now: Date): string {
	const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(now);
	const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
	return `${weekday}, local timezone ${timeZone}`;
}

export function localCalendar(now: Date): string {
	return `${contextDate(now)} (${localWeekdayAndZone(now)})`;
}

function relativeVaultPath(path: string): boolean {
	return !path.includes('\\') && normalizeVaultRelativePath(path) === path;
}

export async function canReplayActiveNote(ctx: RunContext, path: string): Promise<boolean> {
	if (!relativeVaultPath(path) || !/\.md$/iu.test(path)) return false;
	const target = await resolveToolPath(ctx, path, 'read').catch(() => undefined);
	ctx.signal.throwIfAborted();
	return target?.vaultPath === path && target.stat?.isFile() === true;
}

interface CorePluginSettings {
	enabled?: boolean;
	instance?: { options?: Record<string, unknown> };
}

export function environmentSnapshot(now: Date, app: App | undefined, ctx: RunContext, supplement = false): string {
	if (ctx.task.request.workspace?.mode === 'directory') {
		return `Workspace ${JSON.stringify(ctx.cwd)}. Relative paths resolve against this directory.\nOS ${platform()}. Date and timezone ${localCalendar(now)}.`;
	}
	const snapshot = supplement ? [`Current ${localWeekdayAndZone(now)}; weeks start on Monday.`]
		: [`OS ${platform()}, working directory is the vault root (.).`, `Date ${localCalendar(now)}; weeks start on Monday.`];
	if (!app) return snapshot.join('\n');
	const vault = app.vault as App['vault'] & { getConfig?(key: string): unknown };
	const internal = (app as App & { internalPlugins?: { getPluginById?(id: string): CorePluginSettings | undefined } }).internalPlugins;
	const enabledOptions = (id: string) => {
		const plugin = internal?.getPluginById?.(id);
		return plugin?.enabled ? plugin.instance?.options : undefined;
	};
	const folder = (value: unknown): string | undefined => {
		if (typeof value !== 'string') return;
		if (value === '' || value === '/') return '. (vault root)';
		if (relativeVaultPath(value) && ctx.permissions.canRead(toolAbsolutePath(ctx.cwd, value))) return JSON.stringify(value);
		return undefined;
	};
	const daily = enabledOptions('daily-notes');
	const dailyFolder = folder(daily?.folder);
	if (dailyFolder) snapshot.push(`Daily notes folder ${dailyFolder}.`);
	if (daily) snapshot.push(`Daily note naming format ${JSON.stringify(typeof daily.format === 'string' && daily.format || 'YYYY-MM-DD')}.`);
	const templateOptions = enabledOptions('templates');
	const templates = folder(templateOptions?.folder ?? templateOptions?.templates_folder);
	if (templates) snapshot.push(`Templates folder ${templates}.`);
	const attachment = vault?.getConfig?.('attachmentFolderPath');
	const attachmentFolder = attachment === './' || attachment === '.' ? 'current note directory'
		: typeof attachment === 'string' && attachment.startsWith('./') && relativeVaultPath(attachment.slice(2))
			? `${JSON.stringify(attachment)} (relative to current note)` : folder(attachment);
	if (attachmentFolder) snapshot.push(`Attachment folder ${attachmentFolder}.`);
	const linkFormat = vault?.getConfig?.('newLinkFormat');
	const useMarkdownLinks = vault?.getConfig?.('useMarkdownLinks');
	const linkStyle = linkFormat === 'relative' ? 'relative path' : linkFormat === 'absolute' ? 'vault-relative path' : linkFormat === 'shortest' ? 'shortest path' : '';
	const linkSyntax = useMarkdownLinks === true ? 'Markdown links' : useMarkdownLinks === false ? 'wikilinks' : '';
	if (linkSyntax || linkStyle) snapshot.push(`Default link format for new notes: ${[linkSyntax, linkStyle].filter(Boolean).join(', ')}.`);
	return snapshot.join('\n');
}

export function contextProgress(ctx: RunContext): string {
	return [
		ctx.task.request.approvedPlanTaskId && 'This task has a user-approved execution plan; follow the approved plan at the beginning of this task.',
		ctx.readFiles.size && 'Verify the current file before editing or citing the latest version. When citing an earlier version, rely on its read receipt from that time.',
		!ctx.subagentId && ctx.runCompaction?.summary && `The handoff record for this task is saved at ${SCRIBE_DATA_DIRECTORY}/conversations/${runProgressFilename(ctx.task.request.conversationId, ctx.task.id)}, and this handoff summary contains relevant progress.`,
	].filter(Boolean).join('\n');
}

export async function directoryWriteGuard(ctx: RunContext, call: ToolCall): Promise<string | undefined> {
	if (!ctx.promptContext || !ctx.directoryRules?.trusted()) return;
	const key = call.name === 'NotebookEdit' ? 'notebook_path'
		: call.name === 'Edit' || call.name === 'Write' || call.name === deleteToolName ? 'file_path' : undefined;
	if (!key) return;
	const input = (call.input as Record<string, unknown> | null)?.[key];
	if (typeof input !== 'string') return;
	const target = await resolveToolPath(ctx, input, 'write', { allowMissing: true }).catch(() => undefined);
	ctx.signal.throwIfAborted();
	if (!target?.vaultPath || !ctx.permissions.canRead(target.absolutePath)) return;
	ctx.promptContext.directories.add(target.vaultPath);
	const rules = await ctx.directoryRules.forPath(target.vaultPath);
	if (rules.some(({ path: rule, text }) => ctx.promptContext?.deliveredRules.get(rule) !== text)) {
		return 'Project rules for this directory have not been delivered yet. This write was not executed; retry after receiving the rules.';
	}
	return undefined;
}

export function contextUsage(request: ModelRequest, usage?: ReportedUsage) {
	const estimate = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
	const totals = { system: estimate(request.system ?? ''), tools: estimate(JSON.stringify(request.tools)), project: 0, session: 0, dialog: 0 };
	for (const message of request.messages) {
		totals.dialog += estimate(message.content);
		for (const { tag, text } of message.promptSections ?? []) {
			const key = projectTags.has(tag) ? 'project' : sessionTags.has(tag) ? 'session' : 'dialog';
			totals[key] += estimate(text);
		}
	}
	return { ...totals, ...(usage?.cacheRead !== undefined && { cacheRead: usage.cacheRead }),
		...(usage?.cacheWrite !== undefined && { cacheWrite: usage.cacheWrite }) };
}
