// S1-FIX1 自检：核对脱敏清单、虚构夹具摘要、清单覆盖与关键说明修正；不读取任何用户真实会话。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';

const REPO = process.cwd();
const S1 = join(REPO, 'docs/agent-memory-v2/s1-impl');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const GENERIC_USERNAMES = new Set(['root', 'admin', 'user', 'runner', 'node', 'ci', 'test']);

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// 运行时获取当前环境的个人标识与路径，避免把用户名或工作区编号写进源码。
function buildSensitiveMatchers() {
	const matchers = [];
	const homes = new Set();
	const usernames = new Set([process.env.USER ?? '']);
	try {
		const info = userInfo();
		if (info.username) usernames.add(info.username);
		if (info.homedir) homes.add(info.homedir);
	} catch {
		// 无法读取系统用户信息时继续使用环境变量与路径推导结果。
	}
	const home = homedir();
	if (home) homes.add(home);
	for (const username of usernames) {
		if (username.length >= 4 && !GENERIC_USERNAMES.has(username.toLowerCase())) {
			matchers.push({ name: '用户名', pattern: new RegExp(escapeRegExp(username), 'u') });
		}
	}
	for (const item of homes) {
		matchers.push({ name: '用户主目录绝对路径', pattern: new RegExp(escapeRegExp(item), 'u') });
		const parent = dirname(item);
		if (parent && parent !== item) {
			matchers.push({ name: '用户主目录前缀路径', pattern: new RegExp(escapeRegExp(parent) + '[\\\\/][^\\\\/\\s"\'`]+', 'u') });
		}
	}
	matchers.push({ name: '当前工作目录绝对路径', pattern: new RegExp(escapeRegExp(REPO), 'u') });
	const worktree = REPO.match(/[\\/]worktrees[\\/]([^\\/]+)/iu);
	if (worktree?.[1] && worktree[1].length >= 3) {
		const id = escapeRegExp(worktree[1]);
		matchers.push({ name: '工作区路径标识', pattern: new RegExp('worktrees[\\\\/]+' + id, 'iu') });
		matchers.push({ name: '工作区编号', pattern: new RegExp('(?<![0-9A-Za-z])' + id + '(?![0-9A-Za-z])', 'u') });
	}
	return matchers;
}

// 把相邻字符串字面量的简单加号拼接合并，检出被拆分存放的常量片段。
function flattenStringConcats(text) {
	const concat = /(['"])([^'"\n]*)\1\s*\+\s*(['"])([^'"\n]*)\3/gu;
	let current = text;
	for (let i = 0; i < 8; i++) {
		const next = current.replace(concat, (_, _q1, left, _q2, right) => `'${left}${right}'`);
		if (next === current) break;
		current = next;
	}
	return current;
}

function selfTestSensitiveMatchers(matchers) {
	let systemUsername = '';
	try {
		systemUsername = userInfo().username ?? '';
	} catch {
		// 无法读取系统用户信息时跳过用户名拆分自测。
	}
	const username = [...(process.env.USER ? [process.env.USER] : []), systemUsername]
		.find((item) => item && item.length >= 4 && !GENERIC_USERNAMES.has(item.toLowerCase()));
	const usernameMatcher = matchers.find((item) => item.name === '用户名');
	if (username && usernameMatcher) {
		const middle = Math.floor(username.length / 2);
		const split = `'${username.slice(0, middle)}' + '${username.slice(middle)}'`;
		assert.ok(usernameMatcher.pattern.test(flattenStringConcats(split)), '拆分用户名检测自检失败');
	}
	const worktree = REPO.match(/[\\/]worktrees[\\/]([^\\/]+)/iu);
	const worktreeMatcher = matchers.find((item) => item.name === '工作区路径标识');
	if (worktree?.[1] && worktreeMatcher) {
		const id = worktree[1];
		const middle = Math.max(1, Math.floor(id.length / 2));
		const split = `'worktrees/' + '${id.slice(0, middle)}' + '${id.slice(middle)}'`;
		assert.ok(worktreeMatcher.pattern.test(flattenStringConcats(split)), '拆分工作区路径检测自检失败');
	}
}

async function walkFiles(root, base = root, out = []) {
	for (const entry of await readdir(base, { withFileTypes: true })) {
		const path = join(base, entry.name);
		if (entry.isDirectory()) await walkFiles(root, path, out);
		else if (entry.isFile()) out.push(path);
	}
	return out.sort();
}

function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted) {
			if (char === '"') {
				if (text[i + 1] === '"') { field += '"'; i++; }
				else quoted = false;
			} else field += char;
		} else if (char === '"') quoted = true;
		else if (char === ',') { row.push(field); field = ''; }
		else if (char === '\n') { row.push(field.replace(/\r$/u, '')); rows.push(row); row = []; field = ''; }
		else field += char;
	}
	if (field || row.length) { row.push(field.replace(/\r$/u, '')); rows.push(row); }
	return rows.filter((item) => item.some(Boolean));
}

async function checkManifests() {
	const dir = join(S1, 'evidence');
	const beforeText = await readFile(join(dir, 'workspace-before.sha256'), 'utf8');
	const afterText = await readFile(join(dir, 'workspace-after.sha256'), 'utf8');
	assert.equal(beforeText, afterText, '脱敏前后清单必须一致');
	const lines = beforeText.split('\n').filter(Boolean);
	const comments = lines.filter((line) => line.startsWith('#'));
	const entries = lines.filter((line) => !line.startsWith('#'));
	assert.equal(comments.length, 5);
	assert.equal(entries.length, 5577);
	assert.ok(entries.every((line) => /^[0-9a-f]{64}  \.\/.+$/.test(line)));
	assert.ok(!beforeText.includes('.scribe-ai/'), '脱敏清单不得包含会话目录路径');
	const summary = JSON.parse(await readFile(join(dir, 'workspace-manifest-summary.json'), 'utf8'));
	assert.equal(summary.originalManifest.entryCount, 5684);
	assert.equal(summary.originalManifest.fileSha256, 'ae0d4d76f27c06b346f3bf10b2b0193c70d6593b4360d856bb023422af18af10');
	assert.equal(summary.aggregatedEntries.count, 107);
	assert.equal(summary.retainedEntries.count, entries.length);
	const retainedSha = sha256([...entries].sort().join('\n') + '\n');
	assert.equal(summary.retainedEntries.linesSha256, retainedSha);
	const fileSha = sha256(beforeText);
	assert.equal(summary.sanitizedManifests.beforeFileSha256, fileSha);
	assert.equal(summary.sanitizedManifests.afterFileSha256, fileSha);
	assert.equal(summary.sanitizedManifests.beforeAfterIdentical, true);
	return { fileSha, entries };
}

async function checkRetainedWorkspace(entries) {
	let matched = 0;
	for (const line of entries) {
		const match = line.match(/^([0-9a-f]{64})  \.\/(.+)$/);
		assert.ok(match, '脱敏清单条目格式异常');
		const actual = sha256(await readFile(join(REPO, match[2])));
		assert.equal(actual, match[1], '原有工作区文件摘要发生变化：' + match[2]);
		matched++;
	}
	return { checked: entries.length, matched };
}

async function checkFixture() {
	const fixtureRoot = join(S1, 'fixtures', 'legacy-vault-readonly');
	const files = await walkFiles(fixtureRoot);
	const rows = {};
	for (const file of files) rows[relative(fixtureRoot, file).split('\\').join('/')] = sha256(await readFile(file));
	const aggregate = sha256(JSON.stringify([...Object.entries(rows)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
	const evidence = JSON.parse(await readFile(join(S1, 'evidence', 'fixtures-evidence.json'), 'utf8'));
	const legacy = evidence.legacyReadonlyCopy;
	assert.equal(files.length, 18);
	assert.equal(legacy.files.before, 18);
	assert.equal(legacy.files.after, 18);
	assert.equal(legacy.files.aggregateBefore, aggregate);
	assert.equal(legacy.files.aggregateAfter, aggregate);
	assert.equal(legacy.files.unchanged, true);
	assert.deepEqual(legacy.fileHashes, rows);
	return { fileCount: files.length, aggregate };
}

async function checkPersonalPaths() {
	const matchers = buildSensitiveMatchers();
	selfTestSensitiveMatchers(matchers);
	const roots = [S1, join(REPO, 'scripts', 'memory-v2-s1')];
	let scanned = 0;
	for (const root of roots) {
		for (const file of await walkFiles(root)) {
			const text = await readFile(file, 'utf8');
			scanned++;
			const candidates = [text, flattenStringConcats(text)];
			for (const { name, pattern } of matchers) {
				for (const candidate of candidates) {
					assert.ok(!pattern.test(candidate), '发现敏感信息模式（' + name + '）：' + relative(REPO, file));
				}
			}
		}
	}
	return scanned;
}

async function checkChecklist() {
	const text = await readFile(join(S1, 'm01-m24-checklist.csv'), 'utf8');
	const rows = parseCsv(text);
	const header = rows[0];
	const data = rows.slice(1);
	assert.equal(header.length, 7);
	assert.equal(data.length, 47);
	for (const row of data) {
		assert.equal(row.length, 7, '清单每行应为 7 列：' + row[0]);
		assert.match(row[6], /未测|未通过/u, '清单 V2 结论必须保持未测或未通过：' + row[0]);
		assert.doesNotMatch(row[6], /(?<!未)通过/u, '不得提前标为通过：' + row[0]);
	}
	const ids = data.map((row) => row[0]);
	for (let i = 1; i <= 24; i++) assert.ok(ids.includes('M' + String(i).padStart(2, '0')));
	assert.equal(ids.filter((id) => id.startsWith('补充-')).length, 8);
	assert.equal(ids.filter((id) => id.startsWith('6.3-M')).length, 8);
	const regressions = data.filter((row) => row[0].startsWith('6.3回归-'));
	assert.equal(regressions.length, 7);
	for (const row of regressions) {
		assert.ok(row[1].includes('6.3回归样例'));
		assert.ok(row[5].includes('构造：') && row[5].includes('判据：'), '回归样例需含构造与可判定结果：' + row[0]);
	}
	const undo = data.find((row) => row[0] === '补充-M06-M18-M19');
	assert.ok(undo[5].includes('版本与授权匹配时可撤销取代'));
	assert.ok(undo[5].includes('软删除（忘记）'));
	assert.ok(undo[5].includes('彻底清除后撤销失效'));
	assert.ok(!undo[5].includes('撤销取代/忘记/清除后失效'));
	return { rows: data.length, regressions: regressions.length };
}

async function checkDocs() {
	const baseline = await readFile(join(S1, 'A1-A5-worktree-baseline.md'), 'utf8');
	for (const marker of [
		'A4 删除与切换条件', '1 建新库', '2 选择性导入', '3 防重复', '4 切换与回退', '5 清除旧代码',
		'直接提交', '排队', '插话', 'modelCoordinator.ts:188–193', 'runSummary.ts:6–19',
		'长期记忆总开关默认关闭', '两个自动块默认开启但受总开关控制', '自动提取、模型整理、深度推理分别默认关闭',
	]) assert.ok(baseline.includes(marker), '现状说明缺少关键修正：' + marker);
	const readme = await readFile(join(S1, 'README.md'), 'utf8');
	for (const marker of ['共 47 数据行', '47 行数据', '写个人共享必须用户明确选择并确认', '直接提交关闭时拒绝仅内存标记']) {
		assert.ok(readme.includes(marker), '报告缺少关键修正：' + marker);
	}
	const fixturesReadme = await readFile(join(S1, 'fixtures', 'README.md'), 'utf8');
	assert.ok(fixturesReadme.includes('--force "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/legacy-vault-readonly"'));
	assert.ok(fixturesReadme.includes('fixtures/legacy-vault-readonly/') && fixturesReadme.includes('不覆盖静态夹具'));
	assert.ok(fixturesReadme.includes('docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json'), '普通复验命令需显式写入隔离目录');
	const verifySource = await readFile(join(REPO, 'scripts', 'memory-v2-s1', 'fixture-verify.ts'), 'utf8');
	assert.ok(verifySource.includes('.work/fixture-verify-evidence.json'), '普通复验默认证据位置需位于隔离 .work/');
	assert.ok(!verifySource.includes('s1-impl/evidence/fixtures-evidence.json'), '普通复验不得默认写回公开证据');
}

async function main() {
	const { fileSha: manifestFileSha, entries } = await checkManifests();
	const retained = await checkRetainedWorkspace(entries);
	const fixture = await checkFixture();
	const scannedFiles = await checkPersonalPaths();
	const checklist = await checkChecklist();
	await checkDocs();
	console.log(JSON.stringify({
		ok: true,
		sanitizedManifestFileSha256: manifestFileSha,
		retainedEntries: 5577,
		aggregatedEntries: 107,
		retainedWorkspace: retained,
		fixture,
		scannedFiles,
		checklist,
	}, null, 2));
}

function formatError(error) {
	const raw = error instanceof Error ? error.message : String(error);
	const home = homedir();
	const replacements = [...new Set([REPO, home, dirname(home)])]
		.filter(Boolean)
		.sort((a, b) => b.length - a.length);
	let text = raw;
	for (const value of replacements) text = text.split(value).join('<隔离路径>');
	return text;
}

main().catch((error) => {
	console.error(formatError(error));
	process.exitCode = 1;
});