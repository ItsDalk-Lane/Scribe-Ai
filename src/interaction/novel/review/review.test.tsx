import { dispatchInDom, fireEvent, renderInDom } from '../../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import type { NovelCard, Receipt } from '../../../orchestration/novel/cards';
import { novelFingerprint } from '../../../orchestration/novel/format/schema';
import { canAccept, lockedBranch, receiptState, selectionText, visibleCards, type ActiveReview } from './state';

const host = registerHooks({
	resolve: (id, context, next) => id === 'obsidian'
		? { url: 'test:novel-review', format: 'commonjs', shortCircuit: true } : next(id, context),
	load: (url, context, next) => url === 'test:novel-review'
		? { source: "exports.getLanguage=()=>'zh-CN'; exports.setIcon=exports.setTooltip=()=>{};",
			format: 'commonjs', shortCircuit: true } : next(url, context),
});
test.after(() => host.deregister());

const card: NovelCard = {
	id: 'card', bookId: 'clock', session: 'session', started: 100, status: 'complete',
	model: 'model', receiver: 'https://example.invalid', inputTokens: 200, sources: [], omitted: [],
	request: { mode: 'full', step: 1, noteId: 'm' }, branch: 0, text: '',
	alts: ['一', '二'].map(label => ({ label, rows: ['genre', 'pitch'].map(field => ({
		bookId: 'clock', noteId: 'm', kind: 'premise', field, label: field,
		before: '', value: field + label, version: 'before', create: false, op: 'set',
	})) })),
};
const receipt: Receipt = {
	card: card.id, branch: 0, commit: 'commit', at: 200,
	rows: [{ index: 0, id: 'm', field: 'genre', path: 'm.md', hash: novelFingerprint('genre一') }],
};
const props: ActiveReview = {
	book: { id: 'clock', root: 'clock', title: 'book', status: {}, notes: [
		{ id: 'm', kind: 'premise', path: 'm.md', fields: { genre: 'genre一' }, version: 'after', order: 0, links: {} },
	] },
	step: 1, cards: [card], card, receipts: [receipt], filter: {},
	preview: { files: [{ path: 'm.md', create: false }], changed: [], digest: 'one' },
	onFilter() {}, onSelect() {}, onUpdate() {}, onAccept() {}, onRetry() {}, onDiscuss() {}, onRevise() {},
	onDelete() {}, onStop() {}, onOpen() {}, onUndo() {},
};

void test('partial adoption locks other branches and never rechecks an accepted field', () => {
	assert.equal(lockedBranch(card, [receipt]), false);
	assert.equal(canAccept(props), true);
	assert.equal(selectionText(card, [receipt]), 'pitch\npitch一');
	assert.equal(canAccept({ ...props, card: { ...card, branch: 1 } }), false);
	assert.equal(canAccept({ ...props, card: { ...card, selected: { 0: [0] } } }), false);
	assert.equal(canAccept({ ...props, card: { ...card, rejected: true } }), false);
	assert.equal(canAccept({ ...props, card: { ...card, status: 'interrupted' } }), false);
	assert.equal(canAccept({ ...props, preview: { ...props.preview!, error: 'conflict' } }), false);
	assert.equal(canAccept({ ...props, book: { ...props.book, id: 'other' } }), false);
	assert.equal(receiptState(props.book, receipt.rows[0]!), 'adopted');
	assert.equal(receiptState(props.book, { ...receipt.rows[0]!, hash: 'obsolete' }), 'modified');
	assert.equal(receiptState(props.book, { ...receipt.rows[0]!, id: 'missing' }), 'missing');
});

void test('场景候选依赖作者点选同名人物的路径，预览并复核最终名称，取消字段同步清除映射', async t => {
	const { NovelReview } = await import('./index');
	const { testWindow } = await import('../../../ui/tests/domWindow');
	const { testBook } = await import('../../../orchestration/novel/tests/memoryDrive');
	const { BookEdit } = await import('../../../orchestration/novel/edit');
	const { previewAdoption } = await import('../../../orchestration/novel/adopt');
	const edit = new BookEdit(testBook());
	const first = edit.add('person', { name: '林舟' });
	const second = edit.add('person', { name: '林舟' });
	const { final: base } = edit.plan('两名同名人物');
	const proposal: NovelCard = {
		...card, bookId: base.book.id, request: { step: 8, mode: 'full', newCount: 1 },
		alts: [{ label: '一', rows: ['name', 'pov'].map(field => ({
			bookId: base.book.id, kind: 'scene', noteId: 'scene', label: field, field, create: true, op: 'set',
			value: field === 'name' ? '来信' : '修钟匠', version: '', before: '',
		})) }],
	};
	const accepted: NovelCard[] = [];
	function Fixture() {
		const [current, setCard] = useState(proposal);
		return <NovelReview {...props} book={base.book} step={8} card={current} receipts={[]}
			preview={previewAdoption(base, current, [])} onAccept={item => accepted.push(item)}
			onUpdate={(_, patch) => setCard(item => ({ ...item, ...patch }))}/>;
	}
	const view = renderInDom(t, <Fixture/>);
	const button = (name: string) => view.getByRole<HTMLButtonElement>('button', { name });
	const click = (item: HTMLElement) => dispatchInDom(() => fireEvent.click(item));
	const panel = view.getByText(/选择场景关联/u).closest('details')!;
	panel.open = true;
	dispatchInDom(() => fireEvent(panel, new testWindow.Event('toggle', { bubbles: true }) as unknown as Event));
	assert.equal(button(first.path).getAttribute('aria-pressed'), 'false');
	click(button(second.path));
	click(button('初稿'));
	assert.ok(view.getByText('采纳后 · 视点人物'));
	assert.ok(view.getByText('采纳后 · 关联章节'));
	assert.equal(button('采纳已选 2 项').disabled, true);
	click(view.getByLabelText('我已对照变化后的资料复核本稿'));
	assert.equal(button('采纳已选 2 项').disabled, false);
	click(view.getByLabelText('视点人物'));
	assert.equal(view.queryByText('采纳后 · 视点人物'), null);
	click(button('采纳已选 1 项'));
	assert.deepEqual(accepted[0]?.sceneLinks?.[0]?.map(item => item.key), ['chapters']);
});

void test('history filters by book and exact target even when a full step has no request.field', () => {
	const pinned = { ...card, id: 'pin', pinned: true, started: 50 };
	const cards = [card, { ...card, bookId: 'other' }, pinned];
	assert.deepEqual(visibleCards({ ...props, cards, filter: { noteId: 'm', field: 'pitch' } }, false), [pinned, card]);
	assert.deepEqual(visibleCards({ ...props, cards, filter: { noteId: 'missing', field: 'pitch' } }, false), []);
	assert.deepEqual(visibleCards({ ...props, cards }, true), [pinned]);
	assert.equal(cards[0]?.id, 'card');
});

void test('a changed source needs a fresh confirmation after editing the draft and only the current plan is accepted', async t => {
	const { NovelReview } = await import('./index');
	const accepted: unknown[] = [];
	function Fixture() {
		const [current, setCard] = useState(card);
		return <NovelReview {...props} card={current} preview={{ ...props.preview!, changed: ['人物'], digest: current.edits ? 'new' : 'old' }}
			onUpdate={(_, edits) => setCard(value => ({ ...value, ...edits }))}
			onAccept={(item, digest) => accepted.push([item.edits, digest])}/>;
	}
	const view = renderInDom(t, <Fixture/>);
	const approve = () => view.getByRole<HTMLButtonElement>('button', { name: '采纳已选 1 项' });
	const confirm = () => dispatchInDom(() => fireEvent.click(view.getByLabelText('我已对照变化后的资料复核本稿')));
	assert.equal(view.getByLabelText<HTMLInputElement>('小说类型').disabled, true);
	assert.equal(view.getByLabelText<HTMLInputElement>('小说类型').checked, false);
	assert.equal(approve().disabled, true);
	confirm();
	assert.equal(approve().disabled, false);
	dispatchInDom(() => fireEvent.change(view.getByLabelText('候选 · 一句话概述'), { target: { value: '新的提案' } }));
	assert.equal(approve().disabled, true);
	confirm();
	dispatchInDom(() => fireEvent.click(approve()));
	assert.deepEqual(accepted, [[{ 0: { 1: '新的提案' } }, 'new']]);
});

void test('feedback can become a revision request but cannot directly edit the manuscript', async t => {
	const { NovelReview } = await import('./index');
	const actions: string[] = [];
	const review: NovelCard = { ...card, request: { step: 10, mode: 'review' }, text: '前后时间矛盾', alts: [] };
	const view = renderInDom(t, <NovelReview {...props} card={review} receipts={[]} onRevise={(_, body) => actions.push(body)}/>);
	assert.equal(view.queryByRole('textbox'), null);
	assert.equal(view.queryByText(/采纳已选/u), null);
	dispatchInDom(() => fireEvent.click(view.getByText('生成修订稿')));
	assert.deepEqual(actions, ['前后时间矛盾']);
});

void test('whole-book review cannot forward spoilers into a chapter discussion or revision', async t => {
	const { NovelReview } = await import('./index');
	const review: NovelCard = { ...card, request: { step: 10, mode: 'review', all: true }, text: '第八章揭晓来信人', alts: [] };
	const view = renderInDom(t, <NovelReview {...props} card={review} receipts={[]}/>);
	assert.ok(view.getByText(/全书审读可能包含后文情节/u));
	assert.equal(view.queryByText('生成修订稿'), null);
	assert.equal(view.queryByText(/发给助手/u), null);
	assert.equal(view.queryByText(/采纳已选/u), null);
});

void test('running cards can stop, Esc only dismisses the review, and foreign cards never mount', async t => {
	const { NovelReview } = await import('./index');
	const calls: unknown[] = [];
	const view = renderInDom(t, <NovelReview {...props} card={{ ...card, status: 'running' }}
		onStop={() => calls.push('stop')} onSelect={id => calls.push(id)}/>);
	dispatchInDom(() => fireEvent.click(view.getByText('停止生成')));
	dispatchInDom(() => fireEvent.keyDown(view.getByRole('dialog'), { key: 'Escape' }));
	assert.deepEqual(calls, ['stop', undefined]);
	assert.equal(renderInDom(t, <NovelReview {...props} card={{ ...card, bookId: 'elsewhere' }}/>).container.textContent, '');
});

void test('trace shows only the sent conversation turns and quoted source, with the current note accessible', async t => {
	const { NovelReview } = await import('./index');
	const result: NovelCard = {
		...card,
		request: { ...card.request, history: [{ role: 'user', text: '未发出的旧消息' }] },
		history: [{ role: 'user', text: '怀表属于谁？' }, { role: 'assistant', text: '它属于林舟。' }],
		sources: [{ id: 's', noteId: 'm', field: 'genre', text: '历史题材', label: '小说类型', source: 'manual', version: 'before' }],
	};
	const opened: string[] = [];
	const view = renderInDom(t, <NovelReview {...props} card={result} onOpen={id => opened.push(id)}/>);
	const trace = view.container.querySelector('.scribe-novel-trace')!;
	assert.doesNotMatch(trace.textContent ?? '', /未发出的旧消息/u);
	assert.match(trace.textContent ?? '', /已发送的对话片段 · 2.*怀表属于谁？.*它属于林舟。.*历史题材/u);
	dispatchInDom(() => fireEvent.click(trace.querySelector('button')!));
	assert.deepEqual(opened, ['m']);
	const cancelled = renderInDom(t, <NovelReview {...props} card={{ ...result, status: 'cancelled' }}/>);
	assert.match(cancelled.container.textContent ?? '', /本次请求的对话片段 · 2/u);
	assert.doesNotMatch(cancelled.container.textContent ?? '', /已发送的对话片段/u);
});
