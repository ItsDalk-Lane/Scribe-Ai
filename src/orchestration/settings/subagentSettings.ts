import type { RunContext, SubagentRole, SubagentSettings } from '../../types';
import { isThinkingLevel } from './thinking';

export const DEFAULT_SUBAGENT_SETTINGS: SubagentSettings = {
	mode: 'auto',
	maxConcurrent: 6,
	maxDepth: 1,
	roles: [],
};

export const BUILTIN_SUBAGENT_ROLES: readonly SubagentRole[] = [
	{
		name: 'default',
		description: 'Handles independent tasks that do not need a specialized role.',
		instructions: 'Complete the assigned task and return your findings and any remaining open issues to the delegating agent. Preserve the original user’s language intent for any user-facing text.',
	},
	{
		name: 'worker',
		description: 'Completes well-scoped writing, organization, or editing tasks.',
		instructions: 'Work strictly within your assigned scope. Other agents may be working concurrently—preserve their edits and report the changes you made. Preserve the original user’s language intent for any user-facing text.',
	},
	{
		name: 'explorer',
		readOnly: true,
		description: 'Searches and verifies materials to locate evidence directly relevant to a question.',
		instructions: 'Search and verify materials strictly read-only. Answer the specific assigned question with verifiable citations without modifying any files. Preserve the original user’s language intent for any user-facing text.',
	},
];

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function trimmed(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function positiveInteger(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function normalizeSubagentRole(raw: unknown): SubagentRole | undefined {
	const { name: rawName, description: rawDescription, instructions: rawInstructions, model: rawModel, readOnly } = object(raw);
	const name = trimmed(rawName);
	const description = trimmed(rawDescription);
	const instructions = trimmed(rawInstructions);
	if (!/^[a-z][a-z0-9_-]*$/u.test(name) || !description || !instructions) return;
	const rawSelection = object(rawModel);
	const providerId = trimmed(rawSelection.providerId);
	const model = trimmed(rawSelection.model);
	let selection: RunContext['model'] | undefined;
	if (providerId && model) {
		selection = { providerId, model };
		if (rawSelection.reasoning === null || isThinkingLevel(rawSelection.reasoning)) selection.reasoning = rawSelection.reasoning;
	}
	return { name, description, instructions, ...(selection && { model: selection }), ...(readOnly === true && { readOnly: true }) };
}

export function normalizeSubagentSettings(raw: unknown): SubagentSettings {
	const { mode, economicalRouting, maxConcurrent, maxDepth, roles: rawRoles } = object(raw);
	const roles = new Map<string, SubagentRole>();
	if (Array.isArray(rawRoles)) {
		for (const value of rawRoles) {
			const role = normalizeSubagentRole(value);
			if (role && !roles.has(role.name)) roles.set(role.name, role);
		}
	}
	return {
		mode: mode === 'auto' || mode === 'explicit' || mode === 'off' ? mode : DEFAULT_SUBAGENT_SETTINGS.mode,
		...(economicalRouting === false && { economicalRouting: false as const }),
		maxConcurrent: positiveInteger(maxConcurrent, DEFAULT_SUBAGENT_SETTINGS.maxConcurrent),
		maxDepth: positiveInteger(maxDepth, DEFAULT_SUBAGENT_SETTINGS.maxDepth),
		roles: Array.from(roles.values()),
	};
}
