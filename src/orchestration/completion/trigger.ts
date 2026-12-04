const MODIFIERS = ['Control', 'Alt', 'Shift', 'Meta'];

/** 把按键事件写成与设置里一致的固定顺序组合键名；只按修饰键时返回空串。 */
export function keyBinding(event: KeyboardEvent): string {
	if (MODIFIERS.includes(event.key)) return '';
	const name = event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key;
	return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta', name]
		.filter(Boolean).join('-');
}

export type TriggerAction = 'accept' | 'wait' | 'request' | 'dismiss' | 'pass';

export interface TriggerState {
	/** 本次按键的组合键名。 */
	key: string;
	triggerKey: string;
	escape: boolean;
	repeating: boolean;
	ghost: 'none' | 'loading' | 'ready';
	pending: boolean;
	available: boolean;
	editable: boolean;
	/** 光标处没有选区。 */
	collapsed: boolean;
	composing: boolean;
}

/** 同一个键在没有建议时请求、有建议时接受；其余情况一律交回宿主。 */
export function triggerAction(state: TriggerState): TriggerAction {
	if (state.composing) return 'pass';
	if (state.escape) return state.ghost !== 'none' || state.pending ? 'dismiss' : 'pass';
	if (state.key !== state.triggerKey) return 'pass';
	if (state.ghost === 'ready') return state.repeating ? 'wait' : 'accept';
	// 请求还在路上时吞掉这次按键，避免它落回宿主的缩进或跳格。
	if (state.pending || state.ghost === 'loading') return 'wait';
	if (!state.available || !state.editable || !state.collapsed) return 'pass';
	return state.repeating ? 'wait' : 'request';
}
