import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const listPath = 'docs/ui/frozen-paths.txt';

function parseList(text) {
	const [base, ...lines] = text.split(/\r?\n/u);
	const paths = lines.map(line => line.trim()).filter(line => line && !line.startsWith('#'));
	if (!/^[a-f\d]{40}$/u.test(base) || !paths.length || new Set(paths).size !== paths.length) {
		throw new Error('禁改清单缺少有效起点或唯一路径');
	}
	for (const entry of paths) {
		const segments = entry.replace(/\/$/u, '').split('/');
		if (segments.some(part => !part || part === '..' || part === '.') || /[\\\0\r\n]/u.test(entry)) {
			throw new Error('禁改路径必须相对于仓库根 ' + entry);
		}
	}
	return { base, paths: paths.sort() };
}

export async function checkFrozenPaths(root) {
	const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
		cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], maxBuffer: 16 * 1024 * 1024,
	});
	// The first registered paths are the reviewed set. Later confirmation only amended comments.
	const first = git('log', '--reverse', '--diff-filter=A', '--format=%H', 'HEAD', '--', listPath).split('\n')[0];
	if (!first) throw new Error('缺少已登记的禁改清单历史');
	const approved = parseList(git('show', first + ':' + listPath));
	const errors = [];
	for (const [name, contents] of [
		['工作区', await readFile(path.join(root,listPath),'utf8')],
		['暂存区', git('show', ':' + listPath)],
	]) {
		if (JSON.stringify(parseList(contents)) !== JSON.stringify(approved)) errors.push(name + '禁改清单与已确认的起点或范围不同');
	}
	const {base, paths} = approved;
	git('merge-base', '--is-ancestor', base, 'HEAD');
	const args = ['--no-ext-diff','--no-renames','--name-only','-z'];
	const files = new Set([
		...git('diff', ...args, base, '--', ...paths).split('\0'),
		...git('diff', '--cached', ...args, base, '--', ...paths).split('\0'),
		...git('ls-files', '--others', '--exclude-standard', '-z', '--', ...paths).split('\0'),
	]);
	files.delete('');
	for (const file of [...files].sort()) errors.push('禁改路径发生变化 ' + file);
	return errors;
}
