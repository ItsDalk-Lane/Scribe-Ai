import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { NovelBook, NovelKind, NovelNote, Relation, StepState } from '../model';
import { isVisibleVaultRelativePath } from '../../vaultPaths';

export interface NovelProjectFiles {
	folders: string[];
	files: Map<string, string>;
}

export interface NovelPatch {
	fields?: Record<string, string>;
	links?: NovelNote['links'];
	order?: number;
	/** 改名或移动前的路径，供关联更新时区分本书双链与作者未登记的条目。 */
	previousBook?: NovelBook;
}

// Snowflake Method 0.34 中文项目，格式第 3 版。系统模板与作品使用相同文档类型，必须再核对目录。
export const schemaVersion = 3;
export const layout = {
	meta: ['project-metadata', '00_系统/001_项目元数据.md'],
	premise: ['one-sentence-summary', '10_概述/11_一句话概述.md'],
	synopsis: ['one-paragraph-summary', '10_概述/12_一段式梗概.md'],
	plot: ['plot-synopsis', '30_大纲/31_情节大纲.md'],
	long: ['long-synopsis', '30_大纲/32_长篇大纲.md'],
	person: ['character', '20_角色'],
	scene: ['scene', '40_场景'],
	chapter: ['draft', '50_正文'],
	world: ['worldbuilding', '60_世界观'],
} as const;
export type Kind = keyof typeof layout;
export const kinds = Object.keys(layout) as Kind[];
export const identity: Partial<Record<Kind, string>> = {
	person: 'snowflake-character-id', scene: 'snowflake-scene-id', chapter: 'scribe-chapter-id', world: 'snowflake-entity-id',
};
export const orderKey = (kind: Kind) => kind === 'chapter' ? 'snowflake-manuscript-sequence' : 'snowflake-rank';

export const statuses: Record<StepState, string> = {
	todo: 'not-started', editing: 'in-progress', review: 'in-revision', done: 'complete', skip: 'skipped',
};
export const relationKeys: Record<Relation, string> = {
	cast: 'snowflake-scene-characters', pov: 'snowflake-pov', time: 'snowflake-scene-time', place: 'snowflake-scene-location',
	chapters: 'snowflake-linked-manuscript', world: '关联设定',
};
export const relations = Object.keys(relationKeys) as Relation[];
export const attributes: Partial<Record<Kind, Record<string, string>>> = {
	meta: { name: 'snowflake-project-name' },
	person: {
		name: 'snowflake-character-name', role: 'snowflake-category', arc: 'snowflake-one-sentence-storyline',
		motive: 'snowflake-motivation', goal: 'snowflake-goal', conflict: 'snowflake-conflict', growth: 'snowflake-growth',
	},
	scene: { name: 'snowflake-scene-title', conflict: 'snowflake-conflict' },
	world: { name: 'snowflake-name', kind: 'snowflake-worldbuilding-kind', desc: 'snowflake-description' },
};
export const titleIds = Array.from({length: 6}, (_, i) => 'candidate-title-' + (i + 1));
export const sections: Partial<Record<Kind, Record<string, string>>> = {
	premise: { genre: 'genre', reader: 'audience-reason-1', pitch: 'one-sentence-summary' },
	synopsis: { synopsis: 'one-paragraph-summary', blurb: 'description' },
	person: { brief: 'one-paragraph-storyline', outline: 'character-synopsis', profile: 'character-profile' },
	plot: { plot: 'plot-synopsis' },
	long: { long: 'long-synopsis' },
	scene: { events: 'scene-events', plan: 'scene-planning' },
	world: { notes: 'entity-notes' },
};
export const summaries: Partial<Record<Kind, string>> = {
	person: 'character-fields', scene: 'scene-fields', world: 'entity-fields',
};
export const worldTypes = [
	{ name: '时间', id: 'time', folder: '61_时间' },
	{ name: '地点', id: 'location', folder: '62_地点' },
	{ name: '物品', id: 'item', folder: '63_物品' },
];
export const roles = ['主角', '配角', '次要角色'];
export const fileStem = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, '');

export function novelFingerprint(source: string): string {
	return createHash('sha256').update(source).digest('hex');
}

export function isNovelMetadata(path: string): boolean {
	return path === layout.meta[1] || path.endsWith('/' + layout.meta[1]);
}

export const novelMetadataPath = (root: string) => root + '/' + layout.meta[1];

export function pathKind(root: string, path: string): Kind | undefined {
	if (!path.startsWith(root + '/') || !/\.md$/iu.test(path) || !isVisibleVaultRelativePath(path)) return;
	const relative = path.slice(root.length + 1);
	for (const kind of kinds) {
		const location = layout[kind][1];
		if (location === relative) return kind;
		if (!identity[kind] || !relative.startsWith(location + '/')) continue;
		// 类别、状态、关系、字段模板与图库的笔记不参与创作实体建模。
		if (kind !== 'chapter' && /\/(?:[24]|6\d)[1-5]_(?:类别|状态|关系|自定义字段|图库)\//u.test(relative)) return;
		return kind;
	}
	return undefined;
}

export const isNovelPath = (root: string, path: string) => pathKind(root, path) !== undefined;

export function assertPath(path: string): void {
	if (!isVisibleVaultRelativePath(path) || /[\p{Cc}<>*?"#[\]^|]/u.test(path)) {
		throw new Error('小说路径包含隐藏目录、保留名称或双链无法表示的字符。');
	}
}

export function assertName(name: string): string {
	if (!name.trim() || /[\p{Cc}]/u.test(name)) throw new Error('名称不能为空，也不能含换行或控制字符。');
	return name.trim();
}

export function novelNotePath(book: NovelBook, kind: NovelKind, name: string, worldKind = '地点'): string {
	assertPath(book.root);
	if (!(kind in layout)) throw new Error('该资料由创作助手管理。');
	const type = kind as Kind;
	let dir: string = layout[type][1];
	if (!identity[type]) return book.root + '/' + dir;
	if (kind === 'world') {
		const folder = worldTypes.find(t => t.name === worldKind)?.folder;
		if (!folder) throw new Error('请先选择已登记的设定种类。');
		dir += '/' + folder;
	}
	const stem = assertName(name).normalize('NFC').replace(/[<>:"/\\|?*#^[\]]/gu, '＿').replace(/[. ]+$/u, '');
	if (!stem || Buffer.byteLength(stem) > 250) throw new Error('请缩短或更换笔记名称。');
	const result = book.root + '/' + dir + '/' + stem + '.md';
	assertPath(result);
	return result;
}

export function wiki(path: string, title: string): string {
	assertPath(path);
	const label = title.replace(/[[\]|\r\n]/gu, '').trim();
	return '[[' + path.replace(/\.md$/iu, '') + (label ? '|' + label : '') + ']]';
}
