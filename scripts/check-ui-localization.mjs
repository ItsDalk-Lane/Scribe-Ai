import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

const languages = ['en', 'zh-CN', 'zh-TW'];
const placeholders = text => [...new Set(Array.from(text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu), match => match[1]))].sort();
const unwrap = node => ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
	? unwrap(node.expression) : node;

export async function checkUiLocalization(root) {
	const errors = [];
	for await (const found of glob('src/**/*.{ts,tsx}', { cwd: root })) {
		const file = found.split(path.sep).join('/');
		if (file.split('/').includes('tests') || /\.(?:test|spec|d)\.tsx?$/u.test(file)) continue;
		const source = ts.createSourceFile(file, await readFile(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
		const declarations = new Map(source.statements.filter(ts.isVariableStatement)
			.flatMap(statement => [...statement.declarationList.declarations])
			.filter(declaration => declaration.initializer && ts.isIdentifier(declaration.name))
			.map(declaration => [declaration.name.text, declaration.initializer]));
		function error(node, message) {
			const { line } = source.getLineAndCharacterOfPosition(node.getStart());
			errors.push(`${file}:${line + 1} ${message}`);
		}
		function dictionary(node, key = '', entries = new Map()) {
			node = unwrap(node);
			if (ts.isStringLiteralLike(node)) {
				if (entries.has(key)) error(node, `界面文案「${key}」重复`);
				entries.set(key, node);
			} else if (ts.isObjectLiteralExpression(node)) {
				const names = new Set();
				for (const prop of node.properties) {
					if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) {
						error(prop, '三语文案表必须使用明确的文案键');
						continue;
					}
					if (names.has(prop.name.text)) error(prop, `界面文案「${prop.name.text}」重复`);
					names.add(prop.name.text);
					dictionary(prop.initializer, key ? `${key}.${prop.name.text}` : prop.name.text, entries);
				}
			} else if (ts.isArrayLiteralExpression(node)) {
				node.elements.forEach((item, index) => dictionary(item, `${key}[${index}]`, entries));
			} else {
				error(node, `界面文案「${key}」必须是常量文字，参数请使用 {name}`);
			}
			return entries;
		}
		function compare(node, variants, key) {
			if (variants.length !== languages.length) {
				error(node, `界面文案「${key}」必须有英文、简体中文和繁体中文三项`);
				return;
			}
			const copies = variants.map(variant => {
				// 与直接声明的表相同，检查按需初始化的常量。只认 () => table ??= { … }。
				if (ts.isArrowFunction(variant) && !variant.parameters.length && ts.isBinaryExpression(variant.body)
					&& variant.body.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken
					&& ts.isIdentifier(variant.body.left) && ts.isObjectLiteralExpression(variant.body.right)) {
					return dictionary(variant.body.right, key);
				}
				return dictionary(variant, key);
			});
			for (const name of new Set(copies.flatMap(copy => [...copy.keys()]))) {
				const texts = copies.map(copy => copy.get(name));
				if (texts.some(text => text === undefined)) {
					error(node, `界面文案「${name}」缺少 ${languages.filter((_, index) => !texts[index]).join('、')}`);
					continue;
				}
				if (texts.some(text => !text.text.length)) error(node, `界面文案「${name}」含有空译文`);
				const fields = texts.map(text => placeholders(text.text).join(', '));
				if (new Set(fields).size !== 1) {
					error(node, `界面文案「${name}」的占位符不一致（${languages.map((language, index) => `${language}：${fields[index] || '无'}`).join('；')}）`);
				}
			}
		}
		function checkRow(row, key) {
			const value = unwrap(row);
			if (ts.isArrayLiteralExpression(value)) compare(row, [...value.elements], key);
			else error(row, `界面文案「${key}」必须在表内声明三项译文`);
		}
		function visit(node) {
			if (ts.isIdentifier(node) && node.text === 'getLanguage' && file !== 'src/interaction/uiLanguage.ts') {
				error(node, '界面语言只能由统一入口读取 Obsidian 设置');
			} else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'selectUiText') {
				const input = node.arguments[0];
				if (input && ts.isArrayLiteralExpression(input)) {
					compare(input, input.elements.map(item => ts.isIdentifier(item) ? declarations.get(item.text) ?? item : item), '文案表');
				}
			} else if (ts.isVariableDeclaration(node) && node.initializer
				&& (node.type?.getText().includes('Localized<string>')
					|| ts.isSatisfiesExpression(node.initializer) && node.initializer.type.getText().includes('Localized<string>'))) {
				const table = unwrap(node.initializer);
				if (ts.isObjectLiteralExpression(table)) {
					const keys = new Set();
					for (const row of table.properties) {
						if (!ts.isPropertyAssignment(row) || !(ts.isIdentifier(row.name) || ts.isStringLiteralLike(row.name))) {
							error(row, '三语文案表必须逐条声明译文');
							continue;
						}
						const key = row.name.text;
						if (keys.has(key)) error(row, `界面文案「${key}」重复`);
						keys.add(key);
						checkRow(row.initializer, key);
					}
				} else checkRow(node.initializer, node.name.getText());
			} else if (file.startsWith('src/communication/') && ts.isPropertyAssignment(node) && node.name.getText() === 'label'
				&& ts.isArrayLiteralExpression(unwrap(node.initializer))) {
				checkRow(node.initializer, '媒体字段标签');
			}
			ts.forEachChild(node, visit);
		}
		visit(source);
	}
	return errors.sort();
}
