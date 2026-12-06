export type AnnotationKind = 'comment' | 'remark';

export interface Annotation {
	id: string;
	kind: AnnotationKind;
	/** 所属笔记的库内路径 */
	path: string;
	/** 原始引文：创建时选中的源码文字，永久保留 */
	original: string;
	/** 当前引文：目前用来定位的源码文字 */
	quote: string;
	/** 纯文本引文：去掉加粗、链接等标记后的文字，供阅读视图使用 */
	plain: string;
	/** 引文前后的文字，用来区分重复的引文 */
	before: string;
	after: string;
	/** 当前引文在文件中的字符位置，只用于加速核对 */
	from: number;
	to: number;
	/** 批注内容，纯文本 */
	body: string;
	createdAt: number;
	updatedAt: number;
	/** 成功按本条批注写入后标记。编辑批注或重新选取原文时重新待处理。 */
	applied?: true;
	/** 创建或跟踪时引文在正文中的重复次数。次数改变时不得盲选剩余同文。 */
	repeatCount?: number;
	/** 以下两项只在内存里。失联：笔记还在，但原文找不到。 */
	lost?: true;
	/** 按模糊匹配跟随到的位置，不回写文件 */
	fuzzy?: { from: number; to: number; quote: string };
}

export type NewAnnotation = Pick<Annotation, 'kind' | 'path' | 'original' | 'quote' | 'plain' | 'before' | 'after' | 'from' | 'to' | 'body' | 'repeatCount'>;

export type AnnotationFailureKey = 'annotations-unavailable' | 'annotations-model-unavailable'
	| 'annotations-model-incomplete' | 'annotations-model-changed' | 'annotations-selection-changed';

/** 带文案键的失败：界面层按当前语言显示原因。 */
export class AnnotationFailure extends Error {
	constructor(readonly key: AnnotationFailureKey) {
		super(key);
		this.name = 'AnnotationFailure';
	}
}

/** 需求 3.7.3：月和日不补零，时分秒补零，按本地时区 */
export function annotationTime(createdAt: number): string {
	const date = new Date(createdAt);
	if (!Number.isFinite(date.getTime())) return '';
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
