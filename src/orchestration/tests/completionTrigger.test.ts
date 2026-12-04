import assert from 'node:assert/strict';
import test from 'node:test';
import { completionTriggerKey, normalizeCompletionSettings } from '../completion/settings';
import { keyBinding, triggerAction, type TriggerState } from '../completion/trigger';

/** 只读按键事件的几个字段，不需要真实 DOM。 */
const event = (key: string, modifiers: Partial<KeyboardEvent> = {}) =>
	({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...modifiers }) as KeyboardEvent;

const state = (overrides: Partial<TriggerState> = {}): TriggerState => ({
	key: 'Tab', triggerKey: 'Tab', escape: false, repeating: false, ghost: 'none', pending: false,
	available: true, editable: true, collapsed: true, composing: false, ...overrides,
});

void test('组合键名按固定顺序生成，单按修饰键返回空串', () => {
	assert.equal(keyBinding(event('Tab')), 'Tab');
	assert.equal(keyBinding(event(' ', { ctrlKey: true })), 'Ctrl-Space');
	assert.equal(keyBinding(event('Tab', { shiftKey: true })), 'Shift-Tab');
	assert.equal(keyBinding(event('c', { ctrlKey: true, altKey: true, shiftKey: true })), 'Ctrl-Alt-Shift-C');
	assert.equal(keyBinding(event('ArrowLeft', { metaKey: true })), 'Meta-ArrowLeft');
	assert.equal(keyBinding(event('Control', { ctrlKey: true })), '');
	assert.equal(keyBinding(event('Shift', { shiftKey: true })), '');
});

void test('触发键校验只放行修饰键加一个实际按键', () => {
	assert.equal(completionTriggerKey('Tab'), 'Tab');
	assert.equal(completionTriggerKey('Ctrl-Space'), 'Ctrl-Space');
	assert.equal(completionTriggerKey('Shift-Tab'), 'Shift-Tab');
	assert.equal(completionTriggerKey('Ctrl'), 'Tab');
	assert.equal(completionTriggerKey(''), 'Tab');
	assert.equal(completionTriggerKey('Tab '), 'Tab');
	assert.equal(completionTriggerKey(undefined), 'Tab');
	assert.equal(normalizeCompletionSettings({ triggerKey: 'Alt-Enter' }).triggerKey, 'Alt-Enter');
	assert.equal(normalizeCompletionSettings().triggerKey, 'Tab');
});

void test('没有建议时按触发键请求，有建议时按同一个键接受', () => {
	assert.equal(triggerAction(state()), 'request');
	assert.equal(triggerAction(state({ ghost: 'ready' })), 'accept');
	assert.equal(triggerAction(state({ ghost: 'ready', available: false })), 'accept', '已取得的建议不受开关影响');
});

void test('请求在途时吞掉按键，不重复发送', () => {
	assert.equal(triggerAction(state({ pending: true })), 'wait');
	assert.equal(triggerAction(state({ ghost: 'loading' })), 'wait');
	assert.equal(triggerAction(state({ pending: true, ghost: 'loading' })), 'wait');
});

void test('长按触发键只处理初次按下，系统重复事件不请求或接受补全', () => {
	assert.equal(triggerAction(state({ repeating: true, ghost: 'ready' })), 'wait');
	assert.equal(triggerAction(state({ repeating: true })), 'wait');
	assert.equal(triggerAction(state({ repeating: true, available: false })), 'pass');
});

void test('Esc 只在有建议或在途时接管', () => {
	assert.equal(triggerAction(state({ escape: true, key: '' })), 'pass');
	assert.equal(triggerAction(state({ escape: true, key: '', ghost: 'ready' })), 'dismiss');
	assert.equal(triggerAction(state({ escape: true, key: '', pending: true })), 'dismiss');
});

void test('开关关闭、只读、有选区、组字中或换了键都交回宿主', () => {
	assert.equal(triggerAction(state({ available: false })), 'pass');
	assert.equal(triggerAction(state({ editable: false })), 'pass');
	assert.equal(triggerAction(state({ collapsed: false })), 'pass');
	assert.equal(triggerAction(state({ composing: true })), 'pass');
	assert.equal(triggerAction(state({ composing: true, ghost: 'ready' })), 'pass');
	assert.equal(triggerAction(state({ key: 'Ctrl-Space' })), 'pass');
	assert.equal(triggerAction(state({ key: 'Ctrl-Space', triggerKey: 'Ctrl-Space' })), 'request');
	assert.equal(triggerAction(state({ key: '' })), 'pass');
});
