import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { promptText } from '../../../src/orchestration/context/promptXml';
import { emptyModelResponse } from '../../../src/runtime/tests/agentFixture';

export const hash = data => createHash('sha256').update(typeof data === 'string' ? data : JSON.stringify(data)).digest('hex');
const base = 'http://127.0.0.1:1234';
const clean = text => text.replace(/OS (?:darwin|linux|win32), working directory is the vault root \(\.\)\.\nDate [^\n]+/gu,
	'OS linux, working directory is the vault root (.).\nDate 2026-07-13 (Monday, local timezone UTC); weeks start on Monday.')
	.replace(/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/giu, '00000000-0000-4000-9000-000000000000');
export function log(path, record) {
	appendFileSync(path, JSON.stringify(record) + '\n', { mode: 0o600, flush: true });
}
export async function checkModel(model) {
	assert.ok(['scribe-b4-main', 'scribe-b4-small'].includes(model));
	const { models } = await (await fetch(base + '/api/v1/models', { redirect: 'error', signal: AbortSignal.timeout(8000) })).json();
	const actual = models.find(m => m.loaded_instances?.some(i => i.id === model && i.config.context_length === 16384));
	assert.ok(actual && (model.endsWith('main') ? actual.key === 'qwen/qwen3.8-27b' : /qwen3-4b-instruct-2507/iu.test(actual.key)), '未加载指定模型');
}
export function localModel(model, task, journal, steps, limit, outbound) {
	return async request => {
		if (!outbound()) throw Error('outbound revoked');
		if (steps.length >= 7) throw Error('step-limit');
		const tools = request.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
		const messages = [{ role: 'system', content: request.system }, ...request.messages.map(m => ({
			role: m.role, content: clean(promptText(m)),
			...(m.toolCalls?.length && { tool_calls: m.toolCalls.map(c => ({ id: c.id, type: 'function',
				function: { name: c.name, arguments: JSON.stringify(c.input) } })) }),
			...(m.toolCallId && { tool_call_id: m.toolCallId }),
		}))];
		const data = JSON.stringify({ model, temperature: 0, seed: 156, reasoning_effort: 'none',
			max_tokens: limit, stream: false, messages, ...(tools.length && { tools }) });
		if (/\/Users\/|\/var\/|\/tmp\/|file:\/\/\/|Authorization:|sk-[a-zA-Z0-9]{15}|OMIT_TEST_VALUE/u.test(data)) throw Error('unexpected metadata');
		const n = steps.length;
		const row = { request: hash(data), bytes: Buffer.byteLength(data), direct: request.toolExecutionAllowList,
			check: messages.some(m => m.content.includes('Delivery check.')), calls: [] };
		steps.push(row);
		log(journal, { task, n, start: Date.now(), hash: row.request });
		const start = performance.now();
		try {
			const res = await fetch(base + '/v1/chat/completions', {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data, redirect: 'error', signal: AbortSignal.timeout(220000),
			});
			if (!res.ok) throw Error('local HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160));
			const result = await res.json();
			const choice = result.choices[0];
			row.usage = result.usage ?? null;
			row.finish = choice.finish_reason;
			row.text = choice.message.content ?? '';
			if (row.finish === 'length') throw Error('output-limit');
			for (const { function: fn } of choice.message.tool_calls ?? []) {
				const id = 'call_' + n + '_' + row.calls.length;
				try { row.calls.push({ id, name: fn.name, input: JSON.parse(fn.arguments) }); }
				catch { throw Error('malformed tool call'); }
			}
			// 测试助手会默认给工具参数补写用途。真实调用必须把模型给出的参数原样交给产品校验。
			const response = emptyModelResponse(row.text, [], row.calls.length ? 'tool-calls' : 'end');
			response.toolCalls = row.calls;
			return response;
		} catch (error) {
			row.error = String(error.message);
			throw error;
		} finally {
			row.ms = Math.round(performance.now() - start);
			log(journal, { task, n, end: Date.now(), hash: row.request, ms: row.ms, usage: row.usage ?? null, finish: row.finish, error: row.error });
		}
	};
}
