import { randomUUID } from 'node:crypto';
import type { ModelRequest, RunContext } from '../../types';
import type { SavedMemoryV2Attempt, SavedMemoryV2Delivery } from '../memoryV2/quickDelivery';
import type { SavedMemoryV2ReceiptsDelivery } from '../memoryV2/toolReceipts';
import {
	commitDeliveries, latestDelivery, savedTaskChain, savedTaskState,
	type DeliveryHost, type SavedContextDelivery, type SavedMcpDelivery, type TaskDelivery,
} from './contextDelivery';

type Snapshot = Extract<SavedContextDelivery, { kind: 'skills' | 'materials' | 'directory-rules' | 'images' | 'recall' | 'knowledge' | 'receipt-fold' }>;
type Prepared = Snapshot | SavedMcpDelivery | Extract<SavedContextDelivery, { kind: 'tasks' }>;
type Attempt = Pick<SavedMemoryV2Attempt, 'requestId' | 'attempt' | 'send'>;

/** 当前任务的派发事实。即使写盘失败，下一次组装也只能沿用已发送的原版本，仍需逐项复核。 */
export class TaskDeliveries {
	private readonly snapshots = new Map<Snapshot['kind'], Snapshot>();
	readonly mcp: SavedMcpDelivery[] = [];
	tasks?: TaskDelivery;
	folded = false;

	remember(items: readonly Prepared[]) {
		for (const item of items) {
			if (item.kind === 'mcp') this.mcp.push(item);
			else if (item.kind !== 'tasks') this.snapshots.set(item.kind, item);
		}
	}

	latest<K extends Snapshot['kind']>(ctx: RunContext, kind: K) {
		const current = this.snapshots.get(kind) as Extract<Snapshot, { kind: K }> | undefined;
		return current ?? latestDelivery(ctx.delivered?.saved.get(ctx.task.id), kind);
	}

	previousTasks(ctx: RunContext): TaskDelivery | undefined {
		const own = this.tasks ?? savedTaskChain(ctx.delivered?.saved.get(ctx.task.id));
		if (own || ctx.promptResuming) return own;
		const latest = savedTaskState(ctx.delivered?.saved.values() ?? []);
		return latest && { updates: [], latest };
	}
}

/** 每份组装结果只拥有自己的待提交材料。兼容通道可推进普通上下文，但不能确认记忆或触发实际派发回调。 */
export class RequestDelivery {
	private readonly prepared: Prepared[] = [];
	private readonly memory: (SavedMemoryV2Delivery | SavedMemoryV2ReceiptsDelivery)[] = [];
	private readonly confirmed = new Map<string, Promise<void>>();
	private common?: Promise<void>;
	private actual?: Promise<void>;
	private localId?: string;
	tasks?: TaskDelivery;
	folded = false;
	advanceWindow?: () => void;
	readonly onSent: (() => void | Promise<void>)[] = [];
	describeAttempt?: (identity: Attempt) => SavedMemoryV2Attempt;

	constructor(private readonly task: TaskDeliveries, private readonly host: DeliveryHost | undefined) {}

	stage(item: Prepared) {
		if (this.host) this.prepared.push(item);
	}

	stageMemory(parts: (SavedMemoryV2Delivery | SavedMemoryV2ReceiptsDelivery)[]) {
		if (this.host) this.memory.push(...parts);
	}

	/** 真实传输在派发前完成加载。延后加载的通道也经同一去重和补写入口保存图片。 */
	async images(item: Extract<Snapshot, { kind: 'images' }>) {
		if (!this.common) return this.stage(item);
		this.task.remember([item]);
		await commitDeliveries(this.host, [item]);
	}

	bind(request: ModelRequest, commitContext: () => void | Promise<void>) {
		const commit = (actual: boolean) => {
			if (!this.common) {
				this.task.tasks = this.tasks;
				this.task.folded ||= this.folded;
				this.task.remember(this.prepared);
				this.common = Promise.all([commitContext(),
					commitDeliveries(this.host, actual ? [...this.prepared, ...this.memory] : this.prepared),
				]).then(() => undefined);
			}
			return this.common;
		};
		const sent = async (identity: Attempt) => {
			// 极少数适配器先给兼容信号，又给出实际派发事件。只补交尚未确认的记忆。
			if (this.advanceWindow) {
				this.advanceWindow();
				this.advanceWindow = undefined;
			}
			const prepared = this.common;
			await commit(true);
			await (this.actual ??= (async () => {
				if (prepared && this.memory.length) await commitDeliveries(this.host, this.memory);
				for (const effect of this.onSent) await effect();
			})());
			if (this.describeAttempt) await commitDeliveries(this.host, [this.describeAttempt(identity)]);
		};
		request.commitTools = () => commit(false);
		request.onDispatch = (_address, send, meta) => {
			const identity = { requestId: meta?.requestId ?? (this.localId ??= randomUUID()), attempt: meta?.attempt ?? 0, send };
			const key = JSON.stringify([identity.requestId, identity.attempt, send]);
			let sending = this.confirmed.get(key);
			if (!sending) {
				sending = sent(identity);
				this.confirmed.set(key, sending);
			}
			return sending;
		};
	}
}
