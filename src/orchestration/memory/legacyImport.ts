import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openStoredFile } from '../storage/jsonFile';
import { SCRIBE_DATA_DIRECTORY } from '../storage/paths';
import { normalizeWorkspacePath, workspaceScope } from './paths';
import type { MemoryStore } from './store';
import type { MemoryCategory, MemoryScope } from './types';

/** 旧版主题文件上限，与旧实现保持一致。 */
const HEADER_LIMIT = 1_024;
const BODY_LIMIT = 8_192;
const TOPIC_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const SCOPE_PATTERN = /^[A-Za-z0-9_-]{8,96}$/u;

export interface LegacyTopicPreview {
	topic: string;
	summary: string;
	updatedAt: string;
	content: string;
	contentBytes: number;
	workspacePath?: string;
	category: MemoryCategory;
	scope: MemoryScope;
	/** 导入后的稳定编号；重复导入时跳过同一内容。 */
	entryId: string;
}

export interface LegacyTopicScan {
	topics: LegacyTopicPreview[];
	skipped: number;
}

function legacyEntryId(topic: string, summary: string, content: string, workspacePath: string): string {
	const digest = createHash('sha256').update(JSON.stringify([topic, summary, content, workspacePath]), 'utf8').digest('hex').slice(0, 24);
	return 'legacy-' + digest;
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseLegacyTopic(raw: Buffer, expectedTopic: string): Omit<LegacyTopicPreview, 'entryId' | 'category' | 'scope'> | undefined {
	const newline = raw.indexOf(10);
	if (newline < 1 || newline >= HEADER_LIMIT) return undefined;
	let header: unknown;
	try { header = JSON.parse(raw.toString('utf8', 0, newline)); } catch { return undefined; }
	if (!record(header) || header.topic !== expectedTopic) return undefined;
	const summary = typeof header.summary === 'string' ? header.summary.trim() : '';
	const updatedAt = typeof header.updatedAt === 'string' ? header.updatedAt : '';
	if (!summary || !updatedAt || !Number.isFinite(Date.parse(updatedAt))) return undefined;
	const content = raw.toString('utf8', newline + 1).trim();
	if (!content) return undefined;
	const workspacePath = typeof header.workspace === 'string' && header.workspace.trim() ? header.workspace.trim() : undefined;
	return {
		topic: expectedTopic, summary: summary.slice(0, 4_000), updatedAt, content: content.slice(0, 16_000),
		contentBytes: Buffer.byteLength(raw) - newline - 1, ...(workspacePath ? { workspacePath } : {}),
	};
}

/** 只读预览旧版主题文件；文件保持原样，不导入、不删除。 */
export async function previewLegacyTopics(vaultRoot: string, memoryScope: string): Promise<LegacyTopicScan> {
	if (typeof memoryScope !== 'string' || !SCOPE_PATTERN.test(memoryScope)) return { topics: [], skipped: 0 };
	const directory = join(vaultRoot, ...SCRIBE_DATA_DIRECTORY.split('/'), 'memory', memoryScope);
	let names: string[];
	try {
		names = await readdir(directory);
	} catch {
		return { topics: [], skipped: 0 };
	}
	const topics: LegacyTopicPreview[] = [];
	let skipped = 0;
	for (const name of names.sort()) {
		if (topics.length >= 100) break;
		const topic = name.endsWith('.txt') ? name.slice(0, -4) : '';
		if (!TOPIC_PATTERN.test(topic)) { skipped += 1; continue; }
		const opened = await openStoredFile(join(directory, name)).catch(() => undefined);
		if (!opened) { skipped += 1; continue; }
		try {
			if (opened.stat.size > HEADER_LIMIT + BODY_LIMIT) { skipped += 1; continue; }
			const raw = await opened.file.readFile();
			const parsed = parseLegacyTopic(raw, topic);
			if (!parsed) { skipped += 1; continue; }
			const workspacePath = parsed.workspacePath ? normalizeWorkspacePath(parsed.workspacePath) : undefined;
			const category: MemoryCategory = workspacePath ? 'decision' : 'preference';
			const scope: MemoryScope = workspacePath ? workspaceScope(workspacePath) : { kind: 'global' };
			topics.push({
				...parsed, ...(workspacePath ? { workspacePath } : {}), category, scope,
				entryId: legacyEntryId(topic, parsed.summary, parsed.content, workspacePath ?? ''),
			});
		} catch {
			skipped += 1;
		} finally {
			await opened.file.close().catch(() => undefined);
		}
	}
	return { topics, skipped };
}

export interface LegacyImportResult {
	imported: number;
	skipped: number;
}

/** 把选中的旧主题作为待确认条目导入；不删除旧文件，重复内容按稳定编号跳过。 */
export async function importLegacyTopics(
	storeFor: (workspacePath: string) => Promise<MemoryStore>,
	topics: readonly LegacyTopicPreview[],
	fallbackWorkspace: string,
): Promise<LegacyImportResult> {
	let imported = 0;
	let skipped = 0;
	for (const topic of topics) {
		try {
			const store = await storeFor(topic.workspacePath ?? fallbackWorkspace);
			await store.refresh().catch(() => undefined);
			await store.save({
				id: topic.entryId,
				category: topic.category,
				scope: topic.scope,
				status: 'pending',
				title: topic.topic.slice(0, 200),
				summary: topic.summary,
				notes: topic.content,
				createdAt: Date.parse(topic.updatedAt) || Date.now(),
				updatedAt: Date.parse(topic.updatedAt) || Date.now(),
			});
			imported += 1;
		} catch {
			skipped += 1;
		}
	}
	return { imported, skipped };
}