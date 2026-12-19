import { annotationIconName } from './AnnotationCard';
import { drawIcon } from './host/drawIcon';

export interface AnnotationIconOptions {
	id: string;
	kind: 'comment' | 'remark';
	/** 失联：笔记还在，但原文找不到 */
	lost?: boolean;
	label: string;
}

/** 原文尾部的类型图标按钮，创建时还不挂到页面上，由编辑器装饰或阅读视图插到原文末尾。样式由 scribe-annotation-icon 自己写全。 */
export function createAnnotationIcon({ id, kind, lost, label }: AnnotationIconOptions, doc: Document = document): HTMLButtonElement {
	const win = doc.defaultView ?? window;
	const button = win.createEl('button', {
		cls: lost ? `scribe-annotation-icon scribe-annotation-icon-${kind} scribe-annotation-icon-lost`
			: `scribe-annotation-icon scribe-annotation-icon-${kind}`,
		attr: { type: 'button', 'aria-label': label },
	});
	button.dataset.scribeAnnotation = id;
	const icon = win.createSpan({ cls: 'scribe-ui-icon', attr: { 'aria-hidden': 'true' } });
	drawIcon(icon, annotationIconName[kind]);
	button.append(icon);
	if (lost) button.append(win.createSpan({ cls: 'scribe-annotation-lost-badge', attr: { 'aria-hidden': 'true' } }));
	return button;
}

/** 阅读视图里包住被批注文字的标记。 */
export function createAnnotationMark(kind: 'comment' | 'remark', doc: Document = document): HTMLSpanElement {
	const win = doc.defaultView ?? window;
	return win.createSpan({ cls: `scribe-annotation scribe-annotation-${kind}` });
}

/** 把颜色设置写到页面根节点上，正文标记和弹层都能取到。 */
export function applyAnnotationTones(body: HTMLElement, commentColor: string, remarkColor: string) {
	body.style.setProperty('--scribe-annotation-comment-tone', commentColor);
	body.style.setProperty('--scribe-annotation-remark-tone', remarkColor);
}
