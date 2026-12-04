import assert from 'node:assert/strict';
import test from 'node:test';
import { useState } from 'react';
import { configure, getConfig, waitFor } from '@testing-library/react/pure';
import type { App, TAbstractFile, Workspace, WorkspaceLeaf } from 'obsidian';
import { createConversationActivity } from '../../orchestration/conversationActivity';
import { CHAT_VIEW_TYPE, SIDE_CHAT_VIEW_TYPE } from '../../constants';
import type { NoteRef, ScribeServices } from '../../types';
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

void test('ChatTabs adds references to the active tab, or opens a blank tab that carries them', async (t) => {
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
			restoreGoal: async () => ({ goal: undefined, migrated: false }),
		},
		orchestration: {
			sessions: {
				activity,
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

	const document = testWindow.document as unknown as Document;
	const historyButton = createHostButton(document.body, '');
	t.after(() => historyButton.remove());
	let opener: OpenChatTab | undefined;
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<ChatTabs plugin={plugin} historyTrigger={{ button: historyButton, registerToggle: () => {} }}
				registerTabOpener={(open) => { opener = open; }} />
		</PortalProvider></div>;
	}
	const view = renderInDom(t, <Fixture />);
	await waitFor(() => assert.ok(opener));
	const open: OpenChatTab = (request) => {
		assert.ok(opener);
		return opener(request);
	};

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
	assert.equal(activePanel()?.querySelectorAll('.scribe-turn').length, 0);
	await waitFor(() => assert(focused()));
	assert.deepEqual(Array.from(document.body.querySelectorAll('.notice'), (node) => node.textContent), []);
});
