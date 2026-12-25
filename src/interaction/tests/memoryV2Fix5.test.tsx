import '../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { within, waitFor, configure } from '@testing-library/react/pure';
import { dispatchInDom, fireEvent, renderInDom } from '../../ui/tests/renderInDom';
import { mockModalHost } from './modalHost';
import { conversationStore, finishEntry, makeService, messagesEntry, ownerContext, startEntry, tempVault } from '../../orchestration/memoryV2/tests/fixtures';
import type { Message } from '../../types';

configure({ getElementError: message => new Error(message ?? 'element not found') });

async function until(check: () => void | Promise<void>, timeout = 8000) {
	let last: unknown;
	const deadline = Date.now() + timeout;
	for (;;) {
		try { await check(); return; }
		catch (error) { last = error; }
		if (Date.now() >= deadline) throw last;
		await new Promise<void>(resolve => window.setTimeout(resolve, 10));
	}
}

async function mountCenter(t: TestContext, service: ReturnType<typeof makeService>, context: ReturnType<typeof ownerContext>) {
	const { MemoryV2Content } = await import('../memoryV2/MemoryV2Center');
	const { PortalProvider } = await import('../../ui/host/PortalProvider');
	const portal = document.body.createDiv();
	t.after(() => portal.remove());
	const rendered = renderInDom(t, <PortalProvider root={portal}><MemoryV2Content service={service} context={context} /></PortalProvider>);
	return { ...rendered, screen: within(rendered.container) };
}

function verifiedMessages(): Message[] {
	return [
		{ role: 'user', content: '执行验证任务' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-ui-fix5', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-ui-fix5', toolName: 'Bash', content: '全部通过', shellStatus: 'success', isError: false },
		{ role: 'assistant', content: '完成' },
	];
}

void test('S2-FIX5 表单2a：依赖前提失效的经验编辑勾选常驻不能显示可生效预览或保存新常驻', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	await store.append('conv-ui-fix5', [
		startEntry('conv-ui-fix5', 'task-ui-fix5', '执行验证任务', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-ui-fix5', verifiedMessages()),
		finishEntry('task-ui-fix5'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: { mode: 'vault' as const, path: vault }, conversationId: 'conv-ui-fix5' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-ui-fix5', taskId: 'task-ui-fix5', callId: 'call-ui-fix5' });
	const x = await service.createRecord(ctx, { summary: '依赖前提 X：虚构前提', title: '依赖前提 X：虚构前提', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, {
		summary: '已验证经验 Y 的短文', title: '已验证经验 Y', body: '完整步骤：先验证再常驻',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});
	await service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind: 'depends' });
	const prepared = await service.preparePurge(ctx, x.record.id);
	await service.purgeRecord(ctx, { id: x.record.id, token: prepared.token });

	const { container, screen } = await mountCenter(t, service, ctx);
	await until(() => assert.ok(screen.getByRole('button', { name: /已验证经验 Y/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /已验证经验 Y/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), true));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /A required memory is inactive or expired/u));
	assert.doesNotMatch(container.textContent ?? '', /Text sent to the model/u, '前提失效时不得显示可生效预览');
	assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), true, '预览失败后不能继续确认保存');
	const unchanged = await service.getRecord(ctx, y.record.id);
	assert.equal(unchanged?.version, 1, '表单不得写入新版本');
	assert.equal(unchanged?.pinned, false, '表单不得成功新增常驻标记');
	assert.notEqual(unchanged?.verification, 'ok');
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));
});

void test('S2-FIX5 表单2b：依赖前提有效时编辑勾选常驻可预览确认并保存', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ workspace: { mode: 'vault' as const, path: vault } });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const x = await service.createRecord(ctx, { summary: '有效前提 X：虚构前提', title: '有效前提 X', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, {
		summary: '合法待常驻 Y 的短文', title: '合法待常驻 Y', body: '完整内容', scopeType: 'workspace',
	});
	await service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind: 'depends' });

	const { container, screen } = await mountCenter(t, service, ctx);
	await until(() => assert.ok(screen.getByRole('button', { name: /合法待常驻 Y/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /合法待常驻 Y/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), true));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => assert.equal((await service.getRecord(ctx, y.record.id))?.pinned, true));
	const saved = (await service.getRecord(ctx, y.record.id))!;
	assert.equal(saved.version, 2);
	assert.equal(saved.verification, 'ok');
	assert.equal(saved.pinned, true);
	await until(() => assert.match(container.textContent ?? '', /version 2/u));
});

void test('S2-FIX5 表单2c：依赖失效后的常驻仍可在表单取消，普通合法编辑仍可保存', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ workspace: { mode: 'vault' as const, path: vault } });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const x = await service.createRecord(ctx, { summary: '待清除前提 X2', title: '待清除前提 X2', scopeType: 'workspace' });
	const y = await service.createRecord(ctx, {
		summary: '待取消常驻 Y2 的短文', title: '待取消常驻 Y2', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	await service.addRelation(ctx, { fromId: y.record.id, toId: x.record.id, kind: 'depends' });
	const prepared = await service.preparePurge(ctx, x.record.id);
	await service.purgeRecord(ctx, { id: x.record.id, token: prepared.token });
	const w = await service.createRecord(ctx, { summary: '普通记录 W 的原短文', title: '普通记录 W', scopeType: 'workspace' });

	const { container, screen } = await mountCenter(t, service, ctx);
	await until(() => assert.ok(screen.getByRole('button', { name: /待取消常驻 Y2/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /待取消常驻 Y2/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => {
		const current = await service.getRecord(ctx, y.record.id);
		assert.equal(current?.pinned, false);
		assert.equal(current?.version, 2);
	});
	assert.notEqual((await service.getRecord(ctx, y.record.id))?.verification, 'ok', '取消常驻不冒充恢复正常核验');
	await until(() => assert.ok(screen.getByRole('button', { name: /普通记录 W/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /普通记录 W/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '普通记录 W 修改后的短文' } }));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => {
		const current = await service.getRecord(ctx, w.record.id);
		assert.equal(current?.summary, '普通记录 W 修改后的短文');
		assert.equal(current?.version, 2);
	});
	await until(() => assert.match(container.textContent ?? '', /普通记录 W 修改后的短文/u));
});
