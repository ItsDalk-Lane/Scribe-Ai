import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Window } from 'happy-dom';
// 测试用的窗口和文档要先就位，React 的渲染器随后才会加载。
import { testWindow } from '../../ui/tests/domWindow';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { useState, type ReactNode } from 'react';
import { waitFor, within } from '@testing-library/react/pure';
import type { App, MarkdownPostProcessorContext } from 'obsidian';
import { contextOf } from '../../orchestration/annotations/locate';
import { annotationTime, type Annotation, type AnnotationKind } from '../../orchestration/annotations/model';
import { annotationSettings, normalizeAnnotationSettings, type AnnotationSettings } from '../../orchestration/annotations/settings';
import { chatModelKey } from '../../orchestration/settings/thinking';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import type { ModelService } from '../../types';
import { mockModalHost } from './modalHost';

const record = (id: string, kind: AnnotationKind, extra: Partial<Annotation> = {}): Annotation => ({
	id, kind, path: 'a.md', original: '', quote: '', plain: '', before: '', after: '', from: 0, to: 0, body: '', createdAt: 0, updatedAt: 0, ...extra,
});

void test('批注索引切换三种展示，筛选笔记和类型，并分开原文关联、失联和删除入口', async t => {
	mockModalHost(t);
	const { AnnotationIndex } = await import('../annotations/AnnotationView');
	const { entriesInAnnotationNote } = await import('../annotations/catalog');
	type Display = import('../../orchestration/annotations/settings').AnnotationDisplay;
	const first = record('a', 'comment', { path: '决策.md', body: '补充对比数据', original: '现有方案', plain: '现有方案' });
	const text = '实验数据在前，后面也写着实验数据';
	const second = record('b', 'remark', { path: '项目/纪要.md', body: '等待复核', original: '实验数据', quote: '实验数据', plain: '实验数据', from: 0, to: 4 });
	const same = { ...second, kind: 'comment' as const, id: 'c', body: '补上误差范围' };
	const separate = { ...second, id: 'd', body: '后面这一处也要核对', from: text.lastIndexOf('实验数据'), to: text.length };
	const missingText = { ...second, id: 'e', quote: '已完全删除的说明', body: '失联原文的备注' };
	const missingNote = { ...first, id: 'f', path: '旧笔记.md', body: '丢失笔记的评论' };
	const onOpen = t.mock.fn((_record: Annotation) => {});
	const remove = t.mock.fn((_record: Annotation) => {});
	const removeNote = t.mock.fn((_path: string) => {});
	function Fixture() {
		const [display, setDisplay] = useState<Display>('gallery');
		return <AnnotationIndex entries={[{ record: first, status: 'located', from: 0, to: 4 },
			...entriesInAnnotationNote(text, [second, same, separate, missingText]), { record: missingNote, status: 'missing-note' }]}
			display={display} onDisplay={setDisplay} onOpen={onOpen} onRemove={remove} onRemoveNote={removeNote} onAssign={() => {}} />;
	}
	const view = renderInDom(t, <Fixture />);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	assert.ok(view.getByText(first.body));
	click(view.getByRole('button', { name: '纪要 3' }));
	assert.ok(!view.queryByText(first.body));
	click(view.getByRole('button', { name: /^Comment$/u }));
	assert.ok(!view.queryByText(second.body));
	click(view.getByRole('button', { name: 'Related (2)' }));
	const relations = view.getByRole('region', { name: 'Annotations on the same passage' });
	assert.match(relations.textContent ?? '', /等待复核/u);
	assert.match(relations.textContent ?? '', /补上误差范围/u);
	assert.doesNotMatch(relations.textContent ?? '', /后面这一处|失联/u);
	click(view.getByRole('button', { name: 'Close' }));
	click(view.getByRole('button', { name: 'Table' }));
	assert.equal(view.getByRole('table').querySelectorAll('tbody tr').length, 1);
	click(view.getByRole('button', { name: 'Delete Comment' }));
	assert.equal(remove.mock.calls[0]?.arguments[0], same);
	click(view.getByRole('button', { name: 'Delete all annotations in 纪要' }));
	assert.equal(removeNote.mock.calls[0]?.arguments[0], second.path);
	click(view.getByRole('button', { name: /^List$/u }));
	assert.ok(view.container.querySelector('[data-display="list"]'));
	click(view.getByRole('button', { name: /^All$/u }));
	dispatchInDom(() => fireEvent.change(view.getByRole('searchbox'), { target: { value: '实验数据' } }));
	assert.ok(!view.queryByText(first.body));
	const secondRow = view.getByText(second.body).closest('li');
	assert.ok(secondRow);
	click(within(secondRow).getByRole('button', { name: 'Go to quote: 实验数据' }));
	assert.equal(onOpen.mock.calls[0]?.arguments[0], second);
	dispatchInDom(() => fireEvent.change(view.getByRole('searchbox'), { target: { value: '' } }));
	click(view.getByRole('button', { name: 'Missing annotation targets 2' }));
	assert.ok(view.getByText(missingText.body));
	assert.ok(view.getByText(missingNote.body));
	assert.ok(!view.queryByText(second.body));
	assert.ok(!view.queryByRole('button', { name: /^Go to quote/u }));
});

void test('批注模态框按实际文件定位，并在整篇删除时包含筛选隐藏的批注', async t => {
	mockModalHost(t);
	const { createAnnotations } = await import('../../orchestration/annotations/service');
	const { openAnnotationModal } = await import('../annotations/AnnotationView');
	const { container: modalHost } = renderInDom(t, null);
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotation-panel-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = { path: 'source.md', extension: 'md' };
	const app = {
		modalHost, keymap: {},
		vault: { configDir: 'vault-config', getFileByPath: (note: string) => note === file.path ? file : null,
			cachedRead: async () => '原文位置', on: () => ({}), offref() {} },
		workspace: { getLeavesOfType: () => [], on: () => ({}), offref() {} },
	} as unknown as App;
	const settings = normalizeSettings(null);
	const annotations = createAnnotations(app, settings, path.join(dir, 'annotations.json'));
	t.after(() => annotations.dispose());
	await annotations.load();
	annotations.create(record('captured', 'comment', { path: file.path, original: '原文位置', quote: '原文位置', from: 0, to: 4, body: '有原文的评论' }));
	annotations.create(record('lost', 'remark', { path: file.path, original: '已移除的独立段落', quote: '已移除的独立段落', body: '原文失联的备注' }));
	annotations.create(record('missing', 'comment', { path: 'missing.md', original: '丢失文件的原文', body: '缺失文件的评论' }));
	const plugin = { app, services: { annotations, settings } } as unknown as Parameters<typeof openAnnotationModal>[0];
	const open = openAnnotationModal(plugin, () => {});
	t.after(() => open.close());
	const panel = within(open.contentEl);
	const click = (element: HTMLElement) => dispatchInDom(() => fireEvent.click(element));
	assert.ok(await panel.findByText('有原文的评论'));
	const missingGroup = open.contentEl.querySelector<HTMLButtonElement>('.scribe-annotations-missing-group > button');
	assert.ok(missingGroup);
	assert.equal(missingGroup.querySelector('small')?.textContent, '2', open.contentEl.textContent);
	click(missingGroup);
	assert.ok(panel.getByText('原文失联的备注') && panel.getByText('缺失文件的评论'));
	click(panel.getByRole('button', { name: /^Comment$/u }));
	click(panel.getByRole('button', { name: 'Delete all annotations in source' }));
	const confirmation = within(modalHost).getByText('Delete all annotations in “source.md” (2)?').closest<HTMLElement>('[role="dialog"]');
	assert.ok(confirmation);
	click(within(confirmation).getByRole('button', { name: 'Delete' }));
	await waitFor(() => assert.equal(annotations.recordsOf(file.path).length, 0));
	assert.equal(annotations.recordsOf('missing.md').length, 1);
	await waitFor(() => assert.ok(!panel.queryByText('有原文的评论')));
});
/** 宿主把“按下并松开都在弹层之外”当作一次点击外部。 */
const outsidePress = (target: HTMLElement) => dispatchInDom(() => {
	fireEvent.pointerDown(target, { button: 0, pointerType: 'mouse' });
	fireEvent.click(target);
});
/** 把输入框挂进一个一开始就存在的弹层宿主，和正式环境一致（宿主的弹层容器开在页面根下）；返回带卸载函数的弹层元素。 */
async function mountComposer(t: TestContext, content: ReactNode) {
	const doc = testWindow.document as unknown as Document;
	const host = doc.body.createDiv();
	t.after(() => host.remove());
	const popups = () => Array.from(doc.querySelectorAll<HTMLElement>('.scribe-annotation-composer'));
	const before = popups().length;
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const view = renderInDom(t, <PortalProvider root={host}>{content}</PortalProvider>);
	await waitFor(() => assert(popups().length === before + 1));
	return Object.assign(popups().at(-1)!, { unmount: view.unmount });
}

void test('工具栏固定按钮依次是对话、评论、备注、复制、剪切，评论与备注交给批注入口', async t => {
	mockModalHost(t);
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const { QuickToolbar } = await import('../quickActions/toolbar');
	const doc = testWindow.document as unknown as Document;
	const anchor = doc.body.createDiv();
	t.after(() => anchor.remove());
	const kinds: string[] = [];
	const buttons = () => Array.from(doc.querySelectorAll<HTMLButtonElement>('.scribe-quick-toolbar button'));
	function Fixture({ annotate }: { annotate?: boolean }) {
		const [host, setHost] = useState<HTMLDivElement | null>(null);
		return <div ref={setHost}><PortalProvider root={host}>
			<QuickToolbar anchor={anchor} owner="test" entries={[]} limit={4} dismiss={() => {}} copy={() => {}} action={() => {}}
				dialog={() => {}} {...(annotate && { annotate: (kind: AnnotationKind) => kinds.push(kind) })} />
		</PortalProvider></div>;
	}
	renderInDom(t, <Fixture annotate/>);
	await waitFor(() => assert(buttons().length === 5));
	assert.deepEqual(buttons().map(button => button.getAttribute('aria-label')), ['Conversation', 'Comment', 'Remark', 'Copy', 'Cut']);
	dispatchInDom(() => { fireEvent.click(buttons()[1]!); fireEvent.click(buttons()[2]!); });
	assert.deepEqual(kinds, ['comment', 'remark']);
	// 没有接入批注入口时只剩对话、复制、剪切。
	renderInDom(t, <Fixture />);
	await waitFor(() => assert(buttons().length === 8));
	assert.deepEqual(buttons().slice(5).map(button => button.getAttribute('aria-label')), ['Conversation', 'Copy', 'Cut']);
});

void test('批注输入框：出现后焦点进入输入框；空内容时 AI 不可点、没有删除按钮；输入后可生成；点击外部只通知收起', async t => {
	mockModalHost(t);
	const { AnnotationComposer } = await import('../../ui/AnnotationCard');
	const doc = testWindow.document as unknown as Document;
	const anchor = doc.body.createDiv({ text: 'anchor' });
	t.after(() => anchor.remove());
	const calls: string[] = [];
	function Draft() {
		const [value, setValue] = useState('');
		return <AnnotationComposer anchor={anchor} aria-label="评论输入框" placeholder="写评论…" aiLabel="生成评论" value={value}
			onChange={setValue} onGenerate={() => calls.push('generate')} onStop={() => calls.push('stop')}
			onDelete={() => calls.push('delete')} onDismiss={reason => calls.push('dismiss:' + reason)} />;
	}
	const popup = await mountComposer(t, <Draft/>);
	const input = popup.querySelector<HTMLTextAreaElement>('textarea.scribe-annotation-input')!;
	const ai = popup.querySelector<HTMLButtonElement>('button.scribe-annotation-ai')!;
	assert.equal(popup.getAttribute('role'), 'group');
	assert.equal(popup.getAttribute('aria-label'), '评论输入框');
	// 出现后焦点进入输入框；占位文字区分类型；新建时内容为空。
	await waitFor(() => assert(doc.activeElement === input));
	assert.equal(input.getAttribute('placeholder'), '写评论…');
	assert.equal(input.value, '');
	assert.equal(ai.disabled, true);
	assert.equal(ai.getAttribute('aria-label'), '生成评论');
	assert.equal(popup.querySelector('.scribe-annotation-delete'), null);
	assert.equal(popup.querySelector('.scribe-annotation-foot'), null);
	// 按在框内留白处：焦点回到输入框，也不算点击外部。文字区里的按下不拦截，鼠标定位光标和拖选文字照常；按钮上的按下不夺走焦点。
	const press = (target: Element) => {
		const event = new testWindow.Event('pointerdown', { bubbles: true, cancelable: true });
		dispatchInDom(() => { target.dispatchEvent(event as unknown as Event); });
		return event.defaultPrevented;
	};
	input.blur();
	assert.equal(press(popup), true);
	assert.equal(doc.activeElement === input, true);
	assert.equal(press(input), false);
	assert.equal(press(ai), true);
	assert.equal(doc.activeElement === input, true);
	assert.deepEqual(calls, []);
	dispatchInDom(() => fireEvent.change(input, { target: { value: '补充出处' } }));
	assert.equal(ai.disabled, false);
	dispatchInDom(() => fireEvent.click(ai));
	assert.deepEqual(calls, ['generate']);
	// 点击外部：只通知收起，保存与否由调用方决定。
	outsidePress(doc.body);
	await waitFor(() => assert.deepEqual(calls, ['generate', 'dismiss:outside-press']));
});

void test('AI 输出同步到切换笔记时读取的编辑会话', async t => {
	mockModalHost(t);
	const { AnnotationOverlays } = await import('../annotations/overlays');
	const anchor = (testWindow.document as unknown as Document).body.createDiv();
	t.after(() => anchor.remove());
	const session = { kind: 'remark' as const, anchor: anchor as unknown as HTMLElement, value: '写一句提醒',
		save: async () => undefined, remove() {}, generate: async (_draft: string, _signal: AbortSignal, publish: (value: string) => void) => {
			publish('发布日期'); publish('发布日期待确认。');
		} };
	const popup = await mountComposer(t, <AnnotationOverlays state={{ mode: 'edit', session }} peers={async () => []}
		openPeer={() => {}} onEdit={() => {}} onClose={() => {}} />);
	dispatchInDom(() => fireEvent.click(popup.querySelector('button.scribe-annotation-ai')!));
	await waitFor(() => assert.equal(popup.querySelector('textarea')?.value, '发布日期待确认。'));
	assert.equal(session.value, '发布日期待确认。');
});

void test('生成尚无正文时，指令留在输入框供重试，离开笔记只保存原有正文', async t => {
	mockModalHost(t);
	const { AnnotationOverlays } = await import('../annotations/overlays');
	const anchor = (testWindow.document as unknown as Document).body.createDiv();
	t.after(() => anchor.remove());
	const saved: string[] = [];
	let fail!: () => void;
	const session = { kind: 'remark' as const, anchor: anchor as unknown as HTMLElement, value: '原有备注',
		record: record('old', 'remark', { body: '原有备注' }), remove() {},
		save: async (text: string) => { saved.push(text); return undefined; },
		generate: () => new Promise<void>((_ok, reject) => { fail = () => reject(new Error('测试中断')); }) };
	const popup = await mountComposer(t, <AnnotationOverlays state={{ mode: 'edit', session }} peers={async () => []}
		openPeer={() => {}} onEdit={() => {}} onClose={() => {}} />);
	const input = popup.querySelector('textarea')!;
	dispatchInDom(() => fireEvent.change(input, { target: { value: '请用中文生成提醒' } }));
	dispatchInDom(() => fireEvent.click(popup.querySelector('button.scribe-annotation-ai')!));
	assert.equal(session.value, '原有备注');
	fail();
	await waitFor(() => assert.equal(input.readOnly, false));
	assert.equal(input.value, '请用中文生成提醒');
	outsidePress(anchor);
	await waitFor(() => assert.deepEqual(saved, ['原有备注']));
});

void test('批注输入框：生成中点击外部既不保存也不收起，按 Esc 停止并保留已生成的内容；编辑已有批注时 AI 按钮下方是删除按钮，点一下即删除', async t => {
	mockModalHost(t);
	const { AnnotationComposer } = await import('../../ui/AnnotationCard');
	const doc = testWindow.document as unknown as Document;
	const anchor = doc.body.createDiv({ text: 'anchor' });
	t.after(() => anchor.remove());
	const calls: string[] = [];
	const composer = (busy: boolean) => <AnnotationComposer anchor={anchor} aria-label="评论输入框" placeholder="写评论…" aiLabel="生成评论" deleteLabel="删除这条评论"
		value={busy ? '已生成的一半' : '已有内容'} busy={busy} onChange={() => {}} onGenerate={() => calls.push('generate')}
		onStop={() => calls.push('stop')} onDelete={() => calls.push('delete')} onDismiss={reason => calls.push('dismiss:' + reason)} />;
	const busyPopup = await mountComposer(t, composer(true));
	const readOnly = busyPopup.querySelector<HTMLTextAreaElement>('textarea.scribe-annotation-input');
	const busyAi = busyPopup.querySelector<HTMLButtonElement>('button.scribe-annotation-ai');
	const busyRemove = busyPopup.querySelector<HTMLButtonElement>('button.scribe-annotation-delete');
	assert(readOnly && busyAi && busyRemove);
	assert.equal(readOnly.readOnly, true);
	assert.equal(readOnly.value, '已生成的一半');
	assert.equal(busyAi.disabled, true);
	assert.equal(busyAi.getAttribute('aria-busy'), 'true');
	// 生成中按钮显示进行中，不显示闪光图标。
	assert.equal(busyAi.querySelector('.scribe-annotation-lost-badge, svg'), null);
	assert.equal(busyRemove.disabled, true);
	// 生成中点击外部：既不保存也不收起，什么都不发生。
	outsidePress(doc.body);
	await new Promise<void>(resolve => testWindow.setTimeout(resolve, 60));
	assert.deepEqual(calls, []);
	assert(doc.querySelector('.scribe-annotation-composer') === busyPopup);
	assert.equal(readOnly.value, '已生成的一半');
	// 按 Esc：停止生成，输入框和已生成的内容都保留。
	dispatchInDom(() => fireEvent.keyDown(readOnly, { key: 'Escape' }));
	await waitFor(() => assert.deepEqual(calls, ['stop']));
	assert(doc.querySelector('.scribe-annotation-composer') === busyPopup);
	assert.equal(readOnly.value, '已生成的一半');
	busyPopup.unmount();
	await waitFor(() => assert(doc.querySelector('.scribe-annotation-composer') === null));
	// 不在生成时：Esc 等同点击外部，通知收起；此时可以重新生成。
	const popup = await mountComposer(t, composer(false));
	const input = popup.querySelector<HTMLTextAreaElement>('textarea.scribe-annotation-input')!;
	const ai = popup.querySelector<HTMLButtonElement>('button.scribe-annotation-ai');
	const remove = popup.querySelector<HTMLButtonElement>('button.scribe-annotation-delete');
	assert(input && ai && remove);
	assert.equal(input.readOnly, false);
	assert.equal(ai.disabled, false);
	assert.equal(remove.disabled, false);
	assert.equal(remove.getAttribute('aria-label'), '删除这条评论');
	// 删除按钮与 AI 按钮同在右侧的按钮列里，排在它下面；文字区和按钮列是输入框的两个直接分区。
	assert.deepEqual(Array.from(popup.children).map(child => child.className), ['scribe-annotation-field', 'scribe-annotation-tools']);
	assert.deepEqual(Array.from(popup.querySelector('.scribe-annotation-tools')!.children).map(child => child.classList.contains('scribe-annotation-ai')),
		[true, false]);
	// 外框是唯一的边框：两个按钮是共享的小号透明图标按钮，文字区建立在共享输入框之上，宿主对原生按钮和文本框的全局样式由它们压住。
	for (const tool of [ai, remove]) {
		assert.equal(tool.classList.contains('scribe-ui-icon-button'), true);
		assert.equal(tool.dataset.variant, 'ghost');
		assert.equal(tool.dataset.size, 'sm');
	}
	assert.equal(input.classList.contains('scribe-ui-input'), true);
	dispatchInDom(() => fireEvent.keyDown(input, { key: 'Escape' }));
	await waitFor(() => assert.deepEqual(calls, ['stop', 'dismiss:escape-key']));
	dispatchInDom(() => fireEvent.click(remove));
	assert.deepEqual(calls, ['stop', 'dismiss:escape-key', 'delete']);
});

void test('批注输入框：失联批注多一个「重新选择原文」按钮，失败原因显示在状态行', async t => {
	mockModalHost(t);
	const { AnnotationComposer } = await import('../../ui/AnnotationCard');
	const doc = testWindow.document as unknown as Document;
	const anchor = doc.body.createDiv({ text: 'anchor' });
	t.after(() => anchor.remove());
	const calls: string[] = [];
	const popup = await mountComposer(t, <AnnotationComposer anchor={anchor} aria-label="备注输入框" placeholder="写备注…" aiLabel="生成备注" reattachLabel="重新选择原文"
		value="已有内容" status={{ text: '原文已删除或修改。', tone: 'warning' }} onChange={() => {}} onGenerate={() => calls.push('generate')}
		onReattach={() => calls.push('reattach')} onDismiss={() => calls.push('dismiss')} />);
	assert.equal(popup.querySelector('textarea')!.getAttribute('placeholder'), '写备注…');
	const status = popup.querySelector<HTMLElement>('.scribe-annotation-status')!;
	assert.equal(status.getAttribute('role'), 'status');
	assert.equal(status.dataset.tone, 'warning');
	assert.match(status.textContent, /原文已删除或修改。/u);
	assert.equal(popup.querySelector('.scribe-annotation-delete'), null);
	const reattach = popup.querySelector<HTMLButtonElement>('.scribe-annotation-foot button')!;
	assert.equal(reattach.textContent, '重新选择原文');
	dispatchInDom(() => fireEvent.click(reattach));
	assert.deepEqual(calls, ['reattach']);
});

void test('鼠标可从批注标记进入卡片边缘再返回，移出两者后自动收起并保留原焦点', async t => {
	mockModalHost(t);
	const { AnnotationOverlayHost } = await import('../annotations/overlays');
	const { createAnnotationIcon } = await import('../../ui/annotationMark');
	const doc = testWindow.document as unknown as Document;
	const root = doc.body.createDiv();
	const icon = root.appendChild(createAnnotationIcon({ id: 'hover', kind: 'comment', label: '评论' }));
	const focus = t.mock.fn();
	const host = new AnnotationOverlayHost({ root, focus, edit() {} }, { peers: async () => [], openPeer() {} });
	t.after(() => { host.destroy(); root.remove(); });
	const move = (target: HTMLElement, type: string) => dispatchInDom(() => {
		target.dispatchEvent(new testWindow.PointerEvent(type, { pointerType: 'mouse', clientX: 500, clientY: 300, bubbles: type === 'pointermove' }) as unknown as PointerEvent);
	});
	const pause = () => new Promise<void>(resolve => testWindow.setTimeout(resolve, 220));
	host.hover(icon, record('hover', 'comment', { body: '悬停即可查看' }));
	const card = await waitFor(() => {
		const el = doc.querySelector<HTMLElement>('.scribe-annotation-card');
		assert.ok(el);
		return el;
	});
	move(icon, 'pointerleave');
	move(card, 'pointerenter');
	move(card, 'pointermove');
	await pause();
	assert.equal(card.isConnected, true);
	move(card, 'pointerleave');
	move(icon, 'pointerenter');
	move(icon, 'pointermove');
	await pause();
	assert.equal(card.isConnected, true);
	move(icon, 'pointerleave');
	move(doc.body, 'pointermove');
	await pause();
	assert.equal(card.isConnected, false);
	assert.equal(focus.mock.callCount(), 0);
});

void test('独立窗口中鼠标停在批注标签上时卡片不会闪退，移出标签和卡片后才收起；弹层未定位前禁止截获指针', async t => {
	mockModalHost(t);
	const { AnnotationOverlayHost } = await import('../annotations/overlays');
	const { createAnnotationIcon } = await import('../../ui/annotationMark');
	const { fitPositionerToAvailableSpace } = await import('../../ui/host/usePopupBoundary');
	const popout = new Window();
	t.after(() => popout.happyDOM.close());
	const popoutDoc = popout.document as unknown as Document;
	Object.assign(popout.HTMLElement.prototype, {
		createDiv: (testWindow.HTMLElement.prototype as unknown as Record<string, unknown>).createDiv,
		createSpan: (testWindow.HTMLElement.prototype as unknown as Record<string, unknown>).createSpan,
		createEl: (testWindow.HTMLElement.prototype as unknown as Record<string, unknown>).createEl,
		toggleClass: (testWindow.HTMLElement.prototype as unknown as Record<string, unknown>).toggleClass,
		setCssProps(this: HTMLElement, props: Record<string, string>) {
			for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
		},
		onWindowMigrated: () => () => {},
	});
	const detachPopout = (tag: keyof HTMLElementTagNameMap, options?: { cls?: string; text?: string; attr?: Record<string, string> }) => {
		const node = popoutDoc.body.createEl(tag, options);
		node.remove();
		return node;
	};
	Object.assign(popout, {
		createEl: (tag: keyof HTMLElementTagNameMap, options?: { cls?: string; text?: string; attr?: Record<string, string> }) => detachPopout(tag, options),
		createSpan: (options?: { cls?: string; text?: string; attr?: Record<string, string> }) => detachPopout('span', options),
	});
	const root = popoutDoc.body.createDiv();
	const icon = root.appendChild(createAnnotationIcon({ id: 'popout-hover', kind: 'comment', label: '评论' }, popoutDoc));
	assert.equal(icon.ownerDocument, popoutDoc);
	const host = new AnnotationOverlayHost({ root, focus() {}, edit() {} }, { peers: async () => [], openPeer() {} });
	t.after(() => { host.destroy(); root.remove(); });
	const pause = () => new Promise<void>(resolve => popout.setTimeout(resolve, 220));
	const move = (target: HTMLElement, type: string) => dispatchInDom(() => {
		target.dispatchEvent(new popout.PointerEvent(type, { pointerType: 'mouse', clientX: 500, clientY: 300, bubbles: type === 'pointermove' }) as unknown as PointerEvent);
	});

	// 即使独立窗口未匹配 :hover，只要鼠标一直停在批注标签上（未离开），弹窗也不会闪现一次就消失。
	host.hover(icon, record('popout-hover', 'comment', { body: '独立窗口悬停批注' }));
	const card = await waitFor(() => {
		const el = popoutDoc.querySelector<HTMLElement>('.scribe-annotation-card');
		assert.ok(el);
		return el;
	});
	await pause();
	assert.equal(card.isConnected, true, '鼠标停在标签上时卡片应持续保持显示');

	// 移到卡片内部仍保持显示，移出标签与卡片之外后收起。
	move(icon, 'pointerleave');
	move(card, 'pointerenter');
	await pause();
	assert.equal(card.isConnected, true);
	move(card, 'pointerleave');
	move(popoutDoc.body, 'pointermove');
	await pause();
	assert.equal(card.isConnected, false);

	// 未完成定位（opacity: 0）时定位层打上 data-unpositioned 禁止截获指针，定位完成后自动移除。
	const positioner = popoutDoc.body.createDiv();
	positioner.setCssProps({ opacity: '0' });
	const stopFit = fitPositionerToAvailableSpace(positioner);
	assert.equal(positioner.hasAttribute('data-unpositioned'), true);
	positioner.setCssProps({ opacity: '' });
	await waitFor(() => assert.equal(positioner.hasAttribute('data-unpositioned'), false));
	stopFit?.();
});

void test('进入编辑已有批注时焦点落入输入框、光标自动停在内容末尾，长内容自动滚到底部', async t => {
	mockModalHost(t);
	const { AnnotationComposer } = await import('../../ui/AnnotationCard');
	const doc = testWindow.document as unknown as Document;
	const anchor = doc.body.createDiv({ text: 'anchor' });
	t.after(() => anchor.remove());
	const longBody = '第一行批注内容\n第二行批注内容\n第三行批注内容\n末尾补充说明';
	// 模拟长文本超出可视高度时的 scrollHeight，验证挂载后自动滚到底部。
	const originalScrollHeight = Object.getOwnPropertyDescriptor(testWindow.HTMLElement.prototype, 'scrollHeight');
	Object.defineProperty(testWindow.HTMLElement.prototype, 'scrollHeight', {
		configurable: true,
		get(this: HTMLElement) { return this.classList?.contains('scribe-annotation-input') ? 240 : 0; },
	});
	t.after(() => {
		if (originalScrollHeight) Object.defineProperty(testWindow.HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
		else delete (testWindow.HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
	});
	const popup = await mountComposer(t, <AnnotationComposer anchor={anchor} aria-label="评论输入框" placeholder="写评论…" aiLabel="生成评论"
		deleteLabel="删除这条评论" value={longBody} onChange={() => {}} onGenerate={() => {}} onDismiss={() => {}} />);
	const input = popup.querySelector<HTMLTextAreaElement>('textarea.scribe-annotation-input')!;
	await waitFor(() => assert.equal(doc.activeElement, input));
	assert.equal(input.selectionStart, longBody.length);
	assert.equal(input.selectionEnd, longBody.length);
	assert.equal(input.scrollTop, 240);
});

void test('批注卡片：正文、时间、底部右侧的类型和失联原文都在；其他笔记的同文超过五条可滚动，点条目是跳转而不是进入编辑', async t => {
	mockModalHost(t);
	const { AnnotationCard } = await import('../../ui/AnnotationCard');
	const clicked: string[] = [];
	const card = renderInDom(t, <AnnotationCard body="论据不够充分" time="2026/12/5 10:15:36" kind="remark" kindLabel="备注" onClick={() => clicked.push('card')}
		quote={{ label: '原文', text: '成本下降三成' }} lostHint="原文已删除或修改。"
		peers={{ title: '其他笔记里的同文批注 · 6',
			items: Array.from({ length: 6 }, (_, index) => ({ id: String(index), note: `笔记${index}`, time: '2026/11/5 21:02:10', body: `内容${index}`,
				onOpen: () => clicked.push(`peer${index}`) })) }} />);
	const root = card.getByRole('group');
	assert.equal(root.querySelector('.scribe-annotation-card-body')!.textContent, '论据不够充分');
	assert.equal(root.querySelector('.scribe-annotation-card-time')!.textContent, '2026/12/5 10:15:36');
	// 类型标在卡片底部右侧。
	const kind = root.querySelector<HTMLElement>('.scribe-annotation-card-kind')!;
	assert.equal(kind.dataset.kind, 'remark');
	assert.equal(kind.textContent, '备注');
	assert(root.querySelector('.scribe-annotation-card-foot')!.lastElementChild === kind);
	assert.equal(root.querySelector('.scribe-annotation-card-quote')!.textContent, '原文成本下降三成');
	assert.match(root.querySelector('.scribe-annotation-card-hint')!.textContent, /原文已删除或修改。/u);
	const peers = card.getByRole('list');
	assert.equal(peers.getAttribute('tabindex'), '0');
	assert.equal(peers.querySelectorAll('.scribe-annotation-peer').length, 6);
	// 条目自己写着笔记名和内容，不再另挂朗读名称：宿主会把朗读名称显示成原生提示文字。
	const first = peers.querySelector('.scribe-annotation-peer')!;
	assert.equal(first.hasAttribute('aria-label'), false);
	assert.equal(first.textContent.includes('笔记0') && first.textContent.includes('内容0'), true);
	dispatchInDom(() => fireEvent.click(first));
	assert.deepEqual(clicked, ['peer0']);
	dispatchInDom(() => fireEvent.click(card.getByText('论据不够充分')));
	assert.deepEqual(clicked, ['peer0', 'card']);
	// 不超过五条时列表本身不进 Tab 顺序；普通卡片没有原文和提示。
	const few = renderInDom(t, <AnnotationCard body="待补数据" time="2026/12/5 10:15:36" kind="comment" kindLabel="评论" onClick={() => {}}
		peers={{ title: '其他笔记里的同文批注 · 1', items: [{ id: 'x', note: '乙', time: '', body: '', onOpen: () => {} }] }} />);
	assert.equal(few.getByRole('list').hasAttribute('tabindex'), false);
	assert.equal(few.getByRole('group').querySelector('.scribe-annotation-card-kind')!.textContent, '评论');
	assert.equal(few.container.querySelector('.scribe-annotation-card-quote, .scribe-annotation-card-hint'), null);
});

void test('编辑器装饰：同一段文字上评论在外、备注在内，图标在原文末尾且评论在前，失联的只剩图标并停在最后已知的位置', async t => {
	mockModalHost(t);
	const { RangeSet, Text } = await import('@codemirror/state');
	const { decorate } = await import('../annotations/editor');
	const doc = Text.of(['第一段被评论也被备注。', '第二段只有评论。', '']);
	const shared = [record('c1', 'comment', { from: 0, to: 5 }), record('r1', 'remark', { from: 0, to: 5 })];
	const second = record('c2', 'comment', { from: 15, to: 20 });
	const stray = record('r2', 'remark', { from: 30, to: 30, lost: true });
	const set = decorate([...shared, second, stray].map(placement => ({ record: placement, from: placement.from, to: placement.to, ...(placement.lost && { lost: true as const }) })), doc);
	assert.equal(doc.length, 21);
	// 按编辑器绘制时的顺序读取：外层标记排在前，同一个位置上的图标按先后调用。
	const spans: [number, number, string[]][] = [];
	const icons: [number, string][] = [];
	RangeSet.spans([set], 0, doc.length, {
		span(from, to, active) { if (active.length) spans.push([from, to, active.map(mark => (mark.spec as { class?: string }).class ?? '')]); },
		point(from, _to, value) {
			const { widget } = (value.spec as { widget: { record: Annotation; lost?: boolean } });
			icons.push([from, widget.record.id + (widget.lost ? ':lost' : '')]);
		},
	});
	assert.deepEqual(spans, [[0, 5, ['scribe-annotation scribe-annotation-comment', 'scribe-annotation scribe-annotation-remark']],
		[15, 20, ['scribe-annotation scribe-annotation-comment']]]);
	assert.deepEqual(icons, [[5, 'c1'], [5, 'r1'], [20, 'c2'], [21, 'r2:lost']]);
});

void test('阅读视图：按渲染出的文字包上标记并在末尾放图标，加粗与链接保留，重复原文按前后文区分，失联的只留图标', async t => {
	mockModalHost(t);
	const { createAnnotations } = await import('../../orchestration/annotations/service');
	const { annotationReadingView } = await import('../annotations/reading');
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotations-reading-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const source = ['# 标题\n', '第一段里有**加粗的引文**和[链接](https://example.com)。\n', '\n', '重复的句子。前文甲。\n', '\n', '后文乙。重复的句子。\n', '\n',
		'- 列表项一\n', '- 列表项二\n', '最后的段落。\n'].join('');
	const file = { path: 'note.md', name: 'note.md', basename: 'note', extension: 'md' };
	const app = { vault: { configDir: 'vault-configuration', getFileByPath: (path: string) => path === 'note.md' ? file : null, cachedRead: async () => source } } as unknown as App;
	const settings = normalizeSettings(null);
	const service = createAnnotations(app, settings, path.join(dir, 'annotations.json'));
	t.after(() => service.dispose());
	assert.equal(await service.load(), true);
	const at = (text: string) => source.indexOf(text);
	const create = (kind: AnnotationKind, quote: string, extra: Partial<Annotation> = {}) => {
		const from = extra.from ?? at(quote), to = extra.to ?? from + quote.length;
		return service.create({ kind, path: 'note.md', original: quote, quote, plain: quote, from, to, ...contextOf(source, from, to), body: `${kind}内容`, ...extra });
	};
	create('comment', '加粗的引文');
	create('remark', '加粗的引文');
	create('comment', '重复的句子。', { after: '前文甲。' });
	create('remark', '已经被删掉的原文', { from: at('最后的段落'), to: at('最后的段落') + 7 });
	create('comment', '列表项一\n- 列表项二');
	const plugin = { services: { annotations: service, settings }, app } as unknown as Parameters<typeof annotationReadingView>[0];
	const render = annotationReadingView(plugin);
	const doc = testWindow.document as unknown as Document;
	// 元素都经宿主的创建函数建在阅读视图容器里，需要挪位的再追加到目标位置。
	const root = doc.body.createDiv({ cls: 'markdown-preview-view' });
	t.after(() => root.remove());
	const paragraph = (...parts: Array<string | HTMLElement>) => {
		const node = root.createEl('p');
		node.append(...parts);
		return node;
	};
	const bold = root.createEl('strong', { text: '加粗的引文' });
	const link = root.createEl('a', { text: '链接', attr: { href: 'https://example.com' } });
	const first = paragraph('第一段里有', bold, '和', link, '。');
	const twice = paragraph('重复的句子。前文甲。');
	const later = paragraph('后文乙。重复的句子。');
	const list = root.createEl('ul');
	for (const text of ['列表项一', '列表项二']) list.createEl('li', { text });
	const last = paragraph('最后的段落。');
	const lost = service.recordsOf('note.md').find(record => record.original === '已经被删掉的原文');
	assert(lost);
	const lostLine = source.slice(0, lost.from).split('\n').length - 1;
	const section = (lines: [number, number]) => ({ sourcePath: 'note.md', docId: 'render-1',
		getSectionInfo: () => ({ text: '', lineStart: lines[0], lineEnd: lines[1] }), addChild: () => {} }) as unknown as MarkdownPostProcessorContext;
	const sections: [HTMLElement, [number, number]][] = [[first, [1, 1]], [twice, [3, 3]], [later, [5, 5]], [list, [7, 8]], [last, [lostLine, lostLine]]];
	for (const [node, lines] of sections) {
		await render(node, section(lines));
	}
	// 加粗的引文同时带评论和备注：包在加粗里面，两个图标排在加粗之后、评论在前，不落进链接或加粗。
	const marks = bold.querySelectorAll('.scribe-annotation');
	assert.equal(marks.length, 1);
	const mark = marks.item(0);
	assert(mark);
	assert(mark.classList.contains('scribe-annotation-comment'));
	assert(mark.classList.contains('scribe-annotation-remark'));
	assert.equal(mark.textContent, '加粗的引文');
	assert(bold.parentElement === first);
	const icons = Array.from(first.querySelectorAll<HTMLElement>('.scribe-annotation-icon'));
	const shared = service.recordsOf('note.md').filter(record => record.original === '加粗的引文').sort((a, b) => a.createdAt - b.createdAt);
	assert.deepEqual(icons.map(icon => icon.dataset.scribeAnnotation), shared.map(record => record.id));
	assert.equal(icons.length, 2);
	const [firstIcon, secondIcon] = icons;
	assert(firstIcon && secondIcon);
	// 第一个图标紧跟加粗，第二个排在第一个之后。
	assert(firstIcon.previousElementSibling === bold);
	assert(secondIcon.previousElementSibling === firstIcon);
	assert.equal(link.querySelector('.scribe-annotation, .scribe-annotation-icon'), null);
	assert.equal(link.nextElementSibling, null);
	assert.equal(firstIcon.getAttribute('type'), 'button');
	assert.match(firstIcon.getAttribute('aria-label') ?? '', /内容/u);
	// 重复的句子按后文落在第一处。
	assert.equal(twice.querySelector('.scribe-annotation-comment')?.textContent, '重复的句子。');
	assert.equal(twice.querySelectorAll('.scribe-annotation-icon').length, 1);
	assert.equal(later.querySelector('.scribe-annotation, .scribe-annotation-icon'), null);
	// 跨出段落的文字包不住：不画标记，也不留下半个。
	assert.equal(list.querySelector('.scribe-annotation, .scribe-annotation-icon'), null);
	assert.equal(list.querySelectorAll('li').length, 2);
	// 失联的批注：只剩带角标的图标，留在最后一次已知位置所在的段落开头。
	assert.equal(last.querySelector('.scribe-annotation'), null);
	const lostIcon = last.querySelector<HTMLElement>('.scribe-annotation-icon-lost');
	assert(lostIcon);
	assert.equal(lostIcon.dataset.scribeAnnotation, lost.id);
	assert(lostIcon.firstElementChild?.classList.contains('scribe-ui-icon'));
	assert(lostIcon.querySelector('.scribe-annotation-lost-badge') !== null);
	assert(last.firstElementChild === lostIcon);
	// 同一次渲染不重复处理。
	await render(first, section([1, 1]));
	assert.equal(first.querySelectorAll('.scribe-annotation-icon').length, 2);
	// 悬停预览、嵌入和导出 PDF 中不显示。
	const embed = root.createDiv({ cls: 'markdown-embed' });
	const embedded = embed.createEl('p', { text: '第一段里有加粗的引文。' });
	await render(embedded, section([1, 1]));
	assert.equal(embedded.querySelector('.scribe-annotation, .scribe-annotation-icon'), null);
	service.remove(shared[0]!);
	assert(firstIcon.parentElement === null && secondIcon.parentElement === first);
	assert(mark.classList.contains('scribe-annotation-remark') && !mark.classList.contains('scribe-annotation-comment'));
	assert.equal(service.removeNote(file.path, service.recordsOf(file.path)), true);
	assert.equal(root.querySelectorAll('.scribe-annotation, .scribe-annotation-icon').length, 0);
	assert.equal(bold.textContent, '加粗的引文');
	assert.equal(link.getAttribute('href'), 'https://example.com');
});

void test('找不到所属笔记的批注：按旧路径分组并带条数，指定笔记交给调用方，没有时显示空状态', async t => {
	mockModalHost(t);
	const { OrphanGroups } = await import('../annotations/orphans');
	const created = Date.UTC(2026, 10, 5, 13, 2, 10);
	const made = (id: string, kind: AnnotationKind, body: string) => record(id, kind, { path: '旧目录/方案.md', original: `原文${id}`, quote: `原文${id}`, body, createdAt: created });
	const assigned: string[] = [];
	const view = renderInDom(t, <OrphanGroups groups={new Map([['旧目录/方案.md', [made('1', 'comment', '论据不足'), made('2', 'remark', '口径待确认')]]])}
		onAssign={oldPath => assigned.push(oldPath)}/>);
	const assign = view.getByRole<HTMLButtonElement>('button', { name: 'Choose note…' });
	assert.equal(assign.disabled, false);
	assert.match(view.container.textContent, /2 annotations/u);
	assert.equal(view.container.querySelector('.scribe-annotation-orphan-path')!.textContent, '旧目录/方案.md');
	assert.deepEqual(Array.from(view.container.querySelectorAll('.scribe-annotation-orphan-item')).map(item => item.getAttribute('data-kind')), ['comment', 'remark']);
	assert.match(view.container.querySelector('.scribe-annotation-orphan-item')!.textContent, /论据不足Original原文1/su);
	assert.ok(view.container.textContent.includes(annotationTime(created)));
	dispatchInDom(() => fireEvent.click(assign));
	assert.deepEqual(assigned, ['旧目录/方案.md']);
	// 指定期间按钮不可重复点。
	const busy = renderInDom(t, <OrphanGroups groups={new Map([['x.md', [made('3', 'comment', '内容')]]])} busy onAssign={() => {}}/>);
	assert.equal(busy.getByRole<HTMLButtonElement>('button', { name: 'Choose note…' }).disabled, true);
	const empty = renderInDom(t, <OrphanGroups groups={new Map()} onAssign={() => {}}/>);
	assert.match(empty.container.textContent, /No annotation is missing its note\./u);
	assert.equal(empty.container.querySelector('button'), null);
});

void test('服务设置的评论与备注页：原生行依次是两种颜色、模型下拉和开关，顶部没有整段说明，两段说明是标题旁的帮助图标，保存经专用入口，不可用的已选模型保留并注明', async t => {
	mockModalHost(t);
	const { renderAnnotationSettings } = await import('../annotationSettingsUi');
	const { watchSettingDescriptions } = await import('../settingsHelp');
	const doc = testWindow.document as unknown as Document;
	// 和正式环境一样挂在设置页容器下：设置页统一把每行的说明改成标题旁的帮助图标。
	const container = doc.body.createDiv({ cls: 'scribe-settings-panel' });
	t.after(() => container.remove());
	const panel = container.createDiv();
	t.after(watchSettingDescriptions(container));
	const settings = normalizeSettings(null);
	settings.providerModels = { p: ['m1', 'pic'] };
	settings.providerId = 'p';
	settings.model = 'm1';
	settings.annotations = { commentColor: '#111111', remarkColor: '#222222', model: { providerId: 'p', model: 'gone' }, sendWithNotes: true };
	const models = { modelType: (_provider: string, model: string) => model === 'pic' ? 'image' : 'text', providers: () => [{ id: 'p', label: 'Provider P' }] } as unknown as ModelService;
	const writes: Array<AnnotationSettings | undefined> = [];
	const plugin = { services: { settings, communication: { models } }, saveAnnotationSettings: async (update: (value: AnnotationSettings) => AnnotationSettings) => {
		settings.annotations = normalizeAnnotationSettings(update(annotationSettings(settings)));
		writes.push({ ...settings.annotations });
	} } as unknown as Parameters<typeof renderAnnotationSettings>[1];
	t.after(renderAnnotationSettings(panel, plugin));
	const rows = Array.from(panel.querySelectorAll('.setting-item'));
	assert.deepEqual(rows.map(row => row.querySelector('.setting-item-name')!.textContent), ['Comment border color', 'Remark border color', 'AI model', 'Send annotations with referenced notes']);
	// 子标签页顶部没有整段说明；两段说明各在自己的设置行上，变成标题后面的帮助图标，移上去才显示。
	assert.doesNotMatch(container.textContent, /Select text in a note and choose Comment or Remark/u);
	assert.equal(container.querySelector('p.scribe-settings-description'), null);
	const icons = () => rows.map(row => row.querySelector<HTMLElement>('.setting-item-name > .scribe-setting-help'));
	await waitFor(() => assert.deepEqual(icons().map(help => Boolean(help)), [false, false, true, true]));
	const helps = icons();
	assert.match(helps[2]!.dataset.testTooltip ?? '', /Notes over 8 KB send only the section containing the selection\./u);
	assert.match(helps[3]!.dataset.testTooltip ?? '', /Annotations are never written into the note\./u);
	assert(rows[2]!.querySelector('.setting-item-name')!.lastElementChild === helps[2]);
	const colors = Array.from(panel.querySelectorAll<HTMLInputElement>('input[type="color"]'));
	assert.deepEqual(colors.map(input => input.value), ['#111111', '#222222']);
	// 模型下拉：首项跟随聊天模型，只列可用的文本模型，已选但不可用的保留并注明。
	const select = panel.querySelector<HTMLSelectElement>('select')!;
	const savedKey = chatModelKey('p', 'gone');
	assert.deepEqual(Array.from(select.options).map(option => [option.value, option.textContent]), [
		['', 'Follow chat model'], [chatModelKey('p', 'm1'), 'Provider P / m1'], [savedKey, 'Saved model unavailable'],
	]);
	assert.equal(select.value, savedKey);
	// 原生颜色选择器在选色过程中以 input 事件通知。
	colors[0]!.value = '#abcdef';
	dispatchInDom(() => fireEvent.input(colors[0]!));
	await waitFor(() => assert(writes.length === 1));
	assert.equal(writes[0]!.commentColor, '#abcdef');
	// 改回跟随聊天模型：清掉显式选择的模型，其余设置保留。
	assert.equal(select.disabled, false);
	dispatchInDom(() => fireEvent.change(select, { target: { value: '' } }));
	await waitFor(() => assert(writes.length === 2));
	assert.deepEqual(writes[1], { commentColor: '#abcdef', remarkColor: '#222222', sendWithNotes: true });
	const toggle = rows[3]!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
	assert.equal(toggle.checked, true);
	dispatchInDom(() => fireEvent.change(toggle, { target: { checked: false } }));
	await waitFor(() => assert(writes.length === 3));
	assert.equal(writes[2]!.sendWithNotes, false);
	// 保存失败时原因显示在状态行，控件回到已保存的值（前面已经把开关关掉，保存值此时是关）。
	const failing = { ...plugin, saveAnnotationSettings: async () => { throw new Error('disk full'); } } as unknown as Parameters<typeof renderAnnotationSettings>[1];
	const other = doc.body.createDiv();
	t.after(() => other.remove());
	t.after(renderAnnotationSettings(other, failing));
	const otherToggle = Array.from(other.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))[0]!;
	assert.equal(otherToggle.checked, false);
	dispatchInDom(() => fireEvent.change(otherToggle, { target: { checked: true } }));
	await waitFor(() => assert.match(other.querySelector('[role="status"]')!.textContent, /disk full/u));
	assert.equal(otherToggle.checked, false);
});
