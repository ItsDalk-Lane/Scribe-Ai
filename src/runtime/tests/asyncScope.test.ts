import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { AsyncScope } from '../asyncScope';

void test('concurrent tasks retain their own state and restore it after a nested failure', async () => {
	const scope = new AsyncScope<string>();
	const first = scope.run('first', async () => {
		await setImmediate();
		assert.equal(scope.getStore(), 'first');
		await assert.rejects(scope.run('nested', async () => {
			await setImmediate();
			assert.equal(scope.getStore(), 'nested');
			throw new Error('nested failure');
		}), /nested failure/u);
		assert.equal(scope.getStore(), 'first');
	});
	const second = scope.run('second', async () => {
		await setImmediate();
		assert.equal(scope.getStore(), 'second');
	});
	assert.equal(scope.getStore(), undefined);
	await Promise.all([first, second]);
	assert.equal(scope.getStore(), undefined);
	await scope.run('next', async () => {
		await setImmediate();
		assert.equal(scope.getStore(), 'next');
	});
});
