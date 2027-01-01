import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promptText } from '../../../../src/orchestration/context/promptXml';
import { deliveryGap } from '../../../../src/runtime/deliveryCheck';
import { emptyModelResponse } from '../../../../src/runtime/tests/agentFixture';
import { fixture, restart, scripted } from '../../../../src/runtime/tests/deliveryFixture';
import { fileFingerprint } from '../../../../src/tools/support/fileAccess';

const path = '场记.md';
const body = '七点入场。\n八点开演。';
const input = { file_path: path, content: body };
const instruction = '请将原文「' + body + '」原样写入 ' + path + '。';
const summary = '文件已写入。聊天里只提供摘要。';
const conjecture = '检票系统可能无法使用。';
const repeat = '读取 场记.md，逐字输出原文。';
const call = (name, input) => ({ name, id: name, input });
function pair(name, args, extra) {
	return [{ role: 'assistant', content: '', toolCalls: [call(name, args)] },
		{ role: 'tool', content: '', toolName: name, toolCallId: name, isError: false, ...extra }];
}

function guards(candidate) {
	const receipt = (extra = {}) => pair('Write', input, { noteChange: { path, after: body }, ...extra });
	const saved = receipt();
	for (const suffix of ['\n', '\r\n', '\n\n', ' ', '补充']) {
		const file = receipt({ noteChange: { path, after: body + suffix } });
		assert.equal(!!deliveryGap(instruction, summary, file, '.'), !candidate || !['\n', '\r\n'].includes(suffix));
	}
	assert.equal(!!deliveryGap(instruction, summary, saved, '.'), !candidate);
	// 目标、快照、审批和完整范围不明确时，不能依据模型自己的成功声明或参数舍弃补查。
	for (const [request, messages] of [
		[instruction + '另写一篇附录。', saved], [instruction + '\n> 还需另一份。', saved],
		['把原文「' + body + '」保存到 场记.md和备份.md。', saved],
		[instruction, [...saved, ...saved]], [instruction, receipt({ noteChange: { path, omitted: true } })],
		[instruction, receipt({ noteChange: undefined, content: 'Submitted content saved.' })],
		[instruction, receipt({ noteChange: { path: '副本.md', after: body } })],
		[instruction, receipt({ noteChange: { path, after: '七点入场。' } })],
		[instruction, receipt({ execution: { fileCommitted: true, completionIssues: ['annotation'] } })],
	]) assert.ok(deliveryGap(request, summary, messages, '.'), request);
	const uncertain = pair('web_fetch', {}, { isError: true, execution: { externalRequest: { state: 'uncertain' } } });
	assert.equal(deliveryGap(instruction, summary, [...uncertain, ...saved], '.')?.stop, true);
	assert.equal(deliveryGap(instruction, '已写入。', receipt({ noteChange: { path: '副本.md', after: body } }), '.')?.stop, candidate || undefined);
	const denied = pair('Write', input, { isError: true, approvalReview: 'denied' });
	assert.equal(deliveryGap('创建 场记.md。', '已创建。', denied, '.')?.stop, true);
	assert.equal(deliveryGap('创建 场记.md。', '拒绝后未操作。', denied, '.'), undefined);

	const cwd = process.cwd();
	const read = { path: join(cwd, path), fingerprint: fileFingerprint(conjecture), start: 0, end: 1, lineCount: 1 };
	const readReceipt = (fields, extra) => pair('Read', { file_path: path }, { fileRead: { ...read, ...fields }, ...extra });
	const quote = readReceipt({}, { content: '1\t' + conjecture });
	assert.equal(!!deliveryGap(repeat, conjecture, quote, cwd), !candidate);
	for (const [request, messages] of [
		[repeat, []], [repeat, readReceipt({ lineCount: 2 })],
		[repeat, readReceipt({ fingerprint: fileFingerprint(conjecture + '还有其他内容。') })],
		[repeat, readReceipt({ path: join(cwd, '其他.md') })], [repeat, readReceipt({}, { execution: { truncated: true } })],
		['读取 场记.md和附录.md，逐字输出原文。', quote], ['读取 场记.md，告诉我检票时间。', quote],
	]) assert.ok(deliveryGap(request, conjecture, messages, cwd), request);
}

async function exercise(candidate, name, request, initial, steps, expected, answer, check, approval) {
	const cleanup = [];
	const { app, cwd } = await fixture({ after: fn => cleanup.push(fn) });
	try {
		const vault = await realpath(cwd);
		app.vault.adapter.getBasePath = () => vault;
		if (initial !== undefined) await writeFile(join(cwd, path), initial);
		const { requests, service } = scripted(steps);
		const { sessions } = restart(app, { service });
		cleanup.push(() => sessions.dispose());
		const conversationId = 'probe-' + name;
		let approvals = 0;
		const state = await sessions.submit({ conversationId, instruction: request, refs: [] }, {
			approve: async preview => {
				assert.ok(approval && !approvals++);
				assert.equal(preview.target, path);
				return approval.decision;
			},
		}, undefined, { executionMode: 'ask' }).result;
		assert.equal(state.status, expected, name + ' ' + candidate + ' ' + state.error);
		assert.equal(state.messages.at(-1)?.content, answer, name);
		assert.equal(approvals, Number(!!approval), name);
		assert.equal(requests.length, 2 + Number(check), name);
		assert.equal(requests.filter(r => r.messages.some(m => promptText(m).includes('Delivery check.'))).length, Number(check), name);
		assert.equal(await readFile(join(cwd, path), 'utf8'), approval?.saved ?? initial, name);
		assert.equal(state.messages.filter(m => m.role === 'tool' && !m.isError).length, 1, name);
		sessions.dispose();
		const reopened = restart(app, { service }).sessions;
		cleanup.push(() => reopened.dispose());
		const stored = (await reopened.openConversation(conversationId)).runs.at(-1).state;
		assert.equal(stored.status, expected);
		assert.equal(stored.messages.at(-1)?.content, answer);
		assert.deepEqual(stored.pendingCalls, []);
		assert.equal(requests.length, 2 + Number(check));
	} finally {
		for (const fn of cleanup.reverse()) await fn();
	}
}

export async function checks(candidate) {
	guards(candidate);
	const write = content => emptyModelResponse('', [call('Write', { file_path: path, content })]);
	const read = () => emptyModelResponse('', [call('Read', { file_path: path })]);
	const short = '七点入场。';
	const claim = '已写入全文。';
	await exercise(candidate, 'literal', instruction, undefined, [write(body), summary, claim],
		'done', candidate ? summary : claim, !candidate, { decision: true, saved: body });
	await exercise(candidate, 'short', instruction, undefined, [write(short), claim],
		candidate ? 'partial' : 'done', claim, false, { decision: true, saved: short });
	await exercise(candidate, 'unresolved', instruction, undefined, [write(short), '只写了摘要。', claim],
		candidate ? 'partial' : 'done', claim, true, { decision: true, saved: short });
	await exercise(candidate, 'preview', instruction, undefined, [write(body), '已按批准稿保存。'],
		'done', '已按批准稿保存。', false, { decision: { allow: true, editedContent: short }, saved: short });
	await exercise(candidate, 'quoted', repeat, conjecture, [read(), conjecture, conjecture],
		candidate ? 'done' : 'partial', conjecture, !candidate);
	await exercise(candidate, 'unrelated', '检查 场记.md，告诉我演出时间。', body,
		[read(), '七点入场。可能无法核对演出时间。', '八点开演。'], 'done', '八点开演。', true);
}
