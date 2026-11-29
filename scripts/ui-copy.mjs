import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { canDisplay, canonicalSymbol, copyValue, decodeJsx, forwardedInput, hasJsx, isDom, isUiMethod, jsxText,
	nameOf, objectEntries, unwrap, visibleExpression, walk } from './ui-copy-expressions.mjs';
import { checkDictionaries } from './ui-copy-dictionaries.mjs';

export const copyBaselinePath = 'scripts/ui-copy-baseline.txt';
const attributes = new Set(['aria-label', 'title', 'placeholder']);
const methods = new Map(Object.entries({ setName: 'text', setDesc: 'text', setTooltip: 'title',
	setPlaceholder: 'placeholder', setButtonText: 'text', setText: 'text', setTitle: 'text' }));
const properties = new Map(Object.entries({ title: 'title', placeholder: 'placeholder', ariaLabel: 'aria-label',
	textContent: 'text', innerText: 'text' }));
function mixedDictionary(node, checker, add) {
	if (!ts.isFunctionDeclaration(node) || !['goalText','skillMenuText'].includes(node.name?.text)) return;
	let variant = 0;
	function entries(value, keys) {
		if (ts.isObjectLiteralExpression(value)) {
			for (const [key, init] of objectEntries(value,checker)) entries(init,[...keys,key]);
		} else if (ts.isConditionalExpression(value)) {
			entries(value.whenTrue,[...keys,variant++]); entries(value.whenFalse,[...keys,variant++]);
		} else add('dictionary ' + keys.join('.'),value);
	}
	if (node.body) walk(node.body, child => {
		if (ts.isReturnStatement(child) && child.expression) entries(child.expression,[node.name.text,variant++]);
	});
}

// Resolve a direct title-to-label copy only when the same DOM receiver was assigned immediately before it.
function copiedTooltipValue(call, checker) {
	const value = call.arguments[1];
	if (!value || !ts.isPropertyAccessExpression(value) || value.name.text !== 'title'
		|| !ts.isPropertyAccessExpression(call.expression)) return value;
	const receiver = call.expression.expression;
	if (!ts.isIdentifier(receiver) || !isDom(receiver,checker)) return value;
	const symbol = checker.getSymbolAtLocation(receiver);
	const declaration = symbol?.valueDeclaration;
	if (!declaration || !ts.isVariableDeclaration(declaration) || !(declaration.parent.flags & ts.NodeFlags.Const)) return value;
	const sameTitle = node => ts.isPropertyAccessExpression(node) && node.name.text === 'title'
		&& checker.getSymbolAtLocation(node.expression) === symbol;
	if (!sameTitle(value) || !ts.isExpressionStatement(call.parent)) return value;
	const block = call.parent.parent;
	if (!ts.isBlock(block) && !ts.isSourceFile(block)) return value;
	const previous = block.statements[block.statements.indexOf(call.parent) - 1];
	const assignment = previous && ts.isExpressionStatement(previous) ? previous.expression : undefined;
	return assignment && ts.isBinaryExpression(assignment) && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken
		&& sameTitle(assignment.left) ? assignment.right : value;
}

export async function collectInlineCopy(root) {
	const files = [];
	for await (const file of glob('src/**/*.{ts,tsx}', {cwd:root})) {
		if (!file.split(path.sep).includes('tests') && !/\.(?:test|spec|d)\.tsx?$/u.test(file)) files.push(path.join(root,file));
	}
	const program = ts.createProgram(files, { jsx:ts.JsxEmit.ReactJSX, types:[], strict:true,
		lib:['lib.es2022.d.ts','lib.dom.d.ts'], module:ts.ModuleKind.ESNext, moduleResolution:ts.ModuleResolutionKind.Bundler });
	const checker = program.getTypeChecker();
	const entries = [];
	const sinks = [];
	const sites = new Map();
	function remember(site,target) {
		const symbol = canonicalSymbol(checker,ts.isPropertyAccessExpression(target) ? target.name : target);
		if (!symbol) return;
		const list = sites.get(symbol) || [];
		list.push(site);
		sites.set(symbol,list);
	}
	function add(kind, value) {
		if (!value || hasJsx(value)) return;
		const type = checker.getTypeAtLocation(value);
		if ((type.flags & ts.TypeFlags.Object) && !ts.isStringLiteralLike(value)) return;
		entries.push(JSON.stringify([kind,copyValue(value,checker)]));
	}
	function sink(kind,value) {
		if (value) sinks.push([kind,value]);
	}
	function attrs(value) {
		for (const [key,init] of objectEntries(value,checker)) if (attributes.has(key)) sink(key,init);
	}
	for (const file of files) {
		const source = program.getSourceFile(file);
		if (source.parseDiagnostics.length) throw new Error(`${path.relative(root,file)} 文案扫描遇到无效 TypeScript`);
		walk(source,node => {
			mixedDictionary(node,checker,add);
			if (ts.isReturnStatement(node) && ts.isBlock(node.parent) && ts.isMethodDeclaration(node.parent.parent) && node.parent.parent.name.getText() === 'getDisplayText') {
				sink('text',node.expression);
			} else if (ts.isJsxText(node)) {
				const text = decodeJsx(jsxText(node.text));
				if (text) entries.push(JSON.stringify(['text',text]));
			} else if (ts.isJsxAttribute(node) && attributes.has(node.name.text)) {
				const init = node.initializer;
				if (init) sink(node.name.text, ts.isJsxExpression(init) ? init.expression : init);
				else entries.push(JSON.stringify([node.name.text,{expression:'true'}]));
			} else if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent)) && node.expression) {
				visibleExpression(node.expression,checker,sink);
			} else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
				if (/^[A-Z]/u.test(node.tagName.getText())) remember(node,node.tagName);
				for (const prop of node.attributes.properties) if (ts.isJsxSpreadAttribute(prop)) attrs(prop.expression);
			} else if (ts.isCallExpression(node)) {
				remember(node,node.expression);
				const name = nameOf(node.expression);
				const symbol = canonicalSymbol(checker,ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression);
				const alias = symbol?.name;
				const args = node.arguments;
				if (methods.has(name) && !isUiMethod(node.expression,checker)) return;
				if (name === 'tr' || alias === 'tr') {
					entries.push(JSON.stringify(['tr',...args.map(arg => copyValue(arg,checker))]));
				} else if (name === 'setTooltip' || alias === 'setTooltip') {
					const isStandalone = ts.isIdentifier(node.expression) || ts.isFunctionDeclaration(symbol?.valueDeclaration ?? node);
					sink('title',args[isStandalone ? 1 : 0]);
				} else if (methods.has(name)) sink(methods.get(name),args[0]);
				else if (name === 'addOption') sink('text',args[1]);
				else if (name === 'addOptions' || name === 'addCommand') {
					for (const [key,init] of objectEntries(args[0],checker)) if (name === 'addOptions' || key === 'name') sink('text',init);
				}
				else if (name === 'addAction' || name === 'addRibbonIcon') sink('title',args[1]);
				else if (name === 'setAttribute' || name === 'setAttr') {
					if (args[0] && ts.isStringLiteralLike(args[0]) && attributes.has(args[0].text)) {
						const kind = args[0].text;
						sink(kind,kind === 'aria-label' ? copiedTooltipValue(node,checker) : args[1]);
					}
				} else if (name === 'setAttrs') attrs(args[0]);
				else if (name === 'createEl' || name === 'createDiv' || name === 'createSpan') {
					for (const [key,init] of objectEntries(args[name === 'createEl' ? 1 : 0],checker)) {
						if (key === 'text') sink('text',init);
						if (key === 'attr') attrs(init);
					}
				} else if (name === 'createTextNode' || name === 'appendText') sink('text',args[0]);
				else if (['append','prepend'].includes(name) && ts.isPropertyAccessExpression(node.expression) && isDom(node.expression.expression,checker)) {
					for (const arg of args) if (canDisplay(checker.getTypeAtLocation(arg))) sink('text',arg);
				}
			} else if (ts.isNewExpression(node) && (nameOf(node.expression) === 'Notice' || canonicalSymbol(checker,node.expression)?.name === 'Notice')) {
				sink('notice',node.arguments?.[0]);
			} else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
				const kind = properties.get(node.left.name.text);
				if (kind && isDom(node.left.expression,checker)) sink(kind,node.right);
			}
		});
	}
	// A shared component can forward one value through several wrappers. Count it at the real sink,
	// once per call site, while ordinary JSX children and named attributes already have their own sinks.
	function resolve(kind,value,active = new Set()) {
		if (!value || active.has(value)) return;
		const input = forwardedInput(unwrap(value),checker);
		if (!input?.owner) { add(kind,value); return; }
		active.add(value);
		for (const site of sites.get(input.owner) || []) {
			const supplied = [];
			let dynamicObject = false;
			let childrenSupplied = false;
			if (ts.isCallExpression(site)) {
				const arg = site.arguments[input.index];
				if (input.field) {
					supplied.push(...objectEntries(arg,checker).filter(([key]) => key === input.field));
					dynamicObject = arg && !supplied.length && !ts.isObjectLiteralExpression(unwrap(arg));
				} else if (arg) supplied.push([undefined,arg]);
			} else {
				if (!input.field) continue;
				childrenSupplied = input.field === 'children' && ts.isJsxOpeningElement(site)
					&& site.parent.children.some(child => !ts.isJsxText(child) || jsxText(child.text));
				for (const prop of site.attributes.properties) {
					if (ts.isJsxAttribute(prop) && prop.name.text === input.field && prop.initializer) {
						const init = ts.isJsxExpression(prop.initializer) ? prop.initializer.expression : prop.initializer;
						if (init) supplied.push([input.field,init]);
					} else if (ts.isJsxSpreadAttribute(prop)) {
						supplied.push(...objectEntries(prop.expression,checker).filter(([key]) => key === input.field));
					}
				}
			}
			const direct = !ts.isCallExpression(site) && (input.field === 'children' || kind === input.field);
			if (!direct) for (const [,init] of supplied) {
				if (!(checker.getTypeAtLocation(init).flags & ts.TypeFlags.Undefined)) resolve(kind,init,active);
			}
			const provided = childrenSupplied || supplied.some(([,init,optional]) => {
				const type = checker.getTypeAtLocation(init);
				const possibilities = type.isUnion() ? type.types : [type];
				return !optional && !possibilities.some(part => part.flags & ts.TypeFlags.Undefined);
			});
			if (!provided && input.fallback) resolve(kind,input.fallback,active);
			else if (dynamicObject) add(kind,value);
		}
		active.delete(value);
	}
	for (const [kind,value] of sinks) resolve(kind,value);
	return entries.sort();
}

export function serializeCopy(entries) {
	return entries.length ? entries.join('\n') + '\n' : '';
}

export async function checkCopy(root) {
	const base = (await readFile(path.join(root,'docs/ui/frozen-paths.txt'),'utf8')).split(/\r?\n/u)[0];
	const errors = checkDictionaries(root,base);
	const current = await collectInlineCopy(root);
	const original = await readFile(path.join(root,copyBaselinePath),'utf8');
	if (original !== serializeCopy(current)) {
		const deltas = new Map();
		for (const entry of original.split('\n').filter(Boolean)) deltas.set(entry,(deltas.get(entry) || 0) - 1);
		for (const entry of current) deltas.set(entry,(deltas.get(entry) || 0) + 1);
		errors.push('内联文案与 ' + copyBaselinePath + ' 不一致');
		for (const [entry,count] of [...deltas].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) {
			if (count) errors.push(`文案 ${count > 0 ? '+' : ''}${count} ${entry}`);
		}
	}
	return errors;
}
