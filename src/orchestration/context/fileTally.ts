import { diffCounts, receiptDiff } from '../../fileDiff';
import type { FileChangeReceipt } from '../../types';

export interface FileTurnSummary {
	files: number;
	addedLines: number;
	removedLines: number;
	tools: string[];
	/** 没有可用差异、无法计入增删行数的变更数。 */
	uncounted: number;
	/** 本轮成功回退的文件数。 */
	restoredFiles: number;
}

/** 按任务累计本轮的文件变更；只统计能核实差异的部分，其余显式记为未计入。 */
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
			const diff = receiptDiff(receipt);
			if (!diff) { uncounted++; return; }
			const counts = diffCounts(diff);
			addedLines += counts.added;
			removedLines += counts.removed;
		},
		summary(): FileTurnSummary {
			return { files: files.size, addedLines, removedLines, tools: [...tools], uncounted, restoredFiles };
		},
	};
}