import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { decodedLines } from '../../orchestration/storage/sharedContent';
import { captureRequest } from '../../communication/requestSnapshot';
import { meteredService } from '../../orchestration/meteredService';
import { readTools } from '../../tools/readTools';
import { writeTools } from '../../tools/writeTools';
import { shellTools } from '../../tools/external/shellTool';
import { RetryableModelError } from '../../types';
import type { ToolExecutionFacts } from '../../types';
import type { ConversationEntry, ApprovalRecord, ApprovalResult, ModelRequest, ModelRequestSnapshot, ModelStream, RunBoundary, RunFailure, StreamBatch, StreamDelta, ModelStreamEvent } from '../../types';
import { emptyModelResponse, fakeStream, fixture, sessionsFor } from './agentFixture';

async function recordedRows<T = Record<string, unknown>>(body: string) {
	const rows: T[] = [];
	for await (const line of decodedLines(Buffer.from(body))) rows.push(JSON.parse(line) as T);
	return rows;
}

void test('主聊天每次请求的完整请求体落进会话记录，且不含凭据', async (t) => {
	const { app, cwd } = await fixture(t);
	const sent: ModelRequest[] = [];
	const sessions = sessionsFor(app, {
		stream(request) {
			sent.push(request);
			// 替身站在真实发送层的位置：把即将出站的完整内容交回会话记录。
			void captureRequest(request.requestCapture, {
				providerId: request.providerId, model: request.model, api: 'anthropic-messages',
				baseUrl: 'https://example.test', address: 'https://example.test/v1/messages', method: 'POST',
				headers: { 'content-type': 'application/json', authorization: 'Bearer sk-must-not-be-saved' },
				body: JSON.stringify({ system: request.system, messages: request.messages, tools: request.tools, max_tokens: request.maxTokens }),
				source: 'wire',
			});
			return fakeStream(emptyModelResponse('好的'));
		},
	}, [readTools]);
	const result = await sessions.submit({ conversationId: 'request-record', instruction: '读一下笔记。', refs: [] }).result;
	assert.equal(result.status, 'done');
	assert.equal(sent.length, 1);

	const body = await readFile(join(cwd, 'transcripts', 'request-record.jsonl'), 'utf8');
	const records = await recordedRows(body);
	const saved = records.filter((record) => record.type === 'request');
	assert.equal(saved.length, 1);
	const snapshot = saved[0]!.snapshot as ModelRequestSnapshot;
	assert.equal(saved[0]!.taskId, snapshot.taskId);
	assert.equal(snapshot.requestId, `assistant:${snapshot.taskId}:1`);
	assert.equal(snapshot.attempt, 0);
	assert.equal(snapshot.send, 0);
	assert.equal(snapshot.source, 'wire');
	assert.equal(saved[0]!.vis, 'audit');
	assert.equal(snapshot.delivery, 'prepared');
	// 未知版本可安全跳过请求快照，不影响其余对话恢复。
	assert.equal(saved[0]!.sk, true);
	// 系统提示词与工具定义全文都在，可直接对照本次实际发送的内容。
	const payload = snapshot.body as { system: string; messages: unknown[]; tools: { name: string }[] };
	assert.equal(payload.system, sent[0]!.system);
	assert.deepEqual(payload.messages, JSON.parse(JSON.stringify(sent[0]!.messages)));
	assert.deepEqual(payload.tools.map(({ name }) => name), sent[0]!.tools.map(({ name }) => name));
	assert.ok(payload.tools.some(({ name }) => name === 'Read'));
	// 凭据头被剔除，整条记录里不出现密钥。
	assert.deepEqual(snapshot.headers, { 'content-type': 'application/json' });
	assert.doesNotMatch(body, /sk-must-not-be-saved/u);
	// 落盘后仍能正常恢复这段对话。
	assert.equal(result.messages.at(-1)?.content, '好的');
});
void test('失败与重试链结构化落盘：错误码、可重试性、等待时长与尝试序号', async (t) => {
	const { app, cwd } = await fixture(t);
	let calls = 0;
	const sessions = sessionsFor(app, {
		stream(request) {
			calls++;
			assert.equal(request.maxRetries, 0, '运行时统一控制重连次数');
			void captureRequest(request.requestCapture, {
				providerId: request.providerId, model: request.model, api: 'anthropic-messages',
				baseUrl: 'https://example.test', address: 'https://example.test/v1/messages', method: 'POST',
				headers: {}, body: JSON.stringify({ messages: request.messages }), source: 'wire',
			});
			if (calls === 1) throw new RetryableModelError('上游暂时不可用');
			return fakeStream(emptyModelResponse('恢复了'));
		},
	}, [readTools]);
	const result = await sessions.submit({ conversationId: 'retry-record', instruction: '试一次。', refs: [] }).result;
	assert.equal(result.status, 'done');

	const body = await readFile(join(cwd, 'transcripts', 'retry-record.jsonl'), 'utf8');
	const records = await recordedRows(body);
	const failures = records.filter((record) => record.type === 'failure');
	assert.equal(failures.length, 1);
	const failure = failures[0]!.failure as RunFailure;
	assert.equal(failure.code, 'RetryableModelError');
	assert.equal(failure.retryable, true);
	assert.equal(failure.message, '上游暂时不可用');
	assert.equal(failure.phase, 'model');
	assert.equal(failure.attempt, 0);
	assert.equal(failure.retryDelayMs, 1_000);
	assert.equal(failure.retryLimit, 3);
	assert.equal(failures[0]!.sk, true);
	// 失败的尝试同样留下请求记录，尝试序号可完整遍历。
	const requests = records.filter((record) => record.type === 'request');
	assert.equal(requests.length, 2);
	assert.deepEqual(requests.map((record) => (record.snapshot as ModelRequestSnapshot).attempt), [0, 1]);
	assert.equal((requests[0]!.snapshot as ModelRequestSnapshot).requestId, failure.requestId);
});

/** 按脚本产出增量的替身流，用来核对落盘的时序与内容。 */
function scriptedStream(events: ModelStreamEvent[], response: ReturnType<typeof emptyModelResponse>, failAfter?: number): ModelStream {
	let index = 0;
	return {
		async *[Symbol.asyncIterator]() {
			for (const event of events) {
				await Promise.resolve();
				if (failAfter !== undefined && index++ >= failAfter) throw new Error('上游断流');
				yield event;
			}
		},
		result: () => Promise.resolve(response),
		cancel() {},
	};
}

function deltasOf(records: Record<string, unknown>[], kind: StreamDelta['kind']): string {
	return records.filter((record) => record.type === 'stream')
		.flatMap((record) => (record.batch as StreamBatch).deltas)
		.filter((delta) => delta.kind === kind)
		.map((delta) => delta.text).join('');
}

void test('流式增量可确定性回放为最终消息，并记下结束原因', async (t) => {
	const { app, cwd } = await fixture(t);
	const response = emptyModelResponse('你好');
	const sessions = sessionsFor(app, {
		stream: () => scriptedStream([
			{ type: 'text_delta', contentIndex: 0, delta: '你' },
			{ type: 'text_delta', contentIndex: 0, delta: '好' },
			{ type: 'text_end', contentIndex: 0, content: '你好' },
			{ type: 'toolcall_delta', contentIndex: 1, delta: '{"a":' },
			{ type: 'toolcall_delta', contentIndex: 1, delta: '1}' },
		], response),
	}, [readTools]);
	const result = await sessions.submit({ conversationId: 'stream-ok', instruction: '打个招呼。', refs: [] }).result;
	assert.equal(result.status, 'done');

	const body = await readFile(join(cwd, 'transcripts', 'stream-ok.jsonl'), 'utf8');
	const records = await recordedRows(body);
	// 文本增量按序拼回就是最终回复；工具参数增量同样完整。
	assert.equal(deltasOf(records, 'text'), '你好');
	assert.equal(deltasOf(records, 'tool-input'), '{"a":1}');
	const batches = records.filter((record) => record.type === 'stream').map((record) => record.batch as StreamBatch);
	const last = batches.at(-1)!;
	assert.equal(last.end?.outcome, 'ok');
	assert.equal(last.end?.stopReason, 'end');
	assert.equal(typeof last.end?.at, 'number');
	// 与最终消息共用同一标识，且每段都带块索引与相对时间戳。
	assert.ok(batches.every((batch) => batch.requestId === last.requestId));
	assert.ok(batches.flatMap((batch) => batch.deltas).every((delta) => typeof delta.dt === 'number' && typeof delta.contentIndex === 'number'));
	assert.equal(records.find((record) => record.type === 'stream')!.sk, true);
});

void test('断流前已产出的增量留在记录里，并标明失败收尾', async (t) => {
	const { app, cwd } = await fixture(t);
	const response = emptyModelResponse('完整回复');
	const sessions = sessionsFor(app, {
		stream: () => scriptedStream([
			{ type: 'text_delta', contentIndex: 0, delta: '已经说出的部分' },
			{ type: 'text_delta', contentIndex: 0, delta: '不该出现' },
		], response, 1),
	}, [readTools]);
	const result = await sessions.submit({ conversationId: 'stream-broken', instruction: '说点什么。', refs: [] }).result;
	assert.equal(result.status, 'failed');

	const body = await readFile(join(cwd, 'transcripts', 'stream-broken.jsonl'), 'utf8');
	const records = await recordedRows(body);
	assert.equal(deltasOf(records, 'text'), '已经说出的部分');
	const batches = records.filter((record) => record.type === 'stream').map((record) => record.batch as StreamBatch);
	assert.equal(batches.at(-1)!.end?.outcome, 'error');
	// 失败事实与流式收尾指向同一次请求。
	const failure = records.find((record) => record.type === 'failure')!.failure as RunFailure;
	assert.equal(failure.requestId, batches.at(-1)!.requestId);
});

async function boundariesOf(cwd: string, id: string): Promise<RunBoundary[]> {
	const body = await readFile(join(cwd, 'transcripts', `${id}.jsonl`), 'utf8');
	return (await recordedRows(body))
		.filter((record) => record.type === 'boundary').map((record) => record.boundary as RunBoundary);
}

void test('轮次与步骤边界是一等记录，工具步骤带调用归属与结果', async (t) => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, 'note.md'), '笔记内容');
	const call = { id: 'read-1', name: 'Read', input: { file_path: 'note.md' } };
	let turns = 0;
	const sessions = sessionsFor(app, {
		stream: () => fakeStream(++turns === 1 ? emptyModelResponse('', [call]) : emptyModelResponse('读完了')),
	}, [readTools]);
	const result = await sessions.submit({ conversationId: 'boundary-ok', instruction: '读 note.md。', refs: [] }).result;
	assert.equal(result.status, 'done');

	const boundaries = await boundariesOf(cwd, 'boundary-ok');
	assert.equal(boundaries.filter((item) => item.kind === 'turn-start').length, 2);
	assert.equal(boundaries.filter((item) => item.kind === 'turn-end').length, 2);
	const toolStart = boundaries.find((item) => item.kind === 'step-start' && item.phase === 'tool');
	const toolEnd = boundaries.find((item) => item.kind === 'step-end' && item.phase === 'tool');
	assert.equal(toolStart?.call?.id, 'read-1');
	assert.equal(toolEnd?.call?.id, 'read-1');
	assert.equal(toolEnd?.outcome, 'ok');
	assert.equal(toolEnd?.step, toolStart?.step);
	// 步骤号单调递增，边界都带毫秒时间戳。
	const numbers = boundaries.flatMap((item) => item.step === undefined ? [] : [item.step]);
	assert.deepEqual(numbers, [...numbers].sort((left, right) => left - right));
	assert.ok(boundaries.every((item) => typeof item.at === 'number'));
});

void test('失败时未闭合的模型步骤与轮次补记收尾', async (t) => {
	const { app, cwd } = await fixture(t);
	await writeFile(join(cwd, 'note.md'), '笔记内容');
	const call = { id: 'read-2', name: 'Read', input: { file_path: 'note.md' } };
	let turns = 0;
	const sessions = sessionsFor(app, {
		stream() {
			if (++turns === 1) return fakeStream(emptyModelResponse('', [call]));
			throw new Error('第二轮上游失败');
		},
	}, [readTools]);
	const result = await sessions.submit({ conversationId: 'boundary-fail', instruction: '继续。', refs: [] }).result;
	assert.equal(result.status, 'failed');

	const boundaries = await boundariesOf(cwd, 'boundary-fail');
	// 每个开出去的步骤和轮次都要有收尾，不能留悬空边界。
	assert.equal(boundaries.filter((item) => item.kind === 'step-start').length,
		boundaries.filter((item) => item.kind === 'step-end').length);
	assert.equal(boundaries.filter((item) => item.kind === 'turn-start').length,
		boundaries.filter((item) => item.kind === 'turn-end').length);
	assert.equal(boundaries.filter((item) => item.kind === 'step-end').at(-1)?.outcome, 'error');
});

void test('审批请求与决定成对落盘：允许一次、始终允许、拒绝都留证', async (t) => {
	const cases: { name: string; decision: ApprovalResult; outcome: ApprovalRecord['outcome'] }[] = [
		{ name: 'once', decision: { allow: true }, outcome: 'allow-once' },
		{ name: 'always', decision: { allow: true, remember: true }, outcome: 'always-allow' },
		{ name: 'deny', decision: { allow: false, instruction: '先别改。' }, outcome: 'deny' },
	];
	for (const item of cases) {
		const { app, cwd } = await fixture(t);
		const call = { id: `write-${item.name}`, name: 'Write', input: { file_path: 'note.md', content: '新内容' } };
		let turns = 0;
		const sessions = sessionsFor(app, {
			stream: () => fakeStream(++turns === 1 ? emptyModelResponse('', [call]) : emptyModelResponse('好了')),
		}, [writeTools]);
		await sessions.submit({ conversationId: `approval-${item.name}`, instruction: '写 note.md。', refs: [] },
			{ approve: async () => item.decision }).result;

		const body = await readFile(join(cwd, 'transcripts', `approval-${item.name}.jsonl`), 'utf8');
		const records = await recordedRows(body);
		const approvals = records.filter((record) => record.type === 'approval').map((record) => record.approval as ApprovalRecord);
		const request = approvals.find((entry) => entry.phase === 'request');
		const decision = approvals.find((entry) => entry.phase === 'decision');
		assert.ok(request, item.name);
		assert.ok(decision, item.name);
		// 成对：同一个审批号、同一个调用、同一个工具名。
		assert.equal(request.approvalId, decision.approvalId);
		assert.equal(request.callId, call.id);
		assert.equal(request.toolName, 'Write');
		assert.equal((request.input as { file_path: string }).file_path, 'note.md');
		assert.equal(decision.outcome, item.outcome);
		assert.equal(decision.decidedBy, 'user');
		assert.equal(typeof decision.durationMs, 'number');
		assert.ok(decision.at >= request.at);
		assert.equal(records.find((record) => record.type === 'approval')!.sk, true);
		if (item.name === 'deny') {
			assert.equal(decision.instruction, '先别改。');
			// 拒绝的工具结果带回同一个审批号，可从结果回到决定。
			const tool = records.flatMap((record) => record.type === 'messages' ? (record.messages as { role: string; approvalId?: string }[]) : [])
				.find((message) => message.role === 'tool');
			assert.equal(tool?.approvalId, decision.approvalId);
		}
	}
});

/** 取这段对话里第一条工具消息。 */
async function firstToolMessage(cwd: string, id: string): Promise<{ approvalId?: string; execution?: ToolExecutionFacts }> {
	const body = await readFile(join(cwd, 'transcripts', `${id}.jsonl`), 'utf8');
	return (await recordedRows(body))
		.flatMap((record) => record.type === 'messages' ? record.messages as { role: string; approvalId?: string; execution?: ToolExecutionFacts }[] : [])
		.find((message) => message.role === 'tool') ?? {};
}

/** Windows 默认注册 PowerShell，下面的用例写的是 bash 命令。 */
const bash = () => shellTools(undefined, 'bash');

void test('命令类调用留下退出码、输出字节数、工作目录与沙箱档位', async (t) => {
	const { app, cwd } = await fixture(t);
	const call = { id: 'shell-1', name: 'Bash', input: { command: 'printf 你好; exit 3' } };
	let turns = 0;
	const sessions = sessionsFor(app, {
		stream: () => fakeStream(++turns === 1 ? emptyModelResponse('', [call]) : emptyModelResponse('跑完了')),
	}, [bash]);
	await sessions.submit({ conversationId: 'shell-facts', instruction: '跑个命令。', refs: [] },
		{ approve: async () => true }).result;

	const tool = await firstToolMessage(cwd, 'shell-facts');
	assert.equal(tool.execution?.exitCode, 3);
	assert.equal(tool.execution?.stdoutBytes, Buffer.byteLength('你好'));
	assert.equal(tool.execution?.stderrBytes, 0);
	assert.equal(tool.execution?.cwd, await realpath(cwd));
	assert.equal(typeof tool.execution?.sandbox, 'string');
	assert.equal(tool.execution?.readOnly, false);
	// 任意命令按不可逆对待，破坏性要显式留证。
	assert.equal(tool.execution?.destructive, true);
	assert.equal(typeof tool.approvalId, 'string');
});

void test('前台命令暂停后正式续做保留运行链、文件改动和完整字节', async (t) => {
	const { app, cwd } = await fixture(t);
	const conversationId = 'shell-spill';
	const call = { id: 'shell-2', name: 'Bash', input: { command: 'yes x | head -c 40000; printf 核对 > note.md', timeout: 1500 } };
	const first = sessionsFor(app, { stream: () => fakeStream(emptyModelResponse('', [call])) }, [bash]);
	t.after(() => first.dispose());
	const run = first.submit({ conversationId, instruction: '在测试库写一份笔记并输出测试文字。', refs: [] }, {
		approve: async () => true,
		onEvent(event) { if (event.type === 'tool-end') first.pause(run.taskId); },
	});
	assert.equal((await run.result).status, 'interrupted');
	const second = sessionsFor(app, { stream: () => fakeStream(emptyModelResponse('已完成。')) }, [bash]);
	t.after(() => second.dispose());
	assert.equal((await second.resume(conversationId, run.taskId).result).status, 'done');

	const tool = await firstToolMessage(cwd, conversationId);
	assert.equal(tool.execution?.truncated, true);
	assert.equal(tool.execution?.stdoutBytes, 40_000);
	assert.equal(tool.execution?.exitCode, 0);
	const stdout = tool.execution?.outputPaths?.stdout;
	assert.ok(stdout);
	assert.equal((await readFile(stdout)).length, 40_000);
	const body = await readFile(join(cwd, 'transcripts', conversationId + '.jsonl'), 'utf8');
	const rows = await recordedRows<ConversationEntry>(body);
	const runs = rows.flatMap((row) => row.type === 'audit' && row.audit.kind === 'run' ? [row.audit] : []);
	assert.deepEqual(runs.map((row) => [row.phase, row.status]), [['start', undefined], ['end', 'interrupted'], ['start', undefined], ['end', 'done']]);
	assert.equal(runs[2]?.resumed, true);
	assert.ok((runs[2]?.resumeFrom ?? 0) > 0);
	assert.ok(rows.some((row) => row.type === 'file-change' && row.receipt.path === 'note.md' && row.receipt.change && 'after' in row.receipt.change && row.receipt.change.after === '核对'));
	assert.ok(rows.some((row) => row.type === 'file-summary' && row.summary.files === 1));
});

void test('主聊天的文件变更留下路径、操作、字节数与前后全文', async (t) => {
	const { app, cwd } = await fixture(t);
	const call = { id: 'write-main', name: 'Write', input: { file_path: 'note.md', content: '新的正文' } };
	let turns = 0;
	const sessions = sessionsFor(app, {
		stream: () => fakeStream(++turns === 1 ? emptyModelResponse('', [call]) : emptyModelResponse('写好了')),
	}, [writeTools]);
	await sessions.submit({ conversationId: 'file-change', instruction: '写 note.md。', refs: [] },
		{ approve: async () => true }).result;

	const body = await readFile(join(cwd, 'transcripts', 'file-change.jsonl'), 'utf8');
	const records = await recordedRows(body);
	const changes = records.filter((record) => record.type === 'file-change');
	assert.equal(changes.length, 1);
	const receipt = changes[0]!.receipt as { path: string; operation: string; bytes?: { after?: number }; omittedReason?: string; change?: { after?: string } };
	assert.equal(receipt.path, 'note.md');
	assert.equal(receipt.operation, 'created');
	assert.equal(receipt.bytes?.after, Buffer.byteLength('新的正文'));
	assert.equal(receipt.change?.after, '新的正文');
	// 记了全文就不该有省略原因；两者必须自洽。
	assert.equal(receipt.omittedReason, undefined);
	assert.equal(changes[0]!.sk, true);
	// 每轮汇总：文件数、增删行数、涉及工具。
	const summaries = records.filter((record) => record.type === 'file-summary');
	assert.equal(summaries.length, 1);
	const summary = summaries[0]!.summary as { files: number; addedLines: number; removedLines: number; tools: string[]; uncounted: number };
	assert.equal(summary.files, 1);
	assert.deepEqual(summary.tools, ['Write']);
	assert.equal(summary.uncounted, 0);
	assert.ok(summary.addedLines > 0);
	assert.equal(summary.removedLines, 0);
});

void test('旁路请求同样留下完整请求快照，标识与主请求区分', async () => {
	const snapshots: ModelRequestSnapshot[] = [];
	const inner = {
		async send(request: ModelRequest) {
			await captureRequest(request.requestCapture, {
				providerId: request.providerId, model: request.model, api: 'anthropic-messages',
				baseUrl: 'https://example.test', address: 'https://example.test/v1/messages', method: 'POST',
				headers: {}, body: JSON.stringify({ system: request.system, messages: request.messages }),
				source: 'wire',
			});
			return emptyModelResponse('整理结果');
		},
	};
	const service = meteredService(inner, 'summary', async () => {}, undefined,
		{ taskId: 'task', record: async (snapshot) => { snapshots.push(snapshot); } });
	await service.send({ providerId: 'p', model: 'm', system: '整理用的系统提示词', messages: [{ role: 'user', content: '待整理' }], tools: [] });
	await service.send({ providerId: 'p', model: 'm', messages: [{ role: 'user', content: '再整理' }], tools: [] });

	assert.equal(snapshots.length, 2);
	assert.equal(snapshots[0]!.taskId, 'task');
	assert.equal(snapshots[0]!.requestId, 'aux:summary:task:1');
	assert.equal(snapshots[1]!.requestId, 'aux:summary:task:2');
	assert.deepEqual((snapshots[0]!.body as { system: string }).system, '整理用的系统提示词');
	// 不传归属时只计用量，不留快照。
	const plain = meteredService(inner, 'summary', async () => {});
	await plain.send({ providerId: 'p', model: 'm', messages: [], tools: [] });
	assert.equal(snapshots.length, 2);
});

void test('普通文本的差异只随本地文件操作回看，重开聊天仍使用写入时的片段', async t => {
	const { app, cwd } = await fixture(t);
	const { createConversationStore } = await import('../../orchestration/storage/conversationStore');
	const { turnFileChanges } = await import('../../interaction/turnFileChanges');
	const { emptyExecution, restoreExecution, updateExecution } = await import('../../interaction/context');
	const target = { file_path: 'card.ts' };
	const calls = [
		{ name: 'Write', id: 'save', input: { ...target, content: 'a\nb\nc\nd\nold\nf\ng\nh\n' } },
		{ name: 'Edit', id: 'edit', input: { ...target, old_string: 'old', new_string: 'new' } },
	];
	let live = emptyExecution;
	let turn = 0;
	const sessions = sessionsFor(app, {
		stream(request) {
			assert.doesNotMatch(JSON.stringify(request.messages), /"oldStart"|"newStart"|"fileChanges"/u);
			const call = calls[turn++];
			return fakeStream(call ? emptyModelResponse('', [call]) : emptyModelResponse('完成'));
		},
	}, [writeTools]);
	const result = await sessions.submit({ conversationId: 'code-review', instruction: '创建并修改一个文件。', refs: [] },
		{ approve: async () => true, onEvent(event) { live = updateExecution(live, event); } }).result;
	assert.equal(result.status, 'done', result.error);
	assert.equal(live.fileChanges?.length, 2);
	assert.deepEqual(live.fileChanges?.[1]?.diff, [{ oldStart: 3, newStart: 3, lines: [' c\n', ' d\n', '-old\n', '+new\n', ' f\n', ' g\n'] }]);
	await writeFile(join(cwd, target.file_path), 'later\n');
	const store = createConversationStore(join(cwd, 'transcripts'));
	const run = (await store.load('code-review')).runs[0]!;
	const reopened = restoreExecution(run);
	assert.deepEqual(reopened.fileChanges?.map(change => change.diff), live.fileChanges?.map(change => change.diff));
	for (const execution of [live, reopened]) {
		const changes = turnFileChanges(execution.items, cwd, execution.fileChanges);
		assert.equal(changes.files.length, 1);
		assert.deepEqual(changes.totals, { added: 9, removed: 1, unknown: 0 });
		assert.equal(changes.byRow.size, 2);
	}
});
