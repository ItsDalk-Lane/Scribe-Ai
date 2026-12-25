import { randomUUID } from 'node:crypto';
import { setTimeout, clearTimeout } from 'node:timers';
import { currentNote, stepKind, type NovelBook, type NovelNote, type NovelStep } from './model';
import { BookEdit } from './edit';
import { readBook, type Snapshot } from './library';
import { NovelJournal, type Batch } from './journal';
import { NovelQueue, type NovelDrive, type NovelStorage, type PrivateSlot } from './storage';
import { checkConfirmed, confirmations, type Confirmations } from './progress';
import { planAdoption } from './adopt';
import type { CardEdits, Conversation, NovelCard } from './cards';

export interface Draft {
	id: string;
	field: string;
	before: string;
	value: string;
}

interface DeskState {
	step: NovelStep;
	last: Record<string, string>;
	sessions: Conversation[];
	session: string;
	cards: NovelCard[];
	confirmed: Confirmations;
}

function conversation(): Conversation {
	return {id: randomUUID(), title: '', draft: '', refs: [], attachments: []};
}

function restore(raw: unknown, book: NovelBook): DeskState {
	if (raw === undefined) {
		const first = conversation();
		return {step: 1, last: {}, sessions: [first], session: first.id, cards: [], confirmed: confirmations(book)};
	}
	const data = raw as DeskState;
	if (!data || !Array.isArray(data.cards) || !Array.isArray(data.sessions) || !data.sessions.some(s => s.id === data.session)
		|| !data.last || !data.confirmed || !Number.isInteger(data.step) || !stepKind[data.step]
		|| data.cards.some(c => c.bookId !== book.id || !Array.isArray(c.sources) || !Array.isArray(c.alts) || !c.request)) {
		throw new Error('本书的助手记录无法读取，未覆盖原文件。');
	}
	return {...data, cards: data.cards.map(c => c.status === 'running' ? {...c, status: 'interrupted', alts: []} : c)};
}

function mergeDrafts(book: NovelBook, drafts: readonly Draft[]): NovelBook {
	if (!drafts.length) return book;
	return {...book, notes: book.notes.map(n => {
		const changes = drafts.filter(d => d.id === n.id);
		if (!changes.length) return n;
		return {...n, fields: {...n.fields, ...Object.fromEntries(changes.map(d => [d.field, d.value]))}};
	})};
}

const textOf = (note: NovelNote | undefined, key: string) => note?.fields[key] ?? '';
export const messageOf = (e: unknown) => e instanceof Error ? e.message : '操作未完成，请稍后重试。';

function unwrittenDrafts(book: NovelBook, drafts: Draft[]) {
	return drafts.filter(draft => {
		const note = book.notes.find(n => n.id === draft.id);
		return !note || textOf(note, draft.field) !== draft.value;
	});
}

/** Per-view controller. The single queue is the only publisher of this book's changes. */
export class NovelDesk {
	private readonly queue = new NovelQueue();
	private readonly slot: PrivateSlot;
	private readonly recovery: PrivateSlot;
	readonly journal: NovelJournal;
	private readonly listeners = new Set<() => void>();
	private revision = 0;
	private autosave?: ReturnType<typeof setTimeout>;
	private memo?: ReturnType<typeof setTimeout>;
	private checkpoint?: ReturnType<typeof setTimeout>;
	private reloading?: ReturnType<typeof setTimeout>;
	private composing = false;
	private disposed = false;
	private writing = 0;
	private needsSave = false;
	private savedVersion = 0;
	private privateVersion = 0;
	private data!: DeskState;
	private drafts: Draft[] = [];
	private snapshot: Snapshot;
	private cached?: {base: Snapshot; confirmed: Confirmations; checked: NovelBook; drafts?: Draft[]; display?: NovelBook};
	save: 'saved' | 'dirty' | 'saving' | 'error' = 'saved';
	error = '';
	recovered = false;

	private constructor(readonly drive: NovelDrive, storage: NovelStorage, base: Snapshot) {
		const {book: {root, id}} = base;
		this.snapshot = base;
		this.slot = storage(root, id, 'desk');
		this.recovery = storage(root, id, 'recovery');
		this.journal = new NovelJournal(root, drive, storage(root, id, 'journal'));
	}

	static async open(drive: NovelDrive, storage: NovelStorage, root: string) {
		const base = await readBook(drive, root);
		const desk = new NovelDesk(drive, storage, base);
		const [state, pending] = await Promise.all([desk.slot.read(), desk.recovery.read(), desk.journal.load()]);
		desk.data = restore(state, base.book);
		if (pending !== undefined && (!Array.isArray(pending) || pending.some((d: Draft) => typeof d.id !== 'string'
			|| typeof d.before !== 'string' || typeof d.value !== 'string' || typeof d.field !== 'string'))) throw new Error('本书草稿无法恢复。');
		desk.drafts = unwrittenDrafts(base.book, pending as Draft[] | undefined ?? []);
		if (desk.drafts.length) {
			desk.recovered = true;
			desk.save = 'dirty';
		}
		return desk;
	}

	get base(): Snapshot { return this.snapshot; }
	get state(): Readonly<DeskState> { return this.data; }
	get book(): NovelBook {
		const {confirmed} = this.data;
		if (!this.cached || this.cached.base !== this.snapshot || this.cached.confirmed !== confirmed) {
			this.cached = {base: this.snapshot, confirmed, checked: checkConfirmed(this.snapshot.book, confirmed)};
		}
		if (!this.cached.display || this.drafts !== this.cached.drafts) {
			this.cached.display = mergeDrafts(this.cached.checked, this.drafts);
			this.cached.drafts = this.drafts;
		}
		return this.cached.display;
	}
	get session(): Conversation { return this.data.sessions.find(c => c.id === this.data.session)!; }
	get active(): NovelNote | undefined { return currentNote(this.book, this.data.step, this.data.last[stepKind[this.data.step]]); }
	// A live autosave also has a journal entry. Keep accepting keystrokes until it actually fails.
	private get interrupted() { return !!this.journal.data.pending && !this.needsSave; }
	get needsRecovery() { return this.writing === 0 && this.interrupted; }
	get busy() { return this.writing > 0 || this.interrupted || this.recovered; }
	get dirty() { return this.drafts.length > 0; }
	get pendingDrafts(): readonly Draft[] { return this.drafts; }
	getVersion = () => this.revision;
	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	};

	private notify() {
		this.revision++;
		for (const listener of this.listeners) listener();
	}

	report = (error: unknown) => {
		this.error = error ? messageOf(error) : '';
		this.notify();
	};

	private update(patch: Partial<DeskState>, delay = 250) {
		this.data = {...this.data, ...patch};
		this.privateVersion++;
		this.notify();
		if (this.disposed) return;
		clearTimeout(this.memo);
		this.memo = setTimeout(() => {
			void this.queue.run(() => this.persist()).catch(this.report);
		}, delay);
	}

	private async persist() {
		if (this.savedVersion === this.privateVersion) return;
		const rev = this.privateVersion;
		await this.slot.save(this.data);
		this.savedVersion = rev;
	}

	persistHistory() { return this.queue.run(() => this.persist()); }

	navigate(step: NovelStep, id?: string) {
		const kind = stepKind[step];
		const note = currentNote(this.book, step, id ?? this.data.last[kind]);
		this.update({step, last: note ? {...this.data.last, [kind]: note.id} : this.data.last});
	}

	changeSession(id?: string) {
		if (id) {
			if (this.data.sessions.some(c => c.id === id)) this.update({session: id});
			return;
		}
		const next = conversation();
		this.update({session: next.id, sessions: [next, ...this.data.sessions]});
	}

	updateSession(patch: Partial<Omit<Conversation, 'id'>>) {
		this.update({sessions: this.data.sessions.map(c => c.id === this.data.session ? {...c, ...patch} : c)});
	}

	putCard(card: NovelCard) {
		if (this.disposed || card.bookId !== this.book.id) return;
		this.update({cards: [card, ...this.data.cards.filter(c => c.id !== card.id)]});
	}

	patchCard(id: string, edits: CardEdits) {
		this.update({cards: this.data.cards.map(c => c.id === id && c.status !== 'running' ? {...c, ...edits} : c)});
	}

	deleteCard(id: string) {
		this.update({cards: this.data.cards.filter(c => c.id !== id || c.status === 'running')});
	}

	edit(id: string, field: string, value: string, composing = false) {
		if (this.disposed || this.interrupted || this.recovered) return;
		const note = this.snapshot.book.notes.find(n => n.id === id);
		if (!note || note.readOnly || this.snapshot.book.readOnly) throw new Error('该笔记暂不可编辑。');
		const prior = this.drafts.find(d => d.id === id && d.field === field);
		const before = prior?.before ?? textOf(note, field);
		this.drafts = this.drafts.filter(d => d !== prior);
		if (value !== before || this.needsSave) this.drafts.push({id, field, value, before});
		this.composing = composing;
		this.save = this.dirty ? 'dirty' : 'saved';
		clearTimeout(this.autosave);
		clearTimeout(this.checkpoint);
		this.checkpoint = setTimeout(() => {
			void this.queue.run(() => this.recovery.save(this.drafts)).catch(this.report);
		}, 200);
		if (!composing && this.dirty) this.autosave = setTimeout(() => {
			void this.flush().catch(this.report);
		}, 650);
		this.notify();
	}

	/** A Vault event never discards an in-progress form. It triggers a three-way comparison at save time. */
	changed(path: string) {
		if (this.disposed || !path.startsWith(this.snapshot.book.root + '/')) return;
		clearTimeout(this.reloading);
		this.reloading = setTimeout(() => {
			void this.queue.run(() => this.refresh()).catch(this.report);
		}, 450);
	}

	private async refresh() {
		const next = await readBook(this.drive, this.snapshot.book.root, this.snapshot);
		if (next.book.id !== this.snapshot.book.id) throw new Error('项目标识发生变化，请回书架重新打开。');
		if (this.snapshot !== next) {
			this.snapshot = next;
			this.notify();
		}
		return this.snapshot;
	}

	private async publish(batch: Batch, final?: Snapshot) {
		if (!batch.changes.length) return;
		await this.journal.commit(batch);
		this.snapshot = final ?? await readBook(this.drive, this.snapshot.book.root);
		this.update({confirmed: confirmations(this.snapshot.book)});
		await this.persist();
	}

	private ready() {
		if (this.journal.data.pending) throw new Error('有中断的写入，请先完成恢复。');
		if (this.recovered) throw new Error('有尚未保存的手稿，请先核对草稿。');
		if (this.composing) throw new Error('请完成输入后再保存。');
	}

	private withCheckedProgress(): Snapshot {
		return {...this.snapshot, diskStatus: this.snapshot.book.status, book: checkConfirmed(this.snapshot.book, this.data.confirmed)};
	}

	private async saveDrafts(expected?: Snapshot) {
		this.ready();
		if (!this.dirty) return;
		this.save = 'saving';
		this.needsSave = true;
		this.notify();
		const drafts = this.drafts;
		try {
			await this.recovery.save(drafts);
			await this.refresh();
			if (expected && expected !== this.snapshot) throw new Error('原文已变化，请核对草稿后重新操作。');
			const edit = new BookEdit(this.withCheckedProgress());
			for (const d of drafts) {
				const note = edit.note(d.id);
				const text = textOf(note, d.field);
				if (text === d.value) continue;
				if (text !== d.before) throw new Error('原文有新修改。工作台已保留两份内容，请核对后再保存。');
				edit.field(d.id, d.field, d.value);
			}
			const {batch, final} = edit.plan('手写');
			await this.publish(batch, final);
			this.drafts = this.drafts.filter(d => !drafts.includes(d)).map(d => {
				if (!drafts.some(saved => saved.id === d.id && saved.field === d.field)) return d;
				return {...d, before: textOf(this.snapshot.book.notes.find(n => n.id === d.id), d.field)};
			});
			await this.recovery.save(this.drafts);
			this.save = this.dirty ? 'dirty' : 'saved';
			this.error = '';
		} catch (error) {
			this.save = 'error';
			throw error;
		} finally {
			this.needsSave = false;
			this.notify();
		}
	}

	flush() {
		clearTimeout(this.autosave);
		return this.queue.run(async () => {
			await this.saveDrafts();
			await this.persist();
		});
	}

	/** Refresh immediately before model dispatch or navigation, never at the cost of overwriting an active draft. */
	sync() {
		return this.queue.run(async () => {
			await this.saveDrafts();
			await this.refresh();
			return this.withCheckedProgress();
		});
	}

	verify() {
		return this.queue.run(async () => {
			if (this.disposed || this.dirty || this.busy) return undefined;
			const latest = await this.refresh();
			return this.dirty || this.disposed ? undefined : latest.book;
		});
	}

	private exclusive<T>(action: () => Promise<T>): Promise<T> {
		this.writing++;
		this.notify();
		return this.queue.run(action).finally(() => {
			this.writing--;
			this.notify();
		});
	}

	apply<T>(label: string, change: (edit: BookEdit) => T) {
		const seen = this.snapshot;
		return this.exclusive(async () => {
			if (await this.refresh() !== seen) throw new Error('操作期间原文已变化，请重新核对。');
			await this.saveDrafts(seen);
			const before = this.snapshot;
			await this.refresh();
			if (this.snapshot !== before || seen.book.id !== before.book.id) throw new Error('操作期间文件已变化，请检查最新内容后重试。');
			const edit = new BookEdit(this.withCheckedProgress());
			const result = change(edit);
			const {batch, final} = edit.plan(label);
			await this.publish(batch, final);
			return result;
		});
	}

	accept(id: string, digest: string) {
		return this.exclusive(async () => {
			await this.saveDrafts();
			await this.refresh();
			const card = this.data.cards.find(c => c.id === id);
			if (!card) throw new Error('已找不到此候选。');
			const {batch, final, preview} = planAdoption(this.withCheckedProgress(), card, this.journal.data.accepted);
			if (preview.digest !== digest) throw new Error('采纳内容或来源已变化，请重新核对预览。');
			await this.persist();
			await this.publish(batch, final);
			return batch.adoption?.rows[0]?.id;
		});
	}

	undo(commit: string) {
		return this.exclusive(async () => {
			await this.saveDrafts();
			await this.refresh();
			await this.journal.undo(commit);
			await this.refresh();
			this.update({confirmed: confirmations(this.snapshot.book)});
		});
	}

	resolvePending(action: 'resume' | 'keep') {
		return this.exclusive(async () => {
			if (!this.journal.data.pending) return;
			if (action === 'resume') await this.journal.resume();
			else await this.journal.keepWritten();
			if (this.dirty) this.recovered = true;
			await this.refresh();
			// A later flush (e.g. returning to the shelf) must never reapply items the author left unwritten.
			this.drafts = unwrittenDrafts(this.snapshot.book, this.drafts);
			this.recovered = this.dirty;
			this.save = this.dirty ? 'dirty' : 'saved';
			this.update({confirmed: confirmations(this.snapshot.book)});
			await this.recovery.save(this.drafts);
			this.error = '';
		});
	}

	resolveDraft(action: 'discard' | 'retry' | 'replace', reviewed?: Snapshot) {
		return this.exclusive(async () => {
			await this.refresh();
			if (action === 'replace' && reviewed !== this.snapshot) throw new Error('原文又有改动，请重新核对。');
			if (action === 'discard') this.drafts = [];
			if (action === 'replace') {
				this.drafts = this.drafts.map(d => ({...d, before: textOf(this.snapshot.book.notes.find(n => n.id === d.id), d.field)}));
			}
			this.recovered = false;
			this.composing = false;
			await this.recovery.save(this.drafts);
			if (this.dirty) await this.saveDrafts();
			this.save = 'saved';
			this.error = '';
		});
	}

	clearHistory() {
		return this.exclusive(async () => {
			await this.saveDrafts();
			const next = conversation();
			this.update({cards: [], sessions: [next], session: next.id});
			await this.persist();
			await this.journal.clear();
		});
	}

	async close() {
		this.disposed = true;
		for (const timer of [this.memo, this.reloading, this.checkpoint, this.autosave]) clearTimeout(timer);
		await this.queue.run(async () => {
			try {
				// A failed, interrupted or unconfirmed recovery must never silently replace an external edit on close.
				if (this.dirty) await this.recovery.save(this.drafts);
				if (!this.composing && !this.busy && this.save !== 'error') await this.saveDrafts();
			} finally {
				await this.persist();
			}
		});
		this.listeners.clear();
	}
}
