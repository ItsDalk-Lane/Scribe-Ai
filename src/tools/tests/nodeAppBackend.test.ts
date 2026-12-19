import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runNodeAppBackend } from '../support/nodeAppBackend';
import { hasMacShellSandbox } from '../external/macosShellSandbox';

void test('Node 后端通过进程管道使用声明过的工具，并可由任务取消', { skip: !hasMacShellSandbox() }, async (t) => {
	const staging = await mkdtemp(join(tmpdir(), 'scribe-node-app-test-'));
	t.after(() => rm(staging, { recursive: true, force: true }));
	const input = { value: 'fixture' };
	const output = await runNodeAppBackend(`module.exports = async ({input, tools}) => {
		const result = await tools.lookup(input);
		return { result, bits: require('node:crypto').createHash('sha256').update(input.value).digest().length };
	}`, input, ['lookup'], async (name, args) => ({ name, args }), AbortSignal.timeout(8_000), staging);
	assert.deepEqual(output, { result: { name: 'lookup', args: input }, bits: 32 });
	const blocked = 'module.exports = ({tools}) => tools.undeclared({});';
	await assert.rejects(runNodeAppBackend(blocked, {}, [], async () => assert.fail('未声明的工具不能进入宿主'), AbortSignal.timeout(8_000), staging),
		/Mini app backend/u);
	await assert.rejects(runNodeAppBackend('module.exports = () => new Promise(() => {});', {}, [], async () => null,
		AbortSignal.timeout(150), staging), { name: 'TimeoutError' });
});
