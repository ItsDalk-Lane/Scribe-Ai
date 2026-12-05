import { setIcon } from 'obsidian';

type Shape = readonly [tag: 'path' | 'circle', attrs: Readonly<Record<string, string>>];

/** 插件内置的图标（Lucide，ISC）。Obsidian 自带的图标集是发布时固定的旧版，其中没有这几个名字。 */
const bundled: Record<string, readonly Shape[]> = {
	'message-circle-more': [['path', { d: 'M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719' }],
		['path', { d: 'M8 12h.01' }], ['path', { d: 'M12 12h.01' }], ['path', { d: 'M16 12h.01' }]],
	'message-circle-exclamation-point': [['path', { d: 'M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719' }],
		['path', { d: 'M12 8v4' }], ['path', { d: 'M12 16h.01' }]],
	sparkles: [['path', { d: 'M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z' }],
		['path', { d: 'M20 2v4' }], ['path', { d: 'M22 4h-4' }], ['circle', { cx: '4', cy: '20', r: '2' }]],
	'circle-alert': [['circle', { cx: '12', cy: '12', r: '10' }], ['path', { d: 'M12 8v4' }], ['path', { d: 'M12 16h.01' }]],
};
const namespace = 'http://www.w3.org/2000/svg';
const frame: Record<string, string> = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
	'stroke-linecap': 'round', 'stroke-linejoin': 'round' };

/** 逐个建节点拼出图形，不经过 innerHTML；没有内置图形的名字回落到宿主自带的图标集。 */
export function drawIcon(element: HTMLElement, name: string) {
	const shape = bundled[name];
	if (!shape) { setIcon(element, name); return; }
	const doc = element.ownerDocument;
	const svg = doc.createElementNS(namespace, 'svg');
	for (const [key, value] of Object.entries(frame)) svg.setAttribute(key, value);
	for (const [tag, attrs] of shape) {
		const node = doc.createElementNS(namespace, tag);
		for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
		svg.append(node);
	}
	element.replaceChildren(svg);
}
