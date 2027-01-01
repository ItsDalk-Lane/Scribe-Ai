import assert from 'node:assert/strict';
import { fixture } from '../../../../src/runtime/tests/agentFixture';
import { createContextBuilder, taskMessage } from '../../../../src/orchestration/context/contextBuilder';
import { createRunPromptContext } from '../../../../src/orchestration/context/promptContext';
import { promptText } from '../../../../src/orchestration/context/promptXml';
import { createRunContext } from '../../../../src/orchestration/runContext';
import { createTask } from '../../../../src/orchestration/taskManager';
import { deniedToolContent } from '../../../../src/tools/support/approvalDecision';
import { createToolLayer } from '../../../../src/tools';

async function check() {
	const cleanup=[];
	const { app,cwd } = await fixture({after:fn => cleanup.push(fn)});
	const layer=createToolLayer(undefined,undefined,undefined,undefined,app);
	try {
		const task=createTask({conversationId:'proof',instruction:'请把交接事项写到备忘笔记。',refs:[]});
		const ctx=await createRunContext(task,{cwd,model:{providerId:'offline',model:'local'},
			signal:new AbortController().signal,observer:{}},app.vault.configDir,()=>true,false,'ask');
		ctx.promptContext=createRunPromptContext([],undefined,()=>Promise.resolve());
		const build=createContextBuilder(layer.registry,app);
		const messages=[taskMessage(task.request)];
		const initial=await build.build(ctx,messages,50000);
		const call={id:'save',name:'Write',input:{file_path:'备忘.md',content:'交接事项'}};
		for (const [content, isError, expect] of [[deniedToolContent(false,false),true,true],
			[deniedToolContent({allow:false,instruction:'等定稿'},false),true,true],
			['用户未批准本次操作。',true,true],['Unavailable',true,false],[deniedToolContent(false,false),false,false]]) {
			const request=await build.build(ctx,[...messages,{role:'assistant',content:'',toolCalls:[call]},
				{role:'tool',toolName:call.name,toolCallId:call.id,isError,content}],50000);
			assert.equal(request.system,initial.system);
			assert.equal(request.messages.filter(m=>m.transient && promptText(m).includes('A denied operation did not run.')).length,Number(expect));
		}
	} finally {
		layer.disposeBrowser();
		for (const fn of cleanup.reverse()) await fn();
	}
}
check().catch(error => { console.error(error); process.exitCode=1; });
