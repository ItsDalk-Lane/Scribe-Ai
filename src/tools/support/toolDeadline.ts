import { clearTimeout, setTimeout } from 'node:timers';

// 两个运行环境都使用 TimeoutError，保留各自的原始诊断文字。
function expire(controller: AbortController) {
	// 桌面程序也可能同时提供网页窗口和独立的 Node 信号，以当前的信号来源为准。
	const inWindow = typeof window !== 'undefined' && window.AbortSignal === AbortSignal;
	const message = inWindow ? 'signal timed out' : 'The operation was aborted due to timeout';
	controller.abort(new DOMException(message, 'TimeoutError'));
}

/** 覆盖整个工具操作和响应正文。所有依赖都结束后，调用方负责清理定时器。 */
export class ToolDeadline {
	readonly signal: AbortSignal;
	private readonly timer?: NodeJS.Timeout;
	private readonly controller?: AbortController;

	constructor(parent: AbortSignal, ms: number) {
		if (parent.aborted) {
			this.signal = AbortSignal.abort(parent.reason);
			return;
		}
		const controller = this.controller = new AbortController();
		this.signal = AbortSignal.any([parent, controller.signal]);
		this.timer = setTimeout(expire, ms, controller).unref();
	}

	abort(reason: unknown) {
		this.controller?.abort(reason);
		this.clear();
	}

	clear() { clearTimeout(this.timer); }
}
