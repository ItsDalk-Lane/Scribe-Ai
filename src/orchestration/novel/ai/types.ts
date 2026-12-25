import type { ModelUsageReceipt, QueuedModelDestination } from '../../../types';
import type { NovelKind, NovelSelection, NovelStep } from '../model';

export type NovelMode = 'assist' | 'full' | 'discuss' | 'review' | 'memory';
export type NovelTool = 'polish' | 'ideas' | 'titles' | 'synopsis' | 'twist' | 'blurb' | 'motive' | 'conflict' | 'growth'
	| 'plot' | 'cause' | 'pace' | 'perspective' | 'motivation' | 'backstory' | 'detail' | 'clues' | 'branches'
	| 'profile' | 'voice' | 'traits' | 'scenes' | 'events' | 'beats' | 'dialogue' | 'foreshadow' | 'continue' | 'rewrite'
	| 'describe' | 'expand' | 'brainstorm' | 'review' | 'shorten' | 'world' | 'rules' | 'impact';

/** References point to the current book. An excerpt has to match its source field. */
export interface NovelRef {
	noteId: string;
	field: string;
	text?: string;
	version?: string;
	bookId?: string;
	label?: string;
}

export interface NovelRequest {
	step: NovelStep;
	mode: NovelMode;
	tool?: NovelTool;
	noteId?: string;
	field?: string;
	selection?: NovelSelection;
	hint?: string;
	count?: number;
	all?: boolean;
	ids?: string[];
	newCount?: number;
	fillOnly?: boolean;
	/** Extract a new, separately confirmed fact without replacing the chapter's summary. */
	newFact?: boolean;
	refs?: NovelRef[];
	retrieved?: NovelRef[];
	/** Explicit excerpts from a discussion or draft. They are never treated as confirmed facts. */
	attachments?: { label: string; text: string; bookId?: string }[];
	history?: { role: 'user' | 'assistant'; text: string }[];
	/** ID of the point-of-view character. */
	pov?: string;
	/** Source IDs removed by the author in the preview. */
	exclude?: string[];
	creative?: 'safe' | 'balanced' | 'bold';
	category?: string;
	model?: { providerId: string; model: string };
}

export interface NovelSource {
	id: string;
	noteId: string;
	field: string;
	version: string;
	label: string;
	text: string;
	source: 'target' | 'manual' | 'linked' | 'retrieved' | 'guide' | 'memory';
}

export interface NovelRow {
	bookId: string;
	noteId: string;
	kind: NovelKind;
	field: string;
	label: string;
	before: string;
	value: string;
	version: string;
	create: boolean;
	op: 'set' | 'replace' | 'insert';
	selection?: NovelSelection;
	/** The source chapter for extracted story records. */
	chapterId?: string;
}

export interface NovelPlan {
	bookId: string;
	request: NovelRequest;
	/** Only conversation turns fitting this request's input budget. */
	history?: NovelRequest['history'];
	/** Resolved from the linked scenes or from the author's explicit choice. */
	viewpoints?: string[];
	/** Present only for an explicit book-wide, read-only review. Counts reflect budgeted materials. */
	coverage?: { chapters: number; full: number; excerpts: number; records: number };
	sources: NovelSource[];
	omitted: string[];
	receiver: QueuedModelDestination;
	inputTokens: number;
	maxTokens: number;
	/** Immutable write addresses decided by the application before requesting content. */
	targets: Omit<NovelRow, 'value'>[];
}

export interface NovelHooks {
	signal: AbortSignal;
	verify: (plan: NovelPlan) => Promise<boolean>;
	/** Cumulative preview only. No row is accepted until the response has passed validation. */
	onText?: (text: string) => void;
	onUsage?: (receipt: ModelUsageReceipt) => void;
	onDispatch?: () => void;
}

export interface NovelResult {
	text: string;
	alts: { label: string; rows: NovelRow[] }[];
	usage?: ModelUsageReceipt;
}
