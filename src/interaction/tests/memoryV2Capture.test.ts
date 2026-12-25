import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test from 'node:test';
import type ScribeAiPlugin from '../../main';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import type { TaskRequest } from '../../types';
import { mockModalHost } from './modalHost';
import { makeService, ownerContext, tempVault, TEST_OWNER } from '../../orchestration/memoryV2/tests/fixtures';

void test('界面共同提交与排队入口捕获 V2 授权并持久化；旧模式停用且旧授权不可用', async t => {
	mockModalHost(t);
	const { captureMemoryGrant } = await import('../retrievalUi');
	const vault = await tempVault(t);
	const service = makeService(t, vault, { ownerContext: TEST_OWNER, deviceBinding: TEST_OWNER });
	const ctx = ownerContext({ conversationId: 'conv-capture' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2' };
	settings.providerId = 'provider-fixture';
	settings.model = 'model-fixture';
	settings.memory = { enabled: false };
	const destination = {
		providerId: 'provider-fixture', model: 'model-fixture', api: 'openai-completions',
		baseUrl: 'https://Model.Example/v1/', fingerprint: 'fp-fixture',
	} as never;
	const plugin = {
		services: {
			settings, memoryV2: service,
			localState: { memoryScope: TEST_OWNER },
		},
	} as unknown as ScribeAiPlugin;
	const request: TaskRequest = { conversationId: 'conv-capture', instruction: '记住：先列风险', refs: [] };
	await captureMemoryGrant(plugin, request, destination);
	assert.ok(request.memoryV2Grant, 'V2 授权应写入请求');
	assert.equal(request.memoryV2Grant.purposes.read.decision, 'allowed');
	assert.equal(request.memoryV2Grant.purposes['tool-write'].decision, 'allowed');
	assert.equal(request.memoryV2Grant.recipient?.baseUrl, 'https://model.example/v1');
	const stored = await service.getGrant(request.memoryV2Grant.id);
	assert.equal(stored?.purposes.read.decision, 'allowed');
	const evaluation = await service.evaluateTaskGrant(ctx, {
		grant: request.memoryV2Grant,
		current: { recipient: { providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://Model.Example/v1/', fingerprint: 'fp-fixture' } },
	});
	assert.equal(evaluation.purposes.read.allowed, true);

	// 关闭总开关后排队提交：明确拒绝持久保存。
	await service.updateLibrarySettings(ctx, { masterEnabled: false });
	const deniedRequest: TaskRequest = { conversationId: 'conv-capture', instruction: '关闭时排队', refs: [] };
	await captureMemoryGrant(plugin, deniedRequest, destination, true);
	assert.equal(deniedRequest.memoryV2Grant?.purposes.read.decision, 'denied');
	assert.equal(deniedRequest.memoryV2Grant?.capturedBy, 'queue');
	assert.equal((await service.getGrant(deniedRequest.memoryV2Grant.id))?.purposes.read.decision, 'denied');

	// 旧模式不可授予任一版读写权限。
	settings.memoryV2 = { runtime: 'legacy' };
	settings.memory = { enabled: true };
	const legacyPlugin = {
		services: { settings, localState: { memoryScope: TEST_OWNER } },
	} as unknown as ScribeAiPlugin;
	const legacyRequest: TaskRequest = { conversationId: 'conv-capture', instruction: '旧管线任务', refs: [] };
	await captureMemoryGrant(legacyPlugin, legacyRequest, destination);
	assert.equal(legacyRequest.memoryV2Grant, undefined);
	assert.equal(legacyRequest.memoryGrant, undefined);
	assert.equal(legacyRequest.memoryV2Disabled, true);
});