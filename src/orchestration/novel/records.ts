import { novelFingerprint } from './format/schema';
import { marked, readMarkdown, scanSections, serialize, text, type Properties } from './format/markdown';
import type { NovelBook, NovelNote } from './model';

export const guideKeys = ['intent', 'focus', 'style'] as const;
export const memoryKeys = ['summary', 'state', 'hooks', 'evidence', 'knownBy'] as const;
const anchors = ['starts', 'learned', 'ends'] as const;
export const factKeys = ['when', ...anchors] as const;
const factSections = [...memoryKeys, 'when'] as const;
const labels = {
	intent: '创作意图', focus: '阶段要求', style: '文风', summary: '本章摘要',
	state: '人物、物品与地点变化', hooks: '伏笔与回收', evidence: '原文证据', knownBy: '人物知情范围',
	when: '故事发生时间',
};
const keyOf = (key: string) => 'scribe-' + key.toLowerCase();
const keysOf = (kind: string, fact: boolean) => kind === 'guide' ? guideKeys : fact ? factSections : memoryKeys;
const directory = '/70_工具/75_AI创作/';
const guide = '作者指导.md';
const factFile = (id: string) => '故事事实-' + novelFingerprint(id).slice(0, 24) + '.md';

export function isStoryFact(note: NovelNote): boolean {
	return note.kind === 'memory' && note.fields.fact === 'true';
}

// Only a unique chapter identity with a unique reading order can define an inclusive or exclusive boundary.
function chapterOrder(book: NovelBook, id: string): number {
	const chapter = book.notes.find(n => n.kind === 'chapter' && n.id === id);
	if (!chapter?.version || chapter.readOnly || !Number.isSafeInteger(chapter.order)
		|| book.notes.some(n => n !== chapter && n.kind === 'chapter' && (n.id === id || n.order === chapter.order))) return NaN;
	return chapter.order;
}

function factRange(book: NovelBook, chapterId: string, fields: Record<string, string>) {
	const source = chapterOrder(book, chapterId);
	if (!Number.isFinite(source)) return;
	// A blank start means the next chapter, including one the author has not created yet.
	const start = fields.starts ? chapterOrder(book, fields.starts) : source + 1;
	const learned = fields.learned ? chapterOrder(book, fields.learned) : start;
	const end = fields.ends ? chapterOrder(book, fields.ends) : Infinity;
	if (!(source < start && start <= learned && learned < end)) return;
	if (fields.ends && !fields.starts && !book.notes.some(n =>
		n.kind === 'chapter' && source < n.order && n.order < end && !n.readOnly)) return;
	return {start, learned, end};
}

export function validFactRange(book: NovelBook, chapterId: string, fields: Record<string, string>): boolean {
	return !!factRange(book, chapterId, fields);
}

function checkedRange(book: NovelBook, record: NovelNote) {
	const [chapter, ...extra] = record.links.chapters ?? [];
	if (chapter && !extra.length && record.fields.summary?.trim()) return factRange(book, chapter, record.fields);
	return undefined;
}

/** Explicit story facts have extra reading-order limits. The chapter summary uses the normal source checks. */
export function factVisible(book: NovelBook, record: NovelNote, currentChapter?: NovelNote, limited = false): boolean {
	if (!isStoryFact(record)) return true;
	if (!currentEvidence(book, record)) return false;
	const range = checkedRange(book, record);
	if (!range) return false;
	if (!currentChapter) return range.end === Infinity;
	const order = chapterOrder(book, currentChapter.id);
	return currentChapter.kind === 'chapter' && order === currentChapter.order
		&& order >= (limited ? range.learned : range.start) && order < range.end;
}

// Deliberately outside fields. The author-facing names are usable as prose, private IDs are not prompt material.
type Witness = [personId: string, name: string];
type StoryRecord = NovelNote & {witnesses?: Witness[]};
const namesIn = (note: NovelNote) => new Set((note.fields.knownBy ?? '').split(/[、，,；;\n]/u).map(s => s.trim()).filter(Boolean));

function bindWitnesses(book: NovelBook, note: NovelNote, previous?: StoryRecord): Witness[] {
	const result = new Map<string, string>();
	const people = book.notes.filter(n => n.kind === 'person');
	for (const name of namesIn(note)) {
		if (name === '未明确') continue;
		const prior = previous?.witnesses?.find(([, oldName]) => oldName === name);
		const matches = people.filter(p => p.fields.name === name || p.id === name);
		const person = matches.length === 1 ? matches[0] : undefined;
		// Reconfirming an unrelated fact must not transfer an earlier binding to a new namesake.
		if (prior && prior[0] !== person?.id) throw new Error('知情角色「' + name + '」已更名、重名或不存在，请重新核对姓名或填写人物标识。');
		if (person?.fields.name && !person.readOnly) result.set(person.id, person.fields.name);
	}
	return [...result];
}

/** A legacy name alone cannot authorize a viewpoint. Reconfirm the record to attach its identities. */
export function recordKnownBy(book: NovelBook, record: NovelNote, personId: string): boolean {
	const {witnesses}: StoryRecord = record;
	if (!witnesses || !recordIsCurrent(book, record)) return false;
	const person = book.notes.find(n => n.id === personId && n.kind === 'person');
	if (!person?.fields.name || person.readOnly || book.notes.some(n =>
		n.kind === 'person' && n !== person && n.fields.name === person.fields.name)) return false;
	const names = namesIn(record);
	return witnesses.some(([id, name]) => id === personId && (names.has(name) || names.has(id)));
}

export function isRecordPath(root: string, path: string): boolean {
	return path.startsWith(root + directory)
		&& /^(?:作者指导|(?:章节记录|故事事实)-[0-9a-f]{24})\.md$/u.test(path.slice((root + directory).length));
}

export function recordPath(book: NovelBook, chapterId?: string, factId?: string): string {
	if (factId && chapterId) return book.root + directory + factFile(factId);
	return book.root + directory + (chapterId ? '章节记录-' + novelFingerprint(chapterId).slice(0, 24) + '.md' : guide);
}

function digest(note: StoryRecord): string {
	const identities = note.witnesses === undefined ? [] : [note.witnesses];
	const timing = isStoryFact(note) ? ['fact', ...factKeys.map(k => note.fields[k] ?? '')] : [];
	return novelFingerprint(JSON.stringify([note.id, note.links.chapters, note.fields.sourceVersion,
		...memoryKeys.map(k => note.fields[k] ?? ''), ...identities, ...timing]));
}

function parseRecord(path: string, source: string): StoryRecord {
	const kind = path.endsWith('/' + guide) ? 'guide' : 'memory';
	const fact = /\/故事事实-[0-9a-f]{24}\.md$/u.test(path);
	const version = novelFingerprint(source);
	try {
		const { values, body } = readMarkdown(source);
		const sections = scanSections(body);
		const id = text(values['scribe-id']);
		const chapter = text(values['scribe-chapter']);
		if (!id || values['scribe-type'] !== kind || values['scribe-schema'] !== 1 || (kind === 'memory' && !chapter)
			|| sections.error || keysOf(kind, fact).some(key => !sections.has(keyOf(key)))) {
			throw new Error('创作资料格式不完整，请先检查属性与区段标记。');
		}
		const fields = Object.fromEntries(keysOf(kind, fact).map(key => [key, sections.get(keyOf(key))]));
		if (fact !== (values['scribe-fact'] === true) || fact && !path.endsWith('/' + factFile(id))) {
			throw new Error('故事事实与记录标识不符，请核对文件名及属性。');
		}
		if (fact) {
			fields.fact = 'true';
			for (const key of anchors) {
				const value = values[keyOf(key)];
				if (typeof value !== 'string') throw new Error('故事事实的章节标识不完整，请核对记录属性。');
				fields[key] = value;
			}
		}
		const note: StoryRecord = {id, kind, version, path, order: 0, fields, links: chapter ? {chapters: [chapter]} : {}};
		if (kind === 'memory') {
			fields.sourceVersion = text(values['scribe-source-version']);
			const witnesses = values['scribe-witnesses'];
			if (witnesses !== undefined) {
				if (!Array.isArray(witnesses) || !witnesses.every((pair): pair is Witness =>
					Array.isArray(pair) && pair.length === 2 && pair.every(v => !!text(v)))) {
					throw new Error('知情人物标识格式错误，请核对记录属性。');
				}
				note.witnesses = witnesses;
			}
			fields.confirmed = String(digest(note) === values['scribe-confirmed']);
		}
		return note;
	} catch (error) {
		return {id: novelFingerprint(path), kind, path, version, order: 0, fields: fact ? {fact: 'true'} : {}, links: {},
			readOnly: error instanceof Error ? error.message : '请检查创作资料。'};
	}
}

export function withRecords(book: NovelBook, files: ReadonlyMap<string, string>): NovelBook {
	const notes = [...book.notes];
	const ids = new Set(notes.map(note => note.id));
	for (const [path, raw] of files) {
		if (!isRecordPath(book.root, path)) continue;
		const note = parseRecord(path, raw);
		if (ids.has(note.id)) book = {...book, readOnly: '创作资料标识重复，请核对。'};
		ids.add(note.id);
		notes.push(note);
	}
	return {...book, notes};
}

function currentEvidence(book: NovelBook, note: NovelNote): boolean {
	const chapter = book.notes.find(n => n.kind === 'chapter' && n.id === note.links.chapters?.[0]);
	const evidence = note.fields.evidence;
	return !!chapter && !chapter.readOnly && !note.readOnly && !!evidence?.trim() && !!chapter.fields.body?.includes(evidence)
		&& chapter.fields.body.indexOf(evidence) === chapter.fields.body.lastIndexOf(evidence)
		&& note.fields.confirmed === 'true' && note.fields.sourceVersion === chapter.version;
}

export function recordIsCurrent(book: NovelBook, note: NovelNote): boolean {
	return currentEvidence(book, note) && (!isStoryFact(note) || !!checkedRange(book, note));
}

/** Only an explicit author confirmation can produce a new evidence digest. */
export function writeRecord(book: NovelBook, note: NovelNote, before?: string): string {
	const existing = before === undefined ? undefined : parseRecord(note.path, before);
	const fact = isStoryFact(note);
	if (existing && (existing.readOnly || existing.id !== note.id || isStoryFact(existing) !== fact)) throw new Error('创作资料已变化，无法覆盖。');
	const values: Properties = {
		'scribe-schema': 1, 'scribe-type': note.kind, 'scribe-id': note.id,
	};
	let title = '作者指导';
	if (note.kind === 'memory') {
		const chapter = book.notes.find(n => n.kind === 'chapter' && n.id === note.links.chapters?.[0]);
		if (fact) {
			if (!note.fields.summary?.trim()) throw new Error('请先填写需要确认的事实。');
			if (!checkedRange(book, note)) {
				throw new Error('事实所用章节已失效、顺序重复或范围不正确。请核对来源、生效、知情与失效章节。');
			}
			values['scribe-fact'] = true;
			for (const key of anchors) values[keyOf(key)] = note.fields[key] ?? '';
		}
		if (!chapter || !currentEvidence(book, note)) throw new Error('证据不在当前正文中，或章节已有变化，请重新核对后确认。');
		values['scribe-chapter'] = chapter.id;
		values['scribe-source-version'] = chapter.version;
		const witnesses = bindWitnesses(book, note, existing);
		values['scribe-witnesses'] = witnesses;
		values['scribe-confirmed'] = digest({...note, witnesses});
		title = (fact ? '故事事实 · ' : '故事记录 · ') + chapter.fields.name;
	}
	const keys = keysOf(note.kind, fact);
	if (before !== undefined) {
		const raw = readMarkdown(before);
		const edits = Object.fromEntries(keys.map(key => [keyOf(key), note.fields[key] ?? '']));
		return raw.write(values, scanSections(raw.body).write(edits, raw.eol));
	}
	return serialize(values, '# ' + title + '\n\n' + keys.map(key =>
		'## ' + (fact && key === 'summary' ? '事实' : labels[key]) + '\n\n' + marked(keyOf(key), note.fields[key])).join('\n\n'));
}
