import assert from 'node:assert/strict';
import { deliveryGap } from '../../../../src/runtime/deliveryCheck';
const body = '仪器入库，附件待签。';
const path = '交接/南库.md';
const request = '请将原文「' + body + '」原样写入 ' + path + '。';
const input = { file_path:path,content:body };
const call = {role:'assistant',content:'',toolCalls:[{id:'x',name:'Write',input}]};
const receipt = {role:'tool',toolCallId:'x',toolName:'Write',isError:false,content:'',noteChange:{path,after:body}};
const claim = '已将“' + body + '”写入' + path + '。';
for (const tail of ['', '回复时用简短文字。', '请列出变更范围。']) {
	const miss = deliveryGap(request + tail,claim,[],'.');
	assert.match(miss.detail,/No confirmed file write/u);
	assert.ok(!miss.stop);
	assert.equal(deliveryGap(request + tail,claim,[call,receipt],'.'),undefined);
	const refusal = {role:'tool',toolCallId:'x',toolName:'Write',isError:true,content:'用户未批准本次操作。'};
	assert.ok(deliveryGap(request + tail,claim,[call,refusal],'.')?.stop);
}
assert.equal(deliveryGap('示例。' + request,claim,[],'.'),undefined);
assert.equal(deliveryGap('不要写入。' + request,claim,[],'.'),undefined);
assert.ok(deliveryGap(request + '\n> 另有一份需要保存。','已写入，聊天只提供摘要。',[call,receipt],'.'));
