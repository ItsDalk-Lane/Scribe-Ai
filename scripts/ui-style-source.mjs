import ts from 'typescript';

const controls = new Set(['button', 'input', 'select', 'textarea']);
const roles = new Set(['switch', 'menu', 'listbox', 'tab', 'combobox']);
const hostControls = new Set([
	'Setting', 'SettingGroup', 'ButtonComponent', 'ExtraButtonComponent', 'DropdownComponent',
	'ToggleComponent', 'TextComponent', 'TextAreaComponent', 'SearchComponent', 'SliderComponent',
	'SecretComponent', 'ColorComponent', 'MomentFormatComponent', 'ProgressBarComponent', 'DisplayValueComponent',
]);

// Each audited host mount permits one matching call. An extra root in the same file still counts.
const hostMounts = new Map([
	['src/interaction/ChatView.tsx', { owner: 'onOpen', target: 'this.contentEl' }],
	['src/interaction/SideChatView.tsx', { owner: 'showChat', target: 'this.contentEl' }],
	['src/interaction/SubagentView.tsx', { owner: 'onOpen', target: 'this.contentEl' }],
	['src/interaction/skills/dialog.tsx', { owner: 'openSkillDialog', target: 'modal.contentEl' }],
	['src/interaction/skills/skillUi.tsx', { owner: 'renderSkillSettings', target: 'container' }],
	['src/interaction/tests/reactDomScripts.test.ts', { test: 'React rejects script elements before DOM creation', target: 'mount as unknown as Element' }],
]);

function nameOf(node) {
	if (!node) return;
	if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
	if (ts.isPropertyAccessExpression(node)) return node.name.text;
	if (ts.isElementAccessExpression(node)) return nameOf(node.argumentExpression);
	if (ts.isComputedPropertyName(node)) return nameOf(node.expression);
}

function importedName(node, checker) {
	const name = ts.isPropertyAccessExpression(node) ? node.name : node;
	const declaration = checker.getSymbolAtLocation(name)?.declarations?.find(ts.isImportSpecifier);
	return declaration ? (declaration.propertyName ?? declaration.name).text : nameOf(node);
}

function inHostMount(node, mount, source) {
	if (!mount || node.arguments[0]?.getText(source) !== mount.target) return false;
	for (let current = node.parent; current; current = current.parent) {
		if (mount.test && ts.isFunctionLike(current)) {
			const call = current.parent;
			return ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === 'test'
				&& ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === mount.test && call.arguments[1] === current;
		}
		if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) {
			return nameOf(current.name) === mount.owner;
		}
	}
	return false;
}

function appearance(property) {
	const cssName = property.replace(/[A-Z]/gu, letter => '-' + letter.toLowerCase());
	return !cssName.startsWith('--') && /(?:^background(?:-|$)|(?:^|-)color$|(?:^|-)radius$|^font(?:-size)?$|^(?:box|text)-shadow$|^z-index$|^(?:fill|stroke|outline|border(?:-(?:top|right|bottom|left|(?:block|inline)(?:-(?:start|end))?))?)$)/u.test(cssName);
}

export function scanSource(file, source, checker) {
	const findings = [];
	const runtimeVariables = new Set();
	const zone = file.startsWith('src/ui/') ? 'ui' : 'legacy';
	let allowedMount = hostMounts.get(file);
	const reported = new Set();

	function report(rule, node, message, scope = zone) {
		if (zone === 'ui' && rule.startsWith('C')) return;
		const position = node.getStart(source);
		const key = [rule, position, message].join('|');
		if (reported.has(key)) return;
		reported.add(key);
		let site;
		if (rule === 'S8') {
			let statement = node;
			while (statement.parent && !ts.isStatement(statement)) statement = statement.parent;
			site = statement.getText(source).replace(/\s+/gu, ' ');
		}
		findings.push({ rule, zone: scope, line: source.getLineAndCharacterOfPosition(position).line + 1, message, site });
	}

	// Resolve local initializers and spreads with the compiler's lexical bindings.
	function values(node, callback, stack = new Set()) {
		if (!node || stack.has(node)) return;
		const next = new Set(stack).add(node);
		if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
			|| ts.isNonNullExpression(node) || ts.isJsxExpression(node) || ts.isTypeAssertionExpression(node)) {
			values(node.expression, callback, next);
		} else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
			// A falsy left operand of && cannot contribute a style object or a role.
			if (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) values(node.left, callback, next);
			values(node.right, callback, next);
		} else if (ts.isConditionalExpression(node)) {
			values(node.whenTrue, callback, next);
			values(node.whenFalse, callback, next);
		} else if (ts.isIdentifier(node)) {
			const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
			if (declaration && ts.isVariableDeclaration(declaration)) values(declaration.initializer, callback, next);
		} else {
			callback(node, next);
		}
	}

	function propertyName(node) {
		if (!node) return;
		const computed = ts.isComputedPropertyName(node) ? node.expression
			: ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
		if (!computed) return nameOf(node);
		const key = checker.getTypeAtLocation(computed);
		return key.isStringLiteral() ? key.value : undefined;
	}

	function possibleElement(node) {
		let type = checker.getTypeAtLocation(node);
		// The scanner omits ambient libraries. Recover explicitly typed records from their syntax.
		if (type.flags & ts.TypeFlags.Any) {
			const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
			const annotation = declaration?.type;
			if (annotation && ts.isTypeReferenceNode(annotation) && ts.isIdentifier(annotation.typeName)
				&& annotation.typeName.text === 'Record' && !checker.getSymbolAtLocation(annotation.typeName)?.valueDeclaration) return false;
			if (declaration?.initializer && ts.isObjectLiteralExpression(declaration.initializer)) {
				type = checker.getTypeAtLocation(declaration.initializer);
			}
		}
		const parts = type.isUnion() ? type.types : [type];
		return parts.some(part => (part.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter))
			|| checker.getPropertyOfType(part, 'setAttribute') || checker.getPropertyOfType(part, 'ownerDocument'));
	}

	function properties(node, callback, stack) {
		values(node, (value, seen) => {
			if (!ts.isObjectLiteralExpression(value)) return;
			for (const property of value.properties) {
				if (ts.isSpreadAssignment(property)) properties(property.expression, callback, seen);
				else if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
					callback(propertyName(property.name), property.initializer ?? property.name, property.name);
				}
			}
		}, stack);
	}

	function isStyleObject(node, seen = new Set()) {
		if (!node || seen.has(node)) return false;
		if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && propertyName(node) === 'style') return true;
		if (!ts.isIdentifier(node)) return false;
		const declared = checker.getSymbolAtLocation(node)?.valueDeclaration;
		return declared && ts.isVariableDeclaration(declared) && isStyleObject(declared.initializer, seen.add(node));
	}

	function styleProperty(property, node, value) {
		if (!property) return;
		if (property.startsWith('--scribe-')) runtimeVariables.add(property);
		const variable = property.startsWith('--');
		const visualVariable = variable && /(?:^|-)(?:accent|background|bg|border|color|control-hover|danger|field|focus|font-size|ink|layer|radius|shadow|success|surface|text|warning|z-index)(?:-|$)/u.test(property);
		if (appearance(property) || visualVariable) report('S8', node, property);
		else if (variable) values(value, possible => {
			if (ts.isStringLiteralLike(possible) && /^(?:#[\da-f]{3,8}\b|(?:rgb|hsl)a?\(|(?:red|blue|green|white|black)$)/iu.test(possible.text.trim())) {
				report('S8', node, property);
			}
		});
	}

	function styleText(node) {
		values(node, value => {
			const raw = ts.isStringLiteralLike(value) ? value.text
				: ts.isTemplateExpression(value) ? [value.head.text, ...value.templateSpans.map(part => part.literal.text)].join('…') : '';
			for (const match of raw.matchAll(/(?:^|;)\s*([\w-]+)\s*:/gu)) styleProperty(match[1], value);
		});
	}

	function role(node, site) {
		values(node, value => {
			if (ts.isStringLiteralLike(value) && roles.has(value.text)) report('C4', site, value.text);
		});
	}

	function attribute(key, value, site) {
		if (key === 'role') role(value, site);
		if (key !== 'style') return;
		properties(value, (prop, val, node) => styleProperty(prop, node, val));
		styleText(value);
	}

	function tag(node, site) {
		values(node, value => {
			if (ts.isStringLiteralLike(value) && controls.has(value.text)) report('C1', site, value.text);
		});
	}

	function checkUiImport(specifier, node) {
		if (zone === 'ui' || !specifier || !ts.isStringLiteralLike(specifier)
			|| !/^@base-ui\/react(?:\/|$)/u.test(specifier.text)) return;
		const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
		if (clause?.isTypeOnly || (ts.isExportDeclaration(node) && node.isTypeOnly)) return;
		const bindings = clause?.namedBindings;
		const named = bindings && ts.isNamedImports(bindings) && !clause.name ? bindings.elements : undefined;
		if (named?.length && named.every(binding => binding.isTypeOnly)) return;
		if (file === 'src/interaction/components/JumpNavigator.tsx' && specifier.text === '@base-ui/react/direction-provider'
			&& named?.length === 1 && (named[0].propertyName ?? named[0].name).text === 'DirectionProvider') return;
		report('C5', specifier, '业务代码须经共享层使用控件：' + specifier.text, 'boundary');
	}

	function checkRenderedImport(tag) {
		if (zone === 'ui') return;
		let binding = tag;
		while (ts.isPropertyAccessExpression(binding)) binding = binding.expression;
		const alias = checker.getSymbolAtLocation(binding);
		let declaration = alias?.declarations?.[0];
		while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
		const specifier = declaration?.moduleSpecifier;
		if (!specifier || !ts.isStringLiteralLike(specifier)
			|| /^(?:[./]|react(?:-dom)?(?:\/|$)|obsidian$|@base-ui\/react(?:\/|$))/u.test(specifier.text)) return;
		report('C5', tag, '第三方 JSX 控件须通过共享层渲染：' + specifier.text, 'boundary');
	}

	function visit(node) {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
			checkUiImport(node.moduleSpecifier, node);
		} else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
			checkUiImport(node.moduleReference.expression, node);
		} else if (ts.isNewExpression(node)) {
			const name = importedName(node.expression, checker);
			if (hostControls.has(name)) report('C2', node, name);
		} else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			if (controls.has(node.tagName.getText(source))) report('C1', node.tagName, node.tagName.text);
			else checkRenderedImport(node.tagName);
			for (const prop of node.attributes.properties) {
				if (ts.isJsxSpreadAttribute(prop)) properties(prop.expression, attribute);
				else attribute(nameOf(prop.name), prop.initializer, prop.name);
			}
		} else if (ts.isCallExpression(node)) {
			const method = importedName(node.expression, checker);
			const [first, second] = node.arguments;
			const receiver = node.expression.expression;
			if (method === 'require' || node.expression.kind === ts.SyntaxKind.ImportKeyword) {
				values(first, specifier => checkUiImport(specifier, node));
			}
			if (method === 'createElement' || method === 'createEl') {
				tag(first, node);
				properties(second, (key, value, site) => {
					if (key === 'attr') properties(value, attribute);
					else attribute(key, value, site);
				});
			}
			if (method === 'createDiv' || method === 'createSpan') {
				properties(first, (key, value) => { if (key === 'attr') properties(value, attribute); });
			}
			if (method === 'createRoot' || method === 'createPortal') {
				if (method === 'createRoot' && inHostMount(node, allowedMount, source)) allowedMount = undefined;
				else report('C3', node, method);
			}
			if (method === 'setCssStyles' || method === 'setCssProps') properties(first, (prop, val, site) => styleProperty(prop, site, val));
			if (method === 'assign' && nameOf(receiver) === 'Object' && isStyleObject(first)) {
				for (const arg of node.arguments.slice(1)) properties(arg, (prop, val, site) => styleProperty(prop, site, val));
			}
			if (method === 'setProperty' && isStyleObject(receiver)) {
				values(first, value => { if (ts.isStringLiteralLike(value)) styleProperty(value.text, node, second); });
			}
			if (method === 'setAttribute' || method === 'setAttr') {
				values(first, value => { if (ts.isStringLiteralLike(value)) attribute(value.text, second, node); });
			}
			if (method === 'setAttrs') properties(first, attribute);
		} else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
			&& (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))) {
			const key = propertyName(node.left);
			if (isStyleObject(node.left.expression)) {
				if (key === 'cssText') styleText(node.right);
				else styleProperty(key, node.left, node.right);
			} else if ((key === 'role' || key === 'style') && possibleElement(node.left.expression)) {
				attribute(key, node.right, node.left);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return { findings, runtimeVariables };
}
