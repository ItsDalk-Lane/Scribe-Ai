import { diffRows, lineDiff, type FileDiffRow } from '../fileDiff';

export type ApprovalDiffRow = FileDiffRow;
const maxPreviewRows = 400;
const maxComparisonChars = 1_000_000;

/** A textarea exposes LF only. Keep the original separators on either side of the user's edit. */
export function applyDraftInput(previous: string, input: string): string {
	if (!previous.includes('\r')) return input;
	const normalized = previous.replace(/\r\n?/gu, '\n');
	if (normalized === input) return previous;
	let start = 0;
	while (start < normalized.length && normalized[start] === input[start]) start++;
	let end = normalized.length, inputEnd = input.length;
	while (end > start && inputEnd > start && normalized[end - 1] === input[inputEnd - 1]) {
		end--;
		inputEnd--;
	}
	// Each CRLF before a boundary adds one extra code unit in the source.
	let rawStart = start, rawEnd = end;
	for (const match of previous.matchAll(/\r\n/gu)) {
		if (match.index < rawStart) rawStart++;
		if (match.index < rawEnd) rawEnd++;
		else break;
	}
	const ending = previous.match(/\r\n|[\r\n]/u)![0];
	return previous.slice(0, rawStart) + input.slice(start, inputEnd).replaceAll('\n', ending) + previous.slice(rawEnd);
}

export function approvalDiff(before: string, after: string): ApprovalDiffRow[][] | null {
	if (before === after) return [];
	if (before.length + after.length > maxComparisonChars) return null;
	return lineDiff(before, after, maxPreviewRows)?.map(diffRows) ?? null;
}
