import { isInVaultFolder, isVisibleVaultRelativePath } from '../vaultPaths';

export const hookTriggers = ['file-created', 'file-modified', 'file-deleted', 'file-renamed', 'agent-turn-ended'] as const;
export const hookActions = ['summarize', 'rewrite', 'agent-task', 'command'] as const;
export type HookTrigger = typeof hookTriggers[number];
export type HookAction = typeof hookActions[number];
export type HookScalar = string | number | boolean | null;
export type HookIssue = 'hook-trigger' | 'hook-action' | 'hook-filter' | 'hook-glob' | 'hook-debounce' | 'hook-cooldown' | 'hook-hourly' | 'hook-iterations' | 'hook-output' | 'hook-command';

export interface LifecycleHook {
	trigger: HookTrigger;
	action: HookAction;
	folder?: string;
	pathGlob?: string;
	frontmatterFilter?: Record<string, HookScalar>;
	debounceMs?: number;
	cooldownMs?: number;
	maxRunsPerHour?: number;
	maxIterations?: number;
	outputPath?: string;
	skillIds?: string[];
	commandId?: string;
	focusFile?: boolean;
}

export interface HookTurn {
	outcome: 'complete' | 'incomplete' | 'failed' | 'cancelled';
	toolCallCount: number;
	sessionTitle: string;
	userMessage: string;
}

export type HookEvent = {
	trigger: Exclude<HookTrigger, 'agent-turn-ended'>;
	path: string;
	oldPath?: string;
	frontmatter?: Record<string, unknown>;
} | { trigger: 'agent-turn-ended'; turn: HookTurn; turnCount: number };

export const hookDefaults = { debounceMs: 5000, cooldownMs: 30_000, maxIterations: 20, fileAgentRunsPerHour: 12 } as const;

export function hookHourlyLimit(hook: LifecycleHook): number {
	return hook.maxRunsPerHour ?? (hook.trigger !== 'agent-turn-ended' && hook.action === 'agent-task' ? hookDefaults.fileAgentRunsPerHour : 0);
}

export function newHook(): LifecycleHook {
	return { trigger: 'file-modified', action: 'summarize' };
}

export function hookUsesPrompt(action: HookAction): boolean {
	return action === 'agent-task' || action === 'rewrite';
}

export function hookFileEvent(event: HookEvent): event is Extract<HookEvent, { path: string }> {
	return event.trigger !== 'agent-turn-ended';
}

export function hookScalars(value: unknown): value is Record<string, HookScalar> {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(
		entry => entry === null || typeof entry === 'string' || typeof entry === 'boolean' || typeof entry === 'number' && Number.isFinite(entry));
}

export function hookRuleIssues(hook: LifecycleHook, prompt: string): Array<HookIssue | 'folder' | 'prompt'> {
	const issues: Array<HookIssue | 'folder' | 'prompt'> = [];
	const fileTrigger = hook.trigger !== 'agent-turn-ended';
	if (!hookTriggers.includes(hook.trigger)) issues.push('hook-trigger');
	if (!hookActions.includes(hook.action) || !fileTrigger && (hook.action === 'summarize' || hook.action === 'rewrite')) issues.push('hook-action');
	if (hookUsesPrompt(hook.action) && !prompt.trim()) issues.push('prompt');
	if (fileTrigger && hook.folder && !isVisibleVaultRelativePath(hook.folder)) issues.push('folder');
	if (fileTrigger && hook.pathGlob && (hook.pathGlob.length > 512 || /[\r\n\0]/u.test(hook.pathGlob))) issues.push('hook-glob');
	if (fileTrigger && hook.frontmatterFilter !== undefined && !hookScalars(hook.frontmatterFilter)) issues.push('hook-filter');
	const invalid = (value: number | undefined, minimum = 0) => value !== undefined
		&& (!Number.isInteger(value) || value < minimum || value > 2_147_483_647);
	if (invalid(hook.debounceMs)) issues.push('hook-debounce');
	if (invalid(hook.cooldownMs)) issues.push('hook-cooldown');
	if (invalid(hook.maxRunsPerHour)) issues.push('hook-hourly');
	if (hook.action === 'agent-task' && invalid(hook.maxIterations, 1)) issues.push('hook-iterations');
	if (hook.action === 'agent-task' && hook.outputPath
		&& (!hookOutputPath(hook.outputPath) || !fileTrigger && hook.outputPath.includes('{fileName}'))) issues.push('hook-output');
	if (hook.action === 'command' && !hook.commandId?.trim()) issues.push('hook-command');
	return issues;
}

export function matchesHook(hook: LifecycleHook, event: HookEvent, matchProperties = true): boolean {
	if (hook.trigger !== event.trigger) return false;
	if (!hookFileEvent(event)) return true;
	if (hook.folder && !isInVaultFolder(hook.folder, event.path)) return false;
	if (hook.pathGlob && !matchesGlob(hook.pathGlob, event.path)) return false;
	return !matchProperties || Object.entries(hook.frontmatterFilter ?? {}).every(([key, expected]) => event.frontmatter?.[key] === expected);
}

function matchesGlob(glob: string, path: string): boolean {
	// 用逐字符的匹配表实现通配符，匹配成本随路径和模式长度线性相乘。
	let positions = new Uint8Array(path.length + 1);
	positions[0] = 1;
	for (let index = 0; index < glob.length; index++) {
		const character = glob[index];
		const next = new Uint8Array(positions.length);
		if (character === '*') {
			const recursive = glob[index + 1] === '*';
			if (recursive) index++;
			next[0] = positions[0]!;
			for (let offset = 1; offset < next.length; offset++) {
				next[offset] = positions[offset] || ((recursive || path[offset - 1] !== '/') ? next[offset - 1]! : 0);
			}
		} else {
			for (let offset = 1; offset < next.length; offset++) {
				if (path[offset - 1] === character) next[offset] = positions[offset - 1]!;
			}
		}
		positions = next;
	}
	return positions[path.length] === 1;
}

export function hookPrompt(prompt: string, event: HookEvent): string {
	const values = new Map<string, string>([['trigger', event.trigger]]);
	if (hookFileEvent(event)) {
		values.set('filePath', event.path);
		values.set('fileName', event.path.split('/').at(-1)!);
		values.set('oldPath', event.oldPath ?? '');
	} else {
		values.set('turnOutcome', event.turn.outcome);
		values.set('turnCount', String(event.turnCount));
		values.set('toolCallCount', String(event.turn.toolCallCount));
		values.set('sessionTitle', event.turn.sessionTitle);
		values.set('userMessage', event.turn.userMessage);
	}
	return prompt.replace(/\{\{\s*(\w+)\s*\}\}/gu, (_, key: string) => values.get(key) ?? '');
}

export function hookOutputPath(path: string, configDir?: string): boolean {
	const lower = path.toLowerCase();
	if (configDir && isInVaultFolder(configDir.toLowerCase(), lower)) return false;
	if (lower.startsWith('.scribe-ai/hook-runs/')) return isVisibleVaultRelativePath(path.slice('.scribe-ai/hook-runs/'.length));
	return isVisibleVaultRelativePath(path);
}
