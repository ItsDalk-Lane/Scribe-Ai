import { AsyncScope } from '../runtime/asyncScope';
import type { CommunicationLogEntry, ConversationAudit, ModelRequestSnapshot, StreamBatch, ModelLogGroups } from '../types';

const MAX_ENTRIES = 100;

/** 当前任务所属对话，日志据此归档到对应文件。 */
export const logScope = new AsyncScope<string>();

/** 本次模型请求的归属与落盘入口；发送层据此把完整请求体交回会话记录。 */
export interface RequestCapture {
	containsLocalEvidence?: true;
	retrievalTrace?: ModelRequestSnapshot['retrievalTrace'];
	memoryTrace?: ModelRequestSnapshot['memoryTrace'];
	memoryWrite?: true;
	taskId: string;
	requestId: string;
	attempt: number;
	record: (snapshot: ModelRequestSnapshot) => Promise<void>;
	audit?: (entry: ConversationAudit) => Promise<void>;
	/** 只有本次正文全部同步后，才允许将仍在排队的用量检查点成组写入。 */
	groups?: ModelLogGroups;
	outputCommitted?: boolean;
	pendingUsage?: Promise<void>;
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
	private readonly entries: CommunicationLogEntry[] = [];
	private oldest = 0;
	private sink?: LogSink;

	/** 接入持久化；未接入时只保留最近的内存记录。 */
	useSink(sink: LogSink | undefined): void {
		this.sink = sink;
	}

	record(entry: CommunicationLogEntry, owner?: string): void {
		if (this.entries.length < MAX_ENTRIES) this.entries.push(entry);
		else {
			this.entries[this.oldest] = entry;
			this.oldest = (this.oldest + 1) % MAX_ENTRIES;
		}
		this.sink?.(owner?.toLowerCase() ?? logScope.getStore(), entry);
	}

	list(): CommunicationLogEntry[] {
		if (!this.oldest) return this.entries.slice();
		const ordered: CommunicationLogEntry[] = [];
		for (let i = 0; i < this.entries.length; i++) ordered.push(this.entries[(this.oldest + i) % MAX_ENTRIES]!);
		return ordered;
	}
}

export const diagnostics = new CommunicationDiagnostics();
