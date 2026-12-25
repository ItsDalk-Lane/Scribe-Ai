import { stringify } from 'yaml';
import type { NovelBook, Progress } from '../model';
import { createNovelNote, encodeStatus } from './documents';
import { marked, serialize, type Properties } from './markdown';
import { assertName, assertPath, layout, novelFingerprint, type NovelProjectFiles, roles, schemaVersion, titleIds, wiki, worldTypes } from './schema';
import { memberBody } from './views';

// 0.34.0 的模板健康检查按完整 Markdown（含空白和提示行）匹配。下列标签、提示和顺序属于该文件格式。
const starter = {
	premise: ['011', '一句话概述', ['# 第一步 · 一句话概述',
		'> 用一句话概括整个故事。', '## 开始前的准备 · 确定目标读者群',
		'确定自己准备撰写哪种类型的小说，并明确你的目标读者群。', '### 回答以下问题',
		'### 我的小说类型', marked('genre'), '### 这类故事之所以能取悦我的目标读者群，原因在于', marked('audience-reason-1'),
		'## 一句话概述', marked('one-sentence-summary'), '## 候选书名（可选）', '> 最多填写六个小说暂定书名。',
		...titleIds.map((id, i) => '### 候选书名 ' + (i + 1) + '\n\n' + marked(id))].join('\n\n')],
	synopsis: ['012', '一段式梗概', ['# 第二步 · 一段式梗概', '## 一段式梗概', marked('one-paragraph-summary'), '## 简介（可选）', marked('description')].join('\n\n')],
	plot: ['031', '情节大纲', '# 第四步 · 情节大纲\n\n' + marked('plot-synopsis')],
	long: ['032', '长篇大纲', '# 第六步 · 长篇大纲\n\n' + marked('long-synopsis')],
} as const;
const vocabulary = [
	['21_类别', roles], ['22_状态', ['受伤', '失踪', '已故']], ['23_关系', ['盟友', '敌人', '朋友', '家人', '成员']],
] as const;
const toolFolders = [
	'71_数据统计/711_写作时段', '71_数据统计/712_正文分析', '71_数据统计/713_实体追踪', '71_数据统计/714_修改历史',
	'72_任务管理/721_任务', '72_任务管理/722_伏笔', '72_任务管理/723_修订', '72_任务管理/724_便签',
	'73_可视化/732_自由画布', '73_可视化/733_时间线', '73_可视化/734_节拍表', '73_可视化/735_关系图', '74_导入',
];

function base(project: string, type: string, title: string, columns: string[], worldId?: string) {
	const and = ['note["snowflake-document"] == ' + JSON.stringify(type),
		'note["snowflake-project-id"] == ' + JSON.stringify(project)];
	if (worldId) and.push('note["snowflake-worldbuilding-kind"] == ' + JSON.stringify(worldId));
	else and.push('note["snowflake-' + type + '-id"] != ' + JSON.stringify(project + '-template-' + type));
	return stringify({
		filters: { and },
		views: [{type: 'table', name: title + '总览', order: ['file.name', ...columns.map(c => 'note.snowflake-' + c)],
			sort: [{property: 'snowflake-rank', direction: 'ASC'}]}],
	});
}

/** 创建计划只包含库内相对路径和文件内容，交由调用方预检重名并提交。 */
export function createNovelProject(root: string, title: string, id: string): NovelProjectFiles {
	assertPath(root);
	title = assertName(title);
	assertName(id);
	const files = new Map<string, string>();
	const folders = new Set([root]);
	function folder(dir: string) {
		let path = root;
		for (const part of dir.split('/')) {
			path += '/' + part;
			folders.add(path);
		}
		return path;
	}
	function put(path: string, contents: string) {
		folder(path.slice(0, path.lastIndexOf('/')));
		files.set(root + '/' + path, contents);
	}
	function make(type: string, attrs: Properties, body: string) {
		return serialize({'snowflake-schema': schemaVersion, 'snowflake-document': type, 'snowflake-project-id': id, ...attrs}, body);
	}
	const status: Progress = {};
	for (let s = 1; s <= 10; s++) status[s] = 'todo';
	const book: NovelBook = {id, title, root, status, notes: []};
	const draft = layout.chapter[1] + '/初稿.md';
	put(layout.meta[1], make(layout.meta[0], {
		'snowflake-project-name': title, 'snowflake-project-language': 'zh-CN',
		'snowflake-step-status': encodeStatus(status), 'snowflake-reviewed-fingerprints': {},
		'snowflake-draft': wiki(root + '/' + draft, '初稿'),
	}, '# ' + title + '\n\n这里记录作品身份、创作进度和正文入口。请在工作台修改项目设置。'));
	put(draft, createNovelNote(book, {
		kind: 'chapter', id: 'chapter-' + novelFingerprint(id).slice(0, 24), version: '', order: 1024,
		path: root + '/' + draft, fields: {name: '初稿', body: ''}, links: {},
	}));
	for (const kind of Object.keys(starter) as (keyof typeof starter)[]) {
		const [prefix, label, body] = starter[kind];
		const note = make(layout[kind][0], {}, body);
		put(layout[kind][1], note);
		put('00_系统/' + prefix + '_模板_' + label + '.md', note);
	}
	const person = {
		'snowflake-character-id': id + '-template-character', 'snowflake-character-name': '角色', 'snowflake-rank': 1024,
		'snowflake-one-sentence-storyline': '', 'snowflake-motivation': '', 'snowflake-goal': '',
		'snowflake-conflict': '', 'snowflake-growth': '',
	};
	const scene = {
		'snowflake-scene-id': id + '-template-scene', 'snowflake-scene-title': '场景', 'snowflake-rank': 1024,
		'snowflake-pov': 'omniscient', 'snowflake-scene-time': [], 'snowflake-scene-location': [], 'snowflake-scene-characters': [],
	};
	put('00_系统/021_模板_角色.md', make('character', person, memberBody('person', '角色', {}, person)));
	put('00_系统/041_模板_场景.md', make('scene', scene, memberBody('scene', '场景', {}, {})));
	put('00_系统/051_模板_初稿.md', make('draft', {}, '# 初稿\n\n在这里写作。'));
	put('00_系统/061_模板_世界观.md', make('worldbuilding', {}, memberBody('world', '世界观', {}, {'snowflake-worldbuilding-kind': 'item'})));
	put('00_系统/081_模板_素材.md', make('material', {}, '# 素材'));
	put('00_系统/091_模板_存档.md', make('archive', {}, '# 存档'));

	for (const [dir, names] of vocabulary) {
		for (const name of names) {
			const path = '20_角色/' + dir + '/' + name + '/' + name + '.md';
			put(path, make('definition', {'snowflake-definition-id': 'definition-' + novelFingerprint(id + '/' + path).slice(0, 24)},
				marked('definition-fields', '\n> [!info] ' + dir.slice(3) + '\n> **名称**：' + name + '\n')));
		}
	}
	put('20_角色/角色总览.base', base(id, 'character', '角色', ['character-name', 'category', 'goal']));
	put('40_场景/场景总览.base', base(id, 'scene', '场景', ['scene-title', 'pov', 'scene-characters', 'linked-manuscript']));
	const groups = ['20_角色', '40_场景'];
	for (const type of worldTypes) {
		const dir = '60_世界观/' + type.folder;
		groups.push(dir);
		put(dir + '/' + type.name + '总览.base', base(id, 'worldbuilding', type.name, ['name', 'description'], type.id));
	}
	for (const group of groups) {
		const prefix = group.slice(group.lastIndexOf('/') + 1).split('_')[0]!.replace(/0$/u, '');
		['类别', '状态', '关系', '自定义字段'].forEach((name, i) => folder(group + '/' + prefix + (i + 1) + '_' + name));
	}
	for (const dir of toolFolders) folder('70_工具/' + dir);
	folder('80_素材');
	folder('90_存档');
	return {folders: [...folders], files};
}
