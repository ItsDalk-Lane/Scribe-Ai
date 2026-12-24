import type ScribeAiPlugin from '../main';
import { openMemoryCenter as openCenter, type MemoryCenterTab } from './memory/MemoryCenter';
import { openMemorySettings as openSettings, type MemorySettingsBridge } from './memory/MemorySettingsPanel';
import { memoryWorkspaceRoot, type MemoryHost } from './memory/memoryCommon';
import { normalizeWorkspacePath } from '../orchestration/memory/paths';

export type { MemoryCenterTab };

export function activeMemoryWorkspace(plugin: ScribeAiPlugin): string {
	const active = plugin.activeChatWorkspacePath;
	if (typeof active === 'string' && active.trim()) {
		try { return normalizeWorkspacePath(active); } catch { /* 无效路径回退库根。 */ }
	}
	return memoryWorkspaceRoot(plugin.app);
}

export function openMemories(plugin: ScribeAiPlugin, options: {
	tab?: MemoryCenterTab; workspacePath?: string; entryId?: string;
} = {}) {
	return openCenter(plugin, { ...options, workspacePath: options.workspacePath ?? activeMemoryWorkspace(plugin) });
}

export function openMemoryCenter(host: MemoryHost, options: {
	tab?: MemoryCenterTab; workspacePath?: string; entryId?: string;
} = {}) {
	return openCenter(host, options);
}

export function openMemorySettings(plugin: ScribeAiPlugin, onChanged?: () => void) {
	const host: MemoryHost & MemorySettingsBridge = {
		app: plugin.app,
		services: plugin.services,
		workspacePath: activeMemoryWorkspace(plugin),
		openLinkedConversation: (link, taskId, role) => plugin.openLinkedConversation(link, taskId, role),
		openOriginalSearchSettings: () => plugin.openSettingsPage('chats'),
		saveMemorySettings: (enabled) => plugin.saveMemorySettings(enabled),
		saveMemoryRoot: (root) => plugin.saveMemoryRoot(root),
		saveMemoryRecallSettings: (update) => plugin.saveMemoryRecallSettings(update),
		saveMemoryRetrospectiveSettings: (update) => plugin.saveMemoryRetrospectiveSettings(update),
		saveMemoryConsolidationSettings: (update) => plugin.saveMemoryConsolidationSettings(update),
	};
	return openSettings(host, onChanged);
}