import { randomUUID } from 'node:crypto';
import { createNovelNote, novelMetadataPath, novelNotePath, patchNovelNote, patchNovelProgress } from './format';
import { assertName, assertPath, fileStem, pathKind } from './format/schema';
import { fromFiles, type Snapshot } from './library';
import { makeBatch, type Adoption, type Change } from './journal';
import { notesOf, type NovelBook, type NovelKind, type NovelNote, type NovelStep, type Relation, type StepState } from './model';
import { markChanged, setProgress } from './progress';
import { recordPath, writeRecord } from './records';

function changed<K extends string, T>(old: Partial<Record<K, T>>, value: Partial<Record<K, T>>) {
	const patch: Partial<Record<K, T>> = {};
	for (const key of Object.keys(value) as K[]) if (JSON.stringify(old[key]) !== JSON.stringify(value[key])) patch[key] = value[key];
	return patch;
}

const relationKeys = ['cast', 'pov', 'time', 'place'] as const;
const linkKeys = [...relationKeys, 'world', 'chapters'] as const;
const nopath = () => new Error('文件已移动、同名或不在本书的目标目录中。');
const parent = (path: string) => path.slice(0, path.lastIndexOf('/'));
const pathKey = (path: string) => path.normalize('NFC').toLowerCase();

/** A single immutable source snapshot. All UI/AI writes become the same field-level patch plan. */
export class BookEdit {
	readonly book: NovelBook;
	private readonly original: Map<string, NovelNote>;
	private readonly reconfirmed = new Set<string>();

	constructor(readonly base: Snapshot) {
		if (base.book.readOnly) throw new Error(base.book.readOnly);
		this.original = new Map(base.book.notes.map(n => [n.id, n]));
		this.book = {...base.book, status: {...base.book.status}, notes: base.book.notes.map(note => ({
			...note, fields: {...note.fields}, links: {...note.links},
		}))};
	}

	note(id: string): NovelNote {
		const found = this.book.notes.find(note => note.id === id);
		if (!found || found.readOnly) throw new Error(found?.readOnly || '目标笔记已不存在。');
		return found;
	}

	private checkPath(path: string, id?: string) {
		assertPath(path);
		const prior = id && this.original.get(id)?.path;
		if (prior === path) return;
		const normalized = pathKey(path);
		if ([...this.base.files.keys()].some(p => pathKey(p) === normalized)
			|| this.book.notes.some(n => n.id !== id && pathKey(n.path) === normalized)) throw nopath();
	}

	add(kind: NovelKind, values: Record<string, string>, id: string = randomUUID(), chapterId?: string): NovelNote {
		if (this.book.notes.some(n => n.id === id)) throw new Error('笔记标识重复，请重新生成。');
		const fields = {...values};
		const extension = kind === 'memory' || kind === 'guide';
		if (!extension) fields.name = assertName(fields.name ?? '');
		if (kind === 'world') fields.kind ||= '地点';
		if (!['chapter', 'scene', 'person', 'world', 'memory', 'guide'].includes(kind)) throw new Error('不可重复创建概述或大纲。');
		if ((kind === 'memory') !== !!chapterId) throw new Error('请指定故事记录的来源章节。');
		let path = extension ? recordPath(this.book, chapterId, fields.fact === 'true' ? id : undefined)
			: novelNotePath(this.book, kind, fields.name!, fields.kind);
		if (kind === 'chapter' && fileStem(path) !== fields.name) throw new Error('章节标题包含文件名保留字符。');
		if (kind !== 'chapter' && !extension) {
			const preferred = path;
			let suffix = 2;
			while (this.book.notes.some(note => pathKey(note.path) === pathKey(path))) path = preferred.slice(0, -3) + ' ' + suffix++ + '.md';
		}
		this.checkPath(path);
		const others = notesOf(this.book, kind);
		const order = (others[others.length - 1]?.order ?? 0) + 1024;
		const note: NovelNote = {kind, fields, path, id, order, version: '', links: chapterId ? {chapters: [chapterId]} : {}};
		this.book.notes.push(note);
		markChanged(this.book, this.book.status, note);
		if (kind === 'person' || kind === 'scene') {
			for (const key of Object.keys(fields)) if (fields[key]) markChanged(this.book, this.book.status, note, key);
		}
		return note;
	}

	field(id: string, key: string, value: string) {
		const note = this.note(id);
		if (note.kind === 'memory' && key === 'confirmed' && value === 'true') this.reconfirmed.add(id);
		if ((note.fields[key] ?? '') === value) return;
		if (key === 'name') {
			value = assertName(value);
			if (note.kind === 'chapter') {
				const path = novelNotePath(this.book, 'chapter', value);
				if (fileStem(path) !== value) throw new Error('请检查章节名中的保留字符。');
				this.move(id, parent(note.path) + '/' + value + '.md');
			}
		}
		if (note.kind === 'scene' && relationKeys.some(k => k === key)) {
			// Plain text, even an exact name, must not establish a new link.
			note.links[key as Relation] = [];
		}
		note.fields[key] = value;
		markChanged(this.book, this.book.status, note, key);
	}

	link(id: string, key: Relation, ids: string[]) {
		const note = this.note(id);
		if (note.kind !== 'scene' || !linkKeys.includes(key)) throw new Error('只能为场景指定这些关联。');
		note.links[key] = [...new Set(ids)];
		if (key !== 'chapters' && key !== 'world') note.fields[key] = note.links[key].map(i => this.note(i).fields.name).join('、');
		markChanged(this.book, this.book.status, note);
	}

	move(id: string, path: string) {
		const note = this.note(id);
		if (note.path === path) return;
		if (!['person', 'scene', 'chapter', 'world'].includes(note.kind) || pathKind(this.book.root, path) !== note.kind
			|| note.kind === 'world' && parent(note.path) !== parent(path)) throw nopath();
		this.checkPath(path, id);
		note.path = path;
		if (note.kind === 'chapter') note.fields.name = assertName(fileStem(path));
	}

	status(step: NovelStep, state: StepState) {
		this.book.status = setProgress(this.book, step, state);
	}

	private resequence(ordered: NovelNote[]) {
		ordered.forEach((note, index) => {
			const order = (index + 1) * 1024;
			if (note.order !== order) this.note(note.id).order = order;
		});
	}

	sort(id: string, delta: -1 | 1) {
		const note = this.note(id);
		const list = notesOf(this.book, note.kind);
		const index = list.indexOf(note);
		const other = list[index + delta];
		if (!other) throw new Error('已到列表边界。');
		list[index] = other;
		list[index + delta] = note;
		if (Math.abs(note.order - other.order) > 0 && !list.some(n => n !== note && n !== other && (n.order === note.order || n.order === other.order))) {
			const order = note.order;
			note.order = other.order;
			this.note(other.id).order = order;
		} else this.resequence(list);
		markChanged(this.book, this.book.status, note);
	}

	split(id: string, offset: number, name: string, sceneIds: string[]) {
		const note = this.note(id);
		const body = note.fields.body ?? '';
		if (note.kind !== 'chapter' || !Number.isSafeInteger(offset) || offset <= 0 || offset >= body.length
			|| /[\udc00-\udfff]/u.test(body.charAt(offset)) || !body.slice(0, offset).trim() || !body.slice(offset).trim()) {
			throw new Error('请把光标放在要拆分的两段正文之间。');
		}
		const list = notesOf(this.book, 'chapter');
		const added = this.add('chapter', {name, body: body.slice(offset)});
		if (parent(added.path) !== parent(note.path)) this.move(added.id, parent(note.path) + '/' + name + '.md');
		this.field(id, 'body', body.slice(0, offset));
		const index = list.indexOf(note) + 1;
		const after = list[index];
		if (after && after.order > note.order + 1) added.order = note.order + Math.floor((after.order - note.order) / 2);
		else if (after) {
			list.splice(index, 0, added);
			this.resequence(list);
		}
		for (const sceneId of new Set(sceneIds)) {
			const scene = this.note(sceneId);
			const linked = scene.links.chapters ?? [];
			if (!linked.includes(id)) throw new Error('场景的章节关联已经改变。');
			this.link(scene.id, 'chapters', linked.map(old => old === id ? added.id : old));
		}
		return added;
	}

	merge(id: string, nextId: string) {
		const note = this.note(id);
		const next = this.note(nextId);
		const list = notesOf(this.book, 'chapter');
		if (note.kind !== 'chapter' || list[list.indexOf(note) + 1] !== next) throw new Error('章节顺序已改变，无法合并。');
		this.field(id, 'body', [note.fields.body, next.fields.body].filter(Boolean).join('\n\n'));
		for (const scene of notesOf(this.book, 'scene')) {
			const linked = scene.links.chapters ?? [];
			if (linked.includes(nextId)) this.link(scene.id, 'chapters', linked.map(old => old === nextId ? id : old));
		}
		this.book.notes = this.book.notes.filter(n => n !== next);
		markChanged(this.book, this.book.status, note);
	}

	private content(note: NovelNote, old?: NovelNote): string {
		const source = old && this.base.files.get(old.path);
		if (note.kind === 'memory' || note.kind === 'guide') {
			if (old && !this.reconfirmed.has(note.id) && JSON.stringify(note.fields) === JSON.stringify(old.fields)) return source!;
			return writeRecord(this.book, note, source);
		}
		if (!old || source === undefined) return createNovelNote(this.book, note);
		const fields = changed(old.fields, note.fields) as Record<string, string>;
		const links = changed(old.links, note.links);
		const order = old.order !== note.order ? note.order : undefined;
		// Update link targets and aliases together. Do not resolve free text by name.
		if (note.kind === 'scene') {
			for (const key of linkKeys) {
				const targets = note.links[key];
				// Replacing a typed name with a real link may leave the displayed text identical.
				// Explicit selection and automatic alias refresh have different source-preservation rules.
				if (links[key] !== undefined && key !== 'chapters' && key !== 'world') fields[key] = note.fields[key] ?? '';
				if (targets?.some(id => {
					const target = this.book.notes.find(n => n.id === id);
					const prior = this.original.get(id);
					return target?.path !== prior?.path || target?.fields.name !== prior?.fields.name;
				})) links[key] = targets;
			}
		}
		if (note.path === old.path && order === undefined && !Object.keys(fields).length && !Object.keys(links).length) return source;
		return patchNovelNote(this.book, old, source, {fields, links, order, previousBook: this.base.book});
	}

	plan(label: string, adoption?: Adoption) {
		const changes: Change[] = [];
		const remaining = new Map(this.original);
		const opening = notesOf(this.book, 'chapter')[0];
		const firstChanged = opening?.path !== notesOf(this.base.book, 'chapter')[0]?.path;
		for (const note of this.book.notes) {
			const old = remaining.get(note.id);
			remaining.delete(note.id);
			const path = old?.path ?? note.path;
			const before = this.base.files.get(path) ?? null;
			if (old && before === null) throw nopath();
			let after = this.content(note, old);
			if (path === novelMetadataPath(this.book.root) && (firstChanged
				|| JSON.stringify(this.book.status) !== JSON.stringify(this.base.diskStatus ?? this.base.book.status))) {
				after = patchNovelProgress(after, this.book.status, firstChanged ? opening : undefined);
			}
			if (before !== after || path !== note.path) changes.push({path, before, after, to: path === note.path ? undefined : note.path});
		}
		for (const note of remaining.values()) {
			if (note.kind !== 'chapter' || !opening || note.readOnly) throw new Error('无法移除这份笔记。');
			changes.push({path: note.path, before: this.base.files.get(note.path)!, after: null});
		}
		const priority = (item: Change) => item.path === novelMetadataPath(this.book.root) ? 4
			: item.before === null ? 0 : item.to ? 1 : item.after === null ? 3 : 2;
		changes.sort((a, b) => priority(a) - priority(b) || a.path.localeCompare(b.path));
		// Parse the final bytes before permitting even the first write.
		const files = new Map(this.base.files);
		for (const item of changes) {
			if (item.after === null || item.to) files.delete(item.path);
			if (item.after !== null) files.set(item.to ?? item.path, item.after);
		}
		const final = changes.length ? fromFiles(this.book.root, files, this.base) : this.base;
		if (final.book.id !== this.book.id || final.book.readOnly) throw new Error(final.book.readOnly || '项目标识变化，已停止。');
		for (const item of changes) {
			if (item.after === null) continue;
			const path = item.to ?? item.path;
			const expected = this.book.notes.find(n => n.path === path);
			const found = final.book.notes.find(n => n.path === path);
			if (!found || !expected || found.id !== expected.id || found.readOnly) throw new Error(found?.readOnly || '写入后的笔记身份无法验证。');
			for (const key of linkKeys) {
				if (JSON.stringify(found.links[key] ?? []) !== JSON.stringify(expected.links[key] ?? [])) {
					throw new Error('关联对象不明确或格式已改变，已停止写入。请核对 ' + path);
				}
			}
			// Free prose and protected sections must survive serialization byte-for-byte (apart from line endings).
			const prior = this.original.get(expected.id);
			for (const [key, value] of Object.entries(expected.fields)) {
				if (prior?.fields[key] === value || ['role', 'titles', ...relationKeys].includes(key)) continue;
				if ((found.fields[key] ?? '') !== value.replace(/\r\n?/gu, '\n')) throw new Error('保存将改变您填写的内容，请检查 ' + path);
			}
		}
		return {batch: makeBatch(label, changes, adoption), final};
	}
}
