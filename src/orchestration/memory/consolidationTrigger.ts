import type { MemoryConsolidationService } from './consolidation';

export interface MemoryConsolidationTriggerOptions {
	service: Pick<MemoryConsolidationService, 'run'> & Partial<Pick<MemoryConsolidationService, 'cleanup' | 'reconcile'>>;
	/** 独立整理开关或总开关；关闭时不排队也不扫描。 */
	enabled?: () => boolean;
	/** 异步调度器，默认在微任务里执行，避免阻塞主任务。 */
	schedule?: (task: () => void) => void;
}

export interface MemoryConsolidationTrigger {
	/** 真实复盘成功写入候选后调用；可包含多个事务事件，按工作区合并。 */
	notifyRetrospectiveSaved(event: { workspacePath: string; conversationId?: string; taskId?: string; saved?: number; duplicates?: number }): void;
	/** 真实显式记忆写入/修改后调用。 */
	notifyMemoryWrite(event: { workspacePath: string } | string): void;
	/** 记忆被删除或彻底清除后调用：清理隐藏副本并重算，不阻塞主任务。 */
	notifyMemoryRemoved(event: { workspacePath: string; entryIds?: readonly string[] }): void;
	/** 等待已排队和正在执行的整理结束（测试/收尾用，不阻塞普通调用）。 */
	flush(): Promise<void>;
	/** 停用并清空待处理事件；之后的事件不再触发。 */
	dispose(): void;
}

/**
 * 仅在真实记忆写入事件之后异步触发整理，按工作区去重合并，不轮询、不每轮全库扫描。
 */
export function createMemoryConsolidationTrigger(options: MemoryConsolidationTriggerOptions): MemoryConsolidationTrigger {
	const pending = new Set<string>();
	const removed = new Map<string, Set<string>>();
	let scheduled = false;
	let running: Promise<void> | undefined;
	let disposed = false;
	const schedule = options.schedule ?? ((task: () => void) => { void Promise.resolve().then(task); });
	const isEnabled = () => {
		try { return options.enabled ? options.enabled() !== false : true; } catch { return false; }
	};
	const drain = async (): Promise<void> => {
		if (disposed) return;
		if (running) return running;
		running = (async () => {
			while (!disposed && (pending.size || removed.size) && isEnabled()) {
				const workspaces = [...pending];
				pending.clear();
				const removals = [...removed.entries()].map(([workspacePath, ids]) => ({ workspacePath, entryIds: [...ids] }));
				removed.clear();
				for (const item of removals) {
					if (disposed || !isEnabled()) break;
					try {
						if (options.service.cleanup) await options.service.cleanup({ workspacePath: item.workspacePath, entryIds: item.entryIds });
						if (options.service.reconcile) await options.service.reconcile({ workspacePath: item.workspacePath });
						await options.service.run({ workspacePath: item.workspacePath });
					} catch { /* 后台清理失败不影响主任务；下次真实事件再触发。 */ }
				}
				for (const workspacePath of workspaces) {
					if (disposed || !isEnabled()) break;
					try {
						await options.service.run({ workspacePath });
					} catch {
						// 后台整理失败不影响主任务；下次真实写入事件再触发。
					}
				}
			}
		})().finally(() => { running = undefined; });
		return running;
	};
	const wake = () => {
		if (scheduled || running) return;
		scheduled = true;
		schedule(() => {
			scheduled = false;
			if (!disposed) void drain();
		});
	};
	const enqueue = (workspacePath: string | undefined): void => {
		if (disposed || !workspacePath || !workspacePath.trim() || !isEnabled()) return;
		pending.add(workspacePath);
		wake();
	};
	return {
		notifyRetrospectiveSaved(event) {
			if (event && typeof event.workspacePath === 'string') enqueue(event.workspacePath);
		},
		notifyMemoryWrite(event) {
			const workspacePath = typeof event === 'string' ? event : event?.workspacePath;
			enqueue(workspacePath);
		},
		notifyMemoryRemoved(event) {
			if (disposed || !event || typeof event.workspacePath !== 'string' || !event.workspacePath.trim() || !isEnabled()) return;
			const ids = removed.get(event.workspacePath) ?? new Set<string>();
			for (const id of event.entryIds ?? []) if (typeof id === 'string' && id) ids.add(id);
			removed.set(event.workspacePath, ids);
			wake();
		},
		async flush() {
			if (disposed) return;
			while (!disposed && (running || pending.size || removed.size)) {
				const current = running ?? drain();
				await current;
				if (!pending.size && !removed.size) break;
			}
		},
		dispose() {
			disposed = true;
			pending.clear();
			removed.clear();
			scheduled = false;
		},
	};
}