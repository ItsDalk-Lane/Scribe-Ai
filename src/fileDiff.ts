import { Buffer } from 'node:buffer';
import { diffArrays } from 'diff';
import { sensitiveFilePath as privateDiffPath } from './filePrivacy';
import type { FileChangeReceipt, Message } from './types';

export { privateDiffPath };

/** 每个片段只存起始行号和带标记的原文行。保留原来的换行符，末行没有换行也能区分。 */
export interface FileDiffHunk {
	oldStart: number;
	newStart: number;
	lines: string[];
}

export interface FileDiffRow {
	kind: 'context' | 'remove' | 'add';
	oldLine?: number;
	newLine?: number;
	text: string;
	ending?: 'CRLF' | 'CR' | 'none';
}

const contextLines = 2;
const maxRows = 2_000;
export const maxDiffBytes = 65_536;

/** 一轮被改写或拆分显示时，变更也跟着发起调用的消息走。旧记录只保存了调用编号。 */
export function changesForMessages(receipts: FileChangeReceipt[], messages: Message[]) {
	const ids = new Set(messages.map(message => message.id));
	const calls = new Set(messages.flatMap(message => message.toolCalls?.map(call => call.id) ?? []));
	return receipts.filter(({ messageId, callId }) => messageId ? ids.has(messageId)
		: callId && (calls.has(callId) || calls.has(callId.replace(/\/\d+$/u, ''))));
}

function lines(text: string): string[] {
	return text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
}

export function lineDiff(before: string, after: string, limit: number): FileDiffHunk[] | undefined {
	if (before === after) return [];
	const changes = diffArrays(lines(before), lines(after), { timeout: 60, maxEditLength: limit });
	if (!changes) return;

	const hunks: FileDiffHunk[] = [];
	let leading: string[] = [];
	let hunk: FileDiffHunk | undefined;
	let oldLine = 1;
	let newLine = 1;
	let visibleRows = 0;
	for (const [index, change] of changes.entries()) {
		const size = change.value.length;
		if (change.added || change.removed) {
			if (!hunk) {
				hunk = { oldStart: oldLine - leading.length, newStart: newLine - leading.length, lines: leading };
				hunks.push(hunk);
				visibleRows += leading.length;
			}
			visibleRows += size;
			if (visibleRows > limit) return;
			for (const line of change.value) hunk.lines.push((change.added ? '+' : '-') + line);
			if (change.added) newLine += size;
			else oldLine += size;
		} else {
			if (hunk) {
				const merge = size <= contextLines * 2 && index < changes.length - 1;
				const following = change.value.slice(0, merge ? size : contextLines);
				visibleRows += following.length;
				if (visibleRows > limit) return;
				for (const line of following) hunk.lines.push(' ' + line);
				if (!merge) hunk = undefined;
			}
			leading = change.value.slice(-contextLines).map(line => ' ' + line);
			oldLine += size;
			newLine += size;
		}
	}
	return hunks;
}

export function diffRows({ oldStart, newStart, lines }: FileDiffHunk): FileDiffRow[] {
	let oldLine = oldStart;
	let newLine = newStart;
	return lines.map(line => ({
		kind: line[0] === '+' ? 'add' : line[0] === '-' ? 'remove' : 'context',
		oldLine: line[0] === '+' ? undefined : oldLine++,
		newLine: line[0] === '-' ? undefined : newLine++,
		text: line.slice(1).replace(/(?:\r\n|\r|\n)$/u, ''),
		ending: line.endsWith('\r\n') ? 'CRLF' : line.endsWith('\r') ? 'CR' : line.endsWith('\n') ? undefined : 'none',
	}));
}

export function captureFileDiff(before: string | undefined, after: string): FileDiffHunk[] | undefined {
	if (before?.includes('\0') || after.includes('\0')) return;
	// 净增减字节数已经超限时，无需再把大段创建或删除的正文拆成行。
	if (Math.abs(Buffer.byteLength(before ?? '') - Buffer.byteLength(after)) > maxDiffBytes) return;
	const diff = lineDiff(before ?? '', after, maxRows);
	return diff && Buffer.byteLength(JSON.stringify(diff)) <= maxDiffBytes ? diff : undefined;
}

export function validFileDiff(value: unknown): value is FileDiffHunk[] {
	if (!Array.isArray(value) || value.length > maxRows) return false;
	let rows = 0;
	for (const hunk of value as FileDiffHunk[]) {
		if (!hunk || !Number.isSafeInteger(hunk.oldStart) || hunk.oldStart < 1
			|| !Number.isSafeInteger(hunk.newStart) || hunk.newStart < 1 || !Array.isArray(hunk.lines) || !hunk.lines.length) return false;
		rows += hunk.lines.length;
		if (rows > maxRows || !hunk.lines.every(line => typeof line === 'string' && /^[ +-][^\r\n\0]*(?:\r\n?|\n)?$/u.test(line))) return false;
	}
	return Buffer.byteLength(JSON.stringify(value)) <= maxDiffBytes;
}

// 笔记有前后快照时只复用现有记录。界面刷新和统计都不需要重复比较同一份正文。
const snapshots = new WeakMap<FileChangeReceipt, FileDiffHunk[] | undefined>();

export function receiptDiff(receipt: FileChangeReceipt): FileDiffHunk[] | undefined {
	if (privateDiffPath(receipt.path) || (receipt.absolutePath && privateDiffPath(receipt.absolutePath))) return;
	if (receipt.diff) return receipt.diff;
	const change = receipt.change;
	if (!change || 'omitted' in change) return;
	if (!snapshots.has(receipt)) snapshots.set(receipt, captureFileDiff(change.before, change.after));
	return snapshots.get(receipt);
}

export function diffCounts(diff: FileDiffHunk[]) {
	let added = 0;
	let removed = 0;
	for (const hunk of diff) for (const line of hunk.lines) {
		if (line[0] === '+') added++;
		else if (line[0] === '-') removed++;
	}
	return { added, removed };
}
