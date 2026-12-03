import type { ModelUsageReceipt } from '../types';

export function modelUsageAttempts(record?: (receipt: ModelUsageReceipt) => Promise<void>) {
	const destinations = new Set<string>();
	let receipt: ModelUsageReceipt = {};
	let saved: Promise<void> | undefined;
	let lastSend: number | undefined;
	const save = () => saved ??= record?.(lastSend === undefined ? receipt : { ...receipt, send: lastSend }) ?? Promise.resolve();
	return {
		get receipt() { return lastSend === undefined ? receipt : { ...receipt, send: lastSend }; },
		get started() {
			return destinations.size > 0 || receipt.cost !== undefined || receipt.estimatedUsage !== undefined
				|| Object.keys(receipt.reportedUsage ?? {}).length > 0;
		},
		update(this: void, latest: ModelUsageReceipt) { receipt = latest; },
		async transmitted(address: string, signal?: AbortSignal, send?: number) {
			// 生产发送按传输序号归集。未提供序号的兼容入口继续按地址识别重试。
			if (send === undefined ? destinations.has(address) : lastSend !== undefined && send !== lastSend) {
				await save();
				if (send === undefined) signal?.throwIfAborted();
				destinations.clear();
				receipt = {};
				saved = undefined;
			}
			destinations.add(address);
			lastSend = send;
		},
		save,
	};
}

export function auditUsage(receipt: ModelUsageReceipt) {
	return { ...receipt,
		reportStatus: Object.keys(receipt.reportedUsage ?? {}).length ? 'reported' as const : 'not-reported' as const,
		usageStatus: receipt.usageStatus ?? 'provisional' as const,
	};
}
