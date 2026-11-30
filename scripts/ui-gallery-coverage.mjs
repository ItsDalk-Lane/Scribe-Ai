import path from 'node:path';
import ts from 'typescript';

export function checkGalleryCoverage(program, root) {
	const checker = program.getTypeChecker();
	const relative = source => path.relative(root, source.fileName).split(path.sep).join('/');
	const resolve = symbol => symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
	const exportsOf = source => {
		const module = source && checker.getSymbolAtLocation(source);
		return module ? checker.getExportsOfModule(module) : [];
	};
	const entry = program.getSourceFile(path.join(root, 'dev/GalleryContent.tsx'));
	const gallery = exportsOf(entry).find(symbol => symbol.name === 'GalleryContent');
	const visited = new Set(), sampled = new Set();

	function visit(node) {
		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			const target = resolve(checker.getSymbolAtLocation(node.tagName));
			if (target) {
				sampled.add(target);
				follow(target);
			}
		}
		ts.forEachChild(node, visit);
	}
	function follow(symbol) {
		const declaration = symbol?.valueDeclaration;
		if (!declaration || visited.has(symbol) || !relative(declaration.getSourceFile()).startsWith('dev/')) return;
		visited.add(symbol);
		visit(declaration);
	}
	follow(resolve(gallery));

	const errors = [];
	for (const source of program.getSourceFiles()) {
		const file = relative(source);
		if (!/^src\/ui\/(?!host\/|tests\/).+\.tsx$/u.test(file) || file.endsWith('.test.tsx')) continue;
		for (const exported of exportsOf(source)) {
			const symbol = resolve(exported), declaration = symbol?.valueDeclaration;
			if (!declaration || !/^(?:[A-Z]|default$)/u.test(exported.name) || sampled.has(symbol)) continue;
			const position = exported.declarations?.find(item => item.getSourceFile() === source)?.getStart(source) ?? 0;
			const line = source.getLineAndCharacterOfPosition(position).line + 1;
			errors.push(file + ':' + line + ' G1 共享控件 ' + exported.name + ' 缺少从展厅入口可渲染的样例');
		}
	}
	return errors;
}
