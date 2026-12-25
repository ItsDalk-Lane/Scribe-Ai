import { randomUUID } from 'node:crypto';
import { isVisibleVaultRelativePath } from '../vaultPaths';
import { isNovelPath, novelFingerprint, novelMetadataPath } from './format/schema';
import { isRecordPath } from './records';
import type { NovelDrive, PrivateSlot, FileText } from './storage';

export interface Change {
	path: string;
	before: FileText;
	after: FileText;
	/** When moving, first persist the stable ID in the old file. Then rename it in the Vault. */
	to?: string;
}

export interface Adoption {
	card: string;
	branch: number;
	rows: {index: number; id: string; field: string; path: string; hash: string}[];
}

export interface Batch {
	id: string;
	label: string;
	at: number;
	changes: Change[];
	adoption?: Adoption;
	undoOf?: string;
}

export function makeBatch(label: string, changes: Change[], adoption?: Adoption): Batch {
	return {id: randomUUID(), at: Date.now(), label, changes, adoption};
}

export type Checkpoint = 'before' | 'after' | 'patched' | 'conflict';

type JournalData = {
	pending?: Batch;
	recent: Batch[];
	accepted: (Adoption & {commit: string; at: number})[];
};

const different = (path: string) => new Error('笔记已在其他位置修改，已停止写入。请先核对 ' + path);
const validText = (value: unknown) => typeof value === 'string' || value === null;
const sizeOf = (batch: Batch) => batch.changes.reduce((sum, c) => sum + (c.before?.length ?? 0) + (c.after?.length ?? 0), 0);

function checkBatch(root: string, batch: Batch) {
	const paths = new Set<string>();
	const check = (path: string) => {
		if (!isVisibleVaultRelativePath(path) || !(isNovelPath(root, path) || isRecordPath(root, path))
			|| paths.has(path) || !path.startsWith(root + '/')) throw new Error('无法识别本书的写入目标，未修改任何文件。');
		paths.add(path);
	};
	if (!batch.id || !Array.isArray(batch.changes) || !batch.changes.length) throw new Error('没有可写入的改动。');
	for (const item of batch.changes) {
		check(item.path);
		if (!validText(item.before) || !validText(item.after) || (item.before === item.after && !item.to)
			|| item.path === novelMetadataPath(root) && (item.to || item.after === null || item.before === null)) {
			throw new Error('写入记录无效。');
		}
		if (item.to) {
			check(item.to);
			if (item.before === null || item.after === null || item.to === novelMetadataPath(root)) throw new Error('文件移动记录无效。');
		}
	}
}

export function batchDigest(batch: Batch): string {
	return novelFingerprint(JSON.stringify(batch.changes.map(change => [change.path, change.to, change.before, change.after])));
}

function restrictBatch(batch: Batch, changes: Change[]): Batch {
	const paths = new Set(changes.map(item => item.to ?? item.path));
	const rows = batch.adoption?.rows.filter(row => paths.has(row.path));
	return {...batch, changes, adoption: batch.adoption && rows?.length ? {...batch.adoption, rows} : undefined};
}

/** A partially completed undo consumes only the restored paths of its original batch. */
function remainingUndo(prior: Batch, restored: Change[]): Batch | undefined {
	const reversed = new Map(restored.map(item => [item.path, item]));
	const changes = prior.changes.flatMap(item => {
		const done = reversed.get(item.to ?? item.path);
		if (!done) return [item];
		// The old bytes have been restored, but the reverse rename has not happened yet.
		if (item.to && !done.to) return [{...item, after: done.after}];
		return [];
	});
	return changes.length ? restrictBatch(prior, changes) : undefined;
}

/** The pending file is flushed *before* the first Vault change. The actual files are the commit checkpoints. */
export class NovelJournal {
	private state: JournalData = {recent: [], accepted: []};

	constructor(private readonly root: string, private readonly drive: NovelDrive, private readonly slot: PrivateSlot) {}

	get data(): Readonly<JournalData> { return this.state; }

	async load() {
		const state = await this.slot.read();
		if (state === undefined) return;
		if (!state || typeof state !== 'object' || !('recent' in state) || !Array.isArray(state.recent)
			|| !('accepted' in state) || !Array.isArray(state.accepted)) throw new Error('小说写入日志格式无效。');
		const data = state as JournalData;
		if (data.pending) checkBatch(this.root, data.pending);
		for (const batch of data.recent) checkBatch(this.root, batch);
		this.state = data;
	}

	private async save(next: JournalData) {
		await this.slot.save(next);
		this.state = next;
	}

	private async inspect(item: Change): Promise<Checkpoint> {
		const current = await this.drive.read(item.path);
		if (!item.to) return current === item.before ? 'before' : current === item.after ? 'after' : 'conflict';
		const destination = await this.drive.read(item.to);
		if (current === null && destination === item.after) return 'after';
		if (destination !== null) return 'conflict';
		if (current === item.before) return 'before';
		return current === item.after ? 'patched' : 'conflict';
	}

	async checkpoints(): Promise<Checkpoint[]> {
		return Promise.all((this.state.pending?.changes ?? []).map(item => this.inspect(item)));
	}

	async commit(batch: Batch): Promise<void> {
		const {pending, recent, accepted} = this.state;
		if (pending) throw new Error('请先处理上次未完成的写入。');
		if (recent.some(b => b.id === batch.id) || accepted.some(a => a.commit === batch.id)) return;
		checkBatch(this.root, batch);
		if (batch.adoption) {
			const {card, branch, rows} = batch.adoption;
			if (accepted.some(a => a.card === card && (a.branch !== branch || a.rows.some(r => rows.some(next => r.index === next.index))))) {
				throw new Error('已采纳另一个方案或当前项，请刷新后重试。');
			}
		}
		for (const change of batch.changes) {
			if (await this.inspect(change) !== 'before') throw different(change.path);
		}
		await this.save({...this.state, pending: batch});
		await this.resume();
	}

	private async apply(item: Change, checkpoint: Checkpoint) {
		if (checkpoint === 'conflict') throw different(item.path);
		if (checkpoint === 'after') return;
		if (checkpoint === 'before' && item.before !== item.after) {
			await this.drive.change(item.path, item.before, item.after);
		}
		if (item.to) await this.drive.move(item.path, item.to, item.after!);
		if (await this.inspect(item) !== 'after') throw different(item.to ?? item.path);
	}

	async resume(): Promise<void> {
		const batch = this.state.pending;
		if (!batch) return;
		for (const item of batch.changes) await this.apply(item, await this.inspect(item));
		for (const item of batch.changes) if (await this.inspect(item) !== 'after') throw different(item.path);
		await this.finish(batch);
	}

	/** Discard a stranded pending plan without silently forgetting successfully written items. */
	async keepWritten(): Promise<void> {
		const batch = this.state.pending;
		if (!batch) return;
		const checkpoints = await this.checkpoints();
		const changes = batch.changes.flatMap((item, index) => {
			if (checkpoints[index] === 'after') return [item];
			// A stopped rename may already have patched the source note. Retain its undo information.
			if (checkpoints[index] === 'patched') return [{...item, to: undefined}];
			return [];
		});
		if (!changes.length) return this.save({...this.state, pending: undefined});
		const prior = batch.undoOf && this.state.recent.find(b => b.id === batch.undoOf);
		await this.finish(restrictBatch(batch, changes), prior ? remainingUndo(prior, changes) : undefined);
	}

	private async finish(batch: Batch, remaining?: Batch): Promise<void> {
		const {recent, accepted} = this.state;
		const next = [batch, ...(remaining ? [remaining] : []), ...recent.filter(b => b.id !== batch.undoOf)];
		// Bound the byte-heavy undo snapshots, not the field provenance or private results.
		let length = 0;
		const saved = next.slice(0, 30).filter((b, i) => {
			length += sizeOf(b);
			return i === 0 || b === remaining || length < 8_000_000;
		});
		const receipts = accepted.filter(a => a.commit !== batch.undoOf);
		if (remaining?.adoption) receipts.push({...remaining.adoption, commit: remaining.id, at: remaining.at});
		if (batch.adoption) receipts.push({...batch.adoption, commit: batch.id, at: batch.at});
		await this.save({recent: saved, accepted: receipts, pending: undefined});
	}

	async undo(id: string): Promise<void> {
		const prior = this.state.recent.find(b => b.id === id);
		if (!prior || prior.undoOf) throw new Error('此版本已撤销或不在近期恢复记录中。');
		const changes: Change[] = prior.changes.slice().reverse().map(item => ({
			path: item.to ?? item.path, to: item.to ? item.path : undefined, before: item.after, after: item.before,
		}));
		await this.commit({...makeBatch('撤销 · ' + prior.label, changes), undoOf: prior.id});
	}

	async clear() {
		if (this.state.pending) throw new Error('请先处理上次未完成的写入。');
		await this.save({recent: [], accepted: []});
	}
}
