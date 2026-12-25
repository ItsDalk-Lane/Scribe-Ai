import { tr } from './locales/translate';
import { ItemView, WorkspaceLeaf } from 'obsidian';
import type { IconName } from 'obsidian';
import { createRoot } from 'react-dom/client';
import { PortalProvider } from '../ui/host/PortalProvider';
import ChatTabs from './ChatTabs';
import type { ChatTabRequest, OpenChatTab } from './ChatTabs';
import { CHAT_VIEW_DISPLAY, CHAT_VIEW_ICON, CHAT_VIEW_TYPE } from '../constants';
import type ScribeAiPlugin from '../main';
import type { HistoryTrigger } from './components/ChatNavigation';
import type { SkillDraft } from './components/skillMentionText';
import type { NoteRef } from '../types';
import { uiText } from './uiText';

/** Obsidian 聊天视图的宿主接入：视图生命周期归宿主，界面内容归 App */
export class ChatView extends ItemView {
	private root: ReturnType<typeof createRoot> | null = null;
	private openTab?: OpenChatTab;
	private toggleHistory?: () => void;
	private readonly historyTrigger: HistoryTrigger;
	private waiting: { request: ChatTabRequest; opened: () => void; failed: (error: Error) => void }[] = [];

	openSkillDraft(draft: SkillDraft): Promise<void> { return this.openChatTab(draft); }

	openAutomationDraft(instruction: string): Promise<void> {
		return this.openChatTab({ instruction, automationDraft: true });
	}

	openSavedConversation(conversationId: string): Promise<void> { return this.openChatTab({ conversationId }); }

	addReferencesToActiveTab(refs: NoteRef[]): Promise<void> { return this.openChatTab({ refs }); }

	openBlankWithReferences(refs: NoteRef[]): Promise<void> { return this.openChatTab({ refs, blank: true }); }

	private async openChatTab(request: ChatTabRequest): Promise<void> {
		if (this.openTab) await this.openTab(request);
		else await new Promise<void>((opened, failed) => this.waiting.push({ request, opened, failed }));
	}

	private registerTabOpener = (open?: OpenChatTab) => {
		this.openTab = open;
		if (open) for (const { request, opened, failed } of this.waiting.splice(0)) {
			void Promise.resolve().then(() => open(request)).then(opened, failed);
		}
	};

	constructor(
		leaf: WorkspaceLeaf,
		private plugin: ScribeAiPlugin,
	) {
		super(leaf);
		const text = uiText();
		this.addAction('message-square-plus', tr('agent-chat'), () => { void this.openTab?.(); });
		this.addAction('message-circle', tr('regular-chat'), () => { void this.openChatTab({ dialog: true }); });
		const button = this.addAction('history', text.chatHistory, () => this.toggleHistory?.());
		button.setAttribute('aria-haspopup', 'dialog');
		button.setAttribute('aria-expanded', 'false');
		this.historyTrigger = { button, registerToggle: (toggle) => { this.toggleHistory = toggle; } };
	}

	override getViewType(): string {
		return CHAT_VIEW_TYPE;
	}

	override getDisplayText(): string {
		return CHAT_VIEW_DISPLAY;
	}

	override getIcon(): IconName {
		return CHAT_VIEW_ICON;
	}

	override async onOpen(): Promise<void> {
		this.contentEl.classList.add('scribe-ui');
		this.root = createRoot(this.contentEl);
		this.root.render(<PortalProvider root={this.contentEl} keyboard={{ keymap: this.app.keymap, parentScope: this.scope ?? this.app.scope }}>
			<ChatTabs plugin={this.plugin} registerTabOpener={this.registerTabOpener} historyTrigger={this.historyTrigger} />
		</PortalProvider>);
	}

	override async onClose(): Promise<void> {
		this.plugin.setActiveChatWorkspace?.(undefined);
		this.plugin.setActiveChatConversation?.(undefined, undefined);
		this.openTab = undefined;
		this.toggleHistory = undefined;
		for (const item of this.waiting.splice(0)) item.failed(new Error(tr('the-chat-window-was-closed')));
		this.root?.unmount();
		this.contentEl.classList.remove('scribe-ui');
		this.root = null;
	}
}
