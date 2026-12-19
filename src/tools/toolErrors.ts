import type { ToolContext } from '../types';

/** 仅在即将请求网络服务时使用。目录缓存与本地进程仍由各自的工具权限控制。 */
export function checkOutbound(ctx: Pick<ToolContext, 'signal' | 'permissions' | 'checkAccess'>) {
	ctx.signal.throwIfAborted();
	const checked = ctx.checkAccess?.();
	if (!ctx.permissions.canSendOutbound()) throw new ToolError('tool-not-authorized', 'Outbound requests are not authorized for this task.');
	return checked;
}

// 操作已经完成，不能把校验或渲染回执的失败当作业务失败重试。只返回固定文案。
const receiptMessages = {
	state: 'Operation executed, but result processing failed. Check current state and records first; do not repeat.',
	file: 'File operation executed, but result processing failed. Check actual files and records first; do not repeat.',
	task: 'Task list operation executed, but result processing failed. Check the current chat task list first; do not repeat.',
	memory: 'Long-term memory operation executed, but result processing failed. Check current memory first; do not repeat.',
	media: 'Media request executed, but result processing failed. Check media and job records in the original chat first; do not resubmit.',
	command: 'Command operation executed, but result processing failed. Check background jobs, output, and records first; do not repeat.',
	browser: 'Browser operation executed, but result processing failed. Check tabs and saved records first; do not repeat.',
	mcp: 'MCP call completed, but result processing failed. Check server state first; do not repeat.',
};

export type ReceiptKind = keyof typeof receiptMessages;
type ToolErrorCode = 'tool-input-invalid' | 'tool-output-invalid' | 'tool-not-authorized' | 'tool-unavailable'
	| 'mcp-definition-changed' | 'tool-definition-changed' | 'approval-record-failed' | `${ReceiptKind}-result-processing-failed`;

export class ToolError extends Error {
	constructor(readonly code: ToolErrorCode, message: string) {
		super(message);
	}
}

export function receiptError(kind: ReceiptKind) {
	return new ToolError(`${kind}-result-processing-failed`, receiptMessages[kind]);
}

/** 保留业务错误和原生错误的代码。外部抛出的值可能无法转换成字符串。 */
export function toolFailure(error: unknown) {
	try {
		if (error instanceof Error) {
			const code = 'code' in error && typeof error.code === 'string' ? error.code : error.name;
			return { code: typeof code === 'string' ? code : 'UnknownError',
				message: typeof error.message === 'string' ? error.message : 'Tool execution failed.' };
		}
		return { code: 'UnknownError', message: String(error) };
	} catch {
		return { code: 'UnknownError', message: 'Tool execution failed.' };
	}
}
