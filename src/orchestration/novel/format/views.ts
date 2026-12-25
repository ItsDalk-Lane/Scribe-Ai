import { attributes, type Kind, relationKeys, worldTypes } from './schema';
import { asList, marked, type Properties, text } from './markdown';

const progress = new Map([['not-started', '未开始'], ['in-progress', '进行中'], ['in-revision', '修订中'], ['complete', '已完成']]);

export function worldKind(attrs: Properties): string {
	const type = text(attrs['snowflake-worldbuilding-kind']);
	return worldTypes.find(t => t.id === type)?.name || type || text(attrs['种类']);
}

// 原插件可从属性重新生成三个概览。关系记录、备注、自定义字段另有区段，不属于概览。
export function summary(kind: Kind, attrs: Properties): string {
	const rows: [string, string][] = [];
	const list = (key: string) => asList(attrs[key]).join('、');
	rows.push(['别名', list('aliases')], ['类别', list('snowflake-category')]);
	let title: string;
	if (kind === 'person') {
		title = '角色概览';
		for (const [field, label] of Object.entries({arc: '一句话故事概述', motive: '动机', goal: '目标', conflict: '冲突', growth: '成长'})) {
			rows.push([label, text(attrs[attributes.person![field]!])]);
		}
	} else if (kind === 'scene') {
		title = '场景概览';
		const pov = text(attrs[relationKeys.pov]);
		rows.push(['视点人物', pov === 'omniscient' ? '全知视角' : pov === 'multiple' ? '多人视角' : pov],
			['时间', list(relationKeys.time)], ['地点', list(relationKeys.place)], ['人物', list(relationKeys.cast)],
			['冲突', text(attrs['snowflake-conflict'])]);
	} else {
		const type = worldKind(attrs);
		title = worldTypes.some(t => t.name === type) ? type + '概览' : type;
		if (type === '时间') {
			const period = attrs['snowflake-time-kind'] === 'period';
			if (attrs['snowflake-time-kind']) rows.push(['类型', period ? '时间段' : '时间点']);
			rows.push([period ? '开始' : '时间', list('snowflake-time-start')], ['结束', list('snowflake-time-end')]);
		}
		rows.push(['描述', text(attrs['snowflake-description'])]);
	}
	rows.push(['进度', progress.get(text(attrs['snowflake-progress-status'])) ?? '']);
	return ['> [!info] ' + title, ...rows.filter(([, value]) => value.trim())
		.map(([label, value]) => '> **' + label + '**：' + value.replace(/\r\n?|\n/gu, '\n> '))].join('\n>\n').replace('\n>\n', '\n');
}

const heading = (name: string, key: string, value: string | undefined) => '## ' + name + '\n\n' + marked(key, value);

export function memberBody(kind: Kind, name: string, fields: Record<string, string>, attrs: Properties): string {
	const parts = ['# ' + name];
	switch (kind) {
		case 'person':
			parts.push(marked('character-fields', '\n' + summary(kind, attrs) + '\n'),
				heading('第三步 · 一段式故事梗概', 'one-paragraph-storyline', fields.brief),
				heading('第五步 · 人物大纲', 'character-synopsis', fields.outline),
				heading('第七步 · 角色档案', 'character-profile', fields.profile));
			break;
		case 'scene':
			parts.push(marked('scene-fields', '\n' + summary(kind, attrs) + '\n'),
				heading('第八步 · 具体事件', 'scene-events', fields.events),
				heading('第九步 · 场景规划（可选）', 'scene-planning', fields.plan));
			break;
		case 'world':
			parts.push(marked('entity-fields', '\n' + summary(kind, attrs) + '\n'),
				heading('备注', 'entity-notes', fields.notes));
			break;
		case 'chapter':
			parts.push(fields.body ?? '');
			break;
		default: throw new Error('请选择人物、场景、章节或世界观。');
	}
	return parts.join('\n\n');
}
