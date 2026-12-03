import { diagnostics } from './diagnostics';
import { toLogEntry } from './events';
import type { NodeFetchObserver } from './events';

/** 媒体生成、MCP、网页搜索、图片下载也归入同一份出站诊断，按当前对话归档。 */
export const observeOutbound: NodeFetchObserver = (event, owner) => diagnostics.record(toLogEntry(event), owner);
