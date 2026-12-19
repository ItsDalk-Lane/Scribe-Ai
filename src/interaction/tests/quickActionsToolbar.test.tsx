import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import { waitFor } from '@testing-library/react/pure';
import type { QuickEntry } from '../../orchestration/settings/quickActions';
import { testWindow } from '../../ui/tests/domWindow';

void test('the quick toolbar overflow uses a vertical ellipsis and group submenus fly out to the right of the menu', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:quick-toolbar-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:quick-toolbar-host' ? {
			format: 'commonjs', shortCircuit: true, source: `
				Object.assign(global, {
					Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
					MutationObserver: window.MutationObserver,
					getComputedStyle: window.getComputedStyle.bind(window),
					requestAnimationFrame: window.requestAnimationFrame.bind(window),
					cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
				});
				window.HTMLElement.prototype.createDiv = function({ cls = '' } = {}) {
					const node = this.appendChild(this.ownerDocument.createElement('div'));
					node.className = cls;
					return node;
				};
				window.HTMLElement.prototype.onWindowMigrated = () => () => {};
				exports.getLanguage = () => 'en';
				exports.setIcon = (element, name) => { element.dataset.icon = name; };
				exports.setTooltip = (element, label) => element.setAttribute('aria-label', label);
				exports.Scope = class {};`,
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const { QuickToolbar } = await import('../quickActions/toolbar');
	const document = testWindow.document as unknown as Document;
	const anchor = document.body.createDiv();
	t.after(() => anchor.remove());
	const entries: QuickEntry[] = [
		{ id: 'a1', kind: 'action', name: '改写', prompt: '改写 {}', visible: true },
		{ id: 'g', kind: 'group', name: 'Tools', visible: true, children: [
			{ id: 'a2', kind: 'action', name: '要点', prompt: '要点 {}', visible: true },
		] },
		{ id: 'a3', kind: 'action', name: '总结', prompt: '总结 {}', visible: true },
	];
	const chosen: string[] = [];
	function Fixture() {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<QuickToolbar anchor={anchor} owner="test" entries={entries} limit={2} dismiss={() => {}
			} copy={() => {}} action={entry => { chosen.push(entry.id); }} />
		</PortalProvider></div>;
	}
	renderInDom(t, <Fixture />);
	const iconOf = (element: HTMLElement) => element.querySelector<HTMLElement>('.scribe-ui-icon')!.dataset.icon;
	const more = document.querySelector<HTMLElement>('.scribe-quick-more')!;
	assert.equal(iconOf(more), 'ellipsis-vertical');
	assert.equal(more.getAttribute('data-variant'), 'ghost');
	const groupTrigger = document.querySelector<HTMLElement>('.scribe-quick-group-trigger')!;
	assert.equal(iconOf(groupTrigger), 'chevron-right');
	const sideOf = (label: string) => document.querySelector(`.scribe-quick-menu[aria-label="${label}"]`)!
		.closest('.scribe-ui-popover-positioner')!.getAttribute('data-side');

	// 组子菜单从菜单右侧弹出，溢出菜单仍向下弹出。悬停交互只认鼠标指针，且监听原生 mouseenter。
	const hover = (element: HTMLElement) => dispatchInDom(() => {
		fireEvent.pointerOver(element, { pointerType: 'mouse' });
		fireEvent.mouseEnter(element);
	});
	const leave = (element: HTMLElement) => dispatchInDom(() => {
		fireEvent.pointerOut(element, { pointerType: 'mouse' });
		fireEvent.mouseLeave(element);
	});
	hover(groupTrigger);
	await waitFor(() => assert.equal(sideOf('Tools'), 'right'));
	hover(more);
	await waitFor(() => assert.equal(sideOf('More'), 'bottom'));

	// 右侧子菜单里的操作照常执行。
	const item = Array.from(document.querySelectorAll('.scribe-quick-menu[aria-label="Tools"] button'))
		.find(node => node.textContent === '要点')!;
	dispatchInDom(() => fireEvent.click(item));
	assert.deepEqual(chosen, ['a2']);

	// 收掉悬停弹层，避免定位监听留到测试之外。
	leave(groupTrigger);
	leave(more);
	await waitFor(() => assert(!document.querySelector('.scribe-quick-menu')));

	// 快捷操作工具栏本身默认显示在光标锚点下方。
	const toolbarPositioner = document.querySelector('.scribe-quick-toolbar')!
		.closest('.scribe-ui-popover-positioner')!;
	assert.equal(toolbarPositioner.getAttribute('data-side'), 'bottom');
});

void test('选区高亮在弹层接管焦点期间持续存在，支持文档变更映射且按所有者安全释放', async t => {
	const mock = registerHooks({
		resolve: (id, context, next) => id === 'obsidian'
			? { url: 'test:quick-highlight-host', format: 'commonjs', shortCircuit: true } : next(id, context),
		load: (url, context, next) => url === 'test:quick-highlight-host' ? {
			format: 'commonjs', shortCircuit: true, source: 'exports.editorInfoField = {};',
		} : next(url, context),
	});
	t.after(() => mock.deregister());
	const { EditorState } = await import('@codemirror/state');
	const { EditorView } = await import('@codemirror/view');
	const { quickSelectionHighlight, holdSelectionHighlight } = await import('../quickActions/selection');
	const { container: parent } = renderInDom(t, null);
	const view = new EditorView({
		state: EditorState.create({
			doc: '第一段待选内容\n第二段待选内容\n第三段',
			extensions: [quickSelectionHighlight],
		}),
		parent,
	});
	t.after(() => { view.destroy(); });
	const marks = () => Array.from(view.contentDOM.querySelectorAll('.scribe-quick-selection-highlight')).map(el => el.textContent);

	// 跨行选区加上背景高亮。
	const firstRelease = holdSelectionHighlight(view, 0, 15);
	assert.deepEqual(marks(), ['第一段待选内容', '第二段待选内容']);

	// 前方插入文字时高亮自动跟随映射。
	view.dispatch({ changes: { from: 0, insert: '前缀' } });
	assert.deepEqual(marks(), ['第一段待选内容', '第二段待选内容']);

	// 新高亮接管后，旧的释放回调不会误清当前高亮。
	const secondRelease = holdSelectionHighlight(view, 18, 21);
	assert.deepEqual(marks(), ['第三段']);
	firstRelease();
	assert.deepEqual(marks(), ['第三段']);

	// 当前所有者释放后高亮清除。
	secondRelease();
	assert.deepEqual(marks(), []);
});
