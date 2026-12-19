/// <reference lib="es2022.intl" />

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { readdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hasFileErrorCode, sameVersion } from '../../tools/support/pathUtils';
import type { Message, ToolCall } from '../../types';
import { projectReceipts } from './receiptProjection';
import { ensureStoredDirectory, openStoredFile, storageStat, writeStoredText } from '../storage/jsonFile';
import type { LocalState } from '../storage/localState';
import { scribeDataPaths } from '../storage/paths';

export interface MemoryIndexEntry {
	workspace?: string;
	topic: string;
	summary: string;
	updatedAt: string;
}

export type MemoryEntry = MemoryIndexEntry & { content: string };

const safeTopic = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9-]{0,47}$/u;
const limit = 100;
const headerLimit = 1_024;
const bodyLimit = 8_192;
const indexLimit = 12_000;
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const slots = new WeakMap<LocalState, { revision: number; queue: Promise<unknown> }>();
const receiptMarker = /\n<!-- scribe-memory-receipt:([a-f0-9]{64}) -->$/u;
export const emptyMemoryIndex = 'No long-term memories are currently saved.';
const legacyEmptyMemoryIndex = 'No long-term memory saved.';
export const missingMemoryTopic = Object.freeze({ notice: 'This topic is not saved.' });
const legacyMissingMemoryTopic = { notice: 'Topic not saved.' };

function contentsDigest(value: unknown) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function memoryReceipt(label: string, value: unknown) {
	return `${label}\n<!-- scribe-memory-receipt:${contentsDigest(value)} -->`;
}

export function normalizeMemoryText(summary: string, content: string): Pick<MemoryEntry, 'summary' | 'content'> {
	summary = summary.trim().replace(/\s+/gu, ' ');
	content = content.trim();
	if (!summary || Buffer.byteLength(summary) > 320 || /\p{Cc}/u.test(summary) || !content || Buffer.byteLength(content) > bodyLimit) {
		throw new Error('Provide both summary and content (summary max 320 bytes, content max 8 KiB).');
	}
	if (/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9_.-]{24,}/iu.test(summary + '\n' + content)) {
		throw new Error('This content contains credentials; remove credentials before saving to memory.');
	}
	return { summary, content };
}

function topicName(value: string): string {
	if (!safeTopic.test(value)) throw new Error('Memory topic must be 1–48 lowercase ASCII letters, digits, or hyphens.');
	return value;
}

function terms(query: string): string[] {
	const trimmed = query.trim().slice(0, 400).toLowerCase();
	if (!trimmed) throw new Error('Enter search keywords.');
	const words = Array.from(segmenter.segment(trimmed)).filter(({ isWordLike, segment }) => isWordLike && segment.length > 1);
	return words.length ? [...new Set(words.map(({ segment }) => segment))].slice(0, 12) : [trimmed];
}

function readHeader(line: string, topic: string): MemoryIndexEntry {
	const value = JSON.parse(line) as Partial<MemoryIndexEntry> | null;
	if (!value || value.topic !== topic || typeof value.summary !== 'string' || !value.summary.trim()
		|| typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) {
		throw new Error('Invalid memory file format.');
	}
	return { topic, summary: value.summary, updatedAt: value.updatedAt,
		...(typeof value.workspace === 'string' && { workspace: value.workspace }) };
}

export function createLongTermMemory(vaultRoot: string, localState: LocalState, workspace?: import('../../types').Workspace) {
	let slot = slots.get(localState);
	if (!slot) {
		slot = { revision: 0, queue: Promise.resolve() };
		slots.set(localState, slot);
	}
	const shared = slot;
	const enabled = localState.memoryEnabled;
	const ensureEnabled = () => {
		if (!enabled()) throw new Error('Long-term memory is not enabled for this vault.');
	};
	const version = () => shared.revision + localState.contextVersion();
	const queue = <T>(operation: () => Promise<T>) => {
		const result = shared.queue.then(operation);
		shared.queue = result.catch(() => {});
		return result;
	};
	async function directory(create = false, scopeId = localState.memoryScope): Promise<string | undefined> {
		const paths = scribeDataPaths(await realpath(vaultRoot));
		const scope = join(paths.memory, scopeId);
		for (const path of [paths.root, paths.memory, scope]) {
			if (create) await ensureStoredDirectory(path);
			const info = await storageStat(path);
			if (!info) return;
			if (!info.isDirectory() || await realpath(path) !== path) throw new Error('Invalid memory storage location.');
		}
		return scope;
	}
	type SavedTopic = { entry: MemoryEntry; stat: Stats };
	async function read(scope: string, topic: string, full: true): Promise<SavedTopic | undefined>;
	async function read(scope: string, topic: string, full: false): Promise<MemoryIndexEntry | undefined>;
	async function read(scope: string, topic: string, full: boolean): Promise<MemoryIndexEntry | SavedTopic | undefined> {
		const opened = await openStoredFile(join(scope, topicName(topic) + '.txt')).catch((error: unknown) => {
			if (!hasFileErrorCode(error, 'ENOENT')) throw error;
		});
		if (!opened) return;
		try {
			const { file, stat } = opened;
			if (stat.size > headerLimit + bodyLimit) throw new Error('Memory file too large.');
			const bytes = Buffer.alloc(full ? stat.size : Math.min(stat.size, headerLimit));
			const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
			const newline = bytes.indexOf(10);
			if (bytesRead !== bytes.length || newline < 0 || newline >= headerLimit) throw new Error('Invalid memory file format.');
			const entry = readHeader(bytes.toString('utf8', 0, newline), topic);
			return full ? { entry: { ...entry, content: bytes.toString('utf8', newline + 1, bytesRead) }, stat } : entry;
		} finally {
			await opened.file.close();
		}
	}
	async function topics(scope: string) {
		return (await readdir(scope)).flatMap((file) => {
			const topic = file.endsWith('.txt') ? file.slice(0, -4) : '';
			return safeTopic.test(topic) ? [topic] : [];
		}).sort().slice(0, limit + 1);
	}
	async function list() {
		const scope = await directory();
		const entries: MemoryIndexEntry[] = [];
		if (scope) for (const topic of await topics(scope)) {
			const entry = await read(scope, topic, false);
			if (entry) entries.push(entry);
		}
		return entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.topic.localeCompare(right.topic));
	}
	async function checkExpected(scope: string, topic: string, expected: MemoryEntry | null | undefined) {
		const current = await read(scope, topic, true);
		const entry = current?.entry;
		if (expected !== undefined && (expected === null ? !!entry : !entry
			|| entry.topic !== expected.topic || entry.updatedAt !== expected.updatedAt || entry.content !== expected.content
			|| entry.summary !== expected.summary || (entry.workspace !== expected.workspace && projectSource(entry).workspace !== expected.workspace))) {
			throw changed();
		}
		return current;
	}
	const changed = () => new Error('This memory changed; re-read it before modifying.');
	async function verifyTarget(path: string, version?: Stats) {
		const latest = await storageStat(path);
		if (version ? !latest || !sameVersion(latest, version) : latest) throw changed();
	}
	const projectSource = <T extends MemoryIndexEntry>(entry: T): T => workspace?.mode === 'directory' && !entry.workspace
		? { ...entry, workspace: vaultRoot } : entry;
	const save = (topic: string, text: ReturnType<typeof normalizeMemoryText>, expected: MemoryEntry | null | undefined,
		manage: boolean, check?: () => void) => queue(async () => {
			if (!manage) ensureEnabled();
			topicName(topic);
			const scope = (await directory(true))!;
			const original = await checkExpected(scope, topic, expected);
			const previous = original?.entry;
			if (!previous && (await topics(scope)).length >= limit) throw new Error('Already at the 100-topic limit; update or remove an existing memory first.');
			const entry = { topic, summary: text.summary, updatedAt: new Date().toISOString(),
				...(manage && previous?.workspace ? { workspace: previous.workspace }
					: workspace?.mode === 'directory' ? { workspace: workspace.path } : previous?.workspace ? { workspace: vaultRoot } : {}) };
			const header = JSON.stringify(entry) + '\n';
			if (Buffer.byteLength(header) > headerLimit) throw new Error('Memory summary is too long.');
			const path = join(scope, topic + '.txt');
			await writeStoredText(path, header + text.content, () => {
				if (!manage) ensureEnabled();
				check?.();
			}, async () => {
				if (await directory() !== scope) throw new Error('Memory storage moved.');
				if (original) {
					const final = await checkExpected(scope, topic, original.entry);
					if (!final || !sameVersion(final.stat, original.stat)) throw changed();
				}
				await verifyTarget(path, original?.stat);
			});
			shared.revision++;
			return entry;
		});
	const run = {
		enabled, version,
		list: () => queue(list),
		async hasLegacy() {
			const scopeId = localState.legacyMemoryScope();
			const scope = scopeId ? await directory(false, scopeId) : undefined;
			return Boolean(scope && (await topics(scope)).length);
		},
		restoreLegacy: () => queue(async () => {
			const scopeId = localState.legacyMemoryScope();
			const previous = scopeId ? await directory(false, scopeId) : undefined;
			if (!previous) return;
			const scope = (await directory(true))!;
			const existing = new Set(await topics(scope));
			const missing = (await topics(previous)).filter((topic) => !existing.has(topic));
			if (existing.size + missing.length > limit) throw new Error('Merging would exceed 100 topics. Clean up memory first.');
			for (const topic of missing) {
				const entry = (await read(previous, topic, true))?.entry;
				if (!entry) continue;
				const { summary, content } = normalizeMemoryText(entry.summary, entry.content);
				const path = join(scope, topic + '.txt');
				await writeStoredText(path, JSON.stringify({ topic, summary, updatedAt: entry.updatedAt }) + '\n' + content,
					undefined, () => verifyTarget(path));
				shared.revision++;
			}
			await localState.clearLegacyMemoryScope();
		}),
		index: () => queue(async () => {
			if (!enabled()) return;
			let index = '';
			for (const entry of await list()) {
				const line = JSON.stringify(projectSource(entry)) + '\n';
				if (Buffer.byteLength(index + line) > indexLimit) break;
				index += line;
			}
			return enabled() && index ? index.trimEnd() : undefined;
		}),
		search: (query: string) => queue(async () => {
			if (!enabled()) return [];
			const words = terms(query);
			const entries = (await list()).map((entry) => ({ entry, score: words.filter((word) =>
				`${entry.topic} ${entry.summary}`.toLowerCase().includes(word)).length }));
			return enabled() ? entries.filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, 8).map(({ entry }) => projectSource(entry)) : [];
		}),
		read: (topic: string, manage = false) => queue(async () => {
			if (!manage) ensureEnabled();
			topicName(topic);
			const scope = await directory();
			const entry = scope ? (await read(scope, topic, true))?.entry : undefined;
			if (!manage) ensureEnabled();
			return entry && !manage ? projectSource(entry) : entry;
		}),
		async save(topic: string, summary: string, content: string, expected?: MemoryEntry | null, manage = false) {
			return save(topic, normalizeMemoryText(summary, content), expected, manage);
		},
		prepareSave(topic: string, summary: string, content: string) {
			const text = normalizeMemoryText(summary, content);
			return { ...text, commit: (expected: MemoryEntry | null, check?: () => void) => save(topic, text, expected, false, check) };
		},
		remove: (topic: string, expected?: MemoryEntry, manage = false, check?: () => void) => queue(async () => {
			if (!manage) ensureEnabled();
			topicName(topic);
			const scope = await directory();
			const current = scope && await checkExpected(scope, topic, expected);
			if (!scope || !current) throw new Error('Memory topic not found.');
			const path = join(scope, topic + '.txt');
			await verifyTarget(path, current.stat);
			if (!manage) ensureEnabled();
			check?.();
			await unlink(path);
			shared.revision++;
		}),
		async project(messages: Message[]): Promise<Message[]> {
			let calls: Map<string, ToolCall> | undefined;
			const findCall = (id: string) => {
				if (!calls) {
					calls = new Map();
					for (const row of messages) {
						if (row.role === 'assistant') for (const call of row.toolCalls ?? []) calls.set(call.id, call);
					}
				}
				return calls.get(id);
			};
			const unavailable = (message: Message): Message =>
				({ ...message, content: 'This memory item changed or its authorization was revoked. Re-query under current permissions if needed.' });
			const restore = async (message: Message, digest: string, input: { topic?: unknown; query?: unknown }): Promise<Message> => {
				let value: unknown;
				let legacyValue: unknown;
				try {
					if (message.toolName === 'MemoryRead' && typeof input.topic === 'string') {
						const found = await run.read(input.topic);
						value = found ?? missingMemoryTopic;
						if (!found) legacyValue = legacyMissingMemoryTopic;
					} else if (typeof input.query === 'string') {
						value = await run.search(input.query);
					} else if (message.toolName === 'MemoryRead') {
						const found = await run.index();
						value = found ?? emptyMemoryIndex;
						if (!found) legacyValue = legacyEmptyMemoryIndex;
					}
				} catch { /* 读取失败，不能用旧回执恢复原文。 */ }
				const matchesDigest = value !== undefined && (contentsDigest(value) === digest
					|| (legacyValue !== undefined && contentsDigest(legacyValue) === digest));
				if (!enabled() || !matchesDigest) {
					return unavailable(message);
				}
				const content = JSON.stringify(value);
				const memory = value as Partial<MemoryEntry>;
				return { ...message, content, auditPromptSections: [{
					tag: 'memory-index', text: content, source: { kind: 'memory',
						path: memory.topic ? `.scribe-ai/memory/${localState.memoryScope}/${memory.topic}.txt` : '.scribe-ai/memory',
						fingerprint: digest, version: memory.updatedAt ?? digest },
				}] };
			};
			return projectReceipts(messages, (message) => {
				if (message.role !== 'tool' || message.isError || !message.toolCallId) return undefined;
				const name = message.toolName;
				if (name !== 'MemoryRead' && name !== 'MemorySearch' && name !== 'HistorySearch') return undefined;
				const digest = receiptMarker.exec(message.content)?.[1];
				if (!digest || !enabled()) return unavailable(message);
				const call = findCall(message.toolCallId);
				if (call?.name !== name || !call.input) return unavailable(message);
				return restore(message, digest, call.input);
			});
		},
	};
	return run;
}

export type MemoryRun = ReturnType<typeof createLongTermMemory>;
