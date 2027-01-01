import '../../../ui/tests/domWindow';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { fixture } from '../../../runtime/tests/agentFixture';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { join } from 'node:path';

function localStateFixture() {
	return {
		memoryScope: 'device-fixture',
		signWorkspace: () => '', workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => undefined, signAutomation: () => '', isCommandApproved: () => false,
		directoryRulesTrusted: () => false, workspaceGroups: () => [],
	} as never;
}

void test('修复10a：真实服务启动只装配 V2 或停用，不再创建旧服务', async t => {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const { cwd, app } = await fixture(t);
	const manifest = { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never;
	const conversations = createConversationStore(join(cwd, 'conversations'));
	const legacySettings = normalizeSettings({ memoryV2: { runtime: 'legacy' } });
	assert.equal(legacySettings.memoryV2?.runtime, 'legacy');
	const legacy = createServices(app, legacySettings, manifest, conversations, localStateFixture(), join(cwd, 'cache-legacy'),
		async () => {}, {} as never, async () => {}, async () => {});
	assert.equal('longTermMemory' in legacy, false);
	assert.equal(legacy.memoryV2, undefined);
	await legacy.memoryRuntime?.stop('unload');

	const v2Settings = normalizeSettings(null);
	v2Settings.memoryV2 = { runtime: 'v2' };
	v2Settings.memory = { enabled: true };
	const v2 = createServices(app, v2Settings, manifest, createConversationStore(join(cwd, 'conversations-v2')), localStateFixture(), join(cwd, 'cache-v2'),
		async () => {}, {} as never, async () => {}, async () => {});
	assert.ok(v2.memoryV2, '选择 V2 时启动真实 V2 服务');
	assert.equal('longTermMemory' in v2, false, 'V2 模式下不创建旧记忆服务');
	assert.equal('memoryRetrospective' in v2, false);
	assert.equal('memoryConsolidation' in v2, false);
	const status = await v2.memoryV2.status();
	assert.equal(status.available, true);
	assert.equal(status.exists, false, '启动不提前创建数据库');
	// 运行中把选择改回旧版也不会立刻创建第二套写管线；旧入口与旧开关由选择状态禁用。
	v2Settings.memoryV2 = { runtime: 'legacy' };
	assert.equal('longTermMemory' in v2, false);
	assert.ok(v2.memoryV2);
	await v2.memoryV2.dispose();
});
