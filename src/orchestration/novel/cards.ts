import type { ModelUsageReceipt } from '../../types';
import type { NovelPlan, NovelRef, NovelRequest, NovelResult, NovelSource } from './ai/types';
import type { Adoption } from './journal';
import type { NovelNote, NovelStep } from './model';

export const sceneRelations = ['pov', 'cast', 'time', 'place', 'chapters'] as const;
export type SceneRelation = typeof sceneRelations[number];

/** Authored in the review UI, never parsed from a model response. */
export interface SceneChoice {
	/** A chapter addition travels with one checked row, so partial adoptions never replay it. */
	index: number;
	key: SceneRelation;
	sceneId: string;
	path?: string;
	version?: string;
	/** An explicit empty list means accepting changed text and releasing its previous binding. */
	targets: {id: string; path: string; version: string; name: string}[];
}

export function sceneTarget(key: SceneRelation, note: NovelNote) {
	if (key === 'chapters') return note.kind === 'chapter';
	if (key === 'pov' || key === 'cast') return note.kind === 'person';
	return note.kind === 'world' && note.fields.kind === (key === 'place' ? '地点' : '时间');
}

export function sceneReference(note: NovelNote) {
	return {id: note.id, path: note.path, version: note.version, name: note.fields.name ?? ''};
}

export type NovelRun = 'running' | 'complete' | 'error' | 'cancelled' | 'interrupted';

export interface NovelCard {
	id: string;
	bookId: string;
	session: string;
	request: NovelRequest;
	started: number;
	dispatched?: number;
	viewpoints?: string[];
	coverage?: NovelPlan['coverage'];
	ended?: number;
	firstToken?: number;
	status: NovelRun;
	error?: string;
	model: string;
	receiver: string;
	usedSearch?: boolean;
	history?: NovelRequest['history'];
	sources: NovelSource[];
	omitted: string[];
	inputTokens: number;
	text: string;
	usage?: ModelUsageReceipt;
	alts: NovelResult['alts'];
	branch: number;
	pinned?: boolean;
	rejected?: boolean;
	/** Per-alternative, per-row author corrections and checked rows. */
	edits?: Record<number, Record<number, string>>;
	selected?: Record<number, number[]>;
	sceneLinks?: Record<number, SceneChoice[]>;
}

export interface Conversation {
	id: string;
	title: string;
	draft: string;
	refs: NovelRef[];
	attachments: NonNullable<NovelRequest['attachments']>;
}

export interface AdoptionPreview {
	files: {path: string; to?: string; create: boolean}[];
	changed: string[];
	digest: string;
	error?: string;
}

export type Receipt = Adoption & {commit: string; at: number};
export type CardEdits = Partial<Pick<NovelCard, 'pinned' | 'rejected' | 'branch' | 'edits' | 'selected' | 'sceneLinks'>>;

export interface HistoryFilter {
	step?: NovelStep;
	noteId?: string;
	field?: string;
}

export function cardBranch(card: NovelCard) {
	return card.alts[card.branch];
}

export function cardValue(card: NovelCard, index: number) {
	return card.edits?.[card.branch]?.[index] ?? cardBranch(card)?.rows[index]?.value ?? '';
}

export function approvedIndexes(card: NovelCard, receipts: readonly Receipt[]) {
	return new Set(receipts.filter(a => a.card === card.id && a.branch === card.branch).flatMap(a => a.rows.map(row => row.index)));
}

export function checkedIndexes(card: NovelCard, receipts: readonly Receipt[]) {
	const accepted = approvedIndexes(card, receipts);
	const selected = card.selected?.[card.branch] ?? cardBranch(card)?.rows.map((_, i) => i) ?? [];
	return selected.filter(index => !accepted.has(index));
}

export function startCard(plan: NovelPlan, session: string, id: string): NovelCard {
	const {request, receiver} = plan;
	return {
		id, session, bookId: plan.bookId, request: {...request, history: undefined, retrieved: undefined},
		model: receiver.model, receiver: new URL(receiver.baseUrl).origin, status: 'running', started: Date.now(),
		viewpoints: plan.viewpoints, coverage: plan.coverage,
		sources: plan.sources, usedSearch: !!request.retrieved?.length, history: plan.history,
		omitted: plan.omitted, inputTokens: plan.inputTokens, text: '', alts: [], branch: 0,
	};
}
