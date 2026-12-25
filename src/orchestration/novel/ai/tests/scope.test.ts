import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScribeServices } from '../../../../types';
import { bookIndexScope } from '../search';
import { BookEdit } from '../../edit';
import { currentNote } from '../../model';
import { testBook } from '../../tests/memoryDrive';
import { fixture } from './modelFixture';

void test('新书目录即时显示全库索引范围，查看状态不授权、不调用任何模型', () => {
	const config = {enabled: false, exclude: ['小说/排除']};
	const target = {local: true, restricted: false};
	const index = {config, target, authorized: false};
	const services = {localSearch: index, app: {vault: {configDir: '.test-vault-config'}}} as unknown as ScribeServices;
	const check = (path = '小说/稿件') => bookIndexScope(path, services);
	assert.equal(check(), 'indexOff');
	config.enabled = true;
	assert.equal(check('小说/排除'), 'indexExcluded');
	assert.equal(check('小说/排除/新书'), 'indexExcluded');
	assert.equal(check('小说/排除前缀'), 'indexPaused');
	index.authorized = true;
	assert.equal(check(), 'indexLocal');
	target.local = false;
	assert.equal(check(), 'indexExternal');
	target.restricted = true;
	assert.equal(check(), 'indexPaused');
	assert.deepEqual(config.exclude, ['小说/排除']);
});

void test('选区讨论不扩大到长篇全文，前后文、类别和推断的视点与实际发送一致', async () => {
	const edit = new BookEdit(testBook());
	const chapter = currentNote(edit.book, 10)!;
	const body = '遥远开头。' + '甲'.repeat(1600) + '收到怀表' + '乙'.repeat(800) + '遥远结尾。';
	edit.field(chapter.id, 'body', body);
	const person = edit.add('person', {name: '林舟'});
	const scene = edit.add('scene', {name: '来信'});
	edit.link(scene.id, 'chapters', [chapter.id]);
	edit.link(scene.id, 'pov', [person.id]);
	const {final: {book}} = edit.plan('准备选区');
	const {preview, run, sent, state} = fixture();
	const from = body.indexOf('收到怀表');
	const plan = preview(book, {step: 10, mode: 'discuss', hint: '这段是否转折太快？', category: '转折',
		noteId: chapter.id, field: 'body', selection: {text: '收到怀表', from, to: from + 4}});
	assert.deepEqual(plan.viewpoints, ['林舟']);
	assert.equal(plan.sources.find(s => s.source === 'target')?.text, '收到怀表');
	assert.equal(plan.targets.length, 0);
	state.content = '建议保留停顿。';
	await run(plan);
	const content = JSON.parse(sent[0]!.messages[0]!.content) as Record<string, unknown>;
	assert.deepEqual(content.视点人物, plan.viewpoints);
	assert.equal(content.类别, plan.request.category);
	assert.doesNotMatch(JSON.stringify(content), /遥远开头|遥远结尾/u);
});
