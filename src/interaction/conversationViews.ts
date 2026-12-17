import type { Workspace, WorkspaceLeaf } from 'obsidian';
import { CHAT_VIEW_TYPE, SIDE_CHAT_VIEW_TYPE, SUBAGENT_VIEW_TYPE } from '../constants';
import type { PanelLocation } from '../orchestration/settings/panelLocation';
import { locationLeaf, locationRoot } from './paneLocation';

export type SubagentTabState = { conversationId: string; agentId: string; name: string };

export function readSubagentTabState(state: unknown): SubagentTabState | undefined {
	if (typeof state !== 'object' || !state) return;
	const { conversationId, agentId, name } = state as Partial<SubagentTabState>;
	if (typeof conversationId === 'string' && conversationId && typeof agentId === 'string' && agentId
		&& typeof name === 'string' && name) return { conversationId, agentId, name };
	return undefined;
}

/** 以弹窗承载的侧聊；工作区没有对应叶节点，由主插件传入的宿主负责显示和关闭。 */
export interface SideChatModalHost {
	readonly conversationId: string;
	readonly chatId: string;
	receive(opening: unknown): Promise<void>;
	reveal(): void;
	close(): void;
}

/** 以弹窗承载的子代理详情。 */
export interface SubagentModalHost {
	readonly conversationId: string;
	readonly key: string;
	reveal(): void;
	close(): void;
}

export class ConversationViews {
	readonly sideChatParents = new Map<WorkspaceLeaf, string>();
	readonly sideChatModals = new Map<string, SideChatModalHost>();
	readonly subagentModals = new Map<string, SubagentModalHost>();
	private opening = new Map<string, Promise<void>>();
	private activeChatLeaf: WorkspaceLeaf | null = null;

	constructor(private workspace: Workspace) {}

	/** 记录最近激活的主聊或侧聊窗口，右键文件列表时可投放到该窗口。 */
	trackActiveLeaf = (leaf: WorkspaceLeaf | null) => {
		const type = leaf?.getViewState().type;
		if (type === CHAT_VIEW_TYPE || type === SIDE_CHAT_VIEW_TYPE) this.activeChatLeaf = leaf;
	};

	seedActiveChat = () => {
		this.trackActiveLeaf(this.workspace.getMostRecentLeaf());
	};

	resolveActiveChatLeaf(): WorkspaceLeaf | null {
		const open = [
			...this.workspace.getLeavesOfType(CHAT_VIEW_TYPE),
			...this.workspace.getLeavesOfType(SIDE_CHAT_VIEW_TYPE),
		];
		if (this.activeChatLeaf && open.includes(this.activeChatLeaf)) return this.activeChatLeaf;
		return open[0] ?? null;
	}

	/** 同一父会话只保留一个侧聊，叶节点和弹窗都参与复用。 */
	findSideChat(parentId: string): WorkspaceLeaf | SideChatModalHost | undefined {
		const modal = this.sideChatModals.get(parentId);
		if (modal) return modal;
		return [...this.sideChatParents].find(([, id]) => id === parentId)?.[0];
	}

	findSideChatModal(parentId: string, chatId: string): SideChatModalHost | undefined {
		const modal = this.sideChatModals.get(parentId);
		return modal?.chatId === chatId ? modal : undefined;
	}

	openSubagent(target: SubagentTabState, unavailable: string, location: PanelLocation = 'right-sidebar',
		openModal?: (target: SubagentTabState, onClose: () => void) => SubagentModalHost): Promise<void> {
		const key = JSON.stringify([target.conversationId, target.agentId]);
		const pending = this.opening.get(key);
		if (pending) return pending;
		const opening = this.reveal(target, unavailable, location, openModal).finally(() => this.opening.delete(key));
		this.opening.set(key, opening);
		return opening;
	}

	private async reveal(target: SubagentTabState, unavailable: string, location: PanelLocation,
		openModal?: (target: SubagentTabState, onClose: () => void) => SubagentModalHost) {
		const { workspace } = this;
		const key = JSON.stringify([target.conversationId, target.agentId]);
		if (location === 'modal') {
			if (!openModal) throw new Error(unavailable);
			const current = this.subagentModals.get(key);
			if (current) {
				current.reveal();
				return;
			}
			// 弹窗会遮住工作区，同一时间只保留一个子代理详情，切换时先关闭上一个。
			for (const other of [...this.subagentModals.values()]) other.close();
			this.subagentModals.clear();
			const host = openModal(target, () => {
				if (this.subagentModals.get(key) === host) this.subagentModals.delete(key);
			});
			this.subagentModals.set(key, host);
			return;
		}
		const root = locationRoot(workspace, location);
		const existing = workspace.getLeavesOfType(SUBAGENT_VIEW_TYPE).find((leaf) => {
			const state = leaf.getViewState().state;
			return leaf.getRoot() === root && state?.conversationId === target.conversationId && state.agentId === target.agentId;
		});
		if (existing) {
			await workspace.revealLeaf(existing);
			return;
		}
		const leaf = locationLeaf(workspace, location);
		if (!leaf) throw new Error(unavailable);
		try {
			await leaf.setViewState({ type: SUBAGENT_VIEW_TYPE, state: target, active: true });
			await workspace.revealLeaf(leaf);
		} catch (error) {
			leaf.detach();
			throw error;
		}
	}

	closeConversation(conversationId: string) {
		for (const [leaf, parentId] of this.sideChatParents) {
			if (parentId !== conversationId) continue;
			this.sideChatParents.delete(leaf);
			leaf.detach();
		}
		this.sideChatModals.get(conversationId)?.close();
		for (const host of this.subagentModals.values()) {
			if (host.conversationId === conversationId) host.close();
		}
		for (const leaf of this.workspace.getLeavesOfType(SUBAGENT_VIEW_TYPE)) {
			if (leaf.getViewState().state?.conversationId === conversationId) leaf.detach();
		}
	}

	/** 插件卸载时关闭所有弹窗，避免留下无主的模态框。 */
	closeModals() {
		for (const host of this.sideChatModals.values()) host.close();
		for (const host of this.subagentModals.values()) host.close();
	}
}
