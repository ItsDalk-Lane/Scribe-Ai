// 校验全部测试输入，静态检查未打开网络、文件解析及未经授权的工具。运行时不使用这个替身。
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { build, root } from './build.test.mjs';
const dry = { name: 'dry-inputs', setup(b) {
	b.onLoad({ filter: /\/local\.test\.mjs$/ }, async ({ path }) => {
		const code = await readFile(path, 'utf8');
		return { loader: 'js', contents: code.slice(0, code.indexOf('log(journal,')) +
			"row.report = data.includes('交付日期为周五'); return emptyModelResponse('完成本轮核对。'); }; }" };
	});
	b.onLoad({ filter: /\/live\.test\.mjs$/ }, async ({ path }) => {
		const code = await readFile(path, 'utf8');
		return { loader: 'js', contents: code.slice(0,code.indexOf('async function main()')) + main.toString() +
			'\nmain().catch(e => {console.error(e);process.exitCode=1;});' };
	});
} };
async function main() {
	const [, , policy] = process.argv;
	let n = 0;
	for (const group of 'NLAF') for (const pair of '123') for (const suffix of 'abh') {
		const id = group + pair + suffix;
		const row = await exercise({ policy, id, task: 'dry' }, '');
		assert.ok(row.observed.length, JSON.stringify([policy,id,row.error]));
		const first = row.observed[0];
		if (policy === 'P' && id.startsWith('F3')) assert.ok(first.report);
		if ((policy === 'P' || policy === 'M4') && id.startsWith('L1')) assert.deepEqual(first.direct, []);
		if ((policy === 'M1' || policy === 'M2') && id.startsWith('L1')) assert.deepEqual(first.direct, []);
		if (policy === 'P' && id.startsWith('L3')) assert.ok(first.direct.includes('SubmitPlan'));
		if (policy === 'M4' && id.startsWith('F1')) assert.ok(!first.direct.includes('BrowserRead'));
		n++;
	}
	console.log(policy, n);
}
const tmp = await mkdtemp(join(tmpdir(), 'scribe-preflight-'));
try {
	const entry = version => build(join(tmp, version), version, 'live.test.mjs', [dry]);
	const before = await entry('base');
	for (const policy of ['P','M1','M2','M3','M4']) {
		for (const file of [before, await entry(policy)]) execFileSync(process.execPath,[file,policy], { stdio:'inherit', cwd:root });
	}
} finally {
	await rm(tmp, { recursive:true, force:true });
}
