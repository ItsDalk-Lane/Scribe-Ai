import { objectSchema, type InferSchema } from '../defineTool';

const text = { type: 'string' } as const;
const count = { type: 'integer', minimum: 0 } as const;
const flag = { type: 'boolean' } as const;
const yes = { const: true } as const;
const strings = { type: 'array', items: text } as const;
const position = objectSchema({ x: { type: 'number' }, y: { type: 'number' } }, ['x', 'y']);
const frameLayout = objectSchema({ direct: count, measured: count, intersectingViewport: count }, ['direct', 'measured', 'intersectingViewport']);
const selectorHints = { type: 'array', items: objectSchema({ selector: text, seen: count, avgChars: count, numericOnly: yes },
	['selector', 'seen', 'avgChars']) } as const;
const controls = { type: 'array', items: objectSchema({ ref: text, role: text, label: text, state: text, target: text }, ['ref', 'role']) } as const;
const frames = { type: 'array', items: objectSchema({ frame: { type: 'integer' }, name: text, url: text }, ['frame', 'name', 'url']) } as const;
const snapshot = objectSchema({
	source: text, title: text, selectorHints, viewport: position, frameLayout, controls, text: strings,
	nextControlOffset: count, nextTextOffset: count, limited: flag,
}, ['source', 'title', 'viewport', 'controls', 'text']);
const catalog = objectSchema({ catalogId: text, count, firstUrl: text }, ['catalogId', 'count', 'firstUrl']);
const pages = [
	objectSchema({ tab: text, catalog, snapshot, frames }, ['tab', 'snapshot']),
	objectSchema({ tab: text, catalog, source: text, selectorHints, frameLayout, limited: flag }, ['tab', 'source']),
] as const;

const options = objectSchema({
	options: { type: 'array', items: objectSchema({ label: text, selected: flag, disabled: flag }, ['label', 'selected', 'disabled']) },
	nextOptionOffset: count,
}, ['options']);
const screenshot = objectSchema({ tab: text, source: text, screenshot: text,
	image: objectSchema({ type: { const: 'image' }, mimeType: text, data: text }, ['type', 'mimeType', 'data']) },
['tab', 'source', 'screenshot', 'image']);

export const observation = {
	oneOf: [
		objectSchema({ tabs: { type: 'array', items: objectSchema({ tab: text, origin: text, title: text, url: text, headless: yes },
			['tab', 'origin', 'title', 'url']) } }, ['tabs']),
		options, screenshot, ...pages,
	],
} as const;
export type OptionPage = InferSchema<typeof options>;
export function renderObservation(value: InferSchema<typeof observation>) {
	if (!('image' in value)) return JSON.stringify(value);
	const { image, ...page } = value;
	return Promise.resolve({ content: JSON.stringify(page), images: [image] });
}

export const actionResult = {
	oneOf: [
		...pages,
		objectSchema({ tab: text, needsAccess: yes, origin: text }, ['tab', 'needsAccess']),
		objectSchema({ tab: text, pending: text }, ['tab', 'pending']),
		objectSchema({ tab: text, closed: yes }, ['tab', 'closed']),
		objectSchema({
			tab: text, completed: count, total: count, scrollPosition: position, stopped: text,
			pending: text, origin: text, needsAccess: flag, snapshot, frames, source: text, viewport: position, title: text,
			changedControls: controls, removedControls: strings, addedText: strings, removedText: strings,
			frameLayout: { anyOf: [frameLayout, { type: 'null' }] }, changed: flag, limited: flag,
		}, ['tab', 'completed', 'total']),
	],
} as const;
export type ScrollPosition = InferSchema<typeof position>;

const paging = {
	total: count, nextOffset: count, moreHeadings: flag,
	groupHeadings: { type: 'array', items: objectSchema({ first: count, last: count, heading: text }, ['first', 'last', 'heading']) },
} as const;
const entry = objectSchema({ url: text, title: text }, ['url', 'title']);
const fields = { type: 'object', additionalProperties: text } as const;
const page = objectSchema({
	selector: text, fields, trim: flag, rows: { type: 'array', items: fields }, source: text, title: text, sequence: count,
	count, characterCount: count, capturedAt: text, checksum: text, firstIsHeading: yes, ...paging,
}, ['selector', 'fields', 'trim', 'rows', 'source', 'title', 'count', 'characterCount', 'capturedAt', 'checksum']);
const summary = objectSchema({
	source: text, title: text, sequence: count, count, characterCount: count, checksum: text, capturedAt: text,
	textHash: text, rowsHash: text, savedTo: text, skipped: flag, total: count, nextOffset: count,
}, ['source', 'title', 'count', 'characterCount', 'checksum', 'capturedAt', 'rowsHash']);
const brief = objectSchema({ sequence: count, title: text, count, characterCount: count, skipped: flag }, ['title', 'count', 'characterCount']);
const completed = { type: 'array', items: { oneOf: [summary, brief] } } as const;
const counts = { type: 'array', items: count } as const;

export const extractionResult = {
	oneOf: [
		objectSchema({ source: text, count }, ['source', 'count']),
		objectSchema({ catalogId: text, source: text, count, ...paging, first: entry, last: entry }, ['catalogId', 'source', 'count', 'first']),
		page, summary,
		objectSchema({
			staged: yes, catalogId: text, start: count, count, paragraphs: counts, chars: counts, reused: count, verifiedLast: { type: ['boolean', 'null'] },
		}, ['staged', 'catalogId', 'count', 'paragraphs', 'chars', 'reused', 'verifiedLast']),
		objectSchema({ completed, firstFile: text, firstSource: text, verifiedLast: { type: ['boolean', 'null'] }, recheck: text },
			['completed', 'verifiedLast']),
		objectSchema({ staged: yes, catalogId: text, completed, failed: count, error: text, verifiedLast: { const: false } },
			['completed', 'error', 'failed']),
	],
} as const;
export type ExtractionResult = InferSchema<typeof extractionResult>;
export function renderExtraction(result: ExtractionResult) {
	const content = JSON.stringify(result);
	return 'failed' in result ? Promise.resolve({ content, isError: true }) : content;
}

export const mergeResult = objectSchema({
	savedTo: text, verifiedOutput: yes, start: count, count, characterCount: count, paragraphCount: count,
	lastPage: objectSchema({ sequence: count, reopened: yes, outputTailMatched: yes }, ['sequence', 'reopened', 'outputTailMatched']),
	minParagraphs: count, maxParagraphs: count, minChars: count, maxChars: count,
	duplicateCount: count, duplicateText: { type: 'array', items: counts }, warning: text, checksum: text,
}, ['savedTo', 'verifiedOutput', 'start', 'count', 'characterCount', 'paragraphCount', 'minParagraphs', 'maxParagraphs', 'minChars', 'maxChars', 'checksum']);

// 网页回执原本以 JSON 交付，保留空字符串、零、false 和 null，只省略未设置的可选字段。
export function presentFields<T extends object>(value: T): T {
	const fields = { ...value };
	for (const key in fields) if (fields[key] === undefined) delete fields[key];
	return fields;
}
