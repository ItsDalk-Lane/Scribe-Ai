import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RequestCapture } from '../diagnostics';
import { usageCheckpoints } from '../usageCheckpoints';

function setup(fail = false) {
	const controller = new AbortController();
	const saved: number[][] = [];
	const capture: RequestCapture = {
		taskId: 'task', requestId: 'request', attempt: 0, record: async () => {},
		lastDispatch: { send: 0, observe: () => undefined },
		audit: async audit => {
			assert.equal(audit.kind, 'model-usage-checkpoint');
			saved.push([audit.receipt.estimatedUsage!.output!]);
		},
		groups: {
			prepared: async () => assert.fail(), fragments: async () => assert.fail(),
			usage: async entries => {
				assert.ok(capture.outputCommitted);
				assert.equal(new Set(entries.map(e => e.send)).size, 1);
				if (fail) throw new Error('磁盘已满');
				saved.push(entries.map(e => e.receipt.estimatedUsage!.output!));
			},
		},
	};
	const record = usageCheckpoints(capture, controller);
	const add = (output: number) => record({ usageStatus: 'provisional', estimatedUsage: { output } });
	return { capture, controller, saved, add };
}

void test('用量只合并模型输出已落盘后的等待项，保留真实发送边界及全部不同的回执', async () => {
	const { capture, saved, add } = setup();
	await add(0);
	for (let i = 1; i <= 70; i++) void add(i);
	void add(70);
	capture.lastDispatch!.send = 1;
	void add(70);
	void add(71);
	await Promise.resolve();
	assert.deepEqual(saved, [[0], [1]]);
	capture.outputCommitted = true;
	await capture.pendingUsage;
	assert.deepEqual(saved.map(group => group.length), [1, 1, 31, 32, 6, 2]);
	assert.deepEqual(saved.flat(), [...Array.from({ length: 71 }, (_, index) => index), 70, 71]);
});

void test('用量检查点写入失败取消请求，后续记录不越过失败项', async () => {
	const { capture, saved, add, controller } = setup(true);
	await add(0);
	capture.outputCommitted = true;
	for (let i = 1; i <= 50; i++) void add(i);
	await assert.rejects(capture.pendingUsage!, /磁盘已满/u);
	assert.ok(controller.signal.aborted);
	assert.deepEqual(saved, [[0]]);
});
