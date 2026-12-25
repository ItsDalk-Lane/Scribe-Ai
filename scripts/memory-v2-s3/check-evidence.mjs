// 检查 S3 新增文档、证据与脚本不含本机用户路径、临时目录路径或当前用户名；命中时只报告模式与仓库相对路径。
import { glob, readFile, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const roots = ['docs/agent-memory-v2/s3-impl/**/*', 'scripts/memory-v2-s3/**/*'];
const username = (() => { try { return userInfo().username; } catch { return ''; } })();
const home = homedir();
const patterns = [
	{ name: 'home-directory', test: text => text.includes(home) || /\/Users\/[A-Za-z0-9_.-]+/u.test(text) || /\/home\/[A-Za-z0-9_.-]+/u.test(text) },
	{ name: 'temp-directory', test: text => /\/private\/var\/folders\//u.test(text) || /\/var\/folders\//u.test(text) || /\/private\/tmp\//u.test(text) || /\/tmp\/scribe-/u.test(text) },
	{ name: 'username', test: text => Boolean(username && username.length > 2 && text.includes(username)) },
];
let errors = 0;
for (const pattern of roots) {
	for await (const file of glob(pattern, { cwd: repo })) {
		if (file.includes('/.work/') || file.includes('\\')) continue;
		if (!(await stat(path.join(repo, file))).isFile()) continue;
		const text = await readFile(path.join(repo, file), 'utf8');
		for (const rule of patterns) {
			if (rule.test(text)) {
				console.error('sanitize:' + rule.name + ':' + file.split(path.sep).join('/'));
				errors += 1;
			}
		}
	}
}
if (errors) process.exitCode = 1;
else console.log('sanitize check passed');
