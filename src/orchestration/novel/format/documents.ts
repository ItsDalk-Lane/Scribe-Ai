import type { NovelBook, NovelNote, Progress, StepState } from '../model';
import {
	assertName, assertPath, attributes, fileStem, identity, type Kind, layout, novelFingerprint, novelMetadataPath, type NovelPatch,
	orderKey, pathKind, relations, roles, schemaVersion, sections, statuses, summaries, titleIds, wiki, worldTypes,
} from './schema';
import { asList, isRecord, lineEndings, type Properties, readMarkdown, scanSections, serialize, text } from './markdown';
import { categories, display, type PriorLinks, readLinks, writeLinks } from './links';
import { memberBody, summary, worldKind } from './views';

const docKey = 'snowflake-document';
const projectKey = 'snowflake-project-id';
const statusKey = 'snowflake-step-status';
const versionKey = 'snowflake-schema';
const nameKey = 'snowflake-project-name';
const localeKey = 'snowflake-project-language';
const nativeId = (kind: Kind, attrs: Properties) => identity[kind] ? text(attrs[identity[kind]]) : kind;
const states = new Map(Object.entries(statuses).map(([key, value]) => [value, key as StepState]));
const rank = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const legacyRoles = new Map(['major', 'supporting', 'minor'].map((key, i) => [key, roles[i]!]));

export function encodeStatus(status: Progress): Record<number, string> {
	const out: Record<number, string> = {};
	for (let step = 1; step <= 10; step++) {
		const value = status[step] ?? 'todo';
		if (!(Object.prototype.hasOwnProperty.call(statuses, value)) || (value === 'skip' && step !== 9)
			|| (step === 10 && value !== 'done' && value !== 'todo')) throw new Error('步骤状态不符合雪花格式。');
		out[step] = statuses[value];
	}
	return out;
}

function incompatible(values: Properties, prototype: boolean) {
	const version = values[versionKey];
	if (version === undefined && prototype) return;
	if (version !== schemaVersion && version !== String(schemaVersion)) return '当前雪花文件格式仅可预览，请检查版本。';
	return undefined;
}

function metadata(source: string) {
	const raw = readMarkdown(source);
	const values = raw.values;
	if (values[docKey] !== layout.meta[0] || !text(values[projectKey]).trim()) throw new Error('项目元数据不完整，请检查书的标识和类型。');
	const prototype = values['prototype-export'] === true;
	const status: Progress = {};
	let reason = incompatible(values, prototype);
	if (values[localeKey] !== 'zh-CN') reason = '仅支持编辑简体中文雪花项目。';
	const map = values[statusKey];
	if (!isRecord(map)) reason = '步骤进度格式无效。';
	for (let s = 1; s <= 10; s++) {
		const value = isRecord(map) ? map[s] : undefined;
		const state = states.get(text(value));
		if (value !== undefined && !state) reason = '步骤进度包含不支持的状态。';
		status[s] = state ?? 'todo';
	}
	return {raw, prototype, status, reason};
}

export function patchNovelProgress(source: string, status: Progress, opening?: NovelNote): string {
	const {raw, reason} = metadata(source);
	if (reason) throw new Error(reason);
	const changes: Properties = {[statusKey]: { ...raw.values[statusKey] as Properties, ...encodeStatus(status) }};
	if (opening) {
		if (opening.kind !== 'chapter') throw new Error('正文入口必须指向章节。');
		changes['snowflake-draft'] = wiki(opening.path, opening.fields.name || fileStem(opening.path));
	}
	return raw.write(changes, raw.body);
}

// 章节文件名才是标题。作者自行写下的一级标题，除非与文件名相同，都保留在正文中。
function splitChapter(body: string, name: string) {
	const heading = /^(?:[ \t]*\r?\n)*#[ \t]+([^\r\n]+)(?:\r?\n(?:\r?\n)?|$)/u.exec(body);
	const from = heading && heading[1]!.trim() === name ? heading[0].length : 0;
	const rest = body.slice(from);
	const ending = rest.match(/\r?\n$/u)?.[0] ?? '';
	return { prefix: body.slice(0, from), body: lineEndings(rest.slice(0, rest.length - ending.length), '\n'), ending };
}

interface Decoded {
	/** 未解析关联、未补齐缺失排序号的单篇内容，不能直接作为公开笔记返回。 */
	note: NovelNote;
	scene?: Properties;
	project: string;
	prototype: boolean;
	source: string;
}

// 索引随调用方释放的快照自动释放。场景关联每次根据整书当前路径重新建立。
const decoded = new WeakMap<NovelNote, Decoded>();

function readNote(book: NovelBook, kind: Kind, path: string, source: string, prototype: boolean): Decoded | undefined {
	const version = novelFingerprint(source);
	const fallback = identity[kind] ? kind + '-' + novelFingerprint(book.id + '/' + path.slice(book.root.length + 1)).slice(0, 24) : kind;
	const fields: Record<string, string> = {};
	const note: NovelNote = { kind, path, version, fields, order: 0, id: fallback, links: {} };
	const parsed: Decoded = {note, project: book.id, prototype, source};
	try {
		const {values, body} = readMarkdown(source);
		if (values[projectKey] !== book.id || values[docKey] !== layout[kind][0]) {
			if (identity[kind]) return;
			throw new Error('笔记类型或项目标识不匹配。');
		}
		const reason = incompatible(values, prototype);
		if (reason) note.readOnly = reason;
		const id = nativeId(kind, values);
		if (id) note.id = id;
		else if (kind !== 'chapter') note.readOnly = '缺少实体标识，请先核对原笔记。';
		const order = values[orderKey(kind)];
		if (identity[kind]) note.order = rank(order) ? order : Number.NaN;
		for (const [key, prop] of Object.entries(attributes[kind] ?? {})) fields[key] = text(values[prop]);
		if (identity[kind]) fields.name ||= fileStem(path);
		if (kind === 'chapter') {
			fields.body = splitChapter(body, fields.name!).body;
			return parsed;
		}
		const parts = scanSections(body);
		const required = Object.values(sections[kind] ?? {});
		if (kind === 'premise') required.push(...titleIds);
		const missing = required.find(id => !parts.has(id));
		if (parts.error || missing) note.readOnly = parts.error || '缺少托管区段 ' + missing;
		for (const [key, section] of Object.entries(sections[kind] ?? {})) fields[key] = parts.get(section);
		if (kind === 'premise') fields.titles = titleIds.map(parts.get).filter(Boolean).join('、');
		if (kind === 'person') fields.role = asList(values['snowflake-category']).map(display).join('、')
			|| legacyRoles.get(text(values['snowflake-character-type'])) || '';
		if (kind === 'scene') {
			fields.conflict ||= parts.get('scene-conflict');
			parsed.scene = values;
		}
		if (kind === 'world') {
			fields.kind = worldKind(values);
			if (values[versionKey] === undefined && values['snowflake-description'] === undefined) {
				fields.desc = fields.notes ?? '';
				fields.notes = '';
			}
		}
	} catch (e) {
		if (identity[kind] && !source.includes(docKey)) return;
		note.readOnly = e instanceof Error ? e.message : '笔记格式错误。';
	}
	return parsed;
}

export function parseNovelBook(root: string, files: ReadonlyMap<string, string>,
	previous?: {book: NovelBook; files: ReadonlyMap<string, string>}): NovelBook {
	assertPath(root);
	const meta = files.get(novelMetadataPath(root));
	if (meta === undefined) throw new Error('未找到项目元数据。');
	const {raw, status, prototype, reason} = metadata(meta);
	const book: NovelBook = {
		root, id: text(raw.values[projectKey]), title: text(raw.values[nameKey]) || root.slice(root.lastIndexOf('/') + 1),
		notes: [], status, ...(reason && {readOnly: reason}),
	};
	const scenes = new Map<NovelNote, Properties>();
	const ids = new Set<string>();
	const last = new Map<Kind, number>();
	const missing: NovelNote[] = [];
	const prior = new Map<string, Decoded>();
	if (previous?.book.root === root && previous.book.id === book.id) {
		for (const note of previous.book.notes) {
			const item = decoded.get(note);
			if (item && item.project === book.id && item.prototype === prototype && item.source === previous.files.get(item.note.path)) {
				prior.set(item.note.path, item);
			}
		}
	}
	for (const [path, source] of files) {
		const kind = pathKind(root, path);
		if (!kind) continue;
		const cached = prior.get(path);
		const item = cached?.source === source ? cached : readNote(book, kind, path, source, prototype);
		if (!item) continue;
		const note: NovelNote = {...item.note, fields: {...item.note.fields}, links: {}};
		decoded.set(note, item);
		if (item.scene) scenes.set(note, item.scene);
		if (ids.has(note.id)) book.readOnly = '项目内发现重复的实体标识，请先核对重复笔记。';
		ids.add(note.id);
		if (!rank(note.order)) missing.push(note);
		else last.set(kind, Math.max(last.get(kind) ?? note.order, note.order));
		book.notes.push(note);
	}
	for (const note of missing.sort((a, b) => a.path.localeCompare(b.path, 'en', {numeric: true}))) {
		const kind = note.kind as Kind;
		note.order = (last.get(kind) ?? 0) + 1024;
		if (!rank(note.order)) {
			note.order = Number.MAX_SAFE_INTEGER;
			book.readOnly = '顺序号已超出可用范围，请先在原项目中修复排序。';
		}
		last.set(kind, note.order);
	}
	readLinks(book, scenes);
	return book;
}

function attrsOf(book: NovelBook, kind: Kind, fields: Record<string, string>, links: NovelNote['links'], prior?: PriorLinks): Properties {
	const props: Properties = {};
	for (const [key, property] of Object.entries(attributes[kind] ?? {})) {
		const value = fields[key];
		if (value === undefined) continue;
		if (key === 'role') props[property] = categories(book.root, value);
		else if (key === 'kind') props[property] = worldTypes.find(t => t.name === value)?.id ?? assertName(value);
		else props[property] = key === 'name' ? assertName(value) : value;
	}
	if (kind === 'scene') Object.assign(props, writeLinks(book, fields, links, prior));
	return props;
}

export function createNovelNote(book: NovelBook, note: NovelNote): string {
	if (book.readOnly) throw new Error(book.readOnly);
	const kind = pathKind(book.root, note.path);
	assertPath(note.path);
	if (!kind || kind !== note.kind || !identity[kind]) throw new Error('新笔记种类与所在目录不匹配。');
	if (!rank(note.order)) throw new Error('笔记顺序应为整数。');
	const name = assertName(note.fields.name || fileStem(note.path));
	const fields: Record<string, string> = {name};
	for (const field of Object.keys(attributes[kind] ?? {})) fields[field] = field === 'name' ? name : note.fields[field] ?? '';
	if (kind === 'world') fields.kind ||= '地点';
	if (kind === 'scene') Object.assign(fields, {pov: '全知视角', time: '', place: '', cast: ''});
	const values: Properties = {
		[versionKey]: schemaVersion, [docKey]: layout[kind][0], [projectKey]: book.id, [identity[kind]]: assertName(note.id),
		[orderKey(kind)]: note.order,
		...attrsOf(book, kind, {...fields, ...note.fields}, note.links),
	};
	if (kind === 'world' && fields.kind === '时间') Object.assign(values, {'snowflake-time-start': '', 'snowflake-time-end': ''});
	return serialize(values, memberBody(kind, name, note.fields, values));
}

function changeTitle(body: string, before: string, name?: string) {
	if (!name) return body;
	return body.replace(/^((?:[ \t]*\r?\n)*#[ \t]+)([^\r\n]+)/u,
		(original: string, prefix: string, title: string) => title.trim() === before ? prefix + name + title.slice(title.trimEnd().length) : original);
}

export function patchNovelNote(book: NovelBook, note: NovelNote, source: string, patch: NovelPatch): string {
	if (book.readOnly || note.readOnly) throw new Error(book.readOnly || note.readOnly);
	const kind = pathKind(book.root, note.path);
	if (!kind || kind !== note.kind || note.version !== novelFingerprint(source)) throw new Error('笔记位置或内容发生变化，请刷新后重试。');
	const raw = readMarkdown(source);
	const {values, eol} = raw;
	const stored = nativeId(kind, values);
	if (values[projectKey] !== book.id || values[docKey] !== layout[kind][0] || (stored && stored !== note.id)
		|| incompatible(values, true)) throw new Error('笔记身份或版本不匹配。');
	const fields = patch.fields ?? {};
	const mapped = sections[kind] ?? {};
	for (const key of Object.keys(fields)) {
		if (Object.prototype.hasOwnProperty.call(attributes[kind] ?? {}, key) || Object.prototype.hasOwnProperty.call(mapped, key)
			|| (kind === 'chapter' && ['name','body'].includes(key))
			|| (kind === 'premise' && key === 'titles')
			|| (kind === 'scene' && ['time','pov','place','cast'].includes(key))) continue;
		throw new Error('该字段不属于当前笔记。');
	}
	for (const key of Object.keys(patch.links ?? {})) {
		if (kind !== 'scene' || !relations.some(relation => relation === key)) throw new Error('该关联不属于当前场景。');
	}
	const props = attrsOf(book, kind, fields, patch.links ?? {}, patch.previousBook && {book: patch.previousBook, values});
	if (patch.order !== undefined) {
		if (!identity[kind] || !rank(patch.order)) throw new Error('该笔记不支持此顺序。');
		props[orderKey(kind)] = patch.order;
	}
	const name = fields.name === undefined ? undefined : assertName(fields.name);
	if (kind === 'chapter') {
		if (!stored) props[identity.chapter!] = note.id;
		const chapter = splitChapter(raw.body, fileStem(note.path));
		let prefix = changeTitle(chapter.prefix, fileStem(note.path), name);
		if (prefix && !prefix.endsWith('\n') && fields.body) prefix += eol + eol;
		if (prefix && !/\n\r?\n$/u.test(prefix) && fields.body && /^[\r\n]/u.test(fields.body)) prefix += eol;
		const contents = fields.body === undefined ? raw.body.slice(chapter.prefix.length)
			: lineEndings(fields.body, eol) + (chapter.ending || (/[\r\n]$/u.test(fields.body) ? eol : ''));
		return raw.write(props, prefix + contents);
	}
	const parts = scanSections(raw.body);
	const edits: Record<string, string> = {};
	for (const [field, id] of Object.entries(mapped)) if (fields[field] !== undefined) edits[id] = fields[field];
	if (fields.titles !== undefined) {
		const names = fields.titles.split(/[、\r\n]+/u).map(n => n.trim()).filter(Boolean);
		if (names.length > titleIds.length) throw new Error('候选书名最多填写六个。');
		titleIds.forEach((id, i) => edits[id] = names[i] ?? '');
	}
	// 老原型仅有 entity-notes。首次另写备注时才把原描述移入独立属性。
	if (kind === 'world' && values[versionKey] === undefined && values['snowflake-description'] === undefined) {
		if (fields.notes !== undefined) props['snowflake-description'] = fields.desc ?? parts.get('entity-notes');
		else if (fields.desc !== undefined) {
			edits['entity-notes'] = fields.desc;
			delete props['snowflake-description'];
		}
	}
	const view = summaries[kind];
	if (view && parts.has(view) && Object.keys(props).some(key => key !== orderKey(kind))) {
		edits[view] = '\n' + summary(kind, {...values, ...props}) + '\n';
	}
	const body = parts.write(edits, eol);
	return raw.write(props, changeTitle(body, note.fields.name || '', name));
}
