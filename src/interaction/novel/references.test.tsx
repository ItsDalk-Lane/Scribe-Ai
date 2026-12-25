import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { NovelRequest, NovelRef } from '../../orchestration/novel/ai/types';
import type { NovelBook } from '../../orchestration/novel/model';

const host = registerHooks({
	resolve: (id, context, next) => id === 'obsidian'
		? { url: 'test:novel-reference-picker', format: 'commonjs', shortCircuit: true } : next(id, context),
	load: (url, context, next) => url === 'test:novel-reference-picker'
		? { source: "exports.getLanguage=()=>'zh-CN'; exports.setIcon=exports.setTooltip=()=>{};",
			format: 'commonjs', shortCircuit: true } : next(url, context),
});
test.after(() => host.deregister());

const request: NovelRequest = {step: 10, mode: 'discuss', noteId: 'one', pov: 'lin'};
const profile = '左手有一道伤痕。\n多年后林舟才会看懂那行字。';
const book: NovelBook = {id: 'book', root: '小说', title: '逆时钟楼', status: {}, notes: [
	{kind: 'chapter', path: '小说/雨夜.md', id: 'one', fields: {name: '雨夜', body: '第一行\n第二行'}, version: 'v1', links: {}, order: 1},
	{kind: 'chapter', path: '小说/后来.md', id: 'two', fields: {name: '后来', body: '伏笔在末尾回收。'}, version: 'v1', links: {}, order: 2},
	{kind: 'person', path: '小说/林舟.md', id: 'lin', fields: {name: '林舟', profile}, version: 'v1', links: {}, order: 1},
	{kind: 'person', path: '小说/沈青.md', id: 'shen', fields: {name: '沈青', profile: '另一位角色的秘密。'}, version: 'v1', links: {}, order: 2},
]};

void test('引用清单遵守时间和视点，选区讨论仍使用发起它的章节', async () => {
	const {bookReferences, requestFor} = await import('./requests');
	const refs = bookReferences(book, '', request);
	assert.deepEqual(refs.map(item => [item.ref.noteId, item.partialOnly]), [['one', false], ['lin', true]]);
	const whole = bookReferences(book, '', {step: 10, mode: 'review', all: true});
	assert.ok(whole.some(item => item.ref.noteId === 'two'));
	const selection = {from: 4, to: 7, text: '第二行'};
	const local = requestFor(book, {step: 10, noteId: 'one', key: 'body', selection}, 'discuss');
	assert.equal(local.noteId, 'one');
	assert.equal(local.field, 'body');
	assert.deepEqual(local.selection, selection);
});

void test('限知视点只能将相关人物档案的作者选区附到请求', async t => {
	const {ReferencePicker} = await import('./ReferencePicker');
	const attached: NovelRef[] = [];
	const view = renderInDom(t, <ReferencePicker book={book} request={request} query="伤痕" onAdd={ref => attached.push(ref)}/>);
	dispatchInDom(() => fireEvent.click(view.getByRole('button', {name: /林舟.*选取片段/u})));
	assert.equal(attached.length, 0);
	const element = view.getByRole<HTMLTextAreaElement>('textbox', {name: '选取片段'});
	const add = view.getByRole<HTMLButtonElement>('button', {name: '引用所选片段'});
	const select = (to: number) => dispatchInDom(() => {
		element.focus();
		element.setSelectionRange(0, to);
		fireEvent.keyUp(element, {key: 'Shift'});
	});
	select(profile.length);
	assert.equal(add.disabled, true);
	select(profile.indexOf('\n'));
	assert.equal(add.disabled, false);
	dispatchInDom(() => fireEvent.click(add));
	assert.equal(attached[0]?.text, '左手有一道伤痕。');
	assert.equal(attached[0]?.noteId, 'lin');
	assert.equal(attached[0]?.version, 'v1');
});
