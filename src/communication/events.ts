import type { CommunicationLogEntry, ConnectionPhase } from '../types';

export interface NodeFetchEvent {
	requestId: string;
	method: string;
	origin: string;
	path: string;
	phase: ConnectionPhase;
	at: number;
	status?: number;
	error?: string;
	proxy?: 'direct' | 'configured' | 'environment' | 'system';
}

export type NodeFetchObserver = (event: NodeFetchEvent, owner?: string) => void;

export function toLogEntry(event: NodeFetchEvent): CommunicationLogEntry {
	// 保留真实失败原因与路径，否则记录里只剩一句无信息的固定文案。
	const { path: _path, ...entry } = event;
	return entry;
}
