import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { scanCss } from './ui-style-css.mjs';
import { scanSource } from './ui-style-source.mjs';
import { checkGalleryCoverage } from './ui-gallery-coverage.mjs';
import { checkFrozenPaths } from './ui-frozen-paths.mjs';
import { checkCopy } from './ui-copy.mjs';
import { checkUiLocalization } from './check-ui-localization.mjs';
import { baselinePath, evaluateStyleBaseline, rules, writeStyleBaseline } from './ui-style-baseline.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
export { rules };

async function readHostVariables(root) {
	try {
		const contents = await readFile(path.join(root, 'docs/ui/obsidian-vars.txt'), 'utf8');
		return new Set(contents.split(/\r?\n/u).map(line => line.trim()).filter(Boolean));
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
}

export async function collectProject(root) {
	const files = [];
	for await (const file of glob('src/**/*.{ts,tsx}', { cwd: root })) files.push(file);
	files.sort();
	const gallery = [];
	for await (const file of glob('dev/**/*.{ts,tsx}', { cwd: root })) gallery.push(file);
	const program = ts.createProgram([...files, ...gallery].map(file => path.join(root, file)), {
		noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest,
	});
	const checker = program.getTypeChecker();
	const findings = [];
	const runtimeVariables = new Set();
	for (const file of files) {
		const relative = file.split(path.sep).join('/');
		const source = program.getSourceFile(path.join(root, file));
		const result = scanSource(relative, source, checker);
		for (const item of result.findings) findings.push({ file: relative, ...item });
		if (!relative.includes('/tests/') && !/\.test\.tsx?$/u.test(relative)) {
			for (const variable of result.runtimeVariables) runtimeVariables.add(variable);
		}
	}
	const css = await readFile(path.join(root, 'styles.css'), 'utf8');
	const result = scanCss(css, { runtimeVariables, hostVariables: await readHostVariables(root) });
	for (const item of result.findings) findings.push({ file: 'styles.css', ...item });
	return { findings, warnings: result.warnings, galleryErrors: checkGalleryCoverage(program, root) };
}

export async function runUiCheck(root, { updateBaseline = false, auditRefactor = false, output = console } = {}) {
	const { findings, warnings, galleryErrors } = await collectProject(root);
	const pending = [...new Set(warnings.map(warning => warning.message))];
	if (pending.length) output.warn(pending.join('\n'));
	const evaluation = await evaluateStyleBaseline(root, findings, updateBaseline);
	output.log('遗留总数 ' + rules.map(rule => rule + '=' + evaluation.current.totals[rule]).join('  '));
	if (!evaluation.fileChanges.length) output.log('遗留文件相对基线没有增减');
	for (const { file, differences } of evaluation.fileChanges) {
		output.log(file + '  ' + differences.map(({ rule, old, current, delta }) =>
			rule + ' ' + (delta > 0 ? '+' : '') + delta + ' (' + old + ' → ' + current + ')').join('  '));
	}
	const errors = [...evaluation.errors, ...galleryErrors, ...await checkUiLocalization(root)];
	if (auditRefactor) errors.push(...await checkCopy(root), ...await checkFrozenPaths(root));
	for (const error of errors) output.error(error);
	if (errors.length) return false;
	if (updateBaseline) {
		await writeStyleBaseline(evaluation);
		output.log('已写入 ' + baselinePath);
	}
	return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	try {
		const args = process.argv.slice(2);
		const options = new Set(args);
		if (options.size !== args.length || args.some(arg => arg !== '--update-baseline' && arg !== '--audit-refactor')) {
			throw new Error('用法：node scripts/check-ui-style.mjs [--update-baseline] [--audit-refactor]');
		}
		if (!await runUiCheck(repository, {
			updateBaseline: options.has('--update-baseline'), auditRefactor: options.has('--audit-refactor'),
		})) process.exitCode = 1;
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
