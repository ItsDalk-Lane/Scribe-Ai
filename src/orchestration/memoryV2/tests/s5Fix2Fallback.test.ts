import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import { fixture } from '../../../runtime/tests/agentFixture';
import { normalizeSettings } from '../../settings/defaults';
import { createConversationStore } from '../../storage/conversationStore';
import { TEST_DEVICE } from './fixtures';
import { createHash } from 'node:crypto';

/** S5-FIX2 组 15：主服务回退后，会话备用构造、入队、提交与插话统一执行回退停用规则。 */

function localStateFixture() {
	return {
		memoryScope: TEST_DEVICE,
		signWorkspace: (payload: string) => createHash('sha256').update('fixture-sign:' + payload).digest('hex'),
		workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => undefined, signAutomation: () => '', isCommandApproved: () => false,
		directoryRulesTrusted: () => false, workspaceGroups: () => [],
	} as never;
}

const manifest = { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never;

void test('S5-FIX2-F01 回退设置交给会话备用构造入口：旧开关原本开启也不得重新冻结旧记忆授权', async t => {
	mockModalHost(t);
	const { createSessionController } = await import('../../sessionController');
	const f = await fixture(t);
	// 真实回退保存方法产出的设置形状：运行时旧管线 + 回退停用标记 + 旧开关原本开启。
	const settings = normalizeSettings(null);
	settings.memory = { enabled: true };
	settings.memoryV2 = { runtime: 'legacy', rolledBackFromV2: true } as never;
	const store = createConversationStore(join(f.cwd, 'conversations-f01'));
	const sessions = createSessionController(f.app, settings, undefined as never, store, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
	t.after(() => sessions.dispose());
	await store.enqueue('conv-f01', { id: 'q1', request: { conversationId: 'conv-f01', instruction: '排队消息', refs: [] } });
	const queued = (await store.getQueued('conv-f01'))[0];
	assert.equal(queued?.request.memoryGrant, undefined, '回退后备用入口仍把旧记忆授权重新变为允许');
});

void test('S5-FIX2-F02 主服务回退重新装配后再交给备用构造：旧复盘与旧授权均不恢复（对照）', async t => {
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const { createSessionController } = await import('../../sessionController');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	settings.memory = { enabled: true, retrospective: { enabled: true, authorized: true, model: { providerId: 'old-provider', model: 'old-model' } } } as never;
	settings.memoryV2 = { runtime: 'legacy', rolledBackFromV2: true } as never;
	const services = createServices(f.app, settings, manifest, createConversationStore(join(f.cwd, 'conversations-f02')), localStateFixture(), join(f.cwd, 'cache-f02'),
		async () => {}, {} as never, async () => {}, async () => {});
	t.after(() => { services.longTermMemory?.clearTemporary(); void services.memoryV2?.dispose(); });
	assert.equal(services.memoryRetrospective, undefined, '回退后重新构造了旧复盘模型授权');
	assert.equal(services.memoryConsolidation, undefined);
	const store = createConversationStore(join(f.cwd, 'conversations-f02b'));
	const sessions = createSessionController(f.app, settings, undefined as never, store, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
	t.after(() => sessions.dispose());
	await store.enqueue('conv-f02', { id: 'q1', request: { conversationId: 'conv-f02', instruction: '排队消息', refs: [] } });
	const queued = (await store.getQueued('conv-f02'))[0];
	assert.equal(queued?.request.memoryGrant, undefined, '回退设置下备用构造仍冻结旧授权');
});

void test('S5-FIX2-F03 只有旧偏好时备用入口同样拒绝两版授权', async t => {
	mockModalHost(t);
	const { createSessionController } = await import('../../sessionController');
	const f = await fixture(t);
	const settings = normalizeSettings(null);
	settings.memory = { enabled: true };
	const store = createConversationStore(join(f.cwd, 'conversations-f03'));
	const sessions = createSessionController(f.app, settings, undefined as never, store, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
	t.after(() => sessions.dispose());
	await store.enqueue('conv-f03', { id: 'q1', request: { conversationId: 'conv-f03', instruction: '排队消息', refs: [] } });
	const queued = (await store.getQueued('conv-f03'))[0];
	assert.equal(queued?.request.memoryGrant, undefined);
	assert.equal(queued?.request.memoryV2Disabled, true);
});