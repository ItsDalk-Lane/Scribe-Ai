import { ItemView, Modal } from 'obsidian';
import type { Scope, ViewStateResult, WorkspaceLeaf } from 'obsidian';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';
import { SUBAGENT_VIEW_TYPE } from '../constants';
import type ScribeAiPlugin from '../main';
import { MetricPopoverProvider } from './components/MetricPopover';
import { ConversationLinksForPane } from './components/ConversationCards';
import { GeneratedVideoJobsProvider } from './components/GeneratedVideoJobs';
import { chatStatusBarSpace } from './components/chatStatusBarSpace';
import { SubagentDetail } from './components/SubagentsPanel';
import type { SubagentModalHost, SubagentTabState } from './conversationViews';
import { readSubagentTabState } from './conversationViews';
import { subagentUiText } from './subagentUiText';
import { uiText } from './uiText';

/** 子代理详情只依赖控制器和渲染容器，侧边栏视图与弹窗共用同一套订阅逻辑。 */
function mountSubagentPane(plugin: ScribeAiPlugin, container: HTMLElement, scope: Scope,
	target: SubagentTabState | undefined, onCloseTab: () => void): () => void {
	const root = createHostContentRoot(container, { root: container, keyboard: { keymap: plugin.app.keymap, parentScope: scope } });
	const { sessions, skills } = plugin.services.orchestration;
	const controller = sessions.subagents;
	let loaded = false;
	let disposed = false;
	let unsubscribe: (() => void) | undefined;
	const render = () => {
		if (disposed) return;
		if (!target || !controller) {
			root.render(null);
			return;
		}
		const { conversationId, agentId } = target;
		const snapshot = controller.snapshot(conversationId);
		const agent = snapshot.agents.find(({ id }) => id === agentId);
		if (!agent) {
			const error = snapshot.error ?? (loaded ? uiText().chatHistoryError : undefined);
			root.render(error ? <p className="scribe-chat-error" role="alert">{error}</p> : null);
			return;
		}
		const names = new Map(snapshot.agents.map(({ id, name }) => [id, name]));
		root.render(<MetricPopoverProvider>
			<div ref={chatStatusBarSpace} className="scribe-app scribe-subagent-sidebar" data-layout="conversation">
				<ConversationLinksForPane plugin={plugin} sourceId={conversationId}>
				<GeneratedVideoJobsProvider service={plugin.services.mediaVideos} conversationId={conversationId}>
					<SubagentDetail key={agent.id} agent={agent} app={plugin.app} skills={skills} submissions={snapshot.submissions}
						subagentNames={names} inspectSubagent={(id) => plugin.openSubagent(conversationId, id)}
						onCloseTab={onCloseTab} />
				</GeneratedVideoJobsProvider>
				</ConversationLinksForPane>
			</div>
		</MetricPopoverProvider>);
	};
	if (target && controller) {
		unsubscribe = controller.inspect?.(target.conversationId, target.agentId, render) ?? controller.subscribe(target.conversationId, render);
	}
	render();
	if (target && controller) {
		const finish = () => {
			loaded = true;
			render();
		};
		void controller.load(target.conversationId).then(finish, finish);
	}
	return () => {
		disposed = true;
		unsubscribe?.();
		root.unmount();
	};
}

export function openSubagentModal(plugin: ScribeAiPlugin, target: SubagentTabState, onClose: () => void): SubagentModalHost {
	const modal = new Modal(plugin.app);
	modal.modalEl.addClass('scribe-subagent-modal');
	modal.setTitle(target.name);
	const unmount = mountSubagentPane(plugin, modal.contentEl, modal.scope, target, () => modal.close());
	modal.onClose = () => {
		unmount();
		onClose();
	};
	modal.open();
	return {
		conversationId: target.conversationId,
		key: JSON.stringify([target.conversationId, target.agentId]),
		reveal: () => modal.modalEl.focus({ preventScroll: true }),
		close: () => modal.close(),
	};
}

export class SubagentView extends ItemView {
	private pane?: () => void;
	private ready = false;
	private target?: SubagentTabState;

	constructor(leaf: WorkspaceLeaf, private plugin: ScribeAiPlugin) { super(leaf); }

	override getViewType() { return SUBAGENT_VIEW_TYPE; }
	override getDisplayText() { return this.target?.name ?? subagentUiText().title; }
	override getIcon() { return 'users'; }
	override getState() { return this.target ? { ...this.target } : {}; }

	override async setState(state: unknown, result: ViewStateResult) {
		this.target = readSubagentTabState(state);
		if (this.ready) this.mount();
		await super.setState(state, result);
	}

	override async onOpen() {
		this.contentEl.classList.add('scribe-ui');
		this.ready = true;
		this.mount();
	}

	override async onClose() {
		this.pane?.();
		this.pane = undefined;
		this.ready = false;
		this.contentEl.classList.remove('scribe-ui');
	}

	private mount() {
		this.pane?.();
		this.pane = mountSubagentPane(this.plugin, this.contentEl, this.scope ?? this.app.scope, this.target,
			() => this.leaf.detach());
	}
}
