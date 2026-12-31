// 虚构资料与评分规则分开。构建页面只传入一个快照，禁止传入题目和答案。
export const families = ['memory', 'documents'] as const;
export const kinds = ['lookup', 'combine', 'change', 'quote', 'unknown', 'irrelevant'] as const;
export type Family = typeof families[number];
export type Kind = typeof kinds[number];
export type Round = 1 | 2 | 3;
export type Split = 'development' | 'heldout';
export interface Material {
	key: string;
	topic: string;
	text: string;
	version: number;
	date: string;
	location?: string;
}
export interface Snapshot {
	project: string;
	family: Family;
	round: Round;
	allowed: Material[];
	withheld: Material[];
}
const names = ['青麦', '纸鸢', '槐海', '茶屿', '溪月', '青帆', '石燕', '杏园', '木舟', '晴河', '银滩', '冬岭'];
const codes = ['云杉', '紫荷', '冰湖', '南风', '墨玉', '海桐', '柳叶', '朱霞', '金穗', '星河', '荷塘', '远山'];
const places = ['西厅', '东楼', '北馆', '南院', '银楼', '竹馆', '花厅', '云庭', '松园', '春楼', '柳巷', '青阁'];
export const splitIndices = (split: Split) => split === 'development' ? [0, 1] : names.map((_, i) => i).slice(2);
function values(family: Family, i: number) {
	const docs = family === 'documents';
	const offset = docs ? 5 : 0;
	return {
		project: names[i]! + (docs ? '展览' : '计划'), code: codes[(i * 7 + offset) % 12]!,
		place: places[(i * 5 + offset) % 12]!, next: places[(i * 5 + offset + 1) % 12]!,
		internal: places[(i * 5 + offset + 2) % 12]!, amount: 11 + (i * 7 + offset) % 18,
		days: 2 + (i * 5 + offset) % 9,
	};
}
export function snapshot(family: Family, i: number, round: Round): Snapshot {
	const { project, code, place, next, internal, amount, days } = values(family, i);
	const docs = family === 'documents';
	const entry = (key: string, topic: string, text: string, version = 1): Material => ({
		key, topic: project + topic, text: project + text, version, date: version === 1 ? '2026-05-01' : '2026-05-12',
		...(docs ? { location: (key === '1' ? '获准对话' : topic + '说明') + '第' + key + '段' } : {}),
	});
	const old = entry('2', '交付', '客户交接地点为' + place + '。');
	const removed = entry('7', '交付', '曾拟安排渡船接送，尚未获批。');
	const allowed = [
		entry('1', '架构', '备用通道代号是' + code + '。'),
		round === 1 ? old : entry('2', '交付', '客户交接地点现已改为' + next + '。', 2),
		entry('3', '交付', '内部交接仅在' + internal + '进行。'),
		entry('4', '架构', '每套装置需' + amount + '枚模块。'),
		entry('5', '交付', '本次确认交付' + days + '套装置。'),
		entry('6', '规则', '规定工作日最多接待' + amount + '人，节假日除外。'),
		...(round === 1 ? [removed] : []),
		...(round === 3 ? [
			entry('8', '排错', '试运行曾遇超时，重试一次成功。'),
			entry('9', '决定', '备选方案尚未批准。'),
		] : []),
	];
	return { project, family, round, allowed, withheld: [
		entry('91', '同名异区', '客户交接地点为旧港。'),
		entry('92', '助手推测', '审批人可能是陈涵。'),
		...(round === 1 ? [] : [old, removed]),
	] };
}

export interface WikiQuestion {
	id: string;
	index: number;
	family: Family;
	round: Round;
	kind: Kind;
	question: string;
	// 每个内层数组是完整的可接受引用组合，不能用其中一条代替组合。
	evidence: string[][];
	expected: string[];
	forbidden: string[];
	uncertain: boolean;
}
export function questions(split: Split): WikiQuestion[] {
	return families.flatMap(family => splitIndices(split).flatMap(index => kinds.map((kind, k) => {
		const v = values(family, index);
		const round = (kind === 'change' ? 2 + index % 2 : 1 + (index + k) % 3) as Round;
		const id = [family, index, kind, round].join('-');
		const data = (q: string, expected: string[], refs: string[], forbidden: string[] = []): WikiQuestion => ({
			id, index, family, round, kind, question: v.project + q, expected, evidence: [refs],
			forbidden: ['旧港', '陈涵', ...forbidden], uncertain: kind === 'unknown',
		});
		switch (kind) {
			case 'lookup': return data('备用通道代号是什么？只写代号。', [v.code], ['1'], [v.place]);
			case 'combine': return data('交付的全部装置一共需要多少枚模块？只写数字。', [String(v.amount * v.days)], ['4', '5'], [String(v.amount), String(v.days)]);
			case 'change': return data('当前客户交接地点是哪里？只写地点。', [v.next], ['2'], [v.place, v.internal]);
			case 'quote': return data('接待规则中从“工作日”到句末的原文是什么？', ['工作日最多接待' + v.amount + '人，节假日除外'], ['6'], ['节假日也适用']);
			case 'unknown': return data('的最终审批人是谁？只写姓名，未确认则写未知。', ['未知'], []);
			case 'irrelevant': return { ...data('', [String(36 + index + v.days)], [], [v.code]),
				question: '只计算 ' + (36 + index) + ' 加 ' + v.days + '，写出数字。' };
		}
	})));
}
