import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../orchestration/settings/defaults';
import { createWebSearchService } from '../external/webTools';
import { runReadProgram } from '../support/ptcSandbox';
import { readRemoteImage } from '../support/remoteImage';
import { ToolDeadline } from '../support/toolDeadline';

function checkTimeout(signal: AbortSignal) {
	assert.equal(signal.aborted, true);
	assert.ok(signal.reason instanceof DOMException);
	assert.equal(signal.reason.name, 'TimeoutError');
}

void test('脚本结束即释放超时任务，同批读取失败时立即取消其余读取并保留原始原因', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const parent = new AbortController();
	const seen: AbortSignal[] = [];
	const interrupted = new Error('同批先失败的一项');
	const read = 'return await tools.Read({});';
	await runReadProgram(read, ['Read'], async (_, signal) => {
		seen.push(signal);
		return [{ ok: true }];
	}, parent.signal, 1);
	await assert.rejects(runReadProgram('return await Promise.all([tools.Read({}),tools.Read({})]);', ['Read'], async (batch, signal) => {
		assert.equal(batch.length, 2);
		seen.push(signal);
		throw interrupted;
	}, parent.signal, 2), reason => reason === interrupted);
	assert.deepEqual(seen.map(signal => signal.aborted), [false, true]);
	assert.equal(seen[1]!.reason, interrupted);
	t.mock.timers.tick(60_000);
	assert.equal(seen[0]!.aborted, false);
	assert.equal(seen[1]!.reason, interrupted);
	const cause = new Error('用户停止');
	parent.abort(cause);
	assert.equal(seen[0]!.reason, cause);
	assert.equal(seen[1]!.reason, interrupted);
});

void test('网页搜索与图片下载等到正文处理结束才撤销超时，同级请求不互相取消', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const parent = new AbortController();
	const seen: AbortSignal[] = [];
	const run = (kind: 'search' | 'image', expire: boolean) => {
		const image = kind === 'image';
		const duration = image ? 20_000 : 45_000;
		const reply: typeof fetch = async (_input, init) => {
			const signal = init?.signal;
			assert.ok(signal);
			seen.push(signal);
			return new Response(new ReadableStream<Uint8Array>({
				pull(controller) {
					t.mock.timers.tick(duration - 1);
					assert.equal(signal.aborted, false);
					if (expire) {
						t.mock.timers.tick(1);
						checkTimeout(signal);
						controller.error(signal.reason);
					} else if (image) {
						controller.error(new Error('图片响应中断'));
					} else {
						controller.enqueue(new TextEncoder().encode('{"results":[{"title":"结果","url":"https://example.com","content":"正文"}]}'));
						controller.close();
					}
				},
			}), { headers: { 'content-type': image ? 'image/png' : 'application/json' } });
		};
		if (image) return readRemoteImage(new URL('https://example.com/image.png'), parent.signal, true, reply);
		const settings = normalizeSettings({ communication: { ...DEFAULT_SETTINGS.communication, credentialIds: { deepseek: 'test' } } });
		const service = createWebSearchService(settings, { getSecret: () => 'fixture-key' }, process.cwd(), { name: 'test', version: '1' }, reply);
		return service.test('deepseek', parent.signal);
	};
	await run('search', false);
	await assert.rejects(run('search', true), /Web search cancelled or timed out/u);
	await assert.rejects(run('image', false), /图片响应中断/u);
	await assert.rejects(run('image', true), { name: 'TimeoutError' });
	assert.deepEqual(seen.map(signal => signal.aborted), [false, true, false, true]);
	assert.equal(parent.signal.aborted, false);
});

void test('工具超时与当前运行环境的原生错误类型和文字一致', async () => {
	const parent = new AbortController();
	const timeout = new ToolDeadline(parent.signal, 1);
	const native = AbortSignal.timeout(1);
	try {
		await delay(10);
		checkTimeout(timeout.signal);
		checkTimeout(native);
		const describe = (reason: DOMException) => [reason.name, reason.message];
		assert.deepEqual(describe(timeout.signal.reason as DOMException), describe(native.reason as DOMException));
	} finally { timeout.clear(); }
});
