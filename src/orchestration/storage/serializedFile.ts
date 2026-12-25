import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const tails = new Map<string, Promise<void>>();

/** 同一进程内的实例共用队列。宿主支持 Web Locks 时，其他窗口也按同一顺序读、合并和发布。 */
export async function serializeStoredFile<T>(path: string, action: () => Promise<T>): Promise<T> {
	const key = resolve(path).toLowerCase();
	const previous = tails.get(key) ?? Promise.resolve();
	const result = previous.then(async () => {
		let entered = false;
		try {
			if (typeof navigator !== 'undefined' && navigator.locks) {
				const lock = 'scribe-storage-' + createHash('sha256').update(key).digest('hex');
				return await navigator.locks.request(lock, async () => {
					entered = true;
					return action();
				});
			}
		} catch (error) { if (entered) throw error; }
		return action();
	});
	const tail = result.then(() => {}, () => {});
	tails.set(key, tail);
	try { return await result; }
	finally { if (tails.get(key) === tail) tails.delete(key); }
}
