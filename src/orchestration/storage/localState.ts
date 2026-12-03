import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { App } from 'obsidian';
import { restoreChatGoal } from '../../interaction/chatGoal';
import { restoredTimelineExpansion } from '../../interaction/chatTimeline';
import type { ConversationStore, ExecutionMode } from '../../types';
import { ensurePrivateStoredDirectory, readStoredJson, storageStat, writeStoredJson } from './jsonFile';

import { conversationDirectory, conversationIdPattern } from './paths';

type LocalStorage = Pick<App, 'loadLocalStorage' | 'saveLocalStorage'> & {
	secretStorage: Pick<App['secretStorage'], 'getSecret' | 'setSecret'>;
};
type Goals = Pick<ConversationStore, 'loadGoal' | 'saveGoal'>;

const expansionKey = 'scribe-ai:timeline-expanded';
const oauthDeviceIdKey = 'oauth-device-id';
const localProfileKey = 'scribe-ai-local-profile';
const memoryScopePattern = /^[a-f0-9]{64}$/u;
const goalKey = (id: string) => `scribe-ai:chat-goal:${id}`;
export const executionModeKey = (id?: string) => id ? `scribe-ai:execution-mode:${id}` : 'scribe-ai:last-execution-mode';
const globalLegacyKeys = [executionModeKey(), expansionKey, oauthDeviceIdKey];

export interface ApprovedCommand {
	cwd: string;
	command: string;
}

interface StoredState {
	device: string;
	contextScope?: string;
	legacyMemoryScope?: string;
	trustDirectoryRules?: true;
	longTermMemory?: true;
	lastExecutionMode: ExecutionMode;
	conversationModes: Record<string, ExecutionMode>;
	timelineExpanded: string[];
	oauthDeviceId?: string;
	approvedCommands: ApprovedCommand[];
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function executionMode(value: unknown): ExecutionMode | undefined {
	return value === 'ask' || value === 'auto-review' || value === 'full-access' ? value : undefined;
}

function deviceId(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

const MAX_APPROVED_COMMANDS = 200;

function approvedCommands(value: unknown): ApprovedCommand[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const entry = record(item);
		return typeof entry.cwd === 'string' && typeof entry.command === 'string' && entry.command.trim()
			? [{ cwd: entry.cwd, command: entry.command }] : [];
	}).slice(-MAX_APPROVED_COMMANDS);
}

function legacyValue(app: Pick<App, 'loadLocalStorage'>, key: string): unknown {
	try { return app.loadLocalStorage(key); } catch { return undefined; }
}

export async function initializeLocalState(path: string, app: LocalStorage, conversationIds: readonly string[], conversationRoot?: string) {
	const ids = [...new Set(conversationIds)];
	const localFilename = 'local-state.json';
	const localPath = (id: string) => join(conversationDirectory(conversationRoot!, id), localFilename);
	const writeLocalMode = async (id: string, mode: ExecutionMode) => {
		if (!conversationRoot) return;
		const directory = conversationDirectory(conversationRoot, id);
		if (!(await storageStat(directory))?.isDirectory()) return;
		await ensurePrivateStoredDirectory(directory);
		await writeStoredJson(localPath(id), { contextScope, executionMode: mode });
		const saved = record(await readStoredJson(localPath(id)));
		if (saved.contextScope !== contextScope || saved.executionMode !== mode) throw new Error('无法验证新的对话权限记录。');
	};
	// Obsidian keeps this random profile secret with the local vault registration.
	let device = deviceId(app.secretStorage.getSecret(localProfileKey));
	if (!device) {
		device = randomUUID();
		app.secretStorage.setSecret(localProfileKey, device);
	}
	const contextScope = createHash('sha256').update(JSON.stringify([device, path])).digest('hex');
	const saved = record(await readStoredJson(path));
	const sameContext = saved.device === device && saved.contextScope === contextScope;
	const legacyScope = sameContext ? saved.legacyMemoryScope
		: typeof saved.device === 'string' && memoryScopePattern.test(saved.device) ? saved.contextScope : undefined;
	const legacyMemoryScope = typeof legacyScope === 'string' && memoryScopePattern.test(legacyScope)
		&& legacyScope !== contextScope ? legacyScope : undefined;
	const oldMode = (id?: string) => executionMode(legacyValue(app, executionModeKey(id)));
	const storedModes = record(saved.conversationModes);
	let state: StoredState = {
		device,
		contextScope,
		...(legacyMemoryScope && { legacyMemoryScope }),
		...(sameContext && saved.trustDirectoryRules === true && { trustDirectoryRules: true as const }),
		...(sameContext && saved.longTermMemory === true && { longTermMemory: true as const }),
		lastExecutionMode: (sameContext ? executionMode(saved.lastExecutionMode) : oldMode()) ?? 'ask',
		conversationModes: Object.fromEntries((sameContext ? Object.keys(storedModes) : ids).flatMap((id) => {
			const mode = sameContext ? executionMode(storedModes[id]) : oldMode(id);
			return mode ? [[id, mode]] : [];
		})),
		timelineExpanded: [...restoredTimelineExpansion(sameContext ? saved.timelineExpanded : legacyValue(app, expansionKey))],
		oauthDeviceId: deviceId(sameContext ? saved.oauthDeviceId : legacyValue(app, oauthDeviceIdKey)),
		approvedCommands: sameContext ? approvedCommands(saved.approvedCommands) : [],
	};
	const storageValue = (value: StoredState) => {
		if (!conversationRoot) return value;
		const { conversationModes: _modes, ...shared } = value;
		return shared;
	};
	if (conversationRoot) {
		for (const entry of await readdir(conversationRoot, { withFileTypes: true })) {
			const id = entry.name;
			if (!entry.isDirectory() || !conversationIdPattern.test(id)) continue;
			await ensurePrivateStoredDirectory(conversationDirectory(conversationRoot, id));
			const local = record(await readStoredJson(localPath(id)));
			const mode = local.contextScope === contextScope ? executionMode(local.executionMode) : undefined;
			if (mode) state.conversationModes[id] = mode;
			else if (state.conversationModes[id]) await writeLocalMode(id, state.conversationModes[id]);
		}
	}
	if (!sameContext || !Object.prototype.hasOwnProperty.call(saved, 'approvedCommands')
		|| Object.prototype.hasOwnProperty.call(saved, 'searchVaultHistory')
		|| (conversationRoot && 'conversationModes' in saved)) await writeStoredJson(path, storageValue(state));

	let persisted = state;
	let writes = Promise.resolve();
	const pending = new Set<(current: StoredState) => StoredState>();
	let deviceIdSave: Promise<string> | undefined;
	let contextVersion = 0;
	function save(update: (current: StoredState) => StoredState, writeLocal?: () => Promise<void>): Promise<void> {
		pending.add(update);
		state = update(state);
		const result = writes.then(async () => {
			pending.delete(update);
			try {
				// 从最近成功保存的版本应用本次修改，避免带上另一项保存失败的设置。
				const next = update(persisted);
				if (next !== persisted) {
					await writeLocal?.();
					await writeStoredJson(path, storageValue(next));
					persisted = next;
				}
				if (!pending.size) state = persisted;
			} catch (error) {
				state = [...pending].reduce((current, next) => next(current), persisted);
				throw error;
			}
		});
		writes = result.catch(() => {});
		return result;
	}
	function clear(key: string): void {
		if (legacyValue(app, key) != null) app.saveLocalStorage(key, null);
	}
	function legacyGoal(id: string) {
		return restoreChatGoal(legacyValue(app, goalKey(id)));
	}
	async function restoreGoal(store: Goals, id: string) {
		const recorded = await store.loadGoal(id);
		const legacy = recorded === undefined ? legacyGoal(id) : undefined;
		if (legacy) await store.saveGoal(id, legacy);
		return { goal: legacy ?? restoreChatGoal(recorded), migrated: Boolean(legacy) };
	}
	const contextSetting = (key: 'trustDirectoryRules' | 'longTermMemory') =>
		state[key] === true && persisted[key] === true;
	const saveContextSetting = (key: 'trustDirectoryRules' | 'longTermMemory', enabled: boolean) => {
		contextVersion++;
		return save((current) => ({ ...current, [key]: enabled ? true : undefined })).finally(() => { contextVersion++; });
	};
	return {
		memoryScope: contextScope,
		legacyMemoryScope: () => state.legacyMemoryScope,
		clearLegacyMemoryScope: () => save((current) => current.legacyMemoryScope
			? { ...current, legacyMemoryScope: undefined } : current),
		contextVersion: () => contextVersion,
		directoryRulesTrusted: () => contextSetting('trustDirectoryRules'),
		saveDirectoryRulesTrust: (enabled: boolean) => saveContextSetting('trustDirectoryRules', enabled),
		memoryEnabled: () => contextSetting('longTermMemory'),
		saveMemoryEnabled: (enabled: boolean) => saveContextSetting('longTermMemory', enabled),
		loadExecutionMode(id?: string): ExecutionMode {
			return id ? executionMode(state.conversationModes[id]) ?? 'ask' : state.lastExecutionMode;
		},
		savedExecutionMode: (id: string) => executionMode(persisted.conversationModes[id]),
		saveExecutionMode(mode: ExecutionMode, id?: string, rememberLast = true): Promise<void> {
			return save((current) => {
				const lastExecutionMode = rememberLast ? mode : current.lastExecutionMode;
				if (current.lastExecutionMode === lastExecutionMode && (!id || current.conversationModes[id] === mode)) return current;
				const conversationModes = id ? { ...current.conversationModes, [id]: mode } : current.conversationModes;
				return { ...current, lastExecutionMode, conversationModes };
			}, id && conversationRoot ? () => writeLocalMode(id, mode) : undefined);
		},
		async forgetConversation(id: string): Promise<void> {
			await save((current) => {
				const conversationModes = { ...current.conversationModes };
				delete conversationModes[id];
				return { ...current, conversationModes };
			});
			clear(executionModeKey(id));
			clear(goalKey(id));
		},
		approvedCommands: () => state.approvedCommands.slice(),
		isCommandApproved(cwd: string, command: string): boolean {
			return state.approvedCommands.some((entry) => entry.cwd === cwd && entry.command === command);
		},
		approveCommand(cwd: string, command: string): Promise<void> {
			return save((current) => current.approvedCommands.some((entry) => entry.cwd === cwd && entry.command === command)
				? current
				: { ...current, approvedCommands: [...current.approvedCommands, { cwd, command }].slice(-MAX_APPROVED_COMMANDS) });
		},
		removeApprovedCommand(cwd: string, command: string): Promise<void> {
			return save((current) => {
				const remaining = current.approvedCommands.filter((entry) => entry.cwd !== cwd || entry.command !== command);
				return remaining.length === current.approvedCommands.length ? current : { ...current, approvedCommands: remaining };
			});
		},
		clearApprovedCommands(): Promise<void> {
			return save((current) => current.approvedCommands.length ? { ...current, approvedCommands: [] } : current);
		},
		timelineExpanded: () => restoredTimelineExpansion(state.timelineExpanded),
		saveTimelineExpanded(expanded: ReadonlySet<string>) {
			const timelineExpanded = [...expanded];
			return save((current) => ({ ...current, timelineExpanded }));
		},
		getOAuthDeviceId(): Promise<string> {
			if (persisted.oauthDeviceId) return Promise.resolve(persisted.oauthDeviceId);
			if (deviceIdSave) return deviceIdSave;
			const id = randomUUID();
			deviceIdSave = save((current) => ({ ...current, oauthDeviceId: id })).then(() => id).finally(() => { deviceIdSave = undefined; });
			return deviceIdSave;
		},
		restoreGoal,
		hasLegacy(): boolean {
			return globalLegacyKeys.some((key) => legacyValue(app, key) != null)
				|| ids.some((id) => legacyValue(app, executionModeKey(id)) != null || Boolean(legacyGoal(id)));
		},
		async migrateLegacyGoals(store: Goals): Promise<void> {
			for (const id of ids) if (legacyGoal(id)) await restoreGoal(store, id);
		},
		async clearLegacy(store: Goals): Promise<void> {
			await writes;
			if (JSON.stringify(await readStoredJson(path)) !== JSON.stringify(storageValue(persisted))) throw new Error('无法确认插件状态已经迁移。');
			for (const key of globalLegacyKeys) clear(key);
			for (const id of ids) {
				clear(executionModeKey(id));
				if (legacyGoal(id) && (await store.loadGoal(id)) !== undefined) clear(goalKey(id));
			}
		},
	};
}

export type LocalState = Awaited<ReturnType<typeof initializeLocalState>>;
