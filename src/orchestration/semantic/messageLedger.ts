import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateStoredDirectory, readStoredJson, writeStoredText } from '../storage/jsonFile';
import { digest, type Part } from './sources';

// Deliberately contains no titles, text, prompts or vectors. Stable IDs are scoped to one conversation.
interface Mapping {
	id: string;
	group: string;
	position: number;
	version?: string;
	recalled?: number;
}
export type Progress = { count: number; vectors: number };
export type MemoryRow = Progress & {
	id: string; conversationId: string; title: string; task: string; message: number; role: 'user' | 'assistant';
	time: number; text: string; recalled?: number; archived: boolean; excluded: boolean; conversationExcluded: boolean;
	workspacePath?: string;
	status: 'ready' | 'pending' | 'excluded' | 'failed';
};
export type MemoryFilter = {
	query?: string; role?: MemoryRow['role']; status?: MemoryRow['status']; after?: number; before?: number;
	conversationId?: string;
	/** 显式限定的工作区路径；缺省只查库根工作区。 */
	workspacePaths?: readonly string[];
	/** 已映射的聊天工作区键（'' 为库根，其他为路径摘要）；供内部调用。 */
	workspaceKeys?: readonly string[];
	/** 只有调用方显式展开时才读取所有工作区。 */
	allWorkspaces?: boolean;
};

export function matchesMemory(row: MemoryRow, options: MemoryFilter) {
	const query = options.query?.trim().toLocaleLowerCase();
	return (!query || row.title.toLocaleLowerCase().includes(query) || row.text.toLocaleLowerCase().includes(query))
		&& (!options.status || row.status === options.status) && (!options.role || row.role === options.role)
		&& (!options.after || row.time >= options.after) && (!options.before || row.time <= options.before);
}

export function identifyMessages(parts: Part[], previous: Mapping[], deleted: ReadonlySet<string>, texts?: Map<string, string>) {
	const current = new Map<string, Part[]>();
	for (const part of parts) {
		const id = part.messageId!;
		const group = current.get(id) ?? [];
		group.push(part);
		current.set(id, group);
	}
	const prior = new Map(previous.map(row => [row.id, row]));
	const available = new Set(previous);
	const byGroup = new Map<string, Mapping[]>();
	for (const row of previous) {
		const batch = byGroup.get(row.group) ?? [];
		batch.push(row);
		byGroup.set(row.group, batch);
	}
	const rows: Mapping[] = [];
	const groups = [...current].map(([fallback, parts]) => {
		const first = parts[0]!;
		const group = digest(JSON.stringify([first.task, first.role, first.originalId ?? null]));
		const matching = byGroup.get(group) ?? [];
		const assigned = first.originalId ? prior.get(fallback) : matching.find(r =>
			r.position === first.message && (r.version === first.version || deleted.has(r.id)));
		if (assigned) available.delete(assigned);
		return { fallback, parts, first, group, matching, assigned };
	});
	// A legacy edit may move a message, change its text or both. Match unchanged content before
	// falling back to the original position, and consume each old identity at most once.
	for (const item of groups) {
		if (item.assigned || item.first.originalId) continue;
		item.assigned = item.matching.find(r => available.has(r) && r.version === item.first.version);
		if (item.assigned) available.delete(item.assigned);
	}
	const reserved = new Set(previous.map(r => r.id));
	const values = texts ? new Map(texts) : undefined;
	for (const { fallback, parts, first, group, matching, assigned } of groups) {
		const existing = assigned ?? matching.find(r => available.has(r) && r.position === first.message);
		if (existing) available.delete(existing);
		let id = existing?.id ?? fallback;
		if (!existing && reserved.has(id)) id = digest(JSON.stringify([fallback, first.version, first.message, previous.length]));
		reserved.add(id);
		for (const part of parts) part.messageId = id;
		if (texts && values?.has(fallback)) texts.set(id, values.get(fallback)!);
		const row: Mapping = { id, position: first.message!, group };
		if (!deleted.has(id)) {
			row.version = first.version;
			if (existing?.recalled && existing.version === first.version) row.recalled = existing.recalled;
		}
		rows.push(row);
	}
	return rows;
}

export class MessageLedger {
	private mappings = new Map<string, Mapping[]>();
	private writes = Promise.resolve();
	constructor(private dir: string) {}

	async open(keep: Set<string>) {
		await ensurePrivateStoredDirectory(this.dir);
		const retained = new Set([...keep].map(id => digest(id) + '.json'));
		for (const id of this.mappings.keys()) if (!keep.has(id)) this.mappings.delete(id);
		for (const file of await readdir(this.dir)) if (/^[a-f0-9]{64}\.json$/u.test(file) && !retained.has(file)) {
			await unlink(join(this.dir, file));
		}
	}

	private path(id: string) { return join(this.dir, digest(id) + '.json'); }

	private async read(id: string) {
		const cached = this.mappings.get(id);
		if (cached) return cached;
		const saved = await readStoredJson(this.path(id)) as Mapping[] | undefined;
		if (saved && !Array.isArray(saved)) throw new Error('Invalid message ledger.');
		const rows = this.mappings.get(id) ?? saved ?? [];
		this.mappings.set(id, rows);
		return rows;
	}

	private async save(id: string, rows: Mapping[], valid: () => boolean) {
		const write = async () => {
			if (!valid()) return;
			await writeStoredText(this.path(id), JSON.stringify(rows), () => {
				if (!valid()) throw new Error('Message changed.');
			});
			if (valid()) this.mappings.set(id, rows);
		};
		const next = this.writes.then(write);
		this.writes = next.catch(() => {});
		return next;
	}

	async identify(id: string, parts: Part[], deleted: ReadonlySet<string>, texts?: Map<string, string>, valid?: () => boolean) {
		const old = await this.read(id);
		const rows = identifyMessages(parts, old, deleted, texts);
		if (valid && JSON.stringify(old) !== JSON.stringify(rows)) await this.save(id, rows, valid);
		return new Map(rows.map(row => [row.id, row.recalled]));
	}

	async recalled(id: string, ids: ReadonlySet<string>, time: number, valid: () => boolean) {
		const rows = await this.read(id);
		if (!valid() || !rows.some(r => ids.has(r.id) && r.version)) return;
		await this.save(id, rows.map(row => ids.has(row.id) && row.version ? { ...row, recalled: time } : row), valid);
	}

	async remove(id: string) {
		await this.writes;
		this.mappings.delete(id);
		await unlink(this.path(id)).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
	}
}
