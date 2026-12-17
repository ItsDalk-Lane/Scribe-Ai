import type { ModelUsageReceipt, UsageCheckpoint } from '../types';
import type { RequestCapture } from './diagnostics';

/** 一次模型请求只维护一条用量写入链。已开始写入的组不可再改动。 */
export function usageCheckpoints(capture: RequestCapture | undefined, controller: AbortController) {
	const audit = capture?.audit;
	let writes = Promise.resolve();
	let previous = '';
	let waiting: { entries: UsageCheckpoint[]; chars: number } | undefined;

	async function drain(entries: UsageCheckpoint[]) {
		for (let i = 0; i < entries.length; i++) {
			// 模型输出落盘前仍按原顺序逐条提交。完成时只合并尚未开始的部分。
			if (capture?.outputCommitted && capture.groups && i + 1 < entries.length) {
				return capture.groups.usage(i ? entries.slice(i) : entries);
			}
			await audit!(entries[i]!);
		}
	}

	return (receipt: ModelUsageReceipt) => {
		const send = capture?.lastDispatch?.send;
		if (!capture || !audit || send === undefined) return writes;
		const value = JSON.stringify([send, receipt]);
		if (value === previous) return writes;
		previous = value;
		const reportStatus = Object.keys(receipt.reportedUsage ?? {}).length ? 'reported' : 'not-reported';
		const entry: UsageCheckpoint = { kind: 'model-usage-checkpoint', at: Date.now(), requestId: capture.requestId,
			send, attempt: capture.attempt, receipt: { ...receipt, reportStatus } };
		if (capture.groups) {
			// UTF-16 每个码元最多占三个 UTF-8 字节，留出信封和序号的空间。
			const chars = value.length + capture.requestId.length;
			if (waiting && waiting.entries[0]!.send === send && waiting.entries.length < 32 && waiting.chars + chars <= 16_384) {
				waiting.entries.push(entry);
				waiting.chars += chars;
				return writes;
			}
			const group = { entries: [entry], chars };
			waiting = group;
			writes = writes.then(() => {
				if (waiting === group) waiting = undefined;
				return group.entries.length === 1 ? audit(entry) : drain(group.entries);
			});
		} else writes = writes.then(() => audit(entry));
		capture.pendingUsage = writes;
		void writes.catch((error: unknown) => controller.abort(error));
		return writes;
	};
}
