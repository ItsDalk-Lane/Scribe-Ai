import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { scanCss } from './ui-style-css.mjs';
import { scanSource } from './ui-style-source.mjs';
import { checkGalleryCoverage } from './ui-gallery-coverage.mjs';
import { checkUiLocalization } from './check-ui-localization.mjs';
import { baselinePath, evaluateStyleBaseline, rules, writeStyleBaseline } from './ui-style-baseline.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const hostVariablePath = 'docs/ui/obsidian-vars.txt';
export { rules };

async function readHostVariables(root) {
	const [manifest, contents] = await Promise.all([
		readFile(path.join(root, 'manifest.json'), 'utf8'),
		readFile(path.join(root, hostVariablePath), 'utf8'),
	]);
	const { minAppVersion } = JSON.parse(manifest);
	const [version, ...lines] = contents.split(/\r?\n/u).map(line => line.trim());
	if (!minAppVersion || version !== '# Obsidian ' + minAppVersion) {
		throw new Error(`${hostVariablePath} 须与最低支持版本 ${minAppVersion} 一致，请用该版本重新实测。`);
	}
	const hostVariables = new Set();
	const optionalHostVariables = new Set();
	for (const line of lines) {
		if (!line || line.startsWith('#')) continue;
		const optional = line.startsWith('?');
		const name = optional ? line.slice(1) : line;
		if (!/^--[a-z][\w-]*$/iu.test(name) || hostVariables.has(name) || optionalHostVariables.has(name)) {
			throw new Error(`${hostVariablePath} 含无效或重复的宿主变量 ${line}`);
		}
		(optional ? optionalHostVariables : hostVariables).add(name);
	}
	if (!hostVariables.size) throw new Error(`${hostVariablePath} 缺少已实测可用的宿主变量`);
	return { hostVariables, optionalHostVariables };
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
	const result = scanCss(css, { runtimeVariables, ...await readHostVariables(root) });
	for (const item of result.findings) findings.push({ file: 'styles.css', ...item });
	return { findings, warnings: result.warnings, galleryErrors: checkGalleryCoverage(program, root) };
}

export async function runUiCheck(root, { updateBaseline = false, sourceBuild = false, expectedDigest, output = console } = {}) {
	if (sourceBuild && updateBaseline) throw new Error('独立构建不能更新基线');
	const { findings, warnings, galleryErrors } = await collectProject(root);
	const pending = [...new Set(warnings.map(warning => warning.message))];
	if (pending.length) output.warn(pending.join('\n'));
	const evaluation = await evaluateStyleBaseline(root, findings, updateBaseline, { sourceBuild, expectedDigest });
	output.log('遗留总数 ' + rules.map(rule => rule + '=' + evaluation.current.totals[rule]).join('  '));
	if (!evaluation.fileChanges.length) output.log('遗留文件相对基线没有增减');
	for (const { file, differences } of evaluation.fileChanges) {
		output.log(file + '  ' + differences.map(({ rule, old, current, delta }) =>
			rule + ' ' + (delta > 0 ? '+' : '') + delta + ' (' + old + ' → ' + current + ')').join('  '));
	}
	const errors = [...evaluation.errors, ...galleryErrors, ...await checkUiLocalization(root)];
	for (const error of errors) output.error(error);
	if (errors.length) return false;
	if (updateBaseline) {
		const nextDigest = await writeStyleBaseline(evaluation);
		output.log('已写入 ' + baselinePath);
		output.log('复核变更后，请将 scripts/ui-style-baseline.mjs 中的 reviewedBaseline 更新为 ' + nextDigest);
	}
	return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	try {
		const args = process.argv.slice(2);
		if (args.length > 1 || (args.length === 1 && !['--update-baseline', '--source-build'].includes(args[0]))) {
			throw new Error('用法：node scripts/check-ui-style.mjs [--update-baseline | --source-build]');
		}
		if (!await runUiCheck(repository, {
			updateBaseline: args[0] === '--update-baseline',
			sourceBuild: args[0] === '--source-build',
		})) process.exitCode = 1;
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
