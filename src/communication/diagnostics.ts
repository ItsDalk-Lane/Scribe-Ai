import { AsyncScope } from '../runtime/asyncScope';
import type { CommunicationLogEntry, ConversationAudit, ModelRequestSnapshot, StreamBatch } from '../types';

const MAX_ENTRIES = 100;

/** 当前任务所属对话，日志据此归档到对应文件。 */
export const logScope = new AsyncScope<string>();

/** 本次模型请求的归属与落盘入口；发送层据此把完整请求体交回会话记录。 */
export interface RequestCapture {
	taskId: string;
	requestId: string;
	attempt: number;
	record: (snapshot: ModelRequestSnapshot) => Promise<void>;
	audit?: (entry: ConversationAudit) => Promise<void>;
	stream?: (batch: StreamBatch) => Promise<void>;
	onDispatch?: (address: string, send: number) => Promise<void>;
	approvalId?: string;
	contextCompactionId?: string;
	media?: ModelRequestSnapshot['media'];
	inputs?: ModelRequestSnapshot['inputs'];
	sources?: import('../orchestration/context/promptXml').PromptSection[];
	maxRetries?: number;
	retryScheduled?: Extract<ConversationAudit, { kind: 'sdk-retry-scheduled' }>;
	lastDispatch?: { send: number; observe: import('./requestSnapshot').TransmissionObserver };
	lastOutcome?: { send: number; at: number; status?: number; providerRequestId?: string; message?: string; code?: string; failed?: boolean };

	/** 发送层收到响应头时回填，供失败记录引用真实状态与服务商请求号。 */
	response?: { status?: number; providerRequestId?: string };
	/** 本次归属内已发生的实际发送次数，重定向也计入。 */
	sends?: number;
}

export type LogSink = (scope: string | undefined, entry: CommunicationLogEntry) => void;

export class CommunicationDiagnostics {
	private entries: CommunicationLogEntry[] = [];
	private sink?: LogSink;

	/** 接入持久化；未接入时只保留最近的内存记录。 */
	useSink(sink: LogSink | undefined): void {
		this.sink = sink;
	}

	record(entry: CommunicationLogEntry, owner?: string): void {
		this.entries = [...this.entries, entry].slice(-MAX_ENTRIES);
		this.sink?.(owner?.toLowerCase() ?? logScope.getStore(), entry);
	}

	list(): CommunicationLogEntry[] {
		return [...this.entries];
	}
}

export const diagnostics = new CommunicationDiagnostics();
