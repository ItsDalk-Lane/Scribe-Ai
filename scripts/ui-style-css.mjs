// Only positive containment by these chat-specific classes grants the S2 exception.
const messageClasses = new Set(['scribe-markdown-block', 'scribe-answer-markdown']);
const markers = ['tokens:start', 'tokens:end', 'ui:start', 'ui:end'];
// transparent and currentColor carry transparency/inherited color; neither is counted as a fixed color.
const namedColors = new Set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood '
	+ 'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey '
	+ 'darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey '
	+ 'darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite '
	+ 'gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon '
	+ 'lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue '
	+ 'lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid '
	+ 'mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose '
	+ 'moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred '
	+ 'papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen '
	+ 'seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet '
	+ 'wheat white whitesmoke yellow yellowgreen').split(' '));

// Keep strings and balanced functions atomic when splitting selectors, rules and declarations.
function tokenize(css) {
	const lex = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\s+|[+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?(?:[a-zA-Z][\w-]*|%)?|(?:\\(?:[\da-fA-F]{1,6}[ \t\r\n\f]?|[^\n\r\f])|[\w\u0080-\uFFFF-])+|[\s\S]/gu;
	const root = [], stack = [{ children: root }];
	const closers = { '(': ')', '[': ']', '{': '}' };
	let line = 1;
	for (const match of css.matchAll(lex)) {
		const raw = match[0], start = match.index;
		const token = { value: raw, line, start, end: start + raw.length };
		line += (raw.match(/\r\n|[\r\n\f]/g) ?? []).length;
		const parent = stack.at(-1);
		if (raw.startsWith('/*')) {
			if (!raw.endsWith('*/')) throw new Error('CSS 注释未闭合，行 ' + token.line);
			const marker = /^\/\*\s*@scribe-(tokens|ui):(start|end)\s*\*\/$/.exec(raw);
			if (!marker) continue;
			if (stack.length !== 1) throw new Error('样式区标记必须位于顶层，行 ' + token.line);
			token.marker = marker[1] + ':' + marker[2];
		} else if (Object.hasOwn(closers, raw)) {
			token.children = [];
			token.close = closers[raw];
			const previous = parent.children.at(-1);
			if (raw === '(' && previous?.word && previous.end === start) {
				parent.children.pop();
				token.fn = previous.value.toLowerCase();
				token.start = previous.start;
				token.line = previous.line;
			}
			stack.push(token);
		} else if (raw === ')' || raw === ']' || raw === '}') {
			if (parent.close !== raw) throw new Error('CSS 括号不匹配，行 ' + token.line);
			parent.end = token.end;
			stack.pop();
			continue;
		} else if (/^\s/u.test(raw)) token.value = ' ';
		else if (/^["']/u.test(raw)) {
			if (raw.length === 1) throw new Error('CSS 字符串未闭合，行 ' + token.line);
		} else if (/^[\w\\\u0080-\uFFFF-]/u.test(raw)) {
			token.word = true;
			token.value = raw.replace(/\\([\da-fA-F]{1,6})[ \t\r\n\f]?|\\([^\n\r\f])/gu, (_, hex, char) => {
				const point = Number.parseInt(hex, 16);
				return char ?? String.fromCodePoint(point > 0 && point <= 0x10ffff ? point : 0xfffd);
			});
		}
		parent.children.push(token);
	}
	if (stack.length !== 1) throw new Error('CSS 括号未闭合，行 ' + stack.at(-1).line);
	return root;
}

function split(nodes, separator) {
	const parts = [[]];
	for (const node of nodes) {
		if (node.value === separator) parts.push([]);
		else parts.at(-1).push(node);
	}
	return parts;
}

const trim = (nodes) => nodes.filter((node) => node.value !== ' ');
const variableName = (node) => trim(node.children)[0]?.value;
const pluginName = (name) => name?.startsWith('--scribe-');

function ownedSelector(nodes, markdown = false) {
	// Descendant/child keeps an ancestor scope. A sibling loses the preceding subject's own scope.
	let ancestor = false, subject = false;
	const combinators = ['>', '+', '~'];
	const tokens = nodes.filter((node, i) => node.value !== ' ' ||
		(i > 0 && i + 1 < nodes.length && !combinators.includes(nodes[i-1].value) && !combinators.includes(nodes[i+1].value)));
	for (const [i, node] of tokens.entries()) {
		const previous = tokens[i-1]?.value;
		if (node.value === ' ' || node.value === '>') {
			ancestor ||= subject;
			subject = false;
		} else if (node.value === '+' || node.value === '~') subject = false;
		else if (node.word && (previous === '.' || previous === '#')) {
			subject ||= markdown ? previous === '.' && messageClasses.has(node.value) : node.value.startsWith('scribe-');
		} else if ((node.fn === 'is' || node.fn === 'where') && previous === ':') {
			subject ||= split(node.children, ',').every((part) => ownedSelector(part, markdown));
		} else if (node.value === '[' && !markdown) {
			const attr = trim(node.children).map(({ value }) => value).join('');
			subject ||= /^(?:class\^=["']scribe-|class\*=["'] scribe-|class~?=["']scribe-[\w-]+["']$|data-type=["']scribe-(?:chat|side-chat|subagent)-view["']$)/.test(attr);
		}
	}
	return ancestor || subject;
}

function nestedSelectors(parents, children) {
	if (!parents.length) return children;
	function replace(nodes, parent, used) {
		return nodes.flatMap((node) => {
			if (node.value === '&') { used.value = true; return parent; }
			return node.children ? [{ ...node, children: replace(node.children, parent, used) }] : [node];
		});
	}
	return children.flatMap((child) => parents.map((parent) => {
		const used = { value: false };
		const expanded = replace(child, parent, used);
		return used.value ? expanded : [...parent, { value: ' ' }, ...child];
	}));
}

// Inspect fallback branches as values, keeping the variable identifier out of color and size checks.
function variableFallback(node) {
	const comma = node.children.findIndex((part) => part.value === ',');
	return comma < 0 ? [] : node.children.slice(comma + 1);
}

function* valueNodes(nodes) {
	for (const node of nodes) {
		if (node.value === ' ' || node.fn === 'url') continue;
		yield node;
		if (node.fn === 'var') yield* valueNodes(variableFallback(node));
		else if (node.children) yield* valueNodes(node.children);
	}
}

const exemptValue = /^(?:none|inherit|auto|[-+]?(?:0+(?:\.0*)?|\.0+)(?:e[+-]?\d+)?(?:%|[a-z]+)?)$/i;
const numericTime = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:ms|s)$/i;
const mathFunction = (node) => ['calc', 'min', 'max', 'clamp'].includes(node.fn);
const sizes = /^(?:xx?-small|small|medium|large|xx?-large|xxx-large|smaller|larger)$/i;
function rawSize(node) {
	if (node.fn === 'var') return !pluginName(variableName(node));
	if (node.children) return node.fn !== undefined && !mathFunction(node);
	return !exemptValue.test(node.value) && !['/', ',', '+', '-', '*'].includes(node.value);
}

function hostTimeInShorthand(parts, mathIsTime) {
	return split(parts, ',').some((track) => {
		// A transition's top-level calculation must be a time. Animation also accepts a numeric iteration count.
		const timeSlot = mathIsTime || track.some(({ value }) => value.toLowerCase() === 'infinite' || /^\d*\.?\d+$/.test(value));
		return track.some((node) => {
			const variable = node.fn === 'var';
			if (!variable && !mathFunction(node)) return false;
			const expression = [...valueNodes([node])];
			const hasTimeUnit = expression.some(({ value }) => numericTime.test(value));
			if (variable) {
				const fallback = variableFallback(node);
				if (!pluginName(variableName(node)) && (hasTimeUnit || timeSlot && fallback.some(mathFunction))) return true;
				return hostTimeInShorthand(fallback, timeSlot);
			}
			return (timeSlot || hasTimeUnit)
				&& expression.some((part) => part.fn === 'var' && !pluginName(variableName(part)));
		});
	});
}

function unapprovedValue(property, parts, values) {
	if (/^(?:-webkit-)?(?:transition|animation)(?:-duration|-delay)?$/.test(property)) {
		if (/-(duration|delay)$/.test(property)) return values.some(rawSize);
		return values.some(({ value }) => numericTime.test(value) && parseFloat(value) !== 0)
			|| hostTimeInShorthand(parts, property.endsWith('transition'));
	}
	if (property === 'font') {
		// Font weight and line height are not font size. A shorthand token can supply the whole font.
		const explicitSize = (node) => mathFunction(node)
			|| sizes.test(node.value) || /^(?:\d+(?:\.\d+)?|\.\d+)(?:[a-z]+|%)$/i.test(node.value);
		const [beforeSlash, afterSlash] = split(parts, '/');
		const size = afterSlash ? beforeSlash.at(-1) : beforeSlash.find(explicitSize);
		if (size) return [...valueNodes([size])].some(rawSize);
		return beforeSlash.filter((node) => node.fn === 'var')
			.some((node) => [...valueNodes([node])].some((part) => explicitSize(part) && rawSize(part)));
	}
	if (!/^(?:border-(?:(?:top|bottom|start|end)-(?:left|right|start|end)-)?radius|font-size|box-shadow|z-index)$/.test(property)) return false;
	return values.some((node) => property === 'box-shadow' && node.value.toLowerCase() === 'inset' ? false : rawSize(node));
}

export function scanCss(css, { hostVariables, optionalHostVariables = new Set(), runtimeVariables = new Set() } = {}) {
	const tree = tokenize(css), seen = tree.filter((node) => node.marker).map(({ marker }) => marker);
	const top = trim(tree);
	if (seen.join() !== markers.join() || top[0]?.marker !== markers[0] || top.at(-1)?.marker !== markers.at(-1)) {
		throw new Error('CSS 顶层标记必须唯一，token 区在开头，原语区在末尾，顺序为 ' + markers.join(', '));
	}
	const findings = [], warnings = [], references = [], definitions = new Set(runtimeVariables);
	let zone = 'legacy';
	const add = (rule, node, message, site) => findings.push({ rule, line: node.line, message, zone, site });
	const text = nodes => css.slice(nodes[0].start, nodes.at(-1).end)
		.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\s+/gu, value => /^\s/u.test(value) ? ' ' : value);
	function declaration(nodes, selectors, ancestors) {
		const colon = nodes.findIndex(({ value }) => value === ':');
		if (colon !== 1 || !nodes[0].word) throw new Error('CSS 声明无效，行 ' + nodes[0].line);
		const prop = nodes[0].value, property = prop.startsWith('--') ? prop : prop.toLowerCase();
		if (pluginName(prop)) definitions.add(prop);
		const parts = nodes.slice(colon + 1), values = [...valueNodes(parts)];
		const site = [...ancestors, property + ': ' + (parts.length ? text(parts) : '')].join(' > ');
		const bodyOnly = selectors.length > 0 && selectors.every((selector) => ownedSelector(selector, true));
		for (const [i, node] of values.entries()) {
			if (node.fn === 'var') {
				const name = variableName(node);
				if (!name?.startsWith('--')) continue;
				if (pluginName(name)) references.push({ rule: 'S7', line: node.line, message: name, zone, site });
				else if (zone === 'tokens') {
					if (hostVariables && !hostVariables.has(name)) {
						if (!optionalHostVariables.has(name)) add('S7', node, '宿主清单未定义 ' + name, site);
						else if (!trim(variableFallback(node)).length) add('S7', node, '条件宿主变量缺少回退值 ' + name, site);
					}
					if (!hostVariables) warnings.push({ rule: 'S7', line: node.line, message: '未提供宿主变量清单，待核实 ' + name, zone });
				} else if (!bodyOnly) add('S2', node, '直接引用宿主变量 ' + name, site);
			}
			if (zone === 'tokens') continue;
			const value = node.value.toLowerCase(), next = values[i+1];
			const colorSlot = /^(?:--|color$|accent-color$|background|border|outline|(?:box|text)-shadow|fill|stroke|filter|mask|caret-|scrollbar-|column-rule|text-decoration|text-emphasis|flood-color|stop-color|lighting-color|.*-color$)/.test(property);
			if (['rgb','rgba','hsl','hsla'].includes(node.fn) || (value === '#' && next?.start === node.end && /^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(next.value))
				|| (colorSlot && node.word && namedColors.has(value))) add('S1', node, '固定颜色 ' + (value === '#' ? '#' + next.value : node.fn ?? value), site);
			if (node.fn && /^(?:-webkit-)?(?:repeating-)?(?:linear|radial|conic)-gradient$/.test(node.fn)) add('S5', node, node.fn, site);
		}
		if (zone === 'tokens') return;
		if (/^(?:-webkit-)?backdrop-filter$|^text-shadow$/.test(property)) add('S5', nodes[0], property, site);
		const important = parts.at(-2)?.value === '!' && parts.at(-1)?.value.toLowerCase() === 'important';
		if (important) add('S4', parts.at(-2), '!important', site);
		const style = important ? parts.slice(0, -2) : parts;
		if (unapprovedValue(property, style, [...valueNodes(style)])) add('S3', nodes[0], property + ' 含未通过 token 提供的值', site);
	}
	function visit(list, parents = [], keyframes = false, ancestors = []) {
		let pending = [];
		function flush() {
			const words = trim(pending);
			if (words.length && words[0].value !== '@') declaration(words, parents, ancestors);
			pending = [];
		}
		for (const node of list) {
			if (node.marker) {
				flush();
				zone = node.marker.endsWith(':start') ? node.marker.split(':')[0] : 'legacy';
			} else if (node.value === ';') flush();
			else if (node.value === '{') {
				const head = trim(pending);
				if (!head.length) throw new Error('CSS 规则缺少选择器，行 ' + node.line);
				const location = [...ancestors, text(head)];
				if (head[0].value === '@') visit(node.children, parents, keyframes || /^(?:-webkit-)?keyframes$/i.test(head[1]?.value), location);
				else if (keyframes) visit(node.children, [], false, location);
				else {
					const branches = split(pending, ',');
					const selectors = branches.flatMap((branch) => {
						const expanded = nestedSelectors(parents, [branch]);
						if (zone !== 'tokens' && expanded.some((selector) => !ownedSelector(selector))) {
							const words = trim(branch);
							const start = words[0] ?? node;
							add('S6', start, '选择器缺少插件作用域：' + css.slice(start.start, words.at(-1)?.end ?? node.start), location.join(' > '));
						}
						return expanded;
					});
					visit(node.children, selectors, false, location);
				}
				pending = [];
			} else pending.push(node);
		}
		flush();
	}
	visit(tree);
	for (const ref of references) if (!definitions.has(ref.message)) findings.push({ ...ref, message: '未定义 ' + ref.message });
	return { findings, warnings };
}
