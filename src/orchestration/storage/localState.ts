import { readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { App } from 'obsidian';
import { restoreChatGoal } from '../../interaction/chatGoal';
import { restoredTimelineExpansion } from '../../interaction/chatTimeline';
import type { CommandRule, CommandScope, ConversationStore, ExecutionMode } from '../../types';
import { matchesCommand, validCommandScope } from '../../tools/support/commandApproval';
import { removeSecret } from '../../communication/credentials';
import type { WorkspaceGroup } from '../workspace';
import { validWorkspace } from '../workspace';
import { ensurePrivateStoredDirectory, readStoredJson, storageStat, writeStoredJson } from './jsonFile';

import { conversationDirectory, conversationIdPattern } from './paths';

type LocalStorage = Pick<App, 'loadLocalStorage' | 'saveLocalStorage'> & {
	secretStorage: Pick<App['secretStorage'], 'getSecret' | 'setSecret'> & { listSecrets?(): string[]; deleteSecret?(id: string): boolean };
};
type Goals = Pick<ConversationStore, 'loadGoal' | 'saveGoal'>;

const expansionKey = 'scribe-ai:timeline-expanded';
const oauthDeviceIdKey = 'oauth-device-id';
const localProfileKey = 'scribe-ai-local-profile';
const workspacePrefix = 'scribe-ws-';
const memoryScopePattern = /^[a-f0-9]{64}$/u;
const goalKey = (id: string) => `scribe-ai:chat-goal:${id}`;
export const executionModeKey = (id?: string) => id ? `scribe-ai:execution-mode:${id}` : 'scribe-ai:last-execution-mode';
const globalLegacyKeys = [executionModeKey(), expansionKey, oauthDeviceIdKey];

export type ApprovedCommand = CommandRule;

export interface NoteDialogSize {
	width: number;
	composerHeight: number;
}

function noteDialogSize(value: unknown): NoteDialogSize | undefined {
	const { width, composerHeight } = record(value);
	return typeof width === 'number' && Number.isSafeInteger(width) && width > 0
		&& typeof composerHeight === 'number' && Number.isSafeInteger(composerHeight) && composerHeight > 0
		? { width, composerHeight } : undefined;
}

interface StoredState {
	device: string;
	contextScope?: string;
	legacyMemoryScope?: string;
	trustDirectoryRules?: true;
	workspaceGroups?: WorkspaceGroup[];
	longTermMemory?: true;
	lastExecutionMode: ExecutionMode;
	conversationModes: Record<string, ExecutionMode>;
	noteDialogs?: Record<string, string[]>;
	noteDialogSize?: NoteDialogSize;
	timelineExpanded: string[];
	oauthDeviceId?: string;
	approvedCommands: ApprovedCommand[];
	workspaceReceiptsSwept?: true;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function storedWorkspaceGroups(saved: Record<string, unknown>): WorkspaceGroup[] {
	const validPath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value)
		&& value.length <= 32768 && !value.includes('\0');
	const paths = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter(validPath))] : [];
	const groups: WorkspaceGroup[] = Array.isArray(saved.workspaceGroups)
		? saved.workspaceGroups.flatMap(value => {
			const { id, folders, previousFolders, pinned } = record(value);
			const current = paths(folders);
			const previous = paths(previousFolders).filter(path => !current.includes(path));
			return validPath(id) && current.length ? [{ id, folders: current,
				...(previous.length && { previousFolders: previous }), ...(pinned === true && { pinned: true as const }) }] : [];
		}) : paths(saved.workspacePaths).map(path => ({ id: path, folders: [path] }));
	const used = new Set<string>();
	return groups.filter(group => {
		const keys = [group.id, ...group.folders, ...group.previousFolders ?? []];
		if (keys.some(key => used.has(key))) return false;
		for (const key of keys) used.add(key);
		return true;
	});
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
		if (entry.workspace !== undefined && typeof entry.workspace !== 'string') return [];
		if (entry.scope !== undefined && !validCommandScope(entry.scope)) return [];
		return typeof entry.cwd === 'string' && typeof entry.command === 'string' && entry.command.trim()
			? [{ cwd: entry.cwd, command: entry.command, ...(typeof entry.workspace === 'string' && { workspace: entry.workspace }),
				...(entry.scope && { scope: entry.scope }) }] : [];
	}).slice(-MAX_APPROVED_COMMANDS);
}

function legacyValue(app: Pick<App, 'loadLocalStorage'>, key: string): unknown {
	try { return app.loadLocalStorage(key); } catch { return undefined; }
}

export async function initializeLocalState(path: string, app: LocalStorage, conversationIds: readonly string[], conversationRoot?: string) {
	const ids = [...new Set(conversationIds)];
	const localFilename = 'local-state.json';
	const localPath = (id: string) => join(conversationDirectory(conversationRoot!, id), localFilename);
	const writeLocalMode = async (id: string, mode: ExecutionMode, check?: () => void) => {
		if (!conversationRoot) return;
		const directory = conversationDirectory(conversationRoot, id);
		if (!(await storageStat(directory))?.isDirectory()) return;
		await ensurePrivateStoredDirectory(directory);
		await writeStoredJson(localPath(id), { contextScope, executionMode: mode }, check);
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
	const workspaceKey = (id: string) => workspacePrefix + createHash('sha256').update(JSON.stringify([contextScope, id])).digest('hex').slice(0, 48);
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
		...(sameContext && (Array.isArray(saved.workspaceGroups) || Array.isArray(saved.workspacePaths)) && { workspaceGroups: storedWorkspaceGroups(saved) }),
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
		...(sameContext && 'noteDialogs' in saved && { noteDialogs: Object.fromEntries(Object.entries(record(saved.noteDialogs))
			.flatMap(([path, value]) => {
				const ids = (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === 'string' && conversationIdPattern.test(id));
				return ids.length ? [[path, [...new Set(ids)]]] : [];
			})) }),
		...(sameContext && { noteDialogSize: noteDialogSize(saved.noteDialogSize) }),
		...(sameContext && saved.workspaceReceiptsSwept === true && { workspaceReceiptsSwept: true as const }),
	};
	const storageValue = (value: StoredState) => {
		if (!conversationRoot) return value;
		const { conversationModes: _modes, ...shared } = value;
		return shared;
	};
	let swept = false;
	if (conversationRoot) {
		// 旧版逐对话写入钥匙串的回执已被签名取代，这里回收不再被任何对话引用的历史条目。
		const listSecrets = app.secretStorage.listSecrets?.bind(app.secretStorage);
		const sweeping = !state.workspaceReceiptsSwept && Boolean(listSecrets);
		const kept = new Set<string>();
		let complete = sweeping;
		for (const entry of await readdir(conversationRoot, { withFileTypes: true })) {
			const id = entry.name;
			if (!entry.isDirectory() || !conversationIdPattern.test(id)) continue;
			const directory = conversationDirectory(conversationRoot, id);
			await ensurePrivateStoredDirectory(directory);
			const local = record(await readStoredJson(localPath(id)));
			const mode = local.contextScope === contextScope ? executionMode(local.executionMode) : undefined;
			if (mode) state.conversationModes[id] = mode;
			else if (state.conversationModes[id]) await writeLocalMode(id, state.conversationModes[id]);
			if (!sweeping) continue;
			try {
				const stored = record(await readStoredJson(join(directory, `${id}.workspace.json`)));
				kept.add(workspaceKey(id));
				if (validWorkspace(stored.workspace) && stored.workspace.version) kept.add(workspaceKey('version-' + stored.workspace.version));
			} catch { complete = false; }
		}
		if (complete) {
			for (const key of listSecrets?.() ?? []) {
				if (key.startsWith(workspacePrefix) && !kept.has(key)) removeSecret(app.secretStorage, key);
			}
			state = { ...state, workspaceReceiptsSwept: true };
			swept = true;
		}
	}
	if (!sameContext || swept || !Object.prototype.hasOwnProperty.call(saved, 'approvedCommands')
		|| Object.prototype.hasOwnProperty.call(saved, 'searchVaultHistory')
		|| (conversationRoot && 'conversationModes' in saved)) await writeStoredJson(path, storageValue(state));

	let persisted = state;
	let writes = Promise.resolve();
	const pending = new Set<(current: StoredState) => StoredState>();
	let deviceIdSave: Promise<string> | undefined;
	let contextVersion = 0;
	function save(update: (current: StoredState) => StoredState, writeLocal?: () => Promise<void>, check?: () => void): Promise<void> {
		pending.add(update);
		state = update(state);
		const result = writes.then(async () => {
			pending.delete(update);
			try {
				// 从最近成功保存的版本应用本次修改，避免带上另一项保存失败的设置。
				const next = update(persisted);
				if (next !== persisted) {
					await writeLocal?.();
					// 分目录存储时，全局文件不包含逐对话模式。仅此字段变化无需再次发布。
					if (!writeLocal || next.lastExecutionMode !== persisted.lastExecutionMode) {
						await writeStoredJson(path, storageValue(next), check);
					}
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
		workspaceReceipt: (id: string) => app.secretStorage.getSecret(workspaceKey(id)),
		saveWorkspaceReceipt: (id: string, record: string) => app.secretStorage.setSecret(workspaceKey(id), record),
		signWorkspace: (payload: string) => createHmac('sha256', device).update('workspace-version:' + payload).digest('hex'),
		signAutomation: (payload: string) => createHmac('sha256', device).update('automation:' + contextScope + ':' + payload).digest('hex'),
		forgetWorkspaceReceipt: (id: string, version?: string) => {
			for (const key of [workspaceKey(id), ...(version ? [workspaceKey('version-' + version)] : [])]) {
				removeSecret(app.secretStorage, key);
			}
		},
		workspaceGroups: () => persisted.workspaceGroups ?? [],
		setWorkspaceGroup: (id: string, group?: WorkspaceGroup) => save(current => {
			const groups = current.workspaceGroups ?? [];
			const index = groups.findIndex(item => item.id === id);
			if (index < 0 && !group) return current;
			const next = groups.slice();
			next.splice(index < 0 ? next.length : index, index < 0 ? 0 : 1, ...(group ? [group] : []));
			return { ...current, workspaceGroups: next };
		}),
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
		noteDialogIds: (path: string): readonly string[] => state.noteDialogs?.[path] ?? [],
		linkNoteDialog: (path: string, id: string) => save((current) => {
			const ids = current.noteDialogs?.[path] ?? [];
			return ids.includes(id) ? current : { ...current, noteDialogs: { ...current.noteDialogs, [path]: [...ids, id] } };
		}),
		noteDialogSize: () => state.noteDialogSize,
		saveNoteDialogSize: (size: NoteDialogSize) => save((current) => ({ ...current, noteDialogSize: size })),
		moveNoteDialogs: (oldPath: string, newPath?: string) => save((current) => {
			const entries = Object.entries(current.noteDialogs ?? {});
			const affected = (path: string) => path === oldPath || path.startsWith(oldPath + '/');
			if (!entries.some(([path]) => affected(path))) return current;
			return { ...current, noteDialogs: Object.fromEntries([
				...entries.filter(([path]) => !affected(path)),
				...entries.flatMap(([path, id]) => affected(path) && newPath ? [[newPath + path.slice(oldPath.length), id] as const] : []),
			]) };
		}),
		savedExecutionMode: (id: string) => executionMode(persisted.conversationModes[id]),
		saveExecutionMode(mode: ExecutionMode, id?: string, rememberLast = true, check?: () => void): Promise<void> {
			return save((current) => {
				const lastExecutionMode = rememberLast ? mode : current.lastExecutionMode;
				if (current.lastExecutionMode === lastExecutionMode && (!id || current.conversationModes[id] === mode)) return current;
				const conversationModes = id ? { ...current.conversationModes, [id]: mode } : current.conversationModes;
				return { ...current, lastExecutionMode, conversationModes };
			}, id && conversationRoot ? () => writeLocalMode(id, mode, check) : undefined, check);
		},
		async forgetConversation(id: string): Promise<void> {
			await save((current) => {
				const conversationModes = { ...current.conversationModes };
				delete conversationModes[id];
				const noteDialogs = current.noteDialogs && Object.fromEntries(Object.entries(current.noteDialogs).flatMap(([path, linked]) => {
					const remaining = linked.filter((item) => item !== id);
					return remaining.length ? [[path, remaining]] : [];
				}));
				return { ...current, conversationModes, noteDialogs };
			});
			clear(executionModeKey(id));
			clear(goalKey(id));
		},
		approvedCommands: () => structuredClone(state.approvedCommands),
		isCommandApproved(cwd: string, command: string, workspace?: string, scope?: CommandScope): boolean {
			return validCommandScope(scope) && state.approvedCommands.some(entry => matchesCommand(entry, cwd, command, workspace, scope));
		},
		approveCommand(cwd: string, command: string, workspace?: string, scope?: CommandScope): Promise<void> {
			const saved = scope && { ...scope };
			const rule = { cwd, command, ...(workspace !== undefined && { workspace }), ...(saved && { scope: saved }) };
			return save((current) => current.approvedCommands.some(entry => matchesCommand(entry, cwd, command, workspace, saved))
				? current
				: { ...current, approvedCommands: [...current.approvedCommands, rule].slice(-MAX_APPROVED_COMMANDS) });
		},
		removeApprovedCommand(cwd: string, command: string, workspace?: string, scope?: CommandScope): Promise<void> {
			const saved = scope && { ...scope };
			return save((current) => {
				const remaining = current.approvedCommands.filter(entry => !matchesCommand(entry, cwd, command, workspace, saved));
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
