import { diffArrays } from 'diff';
import type { FileChangeReceipt } from '../../types';

export interface FileTurnSummary {
	files: number;
	addedLines: number;
	removedLines: number;
	tools: string[];
	/** 没有前后全文、因此无法计入增删行数的变更数。 */
	uncounted: number;
	/** 本轮成功回退的文件数。 */
	restoredFiles: number;
}

// 新建与删除时一侧没有内容，按零行算，不能凭空多出一行空串。
const lines = (text: string | undefined) => text === undefined || text === '' ? [] : text.split('\n');

/** 按任务累计本轮的文件变更；只统计拿得到前后全文的部分，其余显式记为未计入。 */
export function createFileTally() {
	const files = new Set<string>();
	const tools = new Set<string>();
	let addedLines = 0;
	let removedLines = 0;
	let uncounted = 0;
	let restoredFiles = 0;
	return {
		restored() { restoredFiles++; },
		get size() { return files.size; },
		add(receipt: FileChangeReceipt) {
			files.add(receipt.path);
			if (receipt.tool) tools.add(receipt.tool);
			const change = receipt.change;
			if (!change || 'omitted' in change) { uncounted++; return; }
			const before = 'before' in change ? change.before : undefined;
			const after = 'after' in change ? change.after : undefined;
			// 带超时的比对可能放弃，放弃时这部分记为未计入，不假装算过。
			const parts = diffArrays(lines(before), lines(after), { timeout: 60 });
			if (!parts) { uncounted++; return; }
			for (const part of parts) {
				if (part.added) addedLines += part.count ?? part.value?.length ?? 0;
				else if (part.removed) removedLines += part.count ?? part.value?.length ?? 0;
			}
		},
		summary(): FileTurnSummary {
			return { files: files.size, addedLines, removedLines, tools: [...tools], uncounted, restoredFiles };
		},
	};
}