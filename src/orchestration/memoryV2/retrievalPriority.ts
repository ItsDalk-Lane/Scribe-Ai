import { clearTimeout, setTimeout } from 'node:timers';
import { setImmediate } from 'node:timers/promises';

// 同一事件循环里的各个记忆库共享同步 SQLite 的阻塞时间。这里只跟踪完成信号，不共享库或授权数据。
const foreground = new Set<Promise<void>>();
const PRIORITY_WINDOW_MS = 1_000;

export async function withRetrievalPriority<T>(run: () => Promise<T>): Promise<T> {
	let release!: () => void;
	const done = new Promise<void>(resolve => { release = resolve; });
	foreground.add(done);
	const finish = () => {
		if (foreground.delete(done)) release();
	};
	// 会话存储挂起时也必须允许维护继续；优先期结束不取消请求，也不改变其结果。
	const timer = setTimeout(finish, PRIORITY_WINDOW_MS);
	timer.unref?.();
	try {
		return await run();
	} finally {
		clearTimeout(timer);
		finish();
	}
}

/** 让调用方先接收结果并启动紧接着的复核。连续新请求也不能无限推迟同一项工作。 */
export async function yieldToRetrieval(): Promise<void> {
	if (!foreground.size) return;
	const deadline = performance.now() + PRIORITY_WINDOW_MS;
	do {
		await Promise.all(foreground);
		await setImmediate();
	} while (foreground.size && performance.now() < deadline);
}
