import type { Workspace, WorkspaceLeaf } from 'obsidian';
import { CHAT_VIEW_TYPE, SIDE_CHAT_VIEW_TYPE, SUBAGENT_VIEW_TYPE } from '../constants';

export type SubagentTabState = { conversationId: string; agentId: string; name: string };

export function readSubagentTabState(state: unknown): SubagentTabState | undefined {
	if (typeof state !== 'object' || !state) return;
	const { conversationId, agentId, name } = state as Partial<SubagentTabState>;
	if (typeof conversationId === 'string' && conversationId && typeof agentId === 'string' && agentId
		&& typeof name === 'string' && name) return { conversationId, agentId, name };
	return undefined;
}

export class ConversationViews {
	readonly sideChatParents = new Map<WorkspaceLeaf, string>();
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

	openSubagent(target: SubagentTabState, unavailable: string): Promise<void> {
		const key = JSON.stringify([target.conversationId, target.agentId]);
		const pending = this.opening.get(key);
		if (pending) return pending;
		const opening = this.reveal(target, unavailable).finally(() => this.opening.delete(key));
		this.opening.set(key, opening);
		return opening;
	}

	private async reveal(target: SubagentTabState, unavailable: string) {
		const { workspace } = this;
		const existing = workspace.getLeavesOfType(SUBAGENT_VIEW_TYPE).find((leaf) => {
			const state = leaf.getViewState().state;
			return leaf.getRoot() === workspace.rightSplit && state?.conversationId === target.conversationId && state.agentId === target.agentId;
		});
		if (existing) {
			await workspace.revealLeaf(existing);
			return;
		}
		const leaf = workspace.getRightLeaf(false);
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
		for (const leaf of this.workspace.getLeavesOfType(SUBAGENT_VIEW_TYPE)) {
			if (leaf.getViewState().state?.conversationId === conversationId) leaf.detach();
		}
	}
}
