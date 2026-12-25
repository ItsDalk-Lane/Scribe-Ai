import type { NovelBook, NovelNote, Relation } from '../model';
import { asList, type Properties } from './markdown';
import { fileStem, relationKeys, relations, roles, wiki } from './schema';

const modes = new Map([['omniscient', '全知视角'], ['multiple', '多人视角']]);
const link = /^\[\[([^|\]\r\n]+)(?:\|([^\]\r\n]*))?\]\]$/u;
const split = (source: string) => source.split(/[、,，;；\r\n]+/u).map(v => v.trim()).filter(Boolean);

export function display(raw: string): string {
	const match = link.exec(raw);
	return match ? match[2] || fileStem(match[1]!) : raw;
}

export function categories(root: string, value: string): string[] {
	return split(value).map(role => roles.includes(role)
		? wiki(root + '/20_角色/21_类别/' + role + '/' + role + '.md', role) : role);
}

function accepts(type: Relation, target: NovelNote): boolean {
	if (type === 'pov' || type === 'cast') return target.kind === 'person';
	if (type === 'chapters') return target.kind === 'chapter';
	return target.kind === 'world' && (type === 'world' || target.fields.kind === (type === 'time' ? '时间' : '地点'));
}

// 只认作者显式链接的文件路径。原型 ZIP 的路径从书根起算，正式项目从库根起算。
// 不因恰好有同名人物就把一段普通文本变成已确认的出场关系。
function pathIndex(book: NovelBook) {
	const paths = new Map<string, NovelNote | null>();
	for (const note of book.notes) {
		const path = note.path.slice(0, -3);
		for (const key of new Set([path, path.slice(book.root.length + 1), fileStem(note.path)])) {
			paths.set(key, paths.has(key) ? null : note);
		}
	}
	return (type: Relation, item: string) => {
		const match = link.exec(item.trim());
		const target = match && paths.get(match[1]!.replace(/\.md$/iu, ''));
		return target && accepts(type, target) ? target : undefined;
	};
}

export function readLinks(book: NovelBook, scenes: Map<NovelNote, Properties>): void {
	const resolve = pathIndex(book);
	for (const [note, properties] of scenes) {
		for (const key of relations) {
			const ids = new Set<string>();
			const values = asList(properties[relationKeys[key]]).map(item => {
				const target = resolve(key, item);
				if (target) {
					ids.add(target.id);
					return target.fields.name ?? fileStem(target.path);
				}
				return key === 'pov' ? modes.get(item) ?? display(item) : display(item);
			});
			if (ids.size) note.links[key] = [...ids];
			if (key !== 'chapters' && key !== 'world') note.fields[key] = values.join('、');
		}
	}
}

export interface PriorLinks {
	book: NovelBook;
	values: Properties;
}

// 同一批改名可能涉及数百个场景。只有不可变的写前快照可共用这份旧路径索引。
const priorIndexes = new WeakMap<NovelBook, ReturnType<typeof pathIndex>>();

function previousIndex(book: NovelBook) {
	let resolve = priorIndexes.get(book);
	if (!resolve) {
		resolve = pathIndex(book);
		priorIndexes.set(book, resolve);
	}
	return resolve;
}

export function writeLinks(book: NovelBook, fields: Record<string, string>, links: NovelNote['links'], prior?: PriorLinks): Properties {
	const result: Properties = {};
	for (const key of relations) {
		const ids = links[key];
		const raw = fields[key];
		if (ids === undefined && raw === undefined) continue;
		const desired = [...new Set(ids)];
		const values = desired.map(id => {
			const targets = book.notes.filter(n => n.id === id);
			const target = targets[0];
			if (targets.length !== 1 || !target || !accepts(key, target) || !target.path.startsWith(book.root + '/')) {
				throw new Error('关联对象不存在、重复、种类不符或超出当前作品。');
			}
			return wiki(target.path, target.fields.name || fileStem(target.path));
		});
		if (key === 'pov') {
			if (values.length > 1) throw new Error('视点人物只能指定一人。');
			let pov = raw?.trim() ?? '';
			if (pov === '全知视角' || pov === '全知') pov = 'omniscient';
			if (pov === '多人视角' || pov === '多人') pov = 'multiple';
			result[relationKeys[key]] = values[0] ?? pov;
		} else if (prior && raw === undefined) {
			// 自动改名仅更新已识别目标。正文和设定的选择器看不到未登记项，也不能据此删除它们。
			const resolve = previousIndex(prior.book);
			const original = asList(prior.values[relationKeys[key]]);
			const combined: string[] = [];
			let index = 0;
			for (const item of original) {
				const before = resolve(key, item);
				if (!before) combined.push(item);
				else if (index < values.length) {
					const target = book.notes.find(n => n.id === desired[index]);
					const unchanged = before.id === target?.id && before.path === target.path && before.fields.name === target.fields.name;
					combined.push(unchanged ? item : values[index]!);
					index++;
				}
			}
			result[relationKeys[key]] = combined.concat(values.slice(index));
		} else {
			result[relationKeys[key]] = values.length || !raw ? values : split(raw);
		}
	}
	return result;
}
