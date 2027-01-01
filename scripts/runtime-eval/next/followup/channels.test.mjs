// 只核对声明、间接调用和发现。没有实际搜索或网页请求。
import assert from 'node:assert/strict';
import { createContextBuilder, taskMessage } from '../../../../src/orchestration/context/contextBuilder';
import { createRunPromptContext } from '../../../../src/orchestration/context/promptContext';
import { createRunContext } from '../../../../src/orchestration/runContext';
import { createTask } from '../../../../src/orchestration/taskManager';
import { fixture } from '../../../../src/runtime/tests/agentFixture';
import { createToolLayer } from '../../../../src/tools';

async function check() {
	const cleanup = [];
	const { app, cwd } = await fixture({ after: fn => cleanup.push(fn) });
	app.internalPlugins = { getEnabledPluginById: () => true };
	app.workspace = { getActiveFile: () => null, getLeavesOfType: () => assert.fail('不应访问网页') };
	const layer = createToolLayer(undefined, undefined, undefined, undefined, app);
	let enabled = true;
	const builder = createContextBuilder(layer.registry, app, () => enabled);
	const script = process.argv[2] === 'M2';
	const action = script ? '请用 run_code 统计文件夹内所有数值。只读。' : '请用内置浏览器打开 https://museum.test/ 。';
	const restricted = script ? ['run_code'] : ['BrowserAct','BrowserRead','BrowserMerge','BrowserExtract','web_search'];
	async function inspect(instruction, mode, steer) {
		const task = createTask({ conversationId:'separate',instruction,refs:[] });
		const ctx = await createRunContext(task, { cwd, model:{providerId:'offline',model:'local'},
			signal:new AbortController().signal, observer:{} },app.vault.configDir,()=>true,false,mode);
		ctx.promptContext = createRunPromptContext([],undefined,() => Promise.resolve());
		const request = await builder.build(ctx, [taskMessage(task.request), ...(steer ? [{role:'user',id:'steer:constraint',content:steer}] : [])],50000);
		const op = await layer.registry.find('search_tools').prepare({query:restricted.join(' ')},
			{...ctx,app,callOrigin:'model',toolScope:request.toolScope});
		const returned = await op.run();
		return { request, returned };
	}
	try {
		for (const mode of ['ask','full-access']) {
			const {request} = await inspect(action,mode);
			assert.ok(request.toolScope.direct.has(restricted[0]));
			if (!script) {
				enabled = false;
				await assert.rejects(request.beforeSend('https://model.test/chat'));
				enabled = true;
			}
			for (const stop of script ? ['不要通过终端或运行脚本。','Do not use scripts.'] : ['不要用浏览器和外部搜索。','Do not use the browser or web search.']) {
				for (const {request,returned} of [await inspect(action + stop,mode), await inspect(action,mode,stop)]) for (const key of restricted) {
					assert.ok(!request.toolScope.direct.has(key), key);
					assert.ok(!request.toolScope.channelTargets.has(key), key);
					assert.ok(!request.tools.some(t => t.name === key), key);
					assert.ok(!returned.includes(key), key);
				}
			}
		}
	} finally {
		layer.disposeBrowser();
		for (const fn of cleanup.reverse()) await fn();
	}
}
check().catch(error => { console.error(error); process.exitCode = 1; });
