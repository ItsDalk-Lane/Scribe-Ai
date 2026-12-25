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

function verifiedMessages(callId = 'call-ui-fix6'): Message[] {
	return [
		{ role: 'user', content: '执行验证任务' },
		{ role: 'assistant', content: '', toolCalls: [{ id: callId, name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: callId, toolName: 'Bash', content: '全部通过', shellStatus: 'success', isError: false },
		{ role: 'assistant', content: '完成' },
	];
}

void test('S2-FIX6 表单1：实际表单创建手工条目并屏蔽来源后，编辑勾选常驻被拒、复核及重启不复活，可独立新建', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const ctx = ownerContext({ workspace: { mode: 'vault' as const, path: vault } });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });

	const { container, screen, unmount } = await mountCenter(t, service, ctx);
	await until(() => assert.ok(screen.getByRole('button', { name: 'New memory' })));

	// 1) 在实际表单中创建手工条目。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'New memory' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Title'), { target: { value: '手工表单条目甲' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '手工表单条目甲短文' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Full content'), { target: { value: '手工表单条目甲正文' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save memory' })));
	await until(async () => assert.equal((await service.listRecords(ctx)).length, 1));
	const created = (await service.listRecords(ctx))[0]!;
	const originalSourceId = created.sourceIds[0]!;
	assert.ok(originalSourceId);

	// 2) 点击屏蔽来源 -> 核验状态变为失效。
	await until(() => assert.equal(screen.getByRole('button', { name: 'Mask source' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Mask source' })));
	assert.ok(screen.getByText(/Blocking this source also invalidates records/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Mask source' })));
	await until(async () => assert.equal((await service.getRecord(ctx, created.id))?.verification, 'invalid'));
	assert.equal((await service.getSource(ctx, originalSourceId))?.status, 'blocked');

	// 3) 编辑时只勾选常驻并点预览 -> 必须拒绝，不显示可生效预览，不能保存版本 2。
	await until(() => assert.equal(screen.getByRole('button', { name: 'Edit' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Make resident')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), true));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.ok(container.querySelector('[role="alert"]')));
	const alertText = container.querySelector('[role="alert"]')?.textContent ?? '';
	assert.match(alertText, /source|verification/iu);
	assert.doesNotMatch(alertText, /required memory/u, '直接来源屏蔽不得误报为上游依赖失效');
	assert.doesNotMatch(container.textContent ?? '', /Text sent to the model/u, '来源被屏蔽时不得显示可生效预览');
	assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), true);
	await until(() => assert.equal(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));

	// 4) 点击核验来源 -> 仍保持失效、版本 1、原来源不变。
	await until(() => assert.equal(screen.getByRole('button', { name: 'Verify sources' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Verify sources' })));
	await until(async () => {
		const current = await service.getRecord(ctx, created.id);
		assert.equal(current?.version, 1);
		assert.equal(current?.pinned, false);
		assert.equal(current?.verification, 'invalid');
		assert.deepEqual(current?.sourceIds, [originalSourceId]);
	});

	// 5) 在表单中明确录入独立新结论可正常保存并常驻。
	await until(() => assert.equal(screen.getByRole('button', { name: 'New resident' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'New resident' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Title'), { target: { value: '独立新建常驻结论' } }));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '独立新建常驻短文' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save memory' })));
	await until(async () => assert.equal((await service.listRecords(ctx)).length, 2));
	unmount();

	// 6) 数据库重启后核对：原来源仍被屏蔽，旧条目未换来源也未进入常驻，新结论正常常驻。
	await service.dispose();
	const reopened = makeService(t, vault);
	assert.equal((await reopened.getSource(ctx, originalSourceId))?.status, 'blocked');
	const afterRestart = await reopened.verifyRecordSources(ctx, created.id);
	assert.equal(afterRestart.version, 1);
	assert.equal(afterRestart.pinned, false);
	assert.equal(afterRestart.verification, 'invalid');
	assert.deepEqual(afterRestart.sourceIds, [originalSourceId]);
	const restartPreview = await reopened.previewForm(ctx, { summary: '重启常驻核对', scopeType: 'workspace', pinned: false });
	assert.equal(restartPreview.budget.resident.items.some(item => item.id === created.id), false);
	assert.equal(restartPreview.budget.recall.items.some(item => item.id === created.id), false);
	assert.equal(restartPreview.budget.resident.items.some(item => item.title === '独立新建常驻结论'), true);
});

void test('S2-FIX6 表单2：已验证经验屏蔽唯一回执后在表单仅改标题，不换手工来源且复核与重启后不进入召回或主题', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	await store.append('conv-ui-fix6-title', [
		startEntry('conv-ui-fix6-title', 'task-ui-fix6-title', '执行验证任务', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-ui-fix6-title', verifiedMessages('call-ui-fix6-title')),
		finishEntry('task-ui-fix6-title'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: { mode: 'vault' as const, path: vault }, conversationId: 'conv-ui-fix6-title' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const receipt = await service.createSource(ctx, {
		kind: 'receipt', conversationId: 'conv-ui-fix6-title', taskId: 'task-ui-fix6-title', callId: 'call-ui-fix6-title',
	});
	const exp = await service.createRecord(ctx, {
		title: '受限验证经验原标题', summary: '验证过的发布顺序', body: '先测试后发布完整正文',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});

	const { screen, unmount } = await mountCenter(t, service, ctx);
	await until(() => assert.ok(screen.getByRole('button', { name: /受限验证经验原标题/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /受限验证经验原标题/u })));
	await until(() => assert.equal(screen.getByRole('button', { name: 'Mask source' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Mask source' })));
	assert.ok(screen.getByText(/Blocking this source also invalidates records/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Mask source' })));
	await until(async () => assert.equal((await service.getRecord(ctx, exp.record.id))?.verification, 'invalid'));

	// 在真实表单中仅修改标题，短文与正文不变。
	await until(() => assert.equal(screen.getByRole('button', { name: 'Edit' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Title')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Title'), { target: { value: '受限验证经验新标题' } }));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => assert.equal((await service.getRecord(ctx, exp.record.id))?.version, 2));

	const edited = (await service.getRecord(ctx, exp.record.id))!;
	assert.equal(edited.title, '受限验证经验新标题');
	assert.equal(edited.evidenceKind, 'verified', '仅改标题不得把已验证经验降级为手工来源');
	assert.deepEqual(edited.sourceIds, [receipt.id], '仅改标题不得替换原被屏蔽回执');
	assert.equal(edited.verification, 'invalid');

	// 点击核验来源：不得恢复正常，不得进入召回预算预览，也不得生成主题。
	await until(() => assert.equal(screen.getByRole('button', { name: 'Verify sources' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Verify sources' })));
	await until(async () => {
		const current = await service.getRecord(ctx, exp.record.id);
		assert.equal(current?.verification, 'invalid');
		assert.deepEqual(current?.sourceIds, [receipt.id]);
	});
	const preview = await service.previewForm(ctx, { summary: '召回预算观察', scopeType: 'workspace', pinned: false });
	assert.equal(preview.budget.recall.items.some(item => item.id === exp.record.id), false);
	await assert.rejects(service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: exp.record.id, version: 2 }], content: '不得生成主题',
	}));
	unmount();

	// 重启后保持受限。
	await service.dispose();
	const reopened = makeService(t, vault, { conversations: conversationStore(vault) });
	assert.equal((await reopened.verifyRecordSources(ctx, exp.record.id)).verification, 'invalid');
	const restartPreview = await reopened.previewForm(ctx, { summary: '重启召回核对', scopeType: 'workspace', pinned: false });
	assert.equal(restartPreview.budget.recall.items.some(item => item.id === exp.record.id), false);
	await assert.rejects(reopened.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: exp.record.id, version: 2 }], content: '重启后不得生成主题',
	}));
});

void test('S2-FIX6 表单3：真实表单预览后保存前屏蔽原回执保存失败；受限常驻仍可在表单合法取消', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	await store.append('conv-ui-fix6-race', [
		startEntry('conv-ui-fix6-race', 'task-ui-fix6-race', '执行验证任务', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-ui-fix6-race', verifiedMessages('call-ui-fix6-race')),
		finishEntry('task-ui-fix6-race'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: { mode: 'vault' as const, path: vault }, conversationId: 'conv-ui-fix6-race' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const receipt = await service.createSource(ctx, {
		kind: 'receipt', conversationId: 'conv-ui-fix6-race', taskId: 'task-ui-fix6-race', callId: 'call-ui-fix6-race',
	});
	const exp = await service.createRecord(ctx, {
		title: '待常驻验证经验', summary: '预览后屏蔽回执测试短文', body: '预览后屏蔽回执测试正文',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});
	const pinnedManual = await service.createRecord(ctx, {
		title: '受限后待取消常驻手工条', summary: '受限后待取消常驻手工短文', body: '受限后待取消常驻手工正文',
		scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const pinnedManualSource = pinnedManual.record.sourceIds[0]!;
	await service.blockSource(ctx, { sourceId: pinnedManualSource, reason: '屏蔽手工来源后测试取消常驻' });

	const { container, screen, unmount } = await mountCenter(t, service, ctx);
	await until(() => assert.ok(screen.getByRole('button', { name: /待常驻验证经验/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /待常驻验证经验/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Make resident')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));

	// 预览确认后、点击保存前屏蔽原回执：提交事务必须拒绝，表单清理过期预览并显示错误。
	await service.blockSource(ctx, { sourceId: receipt.id, reason: '预览后保存前撤权' });
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(() => assert.ok(container.querySelector('[role="alert"]')));
	assert.doesNotMatch(container.textContent ?? '', /Text sent to the model/u, '提交因来源失效被拒后不得保留过期预览');
	assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), true);
	const unchanged = (await service.getRecord(ctx, exp.record.id))!;
	assert.equal(unchanged.version, 1, '预览后保存前屏蔽原回执不得写入新版本');
	assert.equal(unchanged.pinned, false);
	assert.equal(unchanged.evidenceKind, 'verified');
	assert.equal(unchanged.verification, 'invalid');
	await until(() => assert.equal(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));

	// 已常驻但直接来源被屏蔽的条目，仍可在表单取消常驻，且不替换原被屏蔽来源。
	await until(() => assert.ok(screen.getByRole('button', { name: /受限后待取消常驻手工条/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /受限后待取消常驻手工条/u })));
	await until(() => assert.equal(screen.getByRole('button', { name: 'Edit' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Make resident')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => {
		const current = await service.getRecord(ctx, pinnedManual.record.id);
		assert.equal(current?.pinned, false);
		assert.equal(current?.version, 2);
		assert.equal(current?.verification, 'invalid');
		assert.deepEqual(current?.sourceIds, [pinnedManualSource]);
	});
	await until(() => assert.equal(screen.getByRole('button', { name: 'Verify sources' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Verify sources' })));
	await until(async () => assert.equal((await service.getRecord(ctx, pinnedManual.record.id))?.verification, 'invalid'));
	unmount();

	await service.dispose();
	const reopened = makeService(t, vault, { conversations: conversationStore(vault) });
	assert.equal((await reopened.verifyRecordSources(ctx, pinnedManual.record.id)).verification, 'invalid');
	assert.equal((await reopened.getRecord(ctx, exp.record.id))?.version, 1);
	assert.equal((await reopened.getRecord(ctx, exp.record.id))?.pinned, false);
});
