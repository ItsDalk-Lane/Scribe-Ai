import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Children, isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { App, WorkspaceLeaf } from 'obsidian';
import type { NoteRef } from '../../types';
import { ActiveNote } from '../activeNote';
import type { ReferenceSuggestionOptions } from '../components/ContextPicker';

/** 搭出工作区：编辑区、侧栏、独立窗口各有自己的根，标签页按保存的视图状态报告类型和路径。最先创建的标签页视为最近活动。 */
function layout(paths: string[], recent: string[] = []) {
	const editor = {};
	const sidebar = {};
	const popout = {};
	const editorHost = {} as HTMLElement;
	const sidebarHost = {} as HTMLElement;
	const files = new Set(paths);
	const leaves: WorkspaceLeaf[] = [];
	const leaf = (type: string, path: string, root: unknown, host?: HTMLElement) => {
		const item = {
			view: { containerEl: { contains: (element: HTMLElement) => element === host } },
			getRoot: () => root,
			getViewState: () => ({ type, state: path ? { file: path } : {} }),
		} as unknown as WorkspaceLeaf;
		leaves.push(item);
		return item;
	};
	const workspace = {
		rootSplit: editor,
		iterateAllLeaves: (callback: (item: WorkspaceLeaf) => void) => leaves.forEach(callback),
		getMostRecentLeaf: () => leaves[0] ?? null,
		getLastOpenFiles: () => recent,
	};
	const vault = { configDir: 'settings', getAbstractFileByPath: (path: string) => files.has(path) ? { path } : null };
	const app = { workspace, vault } as unknown as App;
	/** 只关闭标签页，文件仍在库里。 */
	const close = (path: string) => {
		leaves.splice(leaves.findIndex((item) => item.getViewState().state?.file === path), 1);
	};
	return { app, leaf, leaves, files, editor, sidebar, popout, editorHost, sidebarHost, close };
}

/** 在菜单的元素树里找到显示指定文字的选项按钮。 */
function option(node: ReactNode, label: string): ReactElement<{ onClick: () => void }> | undefined {
	if (!isValidElement<{ children?: ReactNode; onClick: () => void }>(node)) return undefined;
	const element = node;
	if (element.type === 'button' && Children.toArray(element.props.children)
		.some((child) => isValidElement<{ children?: ReactNode }>(child) && child.type === 'span' && child.props.children === label)) return element;
	return Children.toArray(element.props.children).map((child) => option(child, label)).find(Boolean);
}

void test('聊天在侧栏时，活跃笔记是编辑区聚焦的那篇，进入侧聊后保持不变', () => {
	const { app, leaf, editor, sidebar, sidebarHost } = layout(['日记/今天.md', '项目.md', '侧栏里的笔记.md']);
	const note = new ActiveNote(app);
	const today = leaf('markdown', '日记/今天.md', editor);
	leaf('markdown', '项目.md', editor);
	const sideNote = leaf('markdown', '侧栏里的笔记.md', sidebar);
	const chat = leaf('scribe-ai-chat', '', sidebar, sidebarHost);
	note.track(today);
	assert.equal(note.note(sidebarHost), '日记/今天.md');
	note.track(sideNote);
	assert.equal(note.note(sidebarHost), '日记/今天.md', '聚焦侧栏里的笔记不改变编辑区的记录');
	note.track(chat);
	assert.equal(note.note(sidebarHost), '日记/今天.md', '聚焦聊天界面不改变编辑区的记录');
	note.track(leaf('markdown', '项目.md', editor));
	note.track(chat);
	assert.equal(note.note(sidebarHost), '项目.md');
});

void test('聊天在编辑器标签页且只打开一篇笔记时，无需历史记录，直接取这一篇', () => {
	const { app, leaf, editor, editorHost } = layout(['唯一的一篇.md']);
	const note = new ActiveNote(app);
	const chat = leaf('scribe-ai-chat', '', editor, editorHost);
	leaf('markdown', '唯一的一篇.md', editor);
	leaf('markdown', '唯一的一篇.md', editor);
	note.seed();
	assert.equal(app.workspace.getMostRecentLeaf(app.workspace.rootSplit), chat, '启动时聊天标签页在最前面，没有可记录的笔记');
	assert.equal(note.note(editorHost), '唯一的一篇.md', '同一篇笔记分屏打开两处仍算一篇');
});

void test('聊天在编辑器标签页且打开多篇笔记时，取进入聊天前聚焦的那篇', () => {
	const { app, leaf, editor, popout, editorHost } = layout(['a.md', 'b.md', 'c.md', '独立窗口.md']);
	const note = new ActiveNote(app);
	leaf('markdown', 'a.md', editor);
	const b = leaf('markdown', 'b.md', editor);
	leaf('markdown', 'c.md', editor);
	const chat = leaf('scribe-ai-chat', '', editor, editorHost);
	const popoutNote = leaf('markdown', '独立窗口.md', popout);
	note.seed();
	assert.equal(note.note(editorHost), 'a.md', '启动时记下编辑区当前显示的笔记');
	note.track(popoutNote);
	assert.equal(note.note(editorHost), 'a.md', '聚焦独立窗口里的笔记不改变编辑区的记录');
	note.track(chat);
	assert.equal(note.note(editorHost), 'a.md');
	note.track(b);
	note.track(chat);
	assert.equal(note.note(editorHost), 'b.md', '重新从另一篇笔记进入聊天时更新');
});

void test('进入聊天后原笔记被关闭：还有多篇时没有活跃笔记，只剩一篇时取剩下的', () => {
	const { app, leaf, editor, editorHost, close } = layout(['a.md', 'b.md', 'c.md']);
	const note = new ActiveNote(app);
	leaf('markdown', 'a.md', editor);
	leaf('markdown', 'b.md', editor);
	leaf('markdown', 'c.md', editor);
	const chat = leaf('scribe-ai-chat', '', editor, editorHost);
	note.seed();
	note.track(chat);
	assert.equal(note.note(editorHost), 'a.md');
	close('a.md');
	assert.equal(note.note(editorHost), null, '进入聊天前的笔记已关闭时不猜测其他笔记');
	close('c.md');
	assert.equal(note.note(editorHost), 'b.md');
});

void test('启动时停在聊天标签页：以上次最后离开且仍开着的笔记作为进入聊天前的那篇', () => {
	const { app, leaf, editor, editorHost, close } = layout(['a.md', 'b.md', 'c.md'], ['新建的笔记.md', 'c.md', 'a.md']);
	const note = new ActiveNote(app);
	leaf('scribe-ai-chat', '', editor, editorHost);
	leaf('markdown', 'a.md', editor);
	leaf('markdown', 'b.md', editor);
	leaf('markdown', 'c.md', editor);
	note.seed();
	assert.equal(note.note(editorHost), 'c.md', '跳过最近文件里没有开着的条目');
	close('c.md');
	assert.equal(note.note(editorHost), null, '恢复的那篇被关闭后不再推测其他笔记');

	const unknown = layout(['a.md', 'b.md'], ['没开着的笔记.md']);
	unknown.leaf('scribe-ai-chat', '', unknown.editor, unknown.editorHost);
	unknown.leaf('markdown', 'a.md', unknown.editor);
	unknown.leaf('markdown', 'b.md', unknown.editor);
	const unseeded = new ActiveNote(unknown.app);
	unseeded.seed();
	assert.equal(unseeded.note(unknown.editorHost), null, '最近文件里没有仍开着的笔记时不推测');

	const shown = layout(['a.md', 'b.md'], ['b.md']);
	shown.leaf('markdown', 'a.md', shown.editor);
	shown.leaf('markdown', 'b.md', shown.editor);
	shown.leaf('scribe-ai-chat', '', shown.editor, shown.editorHost);
	const current = new ActiveNote(shown.app);
	current.seed();
	assert.equal(current.note(shown.editorHost), 'a.md', '编辑区当前显示的笔记优先于最近文件');
});

void test('已删除的文件、配置目录和插件私有存储里的笔记不作为活跃笔记', () => {
	const deleted = layout(['a.md', '被删除.md']);
	const deletedNote = new ActiveNote(deleted.app);
	deleted.leaf('markdown', 'a.md', deleted.editor);
	const gone = deleted.leaf('markdown', '被删除.md', deleted.editor);
	const chat = deleted.leaf('scribe-ai-chat', '', deleted.editor, deleted.editorHost);
	deletedNote.track(gone);
	deletedNote.track(chat);
	deleted.files.delete('被删除.md');
	assert.equal(deletedNote.note(deleted.editorHost), null, '进入聊天前的笔记已从库中删除');

	const single = layout(['.scribe-ai/memory/记忆.md']);
	single.leaf('markdown', '.scribe-ai/memory/记忆.md', single.editor);
	single.leaf('scribe-ai-chat', '', single.editor, single.editorHost);
	assert.equal(new ActiveNote(single.app).note(single.editorHost), null, '唯一打开的笔记在私有存储里');

	const side = layout(['settings/模板.md', '普通.md', '侧栏.md']);
	const sideNote = new ActiveNote(side.app);
	const template = side.leaf('markdown', 'settings/模板.md', side.editor);
	side.leaf('markdown', '普通.md', side.editor);
	const chatSide = side.leaf('scribe-ai-chat', '', side.sidebar, side.sidebarHost);
	sideNote.track(template);
	sideNote.track(chatSide);
	assert.equal(sideNote.note(side.sidebarHost), null, '编辑区聚焦的笔记在配置目录里');
	side.leaves.splice(0);
	assert.equal(sideNote.note(side.sidebarHost), null, '编辑区没有打开的笔记');
});

void test('参考资料菜单里的“添加活动笔记”把活跃笔记作为库内文件加入并关闭菜单', async (t) => {
	const hooks = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { shortCircuit: true, format: 'commonjs', url: 'test:obsidian-active-note' } : next(id, context),
		load: (url, context, next) => url === 'test:obsidian-active-note'
			? { shortCircuit: true, format: 'commonjs', source: "exports.getLanguage = () => 'zh'; exports.Platform = { isMacOS: false };" }
			: next(url, context),
	});
	t.after(() => hooks.deregister());
	const { useReferenceSuggestions } = await import('../components/ContextPicker');
	const added: NoteRef[] = [];
	const menus: ReactNode[] = [];
	let focused = 0;
	const input = { focus: () => { focused++; } } as unknown as HTMLTextAreaElement;
	const hosts: HTMLElement[] = [];
	let closed = 0;
	function Menu({ note }: { note: string | null }) {
		const context = useReferenceSuggestions({
			options: {
				app: {} as App, conversationStore: {} as ReferenceSuggestionOptions['conversationStore'], conversationId: null,
				onAdd: (ref) => added.push(ref), onAddQuote: () => {}, disabled: false,
				activeNote: (host) => { hosts.push(host); return note; },
			},
			launcher: { id: 'reference-menu', open: true, close: () => { closed++; } },
			inputRef: { current: input }, instruction: '', caret: null,
			onComplete: () => assert.fail('手动打开的菜单不应改写输入框'),
		});
		menus.push(context.menu);
		return <>{context.menu}</>;
	}

	const html = renderToStaticMarkup(<Menu note="日记/今天.md" />);
	const labels = ['笔记/文件夹', '添加活动笔记', '选择库外文件'];
	const positions = labels.map((label) => html.indexOf(label));
	const ordered = positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]!));
	assert.ok(ordered, `新选项应紧跟在“笔记/文件夹”之后：\n${html}`);
	assert.match(html, /添加活动笔记.*日记\/今天\.md/u);
	assert.deepEqual(hosts, [input], '按输入框所在的界面判断活跃笔记');
	option(menus.at(-1), '添加活动笔记')!.props.onClick();
	assert.deepEqual(added, [{ path: '日记/今天.md', kind: 'file' }]);
	assert.equal(closed, 1);
	assert.equal(focused, 1, '选择后焦点回到输入框');

	added.length = 0;
	const empty = renderToStaticMarkup(<Menu note={null} />);
	assert.match(empty, /笔记\/文件夹/u);
	assert.doesNotMatch(empty, /添加活动笔记/u);
	assert.equal(option(menus.at(-1), '添加活动笔记'), undefined);
	assert.deepEqual(added, []);
});
