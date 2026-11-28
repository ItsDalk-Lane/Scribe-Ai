import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { scanCss } from './ui-style-css.mjs';
import { scanSource } from './ui-style-source.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
export const rules = ['S1','S2','S3','S4','S5','S6','S7','S8','C1','C2','C3','C4'];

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
	const program = ts.createProgram(files.map(file => path.join(root, file)), {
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
	return { findings, warnings: result.warnings };
}

function counts(findings) {
	const totals = Object.fromEntries(rules.map(rule => [rule,0]));
	for (const { rule } of findings) totals[rule]++;
	return totals;
}

async function main() {
	const { findings, warnings } = await collectProject(repository);
	const pending = [...new Set(warnings.map(warning => warning.message))];
	if (pending.length) console.warn(pending.join('\n'));
	const totals = counts(findings);
	console.log(rules.map(rule => rule + '=' + totals[rule]).join('  '));
	const strict = findings.filter(item => item.zone !== 'legacy');
	for (const item of strict) console.error(item.file + ':' + item.line, item.rule, item.message);
	if (strict.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	await main();
}
