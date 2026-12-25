import { knowledgeAbortError } from './types';

interface WaitingRequest {
	foreground: boolean;
	signal: AbortSignal;
	resolve: () => void;
	reject: (reason: Error) => void;
}

/** 所有阶段共用下一个发送时间。等待结束后再选择请求，让前台检索优先取得空位。 */
export class KnowledgeRequestPacer {
	private readonly waiting: WaitingRequest[] = [];
	private running = false;
	private lastAt?: number;

	constructor(private readonly rpm: () => number, private readonly now: () => number,
		private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>) {}

	async acquire(foreground: boolean, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		return new Promise<void>((resolve, reject) => {
			const remove = () => {
				signal.removeEventListener('abort', abort);
				const index = this.waiting.indexOf(entry);
				if (index >= 0) this.waiting.splice(index, 1);
			};
			const abort = () => { remove(); reject(knowledgeAbortError(signal)); };
			const entry: WaitingRequest = {
				foreground, signal, resolve: () => { remove(); resolve(); },
				reject: reason => { remove(); reject(reason); },
			};
			signal.addEventListener('abort', abort, { once: true });
			const next = foreground ? this.waiting.findIndex(item => !item.foreground) : -1;
			this.waiting.splice(next < 0 ? this.waiting.length : next, 0, entry);
			void this.drain();
		});
	}

	private async drain(): Promise<void> {
		if (this.running) return;
		this.running = true;
		try {
			while (this.waiting.length) {
				const first = this.waiting[0]!;
				const rpm = Math.max(1, this.rpm());
				const interval = Math.ceil(60_000 / rpm);
				const target = this.lastAt === undefined ? this.now() : this.lastAt + interval;
				const wait = target - this.now();
				if (wait > 0) {
					try { await this.sleep(wait, first.signal); }
					catch (error) {
						first.reject(error instanceof Error ? error : new Error('等待知识库请求发送失败。'));
						continue;
					}
					if (this.rpm() < rpm) continue;
				}
				const request = this.waiting[0];
				if (!request) break;
				this.lastAt = Math.max(target, this.now());
				request.resolve();
			}
		} finally { this.running = false; }
	}
}
