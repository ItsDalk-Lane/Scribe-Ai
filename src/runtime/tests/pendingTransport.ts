import type { TestContext } from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';

// 模拟真实连接的活动 I/O。单独挂起 Promise 时，Node 22 会在非保活的超时或重连计时器触发前退出。
export function pendingTransport<T = void>(t: TestContext) {
	let release!: (value: T) => void;
	const gate = new Promise<T>((resolve, reject) => {
		const guard = setTimeout(() => reject(new Error('模拟传输等待超时')), 30_000);
		t.after(() => clearTimeout(guard));
		release = value => {
			clearTimeout(guard);
			resolve(value);
		};
	});
	return { gate, release };
}
