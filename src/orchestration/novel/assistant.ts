import { randomUUID } from 'node:crypto';
import type { ScribeServices } from '../../types';
import { novelChanged, prepareNovel, runNovel, type NovelPlan, type NovelRequest, type NovelSearch } from './ai';
import { novelSources } from './ai/context';
import { planTargets } from './ai/targets';
import { startCard, type NovelCard } from './cards';
import { messageOf, type NovelDesk } from './desk';
import { novelFingerprint } from './format/schema';
import type { NovelBook } from './model';

function stamp(book: NovelBook) {
	return novelFingerprint(JSON.stringify([book.root, book.id, book.title, book.status[9] === 'skip',
		book.notes.slice().sort((a, b) => a.id.localeCompare(b.id)).map(n => [n.id, n.path, n.version, n.order, n.links])]));
}

type History = NonNullable<NovelRequest['history']>;

function endsWith(history: History, previous: History) {
	const start = history.length - previous.length;
	return start >= 0 && previous.every((turn, i) =>
		history[start + i]?.role === turn.role && history[start + i]?.text === turn.text);
}

function discussion(desk: NovelDesk, book: NovelBook, request: NovelRequest): History {
	const candidates = desk.state.cards.filter(card => {
		const prior = card.request;
		return card.session === desk.state.session && card.status === 'complete' && card.bookId === book.id
			&& prior.mode === 'discuss' && prior.step === request.step && prior.noteId === request.noteId && prior.pov === request.pov
			&& !card.rejected && !card.usedSearch && !card.sources.some(s => s.source === 'retrieved');
	});
	if (!candidates.length) return [];
	// A new scene may narrow the inferred viewpoint without changing any of the old sources.
	// An independent attachment (e.g. earlier book-wide feedback) has no verifiable field here.
	const allowed = request.step === 9 || request.step === 10
		? new Map(novelSources(book, request, planTargets(book, request)).sources.map(s => [s.id, s])) : undefined;
	const history: History = [];
	for (const card of candidates.reverse()) {
		if (allowed) {
			if (card.request.all || card.sources.some(s => {
				const now = allowed.get(s.id);
				return !s.noteId || !now || now.version !== s.version || now.text !== s.text;
			})) continue;
			// Discard derived replies too when an earlier turn was rejected, removed or lost visibility.
			if (!endsWith(history, card.history ?? [])) continue;
		} else if (novelChanged(book, card.sources).length) continue;
		history.push({role: 'user', text: card.request.hint ?? ''}, {role: 'assistant', text: card.text});
		if (history.length > 12) history.splice(0, 2);
	}
	return history;
}

export interface Preview {
	plan: NovelPlan;
	session: string;
	stamp: string;
	search?: NovelSearch;
}

/** The model only sees the explicitly reviewed materials. This controller has no API to save into a note. */
export class NovelAssistant {
	private task?: AbortController;
	private approved?: Preview;
	private inProgress?: Promise<void>;

	constructor(readonly desk: NovelDesk, readonly services: ScribeServices) {}

	get running() { return !!this.task; }

	async preview(input: NovelRequest, search?: NovelSearch, withHistory = true): Promise<Preview> {
		this.approved = undefined;
		if (this.task) throw new Error('请等待本次生成完成，或先停止。');
		const {book} = await this.desk.sync();
		const {settings, communication: {models}} = this.services;
		if (input.retrieved?.length && (!search || !await search.verify(book, input))) {
			throw new Error('检索范围或授权已经变化，请重新搜索。');
		}
		const request: NovelRequest = {...input, history: withHistory && input.mode === 'discuss' ? discussion(this.desk, book, input) : []};
		const plan = prepareNovel(book, request, settings, models);
		const preview = {plan, stamp: stamp(book), session: this.desk.state.session, search};
		this.approved = preview;
		return preview;
	}

	generate(preview: Preview, onStart: (id: string) => void) {
		if (this.task || preview !== this.approved || preview.session !== this.desk.state.session) {
			throw new Error('该预览已失效，请重新核对。');
		}
		this.approved = undefined;
		const controller = new AbortController();
		this.task = controller;
		this.inProgress = this.perform(preview, onStart, controller.signal).finally(() => {
			this.task = undefined;
			this.inProgress = undefined;
		});
		return this.inProgress;
	}

	private async perform(preview: Preview, onStart: (id: string) => void, signal: AbortSignal) {
		const {desk, services} = this;
		const {plan, search, session} = preview;
		const {settings, communication: {models}} = services;
		let card: NovelCard = startCard(plan, session, randomUUID());
		let lastUpdate = 0;
		let lastFlush = Date.now();
		const publish = (patch: Partial<NovelCard>) => {
			card = {...card, ...patch};
			desk.putCard(card);
		};
		const verify = async () => {
			const book = await desk.verify();
			if (!book || signal.aborted || stamp(book) !== preview.stamp || novelChanged(book, plan.sources).length) return false;
			if (desk.state.session !== session || plan.history?.length && !endsWith(discussion(desk, book, plan.request), plan.history)) return false;
			if (plan.request.retrieved?.length && !await search?.verify(book, plan.request)) return false;
			return !signal.aborted && !desk.dirty && !desk.busy;
		};
		desk.putCard(card);
		onStart(card.id);
		try {
			await desk.persistHistory();
			const result = await runNovel(plan, settings, models, {
				signal, verify,
				onDispatch: () => publish({dispatched: Date.now()}),
				onText: text => {
					const now = Date.now();
					card = {...card, text, firstToken: card.firstToken ?? now};
					if (now - lastUpdate >= 60) {
						lastUpdate = now;
						desk.putCard(card);
					}
					if (now - lastFlush >= 1500) {
						lastFlush = now;
						void desk.persistHistory().catch(desk.report);
					}
				},
				onUsage: usage => { card = {...card, usage}; },
			});
			signal.throwIfAborted();
			publish({...result, status: 'complete', ended: Date.now()});
		} catch (error) {
			publish({status: signal.aborted ? 'cancelled' : 'error', error: signal.aborted ? undefined : messageOf(error),
				ended: Date.now(), alts: []});
		}
		await desk.persistHistory();
	}

	stop() { this.task?.abort(); }

	async dispose() {
		this.stop();
		this.approved = undefined;
		await this.inProgress;
	}
}
