import { DisclosureSummary } from '../ui/Disclosure';
import { isAbsolute, resolve } from 'node:path';
import { workspaceLabel } from './components/ConversationWorkspace';
import { tr } from './locales/translate';
import { ItemView, Modal, Notice, type FileSystemAdapter } from 'obsidian';
import type { WorkspaceLeaf } from 'obsidian';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createHostContentRoot } from '../ui/host/createHostContentRoot';
import { PortalProvider } from '../ui/host/PortalProvider';
import { SIDE_CHAT_ICON, SIDE_CHAT_VIEW_TYPE } from '../constants';
import type ScribeAiPlugin from '../main';
import { isModelAvailable } from '../orchestration/settings/modelAvailability';
import { normalizePanelLocation } from '../orchestration/settings/panelLocation';
import type { SideChatModalHost } from './conversationViews';
import { locationLeaf } from './paneLocation';
import { chatModelKey, chatReasoningForRequest } from '../orchestration/settings/thinking';
import type { ApprovalResult, ExecutionMode, NoteRef, QueuedMessage, RunContext, SavedRun, SideChat, SkillMention, TaskRequest, ToolApproval, Workspace } from '../types';
import { confirmAction } from './ConfirmModal';
import { composerShortcut } from './composerKeyboard';
import { exportSlash, showSlashMcp, showSlashWarnings } from './slashActions';
import ExecutionView from './components/ExecutionView';
import FileBackupsCapsule from './components/FileBackupsCapsule';
import { chatStatusBarSpace } from './components/chatStatusBarSpace';
import { MetricPopoverProvider } from './components/MetricPopover';
import { ConversationLinksForPane } from './components/ConversationCards';
import { QuestionCard } from './components/QuestionCard';
import { useQuestionRequest } from './useQuestionRequest';
import TaskInput from './components/TaskInput';
import ApprovalView from './components/ApprovalView';
import ChatMarkdown from './components/ChatMarkdown';
import BackgroundShellJobs from './components/BackgroundShellJobs';
import { GeneratedVideoJobsProvider } from './components/GeneratedVideoJobs';
import { confirmResume } from './ResumeConfirmModal';
import { approvedPlanRequest, submittedPlan } from '../orchestration/chatPlan';
import { Button } from '../ui/Button';
import { emptyExecution, updateExecution } from './context';
import type { DisplayedRun } from './context';
import { uiText } from './uiText';
import { useChatModel } from './useChatModel';
import { imageLinkSource } from './composerImages';
import { draftImagePaths, retainDraftImages, retainedImagePaths } from '../orchestration/storage/retainedImages';
import { removeConversationSpills } from '../tools/support/spillCleanup';
import { isImageFile } from '../tools/support/imageData';
import { commandRule } from '../tools/support/commandApproval';

export interface SideChatOpening {
	prompt?: string;
	queued?: Pick<QueuedMessage, 'destination'> & { id?: string };
	imageSourcePath?: string;
	refs?: NoteRef[];
	quotes?: string[];
	skillMentions?: SkillMention[];
	skillScope?: string[];
	skillNotePaths?: string[];
}

interface SideChatHandle {
	check(opening: SideChatOpening): void;
	receive(opening: SideChatOpening): Promise<void>;
	addRefs(refs: readonly NoteRef[]): 'focused' | 'deferred' | 'busy';
}

export class SideChatHandoffError extends Error {}

function SideChatPanel({ plugin, chat, parentId, handoff, onClose, initialModel }: {
	plugin: ScribeAiPlugin; chat: SideChat; parentId: string; handoff: RefObject<SideChatHandle | null>; onClose: () => void;
	initialModel?: RunContext['model'];
}) {
	const text = uiText();
	const { settings, communication } = plugin.services;
	const modelOptions = useChatModel(plugin);
	const [localValue, setLocalValue] = useState(() => initialModel ? chatModelKey(initialModel.providerId, initialModel.model) : '');
	const [localEffort, setLocalEffort] = useState(initialModel?.reasoning === null ? 'off' : initialModel?.reasoning);
	const value = modelOptions.groups.some(({ models }) => models.some((entry) => entry.value === localValue))
		? localValue : modelOptions.value;
	const group = modelOptions.groups.find(({ models }) => models.some((entry) => entry.value === value));
	const choice = group?.models.find((entry) => entry.value === value);
	const model = group && choice ? { providerId: group.id, model: choice.id } : undefined;
	const preferredEffort = (value === localValue ? localEffort : undefined) ?? settings.thinkingByModel[value];
	const thinking = model ? communication.models.thinkingOptions(model, preferredEffort) : { levels: [] };
	const [draft, setDraft] = useState('');
	const [skillMentions, setSkillMentions] = useState<SkillMention[]>([]);
	const [parentScope, setParentScope] = useState(chat.skillScope);
	const [refs, setRefs] = useState<NoteRef[]>([]);
	const skills = plugin.services.orchestration.skills;
	const draftScope = parentScope && [...new Set([...parentScope, ...skills.scope(refs, '')])];
	const [quotes, setQuotes] = useState<string[]>([]);
	const [error, setError] = useState('');
	const [history, setHistory] = useState<DisplayedRun[]>([]);
	const [execution, setExecution] = useState(emptyExecution);
	const [live, setLive] = useState<Pick<DisplayedRun, 'request' | 'model'>>();
	const questionRequest = useQuestionRequest(true);
	const [approval, setApproval] = useState<(ToolApproval & { id: number; decide(result: ApprovalResult): void })>();
	const nextApproval = useRef(0);
	const plan = submittedPlan(history.at(-1));
	const store = plugin.services.orchestration.conversations;
	const activity = plugin.services.orchestration.sessions.activity;
	const subscribeReferenceHistory = useCallback((listener: () => void) => activity.subscribeIndex(() => listener()), [activity]);
	useLayoutEffect(() => retainDraftImages(store, chat.id, [
		...history.flatMap(({ request }) => request.refs), ...(live?.request.refs ?? []),
	]), [store, chat.id, history, live]);
	const input = useRef<HTMLTextAreaElement>(null);
	const mounted = useRef(false);
	const running = useRef(false);
	function requireModel() {
		if (!model || !isModelAvailable(settings, model, communication.models.modelType)) {
			throw new SideChatHandoffError(text.chatModelMissing);
		}
		return model;
	}
	async function settleSideApproval(approval: ToolApproval, result: ApprovalResult): Promise<ApprovalResult> {
		let decision = typeof result === 'boolean' ? { allow: result } : result;
		if (!decision.allow) return decision;
		const rule = decision.remember && commandRule(approval);
		if (rule) {
			try { await plugin.services.localState.approveCommand(rule.cwd, rule.command, rule.workspace, rule.scope); }
			catch { decision = { ...decision, remember: false }; }
		}
		if (decision.switchMode === 'full-access') {
			const confirmed = await new Promise<boolean>((resolve) => confirmAction(plugin.app, {
					title: text.chatModeFullAccessWarning,
					message: text.chatModeFullAccessDisclosure,
					confirmText: text.chatModeFullAccessConfirm,
					cancelText: text.cancel,
					onConfirm: () => resolve(true),
					onClose: () => resolve(false),
			}));
			if (!confirmed) return { allow: false };
		}
		return decision;
	}
	function submit(question: string, references: NoteRef[], excerpts: string[], mentions: SkillMention[], scope?: string[], skillNotePaths?: string[], imageSourcePath?: string,
		queued?: SideChatOpening['queued'], approved?: ReturnType<typeof approvedPlanRequest>) {
		if (running.current) throw new SideChatHandoffError(text.sideChatBusy);
		const selectedModel = requireModel();
		let displayed = emptyExecution;
		const run = chat.submit({ instruction: question, refs: references, chatQuotes: excerpts,
			imageSourcePath: imageLinkSource(plugin.app, question, imageSourcePath),
			skillMentions: mentions, skillScope: scope, skillNotePaths,
			model: { ...selectedModel, reasoning: chatReasoningForRequest(thinking, preferredEffort) }, queued,
			imageLinkEnd: approved?.imageLinkEnd, approvedPlanTaskId: approved?.approvedPlanTaskId, approvedPlanRevision: approved?.approvedPlanRevision, approvedPlanMode: approved?.approvedPlanMode,
		}, {
			askUser: questionRequest.observer,
			confirmResume: (preview, signal) => confirmResume(plugin.app, preview, signal, {
				title: tr('confirm-side-chat-context'),
				disclosure: tr('this-destination-will-receive-the-side-chat-request-and'),
			}),
			approve: (review, signal) => new Promise((resolve) => {
				if (signal.aborted || !mounted.current) { resolve({ allow: false }); return; }
				const stop = () => decide({ allow: false });
				const decide = (result: ApprovalResult) => {
					signal.removeEventListener('abort', stop);
					if (mounted.current) setApproval((current) => current?.decide === decide ? undefined : current);
					void settleSideApproval(review, result).then(
						(settled) => resolve(signal.aborted ? { allow: false } : settled),
						() => resolve({ allow: false }),
					);
				};
				signal.addEventListener('abort', stop, { once: true });
				setApproval({ ...review, id: ++nextApproval.current, decide });
			}),
			onEvent: (event) => {
				if (!mounted.current) return;
				displayed = updateExecution(displayed, event);
				setExecution(displayed);
			},
		});
		running.current = true;
		setError('');
		setLive({ request: run.request, model: run.model });
		void run.result.then(async (state) => {
			const planDraft = await chat.readPlanDraft(run.taskId);
			if (!mounted.current) return;
			const saved = updateExecution(displayed, { type: 'state', state });
			setHistory((previous) => [...previous, { request: run.request, model: run.model, state, displayed: saved, planDraft }]);
		}).catch((cause: unknown) => {
			if (mounted.current) setError(cause instanceof Error ? cause.message : text.chatFailed);
		}).finally(() => {
			running.current = false;
			if (mounted.current) {
				setLive(undefined);
				setExecution(emptyExecution);
			}
		});
		return run.prepared;
	}

	function check({ prompt = '', refs = [], quotes = [] }: SideChatOpening) {
		if (running.current && (prompt.trim() || refs.length || quotes.length)) throw new SideChatHandoffError(text.sideChatBusy);
		if (prompt.trim()) requireModel();
	}

	useImperativeHandle(handoff, () => ({
		check,
		async receive(opening) {
			check(opening);
			const { prompt = '', refs: incomingRefs = [], quotes: incomingQuotes = [] } = opening;
			if (opening.skillScope) setParentScope(opening.skillScope);
			if (prompt.trim()) {
				try {
					await submit(prompt, incomingRefs, incomingQuotes, opening.skillMentions ?? [], opening.skillScope, opening.skillNotePaths, opening.imageSourcePath, opening.queued);
				} catch (cause) {
					if (cause instanceof Error) throw new SideChatHandoffError(cause.message);
					throw cause;
				}
			} else {
					if (incomingRefs.length) setRefs((previous) => Array.from(
						new Map([...previous, ...incomingRefs].map((ref) => [ref.path, ref])).values()));
					if (incomingQuotes.length) setQuotes((previous) => Array.from(new Set([...previous, ...incomingQuotes])));
				}
				input.current?.focus({ preventScroll: true });
			},
			addRefs(incoming) {
				if (running.current) return 'busy';
				if (incoming.length) setRefs((previous) => Array.from(
					new Map([...previous, ...incoming].map((ref) => [ref.path, ref])).values()));
				if (approval || questionRequest.pending) return 'deferred';
				input.current?.focus({ preventScroll: true });
				return 'focused';
			},
		}));

	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);

	return <MetricPopoverProvider>
		<div ref={chatStatusBarSpace} className="scribe-app scribe-side-chat" data-layout="conversation" onKeyDown={(event) => {
			if (!running.current || event.defaultPrevented || composerShortcut(event.nativeEvent) !== 'escape') return;
			event.preventDefault();
			event.stopPropagation();
			chat.stop();
		}}>
			<ConversationLinksForPane plugin={plugin} sourceId={parentId}>
			<GeneratedVideoJobsProvider service={plugin.services.mediaVideos} conversationId={chat.id}>
			<ExecutionView app={plugin.app} skills={skills} conversationId={chat.id} loading={false} history={history}
				execution={execution} liveRequest={live?.request} liveModel={live?.model} temporary questionVisible={Boolean(questionRequest.pending)} />
			</GeneratedVideoJobsProvider>
			</ConversationLinksForPane>
			<BackgroundShellJobs jobs={plugin.services.tools.shellJobs} conversationId={chat.id} />
			{plan && !live && <div>
				<details className="scribe-slash-file-diff" open>
					<DisclosureSummary>{plan.title}</DisclosureSummary>
					<ChatMarkdown app={plugin.app} content={plan.markdown} />
				</details>
				<Button onClick={() => {
					const approved = approvedPlanRequest(plan);
					try { void submit(approved.instruction, approved.refs, approved.chatQuotes ?? [], approved.skillMentions ?? [],
						approved.skillScope, approved.skillNotePaths, approved.imageSourcePath, undefined, approved)?.catch((cause: unknown) => {
							if (mounted.current) setError(cause instanceof Error ? cause.message : text.chatFailed);
						}); }
					catch (cause) { setError(cause instanceof Error ? cause.message : text.chatFailed); }
				}}>{tr('approve-and-run-side-chat-plan')}</Button>
			</div>}
			{chat.workspace && <div className="scribe-conversation-workspace">
				<bdi title={chat.workspace.path}>{workspaceLabel(chat.workspace)} · {chat.workspace.path}</bdi>
			</div>}
			<div className="scribe-composer-capsules">
				<FileBackupsCapsule app={plugin.app} history={history} current={execution.state} />
			</div>
			{approval ? <ApprovalView key={approval.id} approval={approval}
				executionMode={chat.executionMode()} /> : <><TaskInput inputRef={input} suspended={Boolean(questionRequest.pending)} busy={Boolean(live)} disabled={false} conversationId={chat.id}
				slashCommands={{ surface: chat.kind ? 'dialog-side' : 'side', unavailable: (name) => running.current && ['export', 'skills'].includes(name)
					? tr('available-after-the-side-conversation-finishes') : undefined,
					run: async ({ name, args }, controls) => {
						switch (name) {
							case 'skills': return controls.openSkills();
							case 'mcp': return showSlashMcp(plugin, controls.ui);
							case 'export': return exportSlash(plugin.app, history, args, text.sideChatTitle, controls.ui);
							case 'warnings': return showSlashWarnings(plugin, controls.ui);
							default: return false;
						}
					},
				}}
				dialog={Boolean(chat.kind)} skills={skills} skillScope={draftScope} skillMentions={skillMentions}
				vaultOnly placeholder={text.sideChatPlaceholder} modelGroups={modelOptions.groups} modelValue={value} thinking={thinking}
				context={{
					app: plugin.app, refs, quotes, genericWorkspace: chat.workspace?.mode === 'directory',
					activeNote: chat.workspace?.mode === 'directory' ? undefined : plugin.activeNote.note,
					conversationStore: plugin.services.orchestration.conversations,
					subscribeHistory: subscribeReferenceHistory,
					onAdd: (inputRef) => {
						if (running.current) return;
						const ref = chat.workspace?.mode === 'directory' && !inputRef.pastedImage && !isAbsolute(inputRef.path)
							? { ...inputRef, path: resolve((plugin.app.vault.adapter as FileSystemAdapter).getBasePath(), inputRef.path), addedExternal: true as const }
							: inputRef;
						setRefs((previous) => previous.some(({ path }) => path === ref.path) ? previous : [...previous, ref]);
					},
					onAddQuote: (quote) => {
						if (!running.current) setQuotes((previous) => previous.includes(quote) ? previous : [...previous, quote]);
					},
					onRemove: (path) => setRefs((previous) => previous.filter((ref) => ref.path !== path)),
					onRemoveQuotes: (removed) => setQuotes((previous) => previous.filter((quote) => !removed.includes(quote))),
				}}
				onModelChange={(next) => {
					if (next !== value) {
						setLocalValue(next);
						setLocalEffort(undefined);
					}
					return Promise.resolve(true);
				}}
				onThinkingChange={(level) => { setLocalValue(value); setLocalEffort(level); }}
				error={error} instruction={draft} onChange={(value, mentions, scope) => {
					setDraft(value); setSkillMentions(mentions);
					if (scope) setParentScope(scope);
				}} onSubmit={async (question, mentions, scope) => {
					if (!question.trim()) return;
					try {
						await submit(question, refs, quotes, mentions, scope);
						if (!mounted.current) return;
						setDraft((previous) => previous === draft ? '' : previous);
						setSkillMentions((previous) => previous === skillMentions ? [] : previous);
						setQuotes((previous) => previous === quotes ? [] : previous);
						setRefs((previous) => previous.filter(({ addedExternal, path, kind }) => !addedExternal && (kind === 'folder' || !isImageFile(path))));
					} catch (cause) {
						setError(cause instanceof Error ? cause.message : text.chatFailed);
					}
				}}
				onStop={() => chat.stop()} onClose={onClose}
			/>{questionRequest.pending && <QuestionCard key={questionRequest.pending.id} questions={questionRequest.pending.questions} respond={questionRequest.pending.respond} />}</>}
		</div>
	</MetricPopoverProvider>;
}

/** 关闭侧聊后清理草稿图片与临时文件，叶节点和弹窗共用。 */
async function disposeSideChat(plugin: ScribeAiPlugin, chat: SideChat) {
	const store = plugin.services.orchestration.conversations;
	const id = chat.id;
	const images = draftImagePaths(store, id);
	await chat.close();
	await removeConversationSpills(plugin.services.paths.cache, id, images, () => retainedImagePaths(store, id));
}

export class SideChatView extends ItemView {
	private root?: ReturnType<typeof createRoot>;
	private chat?: SideChat;
	private handoff: RefObject<SideChatHandle | null> = { current: null };

	constructor(leaf: WorkspaceLeaf, private plugin: ScribeAiPlugin) {
		super(leaf);
	}

	override getViewType() { return SIDE_CHAT_VIEW_TYPE; }
	override getDisplayText() { return uiText().sideChatTitle; }
	override getIcon() { return SIDE_CHAT_ICON; }

	get activeSideChatId() { return this.chat?.id; }

	showChat(chat: SideChat, parentId: string, initialModel?: RunContext['model']) {
		this.chat = chat;
		this.contentEl.classList.add('scribe-ui');
		this.root = createRoot(this.contentEl);
		flushSync(() => this.root?.render(
			<PortalProvider root={this.contentEl} keyboard={{ keymap: this.app.keymap, parentScope: this.scope ?? this.app.scope }}>
				<SideChatPanel plugin={this.plugin} chat={chat} parentId={parentId} handoff={this.handoff}
					initialModel={initialModel} onClose={() => this.leaf.detach()} />
			</PortalProvider>
		));
	}

		async receiveDraft(opening: SideChatOpening) {
			this.handoff.current?.check(opening);
			await this.app.workspace.revealLeaf(this.leaf);
			const handoff = this.handoff.current;
			if (!handoff) throw new Error(uiText().sideChatOpenFailed);
			await handoff.receive(opening);
		}

		async addReferences(refs: readonly NoteRef[]) {
			await this.app.workspace.revealLeaf(this.leaf);
			const result = this.handoff.current?.addRefs(refs);
			if (result === 'busy') new Notice(tr('side-chat-is-busy-add-references-after-it-finishes'));
			else if (result === 'deferred') new Notice(tr('added-to-the-side-chat-draft-it-will-appear'));
			else if (!result) new Notice(uiText().sideChatOpenFailed);
		}

	override async onClose() {
		const chat = this.chat;
		this.chat = undefined;
		this.plugin.conversationViews.sideChatParents.delete(this.leaf);
		this.root?.unmount();
		this.contentEl.classList.remove('scribe-ui');
		this.root = undefined;
		if (chat) await disposeSideChat(this.plugin, chat);
	}
}

/** 以悬浮模态框承载侧聊，返回可被会话视图表复用的宿主。 */
function openSideChatModal(plugin: ScribeAiPlugin, chat: SideChat, parentId: string, initialModel?: RunContext['model']): SideChatModalHost {
	const modal = new Modal(plugin.app);
	modal.modalEl.addClass('scribe-side-chat-modal');
	modal.setTitle(uiText().sideChatTitle);
	const handoff: RefObject<SideChatHandle | null> = { current: null };
	const root = createHostContentRoot(modal.contentEl, { root: modal.contentEl,
		keyboard: { keymap: plugin.app.keymap, parentScope: modal.scope } });
	const host: SideChatModalHost = {
		conversationId: parentId,
		chatId: chat.id,
		async receive(opening) {
			const live = handoff.current;
			if (!live) throw new Error(uiText().sideChatOpenFailed);
			live.check(opening as SideChatOpening);
			await live.receive(opening as SideChatOpening);
		},
		reveal() {
			modal.modalEl.focus({ preventScroll: true });
		},
		close() { modal.close(); },
	};
	modal.onClose = () => {
		root.unmount();
		if (plugin.conversationViews.sideChatModals.get(parentId) === host) plugin.conversationViews.sideChatModals.delete(parentId);
		void disposeSideChat(plugin, chat).catch(() => {});
	};
	modal.open();
	flushSync(() => root.render(
		<SideChatPanel plugin={plugin} chat={chat} parentId={parentId} handoff={handoff}
			initialModel={initialModel} onClose={() => modal.close()} />
	));
	return host;
}

export async function openSideChat(plugin: ScribeAiPlugin, parentId: string, parentRuns: SavedRun[], opening: SideChatOpening, model?: RunContext['model'], mode: ExecutionMode = 'ask', kind?: TaskRequest['conversationKind'], selectedWorkspace?: Workspace) {
	const workspace = plugin.app.workspace;
	const location = normalizePanelLocation(plugin.services.settings.sideChatLocation);
	const existing = plugin.conversationViews.findSideChat(parentId);
	if (existing && !('view' in existing)) {
		await existing.receive(opening);
		return;
	}
	if (existing) {
		if (!(existing.view instanceof SideChatView)) throw new SideChatHandoffError(uiText().sideChatBusy);
		await existing.view.receiveDraft(opening);
		return;
	}
	const create = () => plugin.services.orchestration.sessions.createSideChat(parentRuns, { parentId, mode, model, kind, workspace: selectedWorkspace });
	if (location === 'modal') {
		const chat = create();
		const host = openSideChatModal(plugin, chat, parentId, model);
		plugin.conversationViews.sideChatModals.set(parentId, host);
		try {
			await host.receive(opening);
		} catch (error) {
			if (plugin.conversationViews.sideChatModals.delete(parentId)) host.close();
			throw error;
		}
		return;
	}
	const leaf = locationLeaf(workspace, location);
	if (!leaf) throw new Error(uiText().sideChatOpenFailed);
	const chat = create();
	plugin.conversationViews.sideChatParents.set(leaf, parentId);
	try {
		await leaf.setViewState({ type: SIDE_CHAT_VIEW_TYPE, active: true });
		await leaf.loadIfDeferred();
		if (!(leaf.view instanceof SideChatView)) throw new Error(uiText().sideChatOpenFailed);
		if (!plugin.conversationViews.sideChatParents.has(leaf)) throw new Error(uiText().sideChatOpenFailed);
		leaf.view.showChat(chat, parentId, model);
		await leaf.view.receiveDraft(opening);
	} catch (error) {
		if (plugin.conversationViews.sideChatParents.delete(leaf)) leaf.detach();
		await chat.close();
		throw error;
	}
}
