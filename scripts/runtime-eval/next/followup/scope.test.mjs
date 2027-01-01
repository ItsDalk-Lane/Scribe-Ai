import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from '../../../../src/runtime/tests/agentFixture';
import { createToolLayer } from '../../../../src/tools';
import { createRequestToolScope } from '../../../../src/tools/toolScope';
import { createRunContext } from '../../../../src/orchestration/runContext';
import { createTask } from '../../../../src/orchestration/taskManager';

async function check() {
	const cleanup = [];
	const { app, cwd } = await fixture({ after: fn => cleanup.push(fn) });
	const folders = ['档案/南区', '档案/南区二', 'shelf/k', 'shelf/p'];
	const indexed = [], reads = [];
	for (const name of folders) {
		await mkdir(join(cwd,name),{recursive:true});
		await writeFile(join(cwd,name,'值.md'),'---\n编号: ' + name + '\n---\n#箱号');
	}
	const paths = folders.map(f => f + '/值.md');
	app.cli = { handlers:new Map([['search',{handler:async flags => {
		indexed.push(flags);
		// 索引故意返回同前缀的邻近目录。执行器仍须逐项核对范围。
		return JSON.stringify(paths);
	}}]]) };
	app.vault.getFileByPath = path => ({path});
	app.vault.readBinary = ({path}) => { reads.push(path); return readFile(join(cwd,path)); };
	const layer = createToolLayer(undefined,undefined,undefined,undefined,app);
	const name = 'ObsidianSearch';
	async function query(instruction, path, changes = {}) {
		const task = createTask({conversationId:'scope',instruction,refs:[]});
		const ctx = await createRunContext(task,{cwd,model:{providerId:'offline',model:'local'},
			signal:new AbortController().signal,observer:{}},app.vault.configDir,()=>true,false,'ask');
		return layer.executor.execute({id:'local',name,input:{query:'tag:#箱号',properties:['编号'],...(path && {path})}},
			{...ctx,app,callOrigin:'model',allowEvidenceConfirmation:true,toolScope:createRequestToolScope({direct:[name]}),...changes});
	}
	try {
		const chinese = '只读，只查 档案/南区 中 #箱号 的编号。';
		for (const [instruction, folder] of [[chinese,folders[0]],['仅在档案/南区目录内 查找 #箱号 的编号。',folders[0]],
			['请限 shelf/k 文件夹，查 #箱号 编号。',folders[2]],['Search only in folder shelf/k for #箱号.',folders[2]]]) {
			const response = await query(instruction);
			assert.equal(response.isError,false,response.content);
			assert.equal(indexed.at(-1).path,folder);
			assert.deepEqual(JSON.parse(response.content).paths,[folder + '/值.md']);
			assert.ok(reads.splice(0).every(path => path === folder + '/值.md'));
		}
		const count = indexed.length;
		for (const response of [await query(chinese,folders[1]), await query(chinese,'档案'),
			await query(chinese,undefined,{allowEvidenceConfirmation:false}),await query(chinese,undefined,{programmaticRead:true}),
			await query(chinese+'只查 shelf/p 中 #箱号 的编号。'),await query('只查 ../shelf 中 #箱号。')]) assert.ok(response.isError);
		assert.equal(indexed.length,count);
		assert.deepEqual(reads,[]);
		const all = await query('检索 #箱号 的编号。');
		assert.equal(all.isError,false);
		assert.equal(indexed.at(-1).path,undefined);
	} finally {
		layer.disposeBrowser();
		for (const fn of cleanup.reverse()) await fn();
	}
}
check().catch(error => { console.error(error); process.exitCode=1; });
