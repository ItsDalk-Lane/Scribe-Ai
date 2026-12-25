import { dispatchInDom, fireEvent, renderInDom } from '../../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { focusKey, stepFields, stepKind, type NovelBook, type NovelNote, type NovelStep } from '../../../orchestration/novel/model';
import { currentCursor, cursorTarget, readSelection, referenceNotes, splitPosition, toggleLink, type NovelEditorProps } from './state';

function note(id: string, kind: NovelNote['kind'], fields: NovelNote['fields'] = {}, links: NovelNote['links'] = {}): NovelNote {
	return { id, kind, fields, links, order: 0, path: id + '.md', version: id };
}

const a = note('a', 'chapter', { name: '第一章', body: '林舟回头，又回头。' });
const b = note('b', 'chapter', { name: '第二章', body: '推开了门。' });
const s = note('s', 'scene', { name: '雨夜' }, { chapters: ['a', 'b'] });
const p = note('p', 'person', { name: '林舟' });
const book: NovelBook = { id: 'book', root: 'book', title: '新书', status: {}, notes: [a, b, s, p,
	note('m', 'premise'), note('y', 'synopsis'), note('w', 'world'), note('t', 'plot'), note('l', 'long'),
	note('z', 'scene', { name: '无关联' }), note('another', 'person', { name: '林舟' })] };

function props(step: NovelStep): NovelEditorProps {
	return { book, step, onGo() {}, onEdit() {}, onCreate() {}, onMove() {}, onLink() {},
		onAI() {}, onQuote() {}, onSplit() {}, onMerge() {}, onStatus() {}, onOpen() {} };
}

const mock = registerHooks({
	resolve: (id, context, next) => id === 'obsidian'
		? { url: 'test:novel-editor', format: 'commonjs', shortCircuit: true } : next(id, context),
	load: (url, context, next) => url === 'test:novel-editor'
		? { source: `Object.assign(global,{ HTMLElement:window.HTMLElement,Element:window.Element,Node:window.Node,
			MutationObserver:window.MutationObserver,getComputedStyle:window.getComputedStyle.bind(window),
			requestAnimationFrame:window.requestAnimationFrame.bind(window),cancelAnimationFrame:window.cancelAnimationFrame.bind(window) });
			exports.getLanguage=()=>'zh-CN'; exports.setIcon=exports.setTooltip=()=>{}; exports.Scope=class {};`,
			format: 'commonjs', shortCircuit: true } : next(url, context),
});
test.after(() => mock.deregister());

void test('references follow stable IDs, including multi-chapter scenes and identically named characters', () => {
	assert.deepEqual(referenceNotes(book, a, 8), [s]);
	assert.deepEqual(referenceNotes(book, b, 9), [s]);
	assert.deepEqual(referenceNotes(book, p, 5), [p]);
	assert.deepEqual(toggleLink(['p'], 'another', true), ['p', 'another']);
	assert.deepEqual(toggleLink(['p'], 'another', false), ['another']);
	assert.deepEqual(toggleLink(s.links.chapters!, 'b', true), ['a']);
	assert.deepEqual(s.links.chapters, ['a', 'b']);
});

void test('editing ranges are bound to the same note and exact text, with native CRLF and UTF-16 offsets', () => {
	const text = '🌙\r\n回回';
	assert.deepEqual(readSelection(text, 4, 5), { from: 5, to: 6, text: '回' });
	const cursor = { text, key: 'body', noteId: 'a', selection: readSelection(text, 3, 3) };
	assert.equal(splitPosition(cursor), 4);
	assert.equal(splitPosition({ ...cursor, selection: readSelection(text, 1, 1) }), undefined);
	assert.equal(splitPosition({ ...cursor, selection: readSelection(text, 3, 4) }), undefined);
	assert.equal(currentCursor(note('a', 'chapter', { body: text }), cursor), cursor);
	assert.equal(currentCursor(a, cursor), undefined);
	assert.equal(currentCursor(note('b', 'chapter', { body: text }), cursor), undefined);
	assert.deepEqual(cursorTarget(10, cursor, 'continue').selection, cursor.selection);
	assert.equal(cursorTarget(10, cursor, 'rewrite').selection, cursor.selection);
	assert.equal(cursorTarget(10, cursor, 'assist').selection, undefined);
});

void test('all steps expose exactly their own fields and AI entry points without triggering a write', async t => {
	const { NovelEditor } = await import('./index');
	for (let i = 1; i <= 11; i++) {
		const step = i as NovelStep;
		const calls: unknown[] = [];
		const id = book.notes.find(item => item.kind === stepKind[step])!.id;
		const view = renderInDom(t, <NovelEditor {...props(step)} noteId={id} onAI={(target, tool) => calls.push({ target, tool })}
			onEdit={() => assert.fail('AI entry must not edit the manuscript')}/>);
		assert.deepEqual(Array.from(view.container.querySelectorAll('[data-field]'), item => item.getAttribute('data-field')), stepFields[step]);
		for (const label of ['AI 辅助', '整步生成']) dispatchInDom(() => fireEvent.click(view.getByText(label)));
		assert.deepEqual(calls, [
			{ target: { step, noteId: id, key: focusKey[step] }, tool: 'assist' },
			{ target: { step, noteId: id }, tool: 'generate' },
		]);
	}
});

void test('the selected occurrence, chapter rename confirmation, reverse links and stream edits address the correct note', async t => {
	const { NovelEditor } = await import('./index');
	const calls: unknown[] = [];
	const collect = (...args: unknown[]) => calls.push(args);
	const view = renderInDom(t, <NovelEditor {...props(10)} onEdit={collect} onLink={collect} onAI={collect} onSplit={collect}/>);
	const click = (text: string) => dispatchInDom(() => fireEvent.click(view.getByText(text)));
	const body = view.getByLabelText<HTMLTextAreaElement>('正文');
	body.setSelectionRange(6, 8);
	dispatchInDom(() => fireEvent.mouseUp(body));
	dispatchInDom(() => fireEvent.click(view.getByRole('toolbar').querySelectorAll('button')[1]!));
	assert.deepEqual(calls.pop(), [{ step: 10, noteId: 'a', key: 'body', selection: { from: 6, to: 8, text: '回头' } }, 'rewrite']);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', { name: '雨夜', pressed: true })));
	assert.deepEqual(calls.pop(), ['s', 'chapters', ['b']]);
	click('重命名');
	dispatchInDom(() => fireEvent.change(view.getByLabelText('章节标题'), { target: { value: '雨天' } }));
	assert.deepEqual(calls, []);
	click('确认改名');
	assert.deepEqual(calls.pop(), ['a', 'name', '雨天']);
	click('正文流');
	dispatchInDom(() => fireEvent.change(view.getAllByLabelText('正文')[1]!, { target: { value: '改第二章' } }));
	assert.deepEqual(calls.pop(), ['b', 'body', '改第二章', false]);
});

void test('an unmet prerequisite prevents completion while the optional step can be skipped explicitly', async t => {
	const { NovelEditor } = await import('./index');
	const calls: unknown[] = [];
	const view = renderInDom(t, <NovelEditor {...props(9)} onStatus={(...args) => calls.push(args)}/>);
	dispatchInDom(() => fireEvent.click(view.getByText('完成并继续')));
	assert.deepEqual(calls, []);
	assert.match(view.getByRole('alert').textContent ?? '', /场景列表/u);
	dispatchInDom(() => fireEvent.click(view.getByText('跳过')));
	assert.deepEqual(calls, [[9, 'skip', true]]);
});

void test('external changes revoke the split position, parent selection and open merge preview', async t => {
	const { NovelEditor } = await import('./index');
	let publish!: (next: NovelBook) => void;
	const calls: unknown[] = [];
	function Fixture() {
		const [live, setLive] = useState(book);
		publish = setLive;
		return <NovelEditor {...props(10)} book={live} onFocus={target => calls.push(target)}
			onSplit={() => assert.fail('stale split')} onMerge={() => assert.fail('stale merge')}/>;
	}
	const view = renderInDom(t, <Fixture/>);
	const button = (name: string) => view.getByRole<HTMLButtonElement>('button', { name });
	const click = (name: string) => dispatchInDom(() => fireEvent.click(button(name)));
	const replace = (note: NovelNote) => flushSync(() =>
		publish({ ...book, notes: book.notes.map(item => item.id === note.id ? note : item) }));
	const body = view.getByLabelText<HTMLTextAreaElement>('正文');
	body.setSelectionRange(4, 4);
	dispatchInDom(() => fireEvent.mouseUp(body));
	click('章节操作');
	click('从光标处拆分');
	dispatchInDom(() => fireEvent.change(view.getByLabelText('新建章节'), { target: { value: '窗外' } }));
	assert.equal(button('从光标处拆分').disabled, false);
	replace({ ...a, fields: { ...a.fields, body: '其他窗口改过原文' }, version: 'external' });
	assert.deepEqual(calls.at(-1), { step: 10, noteId: a.id });
	assert.match(view.getByRole('alert').textContent ?? '', /原文已变动/u);
	assert.equal(button('从光标处拆分').disabled, true);
	replace(a);
	click('取消');
	assert.equal(button('从光标处拆分').disabled, true);
	click('合并下一章');
	replace({ ...b, path: '卷二/b.md' });
	assert.equal(button('确认合并').disabled, true);
	replace(b);
	assert.equal(button('确认合并').disabled, true);
	click('取消');
	click('合并下一章');
	replace({ ...s, links: { chapters: ['a'] } });
	assert.equal(button('确认合并').disabled, true);
});
