import { spawnSync } from 'node:child_process';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export const rules = ['S1','S2','S3','S4','S5','S6','S7','S8','C1','C2','C3','C4'];
export const baselinePath = 'scripts/ui-style-baseline.json';
const zeroCounts = () => Object.fromEntries(rules.map(rule => [rule, 0]));
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkFile(file) {
	return file === 'styles.css' || (/^src\/.+\.tsx?$/u.test(file) && !file.startsWith('src/ui/')
		&& !file.includes('\\') && file.split('/').every(part => part && part !== '.' && part !== '..'));
}

function parseBaseline(text, source) {
	let value;
	try { value = JSON.parse(text); }
	catch { throw new Error(source + ' 不是完整的 JSON'); }
	const invalid = () => { throw new Error(source + ' 的规则、文件计数或总数不完整或不一致'); };
	if (!isRecord(value) || value.version !== 1 || !isRecord(value.files) || !isRecord(value.totals)
		|| Object.keys(value.totals).length !== rules.length) invalid();
	const totals = zeroCounts();
	for (const [file, counts] of Object.entries(value.files)) {
		if (!checkFile(file) || !isRecord(counts) || !Object.keys(counts).length) invalid();
		for (const [rule, n] of Object.entries(counts)) {
			if (!rules.includes(rule) || !Number.isSafeInteger(n) || n <= 0) invalid();
			if ((file === 'styles.css') !== /^S[1-7]$/u.test(rule)) invalid();
			totals[rule] += n;
		}
	}
	if (rules.some(rule => !Number.isSafeInteger(value.totals[rule]) || value.totals[rule] !== totals[rule])) invalid();
	if (value.legacyStyles !== undefined && (!Array.isArray(value.legacyStyles)
		|| value.legacyStyles.some(site => typeof site !== 'string' || !site))) invalid();
	return value;
}

function legacyStyleKey({ file, rule, message, site }) {
	return JSON.stringify([file, rule, message, site]);
}

function excessSites(allowed, proposed, key = value => value) {
	const remaining = new Map();
	for (const site of allowed) remaining.set(site, (remaining.get(site) ?? 0) + 1);
	return proposed.filter(value => {
		const site = key(value), count = remaining.get(site) ?? 0;
		if (!count) return true;
		remaining.set(site, count - 1);
		return false;
	});
}

function snapshot(findings) {
	const totals = zeroCounts(), files = new Map();
	for (const {file, rule, zone} of findings) {
		if (zone !== 'legacy') continue;
		if (!checkFile(file) || !rules.includes(rule)) throw new Error('未知的遗留位置或规则 ' + file + ' ' + rule);
		const counts = files.get(file) ?? {};
		counts[rule] = (counts[rule] ?? 0) + 1;
		files.set(file, counts);
		totals[rule]++;
	}
	const ordered = {};
	for (const file of [...files.keys()].sort()) {
		const counts = files.get(file);
		ordered[file] = Object.fromEntries(rules.filter(rule => counts[rule]).map(rule => [rule, counts[rule]]));
	}
	return { version: 1, totals, files: ordered };
}

async function workingCopy(root) {
	const file = path.join(root, baselinePath);
	try {
		if (!(await lstat(file)).isFile()) throw new Error(baselinePath + ' 必须是普通文件');
		return await readFile(file, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
}

function git(root, args, allowed = [0]) {
	const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
	if (result.error) throw result.error;
	if (!allowed.includes(result.status)) throw new Error('读取 Git 基线失败 ' + result.stderr.trim());
	return result.stdout.trimEnd();
}

function recordedCeilings(root) {
	if (git(root, ['rev-parse', '--is-shallow-repository']) === 'true') {
		throw new Error('浅克隆不能验证基线的完整历史，请使用完整 Git 检出');
	}
	const ceilings = [];
	const read = (object, label) => parseBaseline(git(root, ['cat-file', 'blob', object]), label);
	const staged = git(root, ['ls-files', '--stage', '--', baselinePath]);
	if (staged) {
		const match = /^100(?:644|755) ([a-f\d]+) 0\t/u.exec(staged);
		if (!match || staged.includes('\n')) throw new Error(baselinePath + ' 的暂存版本存在冲突或格式不正确');
		const label = 'Git 暂存的基线';
		ceilings.push({ label, ...read(match[1], label) });
	}
	if (!git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1])) return ceilings;

	// Compare every parent of merges. A deletion or an unchanged merge result
	// must not conceal a lower ceiling previously recorded on a reachable branch.
	const history = git(root, ['log', '--full-history', '-m', '--root', '--raw', '--no-abbrev',
		'--no-renames', '--no-color', '--format=', 'HEAD', '--', baselinePath]);
	const objects = new Set();
	for (const row of history.split('\n').filter(Boolean)) {
		const change = /^:\d{6} (\d{6}) [a-f\d]+ ([a-f\d]+) [AMDT]\t/u.exec(row);
		if (!change) throw new Error('无法解析已提交的基线历史 ' + row);
		if (change[1] === '000000') continue;
		if (!/^100(?:644|755)$/u.test(change[1])) throw new Error(baselinePath + ' 的历史版本必须是普通文件');
		objects.add(change[2]);
	}
	const label = 'Git 已提交的基线';
	let minima;
	for (const object of objects) {
		const { totals, legacyStyles } = read(object, label);
		if (legacyStyles) ceilings.push({ label, legacyStyles });
		if (!minima) minima = { ...totals };
		else for (const rule of rules) minima[rule] = Math.min(minima[rule], totals[rule]);
	}
	if (minima) ceilings.push({ label, totals: minima });
	return ceilings;
}

const changes = (before, after) => rules.flatMap(rule => {
	const old = before[rule] ?? 0, current = after[rule] ?? 0;
	return old === current ? [] : [{ rule, old, current, delta: current - old }];
});
// Native Obsidian settings controls are counted under option A without a ceiling.
const raisesCeiling = ({ rule, delta }) => rule !== 'C2' && delta > 0;

export async function evaluateStyleBaseline(root, findings, update = false) {
	const original = await workingCopy(root);
	const recorded = recordedCeilings(root);
	if (original === null && recorded.length) throw new Error(baselinePath + ' 已被 Git 记录，请恢复原基线，不能重新初始化');
	if (original === null && !update) throw new Error('缺少 ' + baselinePath + '，初次生成须显式使用 --update-baseline');
	const previous = original === null ? null : parseBaseline(original, baselinePath);
	const current = snapshot(findings);
	const styles = findings.filter(item => item.zone === 'legacy' && item.rule.startsWith('S'));
	current.legacyStyles = styles.map(legacyStyleKey).sort();
	const strict = findings.filter(item => item.zone !== 'legacy' && item.rule !== 'C2');
	const errors = strict.map(item => item.file + ':' + item.line + ' ' + item.rule + ' [' + item.zone + '] ' + item.message);
	const delta = changes(previous?.totals ?? {}, current.totals);
	if (previous) {
		if (previous.legacyStyles) {
			for (const item of excessSites(previous.legacyStyles, styles, legacyStyleKey)) {
				errors.push(item.file + ':' + item.line + ' ' + item.rule + ' 新增遗留样式违例：' + item.message);
			}
		} else if (!update) errors.push('缺少逐处遗留样式基线，请先使用 --update-baseline 初始化');
		for (const {rule, old, current: n} of delta.filter(raisesCeiling)) {
			errors.push('规则总数上升 ' + rule + ' ' + old + ' → ' + n);
		}
		for (const {label, totals, legacyStyles} of recorded) {
			if (totals) {
				for (const {rule, old, current: n} of changes(totals, previous.totals).filter(raisesCeiling)) {
					errors.push('工作区基线高于' + label + ' ' + rule + ' ' + old + ' → ' + n);
				}
			}
			if (legacyStyles && (!previous.legacyStyles || excessSites(legacyStyles, previous.legacyStyles).length)) {
				errors.push('工作区逐处遗留样式基线扩大了' + label + '的例外范围');
			}
		}
	}
	const files = new Set([...Object.keys(previous?.files ?? {}), ...Object.keys(current.files)]);
	const fileChanges = [...files].sort().flatMap(file => {
		const differences = changes(previous?.files[file] ?? {}, current.files[file] ?? {});
		return differences.length ? [{ file, differences }] : [];
	});
	return { root, original, current, fileChanges, errors: [...new Set(errors)] };
}

export async function writeStyleBaseline(evaluation) {
	const { root, original, current, errors } = evaluation;
	if (errors.length) throw new Error('检查失败，不能写入基线');
	const file = path.join(root, baselinePath), lock = file + '.lock';
	const handle = await open(lock, 'wx');
	try {
		if (await workingCopy(root) !== original) throw new Error('评估后基线已变化，请重新运行检查');
		await handle.writeFile(JSON.stringify(current, null, 2) + '\n');
		await handle.close();
		await rename(lock, file);
	} catch (error) {
		try { await handle.close(); } finally { await unlink(lock); }
		throw error;
	}
}
