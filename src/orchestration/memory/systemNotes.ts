/** 记忆备注里的系统待确认说明标记；只识别带标记或旧版固定系统文案，不能吞用户以“待确认：”开头的任意备注。 */
export const SYSTEM_NOTE_MARKER = '<!-- scribe-memory-system-note -->';

const LEGACY_SYSTEM_NOTES = new Set([
	'待确认：与现有有效记忆存在冲突。',
	'待确认：已有相同内容的待确认候选。',
	'待确认：临时或尚不确定的要求不会直接生效。',
	'待确认：用户表达了临时要求。',
	'待确认：需要用户确认这是持久要求。',
	'待确认：内容与用户原话不完全一致。',
	'待验证：验证事实与结论关联不足或仅为通用确认。',
]);

export function formatSystemNote(text: string): string {
	return `${SYSTEM_NOTE_MARKER}\n${text.trim()}`;
}

export function stripSystemNotes(notes: string): string {
	return notes.split(/\n{2,}/u).filter(block => {
		const trimmed = block.trim();
		if (!trimmed) return false;
		if (trimmed.startsWith(SYSTEM_NOTE_MARKER)) return false;
		if (LEGACY_SYSTEM_NOTES.has(trimmed)) return false;
		return true;
	}).join('\n\n').trim();
}

export function comparableNotes(notes: string): string {
	return stripSystemNotes(notes);
}