import type ScribeAiPlugin from '../main';
import { memoryWorkspaceRoot, type MemoryHost } from './memoryV2/memoryCommon';
import { normalizeWorkspacePath } from '../orchestration/settings/memoryPaths';
import { openMemoryV2Center, memoryV2ContextForApp } from './memoryV2/MemoryV2Center';
import { Notice } from 'obsidian';
import { selectUiText } from './uiLanguage';
import { tr } from './locales/translate';
import { confirmAction } from './ConfirmModal';
import { memoryRolledBackFromV2 } from '../orchestration/memoryV2/runtime';

export type MemoryCenterTab = 'preferences' | 'decisions' | 'experiences' | 'history' | 'pending' | 'suggestions' | 'changes';

interface V2Target {
	memoryTab?: 'list' | 'sent' | 'history' | 'settings';
	requestId?: string;
	taskId?: string;
}
function targetFor(options: V2Target & { tab?: MemoryCenterTab; entryId?: string }) {
	const fromHistory = options.tab && ['history','changes','pending','suggestions'].includes(options.tab);
	return {
		tab: options.memoryTab ?? (fromHistory ? 'history' as const : 'list' as const),
		recordId: options.entryId, requestId: options.requestId, taskId: options.taskId,
	};
}

function settingsBridge(plugin: ScribeAiPlugin): Pick<MemoryHost,'saveMemoryV2Options'|'saveMemoryV2Runtime'|'openLinkedConversation'|'openOriginalSearchSettings'> {
	return {
		saveMemoryV2Options: (next, scope) => plugin.saveMemoryV2Options(next, scope),
		openOriginalSearchSettings: () => plugin.openSettingsPage('chats'),
		saveMemoryV2Runtime: runtime => plugin.saveMemoryV2Runtime(runtime),
		openLinkedConversation: (link,taskId,role) => plugin.openLinkedConversation(link,taskId,role),
	};
}

function inactiveMemory(host: MemoryHost, onChanged?: () => void) {
	const disabled = memoryRolledBackFromV2(host.services.settings);
	const message = disabled
		? selectUiText(['Memory is off. Both stores have been kept. Selecting Memory only changes which service loads next. Review the permissions in memory settings after reloading.',
			'记忆已停用。两版数据均已保留。选择当前记忆只会变更下次加载的服务，重新加载插件后请核对记忆设置中的授权。',
			'記憶已停用。兩版資料均已保留。選取目前記憶只會變更下次載入的服務，重新載入外掛後請核對記憶設定中的授權。'])
		: selectUiText(['Memory is unavailable. If you just changed versions, reload the plugin. You can also turn off memory and keep both stores. Legacy processing will stay off.',
			'记忆服务不可用。刚切换版本请先重新加载插件。也可以停用记忆并保留两版数据，旧版处理会保持关闭。',
			'記憶服務無法使用。剛切換版本請先重新載入外掛。也可以停用記憶並保留兩版資料，舊版處理會保持關閉。']);
	const save = host.saveMemoryV2Runtime;
	if (!save) { new Notice(message); return; }
	confirmAction(host.app,{
		title: tr('memory-v2-runtime'), message, cancelText:tr('cancel'),
		confirmText: disabled ? tr('memory-v2-runtime-v2') : selectUiText(['Turn off memory','停用记忆','停用記憶']),
		onConfirm: async () => {
			try { await save(disabled ? 'v2' : 'legacy'); }
			catch { new Notice(tr('could-not-save-this-setting')); return; }
			new Notice(tr('memory-v2-runtime-note'));
			onChanged?.();
		},
	});
}

export function activeMemoryWorkspace(plugin: ScribeAiPlugin): string {
	const active = plugin.activeChatWorkspacePath;
	if (typeof active === 'string' && active.trim()) {
		const normalized = normalizeWorkspacePath(active);
		if (!(normalized.startsWith('/') || /^[A-Za-z]:\//u.test(normalized))) throw new Error('活动聊天工作区路径未经验证。');
		return normalized;
	}
	return memoryWorkspaceRoot(plugin.app);
}

export function openMemories(plugin: ScribeAiPlugin, options: V2Target & {
	tab?: MemoryCenterTab; workspacePath?: string; entryId?: string; conversationId?: string;
	conversationKind?: 'dialog'; workspace?: import('../orchestration/workspace').Workspace;
} = {}) {
	if (memoryRolledBackFromV2(plugin.services.settings)) {
		return inactiveMemory({app:plugin.app,services:plugin.services,...settingsBridge(plugin)});
	}
	const workspacePath = options.workspacePath ?? activeMemoryWorkspace(plugin);
	const conversationId = options.conversationId ?? plugin.activeChatConversationId;
	const conversationKind = options.conversationKind ?? plugin.activeChatConversationKind;
	const workspace = options.workspace ?? plugin.activeChatWorkspace;
	const context = memoryV2ContextForApp(plugin.app, workspacePath, conversationId,
		plugin.services.localState?.memoryScope ?? '', {
			...(conversationKind === 'dialog' ? { conversationKind: 'dialog' as const } : {}),
			...(workspace ? { workspace } : {}),
		});
	return openMemoryV2Center({
		app: plugin.app, services: plugin.services, workspacePath, ...settingsBridge(plugin),
		...(conversationId ? { activeChatConversationId: conversationId } : {}),
		...(conversationKind ? { activeChatConversationKind: conversationKind } : {}),
		...(workspace ? { activeChatWorkspace: workspace } : {}),
	}, context, targetFor(options));
}

export function openMemoryCenter(host: MemoryHost, options: V2Target & {
	tab?: MemoryCenterTab; workspacePath?: string; entryId?: string; conversationId?: string;
	conversationKind?: 'dialog'; workspace?: import('../orchestration/workspace').Workspace;
} = {}) {
	if (memoryRolledBackFromV2(host.services.settings)) return inactiveMemory(host);
	const conversationId = options.conversationId ?? host.activeChatConversationId;
	const conversationKind = options.conversationKind ?? host.activeChatConversationKind;
	const workspace = options.workspace ?? host.activeChatWorkspace;
	const context = memoryV2ContextForApp(host.app, options.workspacePath ?? host.workspacePath, conversationId,
		host.services.localState?.memoryScope ?? '', {
			...(conversationKind === 'dialog' ? { conversationKind: 'dialog' as const } : {}),
			...(workspace ? { workspace } : {}),
		});
	return openMemoryV2Center({
		...host, activeChatConversationId: conversationId, activeChatConversationKind: conversationKind,
		activeChatWorkspace: workspace, workspacePath: options.workspacePath ?? host.workspacePath,
	}, context, targetFor(options));
}

export function openMemorySettings(plugin: ScribeAiPlugin, onChanged?: () => void) {
	if (memoryRolledBackFromV2(plugin.services.settings)) {
		return inactiveMemory({app:plugin.app,services:plugin.services,...settingsBridge(plugin)},onChanged);
	}
	const current = plugin.services;
	const service = current.memoryV2;
	if (!service) return inactiveMemory({app:plugin.app,services:current,...settingsBridge(plugin)},onChanged);
	// 数据库本身不可访问时仍要能从个性化设置停用该版本，不能绕道旧版编辑器。
	void service.status().catch(()=>undefined).then(status=>{
		if (plugin.services!==current || current.memoryV2!==service || memoryRolledBackFromV2(current.settings)) return;
		if (!status?.available || status.readOnly) {
			inactiveMemory({app:plugin.app,services:current,...settingsBridge(plugin)},onChanged);
			return;
		}
		openMemories(plugin, { memoryTab: 'settings' });
	}).catch(()=>{new Notice(tr('memory-open-failed'));});
}
