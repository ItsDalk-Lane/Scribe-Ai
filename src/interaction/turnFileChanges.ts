import nativePath, { win32 } from 'node:path';
import { diffCounts, receiptDiff, type FileDiffHunk } from '../fileDiff';
import type { FileChangeReceipt, ToolCall } from '../types';
import { toolRowId, type TimelineItem, type ToolRow } from './chatTimeline';
import { displayToolCall, toolPresentation } from './toolPresentation';
import { actionTarget, fileMutation } from './toolCardDetails';

export function fileLocation(root: string, path: string) {
	const windows = /^(?:[a-z]:[\\/]|\\\\)/iu;
	const paths = windows.test(path) || windows.test(root) ? win32 : nativePath;
	const full = paths.resolve(root, path);
	const name = paths.basename(full);
	const folder = paths.dirname(full);
	const dir = paths.relative(root, folder);
	const outside = paths.isAbsolute(dir) || dir === '..' || dir.startsWith('..' + paths.sep);
	const directory = (outside ? folder : dir).split(paths.sep).join('/');
	return { full, name, directory: directory && !directory.endsWith('/') ? directory + '/' : directory };
}

export type FileLocation = ReturnType<typeof fileLocation>;
export type ChangeTotals = { added: number; removed: number; unknown: number };
export interface FileOperation {
	location: FileLocation;
	toolLabel?: string;
	icon: string;
	action: FileChangeReceipt['operation'] | 'restored' | 'changed';
	diff?: FileDiffHunk[];
	counts: ChangeTotals;
}
export type ChangedFile = { location: FileLocation; operations: FileOperation[]; counts: ChangeTotals };

function emptyTotals(): ChangeTotals {
	return { added: 0, removed: 0, unknown: 0 };
}

function accumulate(total: ChangeTotals, counts: ChangeTotals) {
	total.added += counts.added;
	total.removed += counts.removed;
	total.unknown += counts.unknown;
}

// 兼容只有工具回执的历史对话。不能从拟稿、磁盘现状或没有执行的调用推算差异。
function previousChange(call: ToolCall, row: ToolRow): FileChangeReceipt | undefined {
	const { result } = row;
	if (!result || !fileMutation(call.name) || (result.isError && !result.execution?.fileCommitted)) return;
	const path = result.noteChange?.path ?? actionTarget(call);
	if (!path || /^(?:The user kept the original text of |用户保留了|使用者保留了)/u.test(result.content)) return;
	if (call.name === 'RestoreFile' && result.content.endsWith(' matches this backup. File unchanged.')) return;
	const change = result.noteChange;
	const created = change && !('omitted' in change) ? change.before === undefined : /^(?:Created |已创建|已建立)/u.test(result.content);
	return { path, change, tool: call.name, operation: call.name === 'DeleteFile' ? 'deleted' : created ? 'created' : 'modified' };
}

/** 以写入后的记录为准。一条命令可以改多个文件，同一文件的多次操作也不能相互覆盖。 */
export function turnFileChanges(items: readonly TimelineItem[], root: string, receipts: readonly FileChangeReceipt[] = []) {
	const groups = new Map<string, ChangedFile>();
	const byRow = new Map<string, FileOperation[]>();
	const totals = emptyTotals();
	const tools = new Map<string, ToolRow>();
	const calls = new Map<string, ToolRow>();
	const unpairedPaths = new Set<string>();
	for (const item of items) if (item.kind === 'tool' && !item.skipped) {
		tools.set(item.id, item);
		calls.set(item.call.id, item);
	}

	function add(location: FileLocation, receipt?: FileChangeReceipt, row?: ToolRow) {
		const diff = receipt && receiptDiff(receipt);
		const counts = diff ? { ...diffCounts(diff), unknown: 0 } : { ...emptyTotals(), unknown: 1 };
		// 即使写入覆盖了现有文件，标题也沿用发起这次操作的工具名称。
		const call = row && displayToolCall(row.call);
		const tool = call?.name ?? receipt?.tool;
		const operation: FileOperation = { location, diff, counts,
			toolLabel: call?.label ?? tool, icon: tool ? toolPresentation(tool)[0] : 'file',
			action: receipt?.tool === 'RestoreFile' ? 'restored' : receipt?.operation ?? 'changed' };
		let group = groups.get(location.full);
		if (!group) {
			group = { location, operations: [], counts: emptyTotals() };
			groups.set(location.full, group);
		}
		group.operations.push(operation);
		accumulate(group.counts, counts);
		accumulate(totals, counts);
		if (row) {
			const rows = byRow.get(row.id) ?? [];
			rows.push(operation);
			byRow.set(row.id, rows);
		}
	}

	for (const receipt of receipts) {
		const { callId, messageId } = receipt;
		const location = fileLocation(root, receipt.absolutePath ?? receipt.path);
		const find = (id: string) => messageId ? tools.get(toolRowId(messageId, id)) : calls.get(id);
		let row = callId ? find(callId) : undefined;
		if (!row && callId) {
			const parent = find(callId.replace(/\/\d+$/u, ''));
			if (parent && displayToolCall(parent.call).name === 'BatchFiles') row = parent;
		}
		if (!row) unpairedPaths.add(location.full);
		add(location, receipt, row);
	}

	for (const item of items) {
		if (item.kind !== 'tool' || item.skipped || !item.result) continue;
		const call = displayToolCall(item.call);
		const recorded = byRow.get(item.id);
		if (!recorded) {
			const fallback = previousChange(call, item);
			if (fallback) {
				const location = fileLocation(root, fallback.path);
				if (!unpairedPaths.has(location.full)) add(location, fallback, item);
			}
		}
		if (item.result.changedPaths?.length) {
			const known = new Set(recorded?.map(op => op.location.full));
			for (const path of item.result.changedPaths) {
				const location = fileLocation(root, path);
				if (known.has(location.full) || unpairedPaths.has(location.full)) continue;
				known.add(location.full);
				add(location, undefined, item);
			}
		}
	}
	return { files: [...groups.values()], totals, byRow };
}
