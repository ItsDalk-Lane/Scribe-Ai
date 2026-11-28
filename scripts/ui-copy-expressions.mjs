import ts from 'typescript';

export function walk(node, action) {
	action(node);
	ts.forEachChild(node, child => { walk(child, action); });
}

export function unwrap(node) {
	while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
		|| ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node))) node = node.expression;
	return node;
}

export function canonicalSymbol(checker, node) {
	const symbol = checker.getSymbolAtLocation(node);
	return symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
}

export function nameOf(node) {
	return ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : undefined;
}

function literalInitializer(node, checker) {
	const symbol = ts.isIdentifier(node) && node.parent && ts.isShorthandPropertyAssignment(node.parent)
		? checker.getShorthandAssignmentValueSymbol(node.parent) : canonicalSymbol(checker, ts.isPropertyAccessExpression(node) ? node.name : node);
	const decl = symbol?.valueDeclaration;
	if (!decl?.initializer) return;
	if (!(ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const)) && !ts.isPropertyAssignment(decl)) return;
	const init = unwrap(decl.initializer);
	if (hasJsx(init)) return;
	if (!canDisplay(checker.getTypeAtLocation(init)) && !ts.isStringLiteralLike(init)) return;
	if (ts.isStringLiteralLike(init) || ts.isTemplateExpression(init) || ts.isConditionalExpression(init)
		|| (ts.isCallExpression(init) && (nameOf(init.expression) === 'tr' || localReturn(init,checker)))
		|| (ts.isBinaryExpression(init) && init.operatorToken.kind === ts.SyntaxKind.PlusToken)) return init;
	if (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init)) return init;
}

function localReturn(call, checker) {
	if (call.arguments.length || !ts.isIdentifier(call.expression)) return;
	const decl = canonicalSymbol(checker, call.expression)?.valueDeclaration;
	if (!decl || decl.getSourceFile().isDeclarationFile) return;
	const fn = ts.isFunctionDeclaration(decl) ? decl
		: ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const) ? unwrap(decl.initializer) : undefined;
	if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
		|| fn.parameters.length || !fn.body || !canDisplay(checker.getTypeAtLocation(call))) return;
	if (!ts.isBlock(fn.body)) return fn.body;
	const statements = fn.body.statements;
	const last = statements.at(-1);
	if (last && ts.isReturnStatement(last) && statements.slice(0,-1).every(statement =>
		ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const))) return last.expression;
}

// Each token belongs to its original source file, including template text in an imported helper.
// Group operators before substituting constants so their precedence survives the substitution.
export function copyValue(value, checker) {
	const active = new Set();
	const tokens = [];
	function visit(node) {
		const isName = ts.isIdentifier(node) && node.parent?.name === node && !ts.isShorthandPropertyAssignment(node.parent);
		const replacement = ts.isCallExpression(node) ? localReturn(node,checker)
			: !isName && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) ? literalInitializer(node,checker) : undefined;
		if (replacement && !active.has(replacement)) {
			active.add(replacement);
			visit(unwrap(replacement));
			active.delete(replacement);
			return;
		}
		if (ts.isStringLiteralLike(node)) {
			const text = ts.isJsxAttribute(node.parent) ? decodeJsx(node.text) : node.text;
			tokens.push([ts.SyntaxKind.StringLiteral,JSON.stringify(text)]);
			return;
		}
		const children = node.getChildren(node.getSourceFile());
		if (!children.length) {
			if (node.kind <= ts.SyntaxKind.LastToken) tokens.push([node.kind,node.getText()]);
			return;
		}
		const group = ts.isBinaryExpression(node) || ts.isConditionalExpression(node) || ts.isArrowFunction(node);
		if (group) tokens.push([ts.SyntaxKind.OpenParenToken,'(']);
		children.forEach(visit);
		if (group) tokens.push([ts.SyntaxKind.CloseParenToken,')']);
	}
	visit(unwrap(value));
	if (tokens.length === 1 && tokens[0][0] === ts.SyntaxKind.StringLiteral) return JSON.parse(tokens[0][1]);
	const dot = kind => kind === ts.SyntaxKind.DotToken || kind === ts.SyntaxKind.QuestionDotToken;
	const expression = tokens.map(([kind,token],i) => i && !dot(kind) && !dot(tokens[i-1][0]) ? ' ' + token : token).join('');
	return {expression};
}

export function canDisplay(type) {
	if (type.isUnion()) return type.types.some(canDisplay);
	return Boolean(type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike));
}

export function hasJsx(node) {
	return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node) || ts.forEachChild(node, hasJsx);
}

export function visibleExpression(node, checker, sink) {
	node = unwrap(node);
	if (!hasJsx(node)) {
		if (canDisplay(checker.getTypeAtLocation(node))) sink('text',node);
	} else if (ts.isConditionalExpression(node)) {
		visibleExpression(node.whenTrue,checker,sink);
		visibleExpression(node.whenFalse,checker,sink);
	} else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
		visibleExpression(node.right,checker,sink);
	} else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
		visibleExpression(node.left,checker,sink);
		visibleExpression(node.right,checker,sink);
	}
}

// The third entry marks a field that may be absent, so forwarded defaults can also be recorded.
export function objectEntries(node, checker, ancestors = new Set()) {
	node = unwrap(node);
	if (!node || ancestors.has(node)) return [];
	const next = new Set(ancestors).add(node);
	const entries = value => objectEntries(value,checker,next);
	if (ts.isIdentifier(node)) return entries(canonicalSymbol(checker,node)?.valueDeclaration?.initializer);
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
		return entries(node.right).map(([key,value]) => [key,value,true]);
	}
	if (ts.isConditionalExpression(node) || (ts.isBinaryExpression(node)
		&& [ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind))) {
		const left = entries(node.whenTrue ?? node.left);
		const right = entries(node.whenFalse ?? node.right);
		const optional = (branch,other) => branch.map(([key,value,maybe]) =>
			[key,value,maybe || !other.some(([field,,uncertain]) => field === key && !uncertain)]);
		return [...optional(left,right), ...optional(right,left)];
	}
	if (!ts.isObjectLiteralExpression(node)) return [];
	return node.properties.flatMap(prop => {
		if (ts.isSpreadAssignment(prop)) return entries(prop.expression);
		if (ts.isShorthandPropertyAssignment(prop)) return [[prop.name.text, prop.name]];
		if (!ts.isPropertyAssignment(prop)) return [];
		const key = ts.isComputedPropertyName(prop.name) ? unwrap(prop.name.expression) : prop.name;
		const literal = ts.isIdentifier(key) && key !== prop.name ? literalInitializer(key,checker) : key;
		return literal?.text !== undefined ? [[literal.text,prop.initializer]] : [];
	});
}

export function isDom(node, checker) {
	const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
	if (type.getProperty('ownerDocument') && type.getProperty('nodeType')) return true;
	// A standalone fixture may lack Obsidian's ambient createEl declarations.
	const init = ts.isIdentifier(node) ? canonicalSymbol(checker,node)?.valueDeclaration?.initializer : node;
	return init && ts.isCallExpression(init) && /^(createEl|createDiv|createSpan|createElement|querySelector)$/u.test(nameOf(init.expression));
}

export function isUiMethod(access,checker) {
	if (!ts.isPropertyAccessExpression(access)) return true;
	const type = checker.getNonNullableType(checker.getTypeAtLocation(access.expression));
	if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
	if (isDom(access.expression,checker)) return true;
	const methods = type.getProperty(access.name.text)?.declarations || [];
	return methods.some(decl => {
		if (/(?:^|[/\\])(?:obsidian[/\\]obsidian|lib\.dom(?:\.iterable)?)\.d\.ts$/u.test(decl.getSourceFile().fileName)) return true;
		for (let scope = decl.parent; scope; scope = scope.parent) {
			if (ts.isModuleDeclaration(scope) && scope.name.text === 'obsidian') return true;
		}
		return false;
	});
}

const jsxEntities = new Map();
export function decodeJsx(text) {
	return text.replace(/&(?:[a-z][a-z0-9]*|#\d+|#x[0-9a-f]+);/giu, entity => {
		if (!jsxEntities.has(entity)) {
			// Use the compiler's JSX entity table, including numeric references, without adding an HTML parser.
			const {outputText} = ts.transpileModule(`<i label="${entity}"/>`, {compilerOptions:{jsx:ts.JsxEmit.React}});
			const js = ts.createSourceFile('entity.js',outputText,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
			let decoded = entity;
			walk(js,node => {
				if (ts.isPropertyAssignment(node) && node.name.text === 'label' && ts.isStringLiteral(node.initializer)) decoded = node.initializer.text;
			});
			jsxEntities.set(entity,decoded);
		}
		return jsxEntities.get(entity);
	});
}

export function jsxText(text) {
	const lines = text.split(/\r\n|\r|\n/u);
	return lines.map((line,i) => {
		line = line.replace(/\t/gu,' ');
		if (i) line = line.replace(/^ +/u,'');
		if (i < lines.length - 1) line = line.replace(/ +$/u,'');
		return line;
	}).filter(Boolean).join(' ');
}

function componentOwner(param) {
	const fn = param.parent;
	return fn.name || ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) ? fn.parent.name : undefined);
}

// Learn string parameters forwarded into UI sinks, then check their concrete JSX/call-site arguments too.
export function forwardedInput(node, checker) {
	const root = ts.isPropertyAccessExpression(node) ? node.expression : node;
	if (!ts.isIdentifier(root)) return;
	const decl = checker.getSymbolAtLocation(root)?.valueDeclaration;
	const binding = decl && ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent) ? decl : undefined;
	if (binding && ts.isPropertyAccessExpression(node)) return;
	const param = binding ? binding.parent.parent : decl;
	if (!param || !ts.isParameter(param)) return;
	const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
	const field = binding ? (binding.propertyName || binding.name).text : ts.isPropertyAccessExpression(node) ? node.name.text : undefined;
	if (field !== 'children' && !(type.isUnion() ? type.types.every(canDisplay) : canDisplay(type))) return;
	const owner = componentOwner(param);
	if (!owner) return;
	const fallback = binding?.initializer ?? (field
		? objectEntries(param.initializer,checker).find(([key]) => key === field)?.[1] : param.initializer);
	return { owner: canonicalSymbol(checker, owner), index: param.parent.parameters.indexOf(param), field, fallback };
}
