import { createChatGoalScheduler } from '../../orchestration/chatGoalScheduler';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { useState } from 'react';
import { configure, getConfig, waitFor } from '@testing-library/react/pure';
import type { App, TAbstractFile, Workspace, WorkspaceLeaf } from 'obsidian';
import { createConversationActivity } from '../../orchestration/conversationActivity';
import { CHAT_VIEW_TYPE, SIDE_CHAT_VIEW_TYPE } from '../../constants';
import type { ConversationSummary, ScribeServices } from '../../types';
import { createHostButton } from '../../ui/host/nativeControls';
import { PortalProvider } from '../../ui/host/PortalProvider';
import { testWindow } from '../../ui/tests/domWindow';
import { renderInDom } from '../../ui/tests/renderInDom';
import { ConversationViews } from '../conversationViews';
import type { OpenChatTab } from '../ChatTabs';
import { mockModalHost } from './modalHost';

void test('ConversationViews tracks the most recently activated main or side chat leaf and falls back when closed', () => {
	const leaves: WorkspaceLeaf[] = [];
	const makeLeaf = (type: string) => {
		const leaf = { getViewState: () => ({ type }) } as unknown as WorkspaceLeaf;
		leaves.push(leaf);
		return leaf;
	};
	const workspace = {
		getMostRecentLeaf: () => leaves[0] ?? null,
		getLeavesOfType: (type: string) => leaves.filter((leaf) => leaf.getViewState().type === type),
	} as unknown as Workspace;

	const views = new ConversationViews(workspace);
	assert.equal(views.resolveActiveChatLeaf(), null);

	const main = makeLeaf(CHAT_VIEW_TYPE);
	const side = makeLeaf(SIDE_CHAT_VIEW_TYPE);
	const explorer = makeLeaf('file-explorer');

	views.trackActiveLeaf(main);
	views.trackActiveLeaf(explorer);
	assert.equal(views.resolveActiveChatLeaf(), main, '切到文件列表后仍记住之前聚焦的主聊窗口');
	views.seedActiveChat();
	assert.equal(views.resolveActiveChatLeaf(), main, '启动时停在其他标签页也能找回已打开的聊天窗口');

	views.trackActiveLeaf(side);
	views.trackActiveLeaf(explorer);
	assert.equal(views.resolveActiveChatLeaf(), side, '最近聚焦的是侧聊时优先返回侧聊窗口');

	leaves.splice(leaves.indexOf(side), 1);
	assert.equal(views.resolveActiveChatLeaf(), main, '原侧聊关闭后自动回退到仍开着的主聊窗口');

	leaves.splice(leaves.indexOf(main), 1);
	assert.equal(views.resolveActiveChatLeaf(), null, '全部聊天窗口关闭后返回空');
});

void test('vaultItemsToReferences filters config, private, and root paths while preserving valid files and folders', async (t) => {
	mockModalHost(t);
	const { vaultItemsToReferences } = await import('../droppedReferences');
	const app = { vault: { configDir: 'fixture-config' } } as unknown as Pick<App, 'vault'>;
	const items = [
		{ path: 'notes/a.md', name: 'a.md' },
		{ path: 'notes/a.md', name: 'a.md' },
		{ path: 'projects', name: 'projects', children: [] },
		{ path: 'fixture-config/config.json', name: 'config.json' },
		{ path: '.scribe-ai/state.json', name: 'state.json' },
		{ path: '/', name: '' },
	] as unknown as TAbstractFile[];

	const result = vaultItemsToReferences(app, items);
	assert.deepEqual(result.refs, [
		{ path: 'notes/a.md', kind: 'file' },
		{ path: 'projects', kind: 'folder' },
	]);
	assert.ok(result.error);
});

async function chatFixture(t: TestContext, configureServices?: (services: ScribeServices) => void) {
	mockModalHost(t);
	// 查询失败时只保留文字诊断，宿主树无法交给默认的 DOM 打印器。
	const config = getConfig();
	configure({ getElementError: (message) => new Error(message ?? 'Unexpected chat DOM') });
	t.after(() => configure(config));
	const { default: ChatTabs } = await import('../ChatTabs');
	const { DEFAULT_SETTINGS } = await import('../../orchestration/settings/defaults');
	const activity = createConversationActivity();
	const subscribe = () => () => {};
	// 外部存储的快照须每次返回同一对象，否则 React 会判定为无限更新。
	const agents = { agents: [], requests: [] };
	const model = { providerId: 'fixture-provider', model: 'fixture-model' };
	const services = {
		app: { workspace: { getActiveFile: () => null }, vault: { adapter: { getBasePath: () => '/fixture-vault' } } },
		settings: { ...DEFAULT_SETTINGS, ...model, providerModels: { [model.providerId]: [model.model] } },
		communication: {
			models: {
				providers: () => [{ id: model.providerId, label: 'Fixture provider' }], thinkingOptions: () => ({ levels: [] }),
				modelConnection: () => ({ baseUrl: 'https://fixture.invalid/v1/chat/completions', api: 'openai-chat' }),
			},
			modelCatalog: { subscribeProtocols: subscribe },
		},
		mediaVideos: { subscribe, list: async () => [], recover: async () => {} },
		tools: { shellJobs: { list: () => [], listSaved: async () => [], subscribe } },
		localState: {
			loadExecutionMode: () => 'ask',
			saveExecutionMode: async () => {},
			timelineExpanded: () => new Set<string>(),
			saveTimelineExpanded: async () => {},
		},
		orchestration: {
			sessions: {
				activity,
				goals: createChatGoalScheduler({ store: { loadGoal: async () => undefined, saveGoal: async () => {} } }),
				canSteer: () => false,
				listConversations: async () => [],
				openConversation: async () => undefined,
				renameConversation: async () => {},
				deleteConversation: async () => {},
				setConversationArchived: async () => {},
				subagents: { subscribe, snapshot: () => agents, load: async () => {} },
			},
			conversations: {
				load: async () => ({ id: 'fixture-chat', runs: [] }),
				setLastOpened: async () => {},
				chatTasks: { list: async () => [], subscribe },
			},
			skills: { scope: () => ['fixture-scope'], notePaths: () => [],
				inspect: async () => ({ items: [], issues: [] }), subscribe },
		},
	} as unknown as ScribeServices;
	const plugin = {
		services,
		app: { secretStorage: { getSecret: () => null, setSecret: () => {} } },
		activeNote: { note: () => null },
		openLinkedConversation: async () => {},
		openSubagent: () => {},
		subscribeSettings: subscribe,
	} as unknown as Parameters<typeof ChatTabs>[0]['plugin'];

	configureServices?.(services);
	const document = testWindow.document as unknown as Document;
	const header = document.body.createEl('header');
	header.className = 'view-header';
	const historyButton = createHostButton(header, '');
	t.after(() => header.remove());
	let opener: OpenChatTab | undefined;
	let toggle: (() => void) | undefined;
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<ChatTabs plugin={plugin} historyTrigger={{ button: historyButton, registerToggle: next => { toggle = next; } }}
				registerTabOpener={(open) => { opener = open; }} />
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	await waitFor(() => assert.ok(opener));
	const open: OpenChatTab = (request) => {
		assert.ok(opener);
		return opener(request);
	};

	return { view, open, document, activity, toggleHistory: () => { assert.ok(toggle); toggle(); } };
}

void test('ChatTabs adds references to the active tab, or opens a blank tab that carries them', async (t) => {
	const { view, open, document } = await chatFixture(t);
	const activePanel = () => view.container.querySelector<HTMLElement>('.scribe-chat-tab-panel:not([hidden])');
	const chips = () => Array.from(activePanel()?.querySelectorAll('.scribe-context-name') ?? [], (node) => node.textContent);
	const input = () => activePanel()?.querySelector<HTMLTextAreaElement>('textarea.scribe-input');
	const focused = () => input()?.ownerDocument.activeElement === input();

	// 聊天已打开：文件与文件夹并入当前标签页的输入框，重复路径只保留一份，并把光标放回输入框。
	await open({ refs: [{ path: 'docs/spec.md', kind: 'file' }, { path: 'guides', kind: 'folder' }] });
	await waitFor(() => assert.deepEqual(chips(), ['spec.md', 'guides']));
	await waitFor(() => assert(focused()));
	await open({ refs: [{ path: 'docs/spec.md', kind: 'file' }, { path: 'notes/a.md', kind: 'file' }] });
	await waitFor(() => assert.deepEqual(chips(), ['spec.md', 'guides', 'a.md']));

	// 聊天未打开而新开：当前标签位换成空白对话，只带上新选的文件，原草稿标签页收起保留。
	await open({ refs: [{ path: 'fresh/readme.md', kind: 'file' }], blank: true });
	await waitFor(() => assert.deepEqual(chips(), ['readme.md']));
	assert.ok(view.getByRole('heading', { name: 'What can I help with?' }));
	assert.equal(activePanel()?.querySelectorAll('.scribe-chat-run').length, 0);
	await waitFor(() => assert(focused()));
	assert.deepEqual(Array.from(document.body.querySelectorAll('.notice'), (node) => node.textContent), []);
});

function savedConversation(services: ScribeServices) {
	services.orchestration.sessions.openConversation = async (_id, selected) => {
		selected?.('active');
		return { id: 'active', runs: [{
			request: { conversationId: 'active', instruction: '之前的问题', refs: [] },
			model: { providerId: 'fixture-provider', model: 'fixture-model' },
			state: { status: 'done', taskId: 'saved', turn: 1, pendingCalls: [],
				messages: [{ role: 'user', content: '之前的问题' }, { role: 'assistant', content: '完整回答' }] },
		}] };
	};
}

void test('已保存会话启动不等待全库，历史弹窗需要时加载，活动刷新后显示新标题', async t => {
	const reads: (string | undefined)[] = [];
	const other: ConversationSummary = { id: 'other', title: '另一个会话', updatedAt: 1, unreadResult: true };
	const current: ConversationSummary = { id: 'active', title: '已保存的标题', updatedAt: 2 };
	const { view, document, toggleHistory, activity } = await chatFixture(t, services => {
		const { sessions } = services.orchestration;
		sessions.activity.indexChanged();
		savedConversation(services);
		sessions.listConversations = async id => {
			reads.push(id);
			return id ? [{ ...current }] : [{ ...current }, { ...other }];
		};
	});
	await waitFor(() => assert.ok(view.container.textContent?.includes('已保存的标题')));
	await waitFor(() => assert.ok(view.container.textContent?.includes('完整回答')));
	assert.equal(view.container.querySelectorAll('.scribe-chat-run').length, 1);
	assert.deepEqual(reads, ['active']);
	current.title = '首次更新后的标题';
	activity.indexChanged();
	await waitFor(() => assert.ok(view.container.textContent?.includes(current.title)));
	assert.deepEqual(reads, ['active', 'active']);
	toggleHistory();
	const titles = () => Array.from(document.querySelectorAll('.scribe-conversation-row .scribe-conversation-title'), node => node.textContent);
	await waitFor(() => assert.deepEqual(titles(), [current.title, '另一个会话']));
	assert.deepEqual(reads, ['active', 'active', undefined]);
	other.title = '另一条历史的新标题';
	activity.indexChanged();
	await waitFor(() => assert.deepEqual(titles(), [current.title, other.title]));
	assert.deepEqual(reads, ['active', 'active', undefined, undefined]);
	toggleHistory();
});

void test('首次展开历史时并发删除，过期列表失效后仍展示最新的完整列表', async t => {
	const active = { id: 'active', title: '当前标题', updatedAt: 3 };
	let requests = 0, activeReads = 0, peak = 0;
	const { document, toggleHistory } = await chatFixture(t, services => {
		const { sessions } = services.orchestration;
		savedConversation(services);
		sessions.listConversations = async id => {
			if (id) return [active];
			peak = Math.max(peak, ++activeReads);
			try {
				if (++requests === 1) {
					sessions.activity.conversationDeleted('removed');
					await setImmediate();
					await setImmediate();
					return [active, { id: 'removed', title: '失效条目', updatedAt: 1 }];
				}
				return [active, { id: 'other', title: '其他未删除会话', updatedAt: 2 }];
			} finally { activeReads--; }
		};
	});
	toggleHistory();
	await waitFor(() => assert.ok(document.body.textContent?.includes('其他未删除会话')));
	assert.doesNotMatch(document.body.textContent ?? '', /失效条目/u);
	assert.equal(requests, 2);
	assert.equal(peak, 1);
	toggleHistory();
});

void test('恢复期间已删除的聊天不能以旧快照或旧标题重新出现', async t => {
	let opens = 0;
	const { view } = await chatFixture(t, services => {
		const { sessions } = services.orchestration;
		sessions.listConversations = async () => [{ id: 'current', title: '正确标题', updatedAt: 2 }];
		sessions.openConversation = async (_id, selected) => {
			const stale = ++opens === 1;
			const id = stale ? 'removed' : 'current';
			selected?.(id, [{ id, title: stale ? '失效标题' : '正确标题', updatedAt: 1 }]);
			if (stale) sessions.activity.conversationDeleted(id);
			return { id, emptySaved: true, runs: [] };
		};
	});
	await waitFor(() => assert.ok(view.container.textContent?.includes('正确标题')));
	assert.doesNotMatch(view.container.textContent ?? '', /失效标题/u);
	assert.equal(opens, 2);
});

void test('侧聊没有关联卡片不扫历史，多个卡片共用一次列表，返回前不误判为已删除', async t => {
	mockModalHost(t);
	const { ConversationLinksForPane, CreatedConversationCard } = await import('../components/ConversationCards');
	const { uiText } = await import('../uiText');
	let resolve!: (rows: ConversationSummary[]) => void;
	const rows = new Promise<ConversationSummary[]>(done => { resolve = done; });
	const listConversations = t.mock.fn(() => rows);
	const activity = createConversationActivity();
	const plugin = { services: { orchestration: { sessions: { activity, listConversations } } } } as unknown as Parameters<typeof ConversationLinksForPane>[0]['plugin'];
	const panel = (links: boolean) => <ConversationLinksForPane plugin={plugin} sourceId="parent">
		{links && <><CreatedConversationCard id="child" /><CreatedConversationCard id="missing" /></>}
	</ConversationLinksForPane>;
	let show!: () => void;
	function Fixture() {
		const [visible, setVisible] = useState(false);
		show = () => setVisible(true);
		return panel(visible);
	}
	const view = renderInDom(t, <Fixture />);
	assert.equal(listConversations.mock.callCount(), 0);
	show();
	await waitFor(() => assert.equal(listConversations.mock.callCount(), 1));
	assert.ok(view.container.textContent?.includes(uiText().chatLoadingHistory));
	assert.equal(view.container.textContent?.includes(uiText().chatLinkedDeleted), false);
	resolve([{ id: 'child', title: '关联结果', updatedAt: 2, latestReply: '已完成' }]);
	await waitFor(() => assert.ok(view.container.textContent?.includes('关联结果')));
	assert.ok(view.container.textContent?.includes(uiText().chatLinkedDeleted));
	assert.equal(listConversations.mock.callCount(), 1);
});

void test('多条长消息在首次布局结束时一起折叠，已经关闭的对话不再测量', async t => {
	mockModalHost(t);
	const { UserMessage } = await import('../components/ChatTurn');
	const app = { workspace: { getActiveFile: () => null } } as unknown as App;
	const measurements: string[] = [];
	const computed = testWindow.getComputedStyle.bind(testWindow);
	t.mock.method(testWindow, 'getComputedStyle', (node: Parameters<typeof computed>[0]) =>
		node.classList.contains('scribe-user-prompt') ? { lineHeight: '20px' } : computed(node));
	function mockSize(container: HTMLElement) {
		for (const prompt of Array.from(container.querySelectorAll<HTMLElement>('.scribe-user-prompt'))) {
			const inner = prompt.firstElementChild!;
			t.mock.method(inner, 'getBoundingClientRect', () => {
				measurements.push(inner.textContent ?? '');
				return new testWindow.DOMRect(0, 0, 200, inner.textContent === '短' ? 240 : 360);
			});
		}
	}
	const closing = renderInDom(t, <UserMessage app={app} content="马上关闭" readOnly />);
	mockSize(closing.container);
	closing.unmount();
	const view = renderInDom(t, <>{['长一', '短', '长二'].map(text => <UserMessage key={text} app={app} content={text} readOnly />)}</>);
	mockSize(view.container);
	await new Promise<void>(resolve => queueMicrotask(resolve));
	assert.deepEqual(measurements, ['长一', '短', '长二']);
	assert.deepEqual(Array.from(view.container.querySelectorAll('.scribe-user-prompt'), node => node.getAttribute('data-clamped')), ['true', 'false', 'true']);
	assert.equal(view.container.querySelectorAll('.scribe-expand-message').length, 2);
});
