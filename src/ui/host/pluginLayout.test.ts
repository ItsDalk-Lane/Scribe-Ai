import assert from 'node:assert/strict';
import test from 'node:test';
import { onPluginLayoutReady } from './pluginLayout';

void test('layout work uses the live registration and ignores readiness after the plugin unloads', () => {
	const readiness: (() => void)[] = [];
	const cleanups: (() => void)[] = [];
	const host = { app: { workspace: { onLayoutReady: (callback: () => void) => { readiness.push(callback); } } },
		register: (cleanup: () => void) => { cleanups.push(cleanup); } };
	let active = () => false;
	onPluginLayoutReady(host, isActive => { active = isActive; });
	onPluginLayoutReady(host, () => assert.fail('disabled plugin received a late layout callback'));
	readiness[0]!();
	assert.equal(active(), true);
	cleanups.forEach(cleanup => cleanup());
	readiness[1]!();
	assert.equal(active(), false);
});
