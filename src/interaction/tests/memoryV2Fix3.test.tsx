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
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-ui-fix3', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-ui-fix3', toolName: 'Bash', content: '全部通过', shellStatus: 'success', isError: false },
		{ role: 'assistant', content: '完成' },
	];
}

void test('S2-FIX3 修复4：真实表单给已验证经验勾选常驻可保存；修改结论自动取消常驻并提示真实原因；手工认知经历可保存', async t => {
	mockModalHost(t);
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	await store.append('conv-ui-verified', [
		startEntry('conv-ui-verified', 'task-ui-verified', '执行验证任务', { workspace: { mode: 'vault' as const, path: vault } }),
		messagesEntry('task-ui-verified', verifiedMessages()),
		finishEntry('task-ui-verified'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const ctx = ownerContext({ workspace: { mode: 'vault' as const, path: vault }, conversationId: 'conv-ui-verified' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	const receipt = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-ui-verified', taskId: 'task-ui-verified', callId: 'call-ui-fix3' });
	const verified = await service.createRecord(ctx, {
		summary: '测试通过后再发布', title: '测试通过后再发布', body: '先跑测试再发布', kind: 'experience',
		evidenceKind: 'verified', sourceIds: [receipt.id],
	});
	const { container, screen } = await mountCenter(t, service, ctx);
	await until(() => assert.ok(screen.getByRole('button', { name: /测试通过后再发布/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /测试通过后再发布/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	// 仅勾选常驻、预览、确认、保存：不得因此丢失验证资格。
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), true));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => assert.equal((await service.getRecord(ctx, verified.record.id))?.pinned, true));
	const pinned = (await service.getRecord(ctx, verified.record.id))!;
	assert.equal(pinned.evidenceKind, 'verified', '真实表单只改常驻不得把验证经验变成手工版本');
	assert.equal(pinned.verification, 'ok');
	assert.ok(pinned.sourceIds.includes(receipt.id), '只改常驻不得丢失原成功回执');
	assert.doesNotMatch(container.textContent ?? '', /integer within the allowed range/u);
	await until(() => assert.match(container.textContent ?? '', /version 2/u));

	// 已常驻的验证经验修改结论：保存为手工版本并自动取消常驻，不再出现在常驻预览。
	await until(() => assert.ok(screen.getByRole('button', { name: /测试通过后再发布/u })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /测试通过后再发布/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '修改后的手工结论' } }));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await until(async () => assert.equal((await service.getRecord(ctx, verified.record.id))?.version, 3));
	const changed = (await service.getRecord(ctx, verified.record.id))!;
	assert.equal(changed.evidenceKind, 'manual', '修改结论后不得沿用验证资格');
	assert.equal(changed.pinned, false, '修改结论后不得继续以未验证经验常驻');
	const preview = await service.previewForm(ctx, { summary: '新草稿', scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.items.some(item => item.id === changed.id), false, '未验证经验不得出现在常驻预览');
	await until(() => assert.match(container.textContent ?? '', /version 3/u));
	await until(() => assert.ok(screen.getByRole('button', { name: /测试通过后再发布/u })));

	// 再次尝试把未验证经验设为常驻：界面必须提示真实原因，而不是无关的整数范围错误。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: /测试通过后再发布/u })));
	await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Edit' })));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Edit' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('Make resident')));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByLabelText('I confirm making this memory resident')));
	await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled'), false));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save changes' })));
	await waitFor(() => assert.match(container.textContent ?? '', /verified experience/u));
	assert.doesNotMatch(container.textContent ?? '', /integer within the allowed range/u, '不得显示无关的整数范围错误');
	assert.equal((await service.getRecord(ctx, verified.record.id))?.pinned, false);
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));

	// 手工新增表单不提供无法手工新建的经验类别，但可正常保存认知或经历。
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'New memory' })));
	await waitFor(() => assert.ok(screen.getByLabelText('Short text')));
	const kindTrigger = within(document.body).getByRole<HTMLButtonElement>('combobox', { name: 'Category' });
	kindTrigger.focus();
	dispatchInDom(() => { fireEvent.mouseDown(kindTrigger, { button: 0 }); fireEvent.click(kindTrigger); });
	await until(() => assert.equal(Boolean(document.querySelector('[role="option"]')), true));
	const optionElements = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
	const optionTexts = optionElements.map(item => item.textContent?.trim() ?? '');
	assert.equal(optionTexts.some(text => /Experience/u.test(text)), false, '手工新增不应提供无法手工新建的经验类别');
	assert.ok(optionTexts.some(text => /Cognition/u.test(text)));
	const episodeOption = optionElements.find(item => /Episode/u.test(item.textContent ?? ''));
	assert.ok(episodeOption, '手工经历应可选择');
	dispatchInDom(() => { fireEvent.pointerDown(episodeOption, { pointerType: 'mouse' }); fireEvent.click(episodeOption); });
	dispatchInDom(() => fireEvent.change(screen.getByLabelText('Short text'), { target: { value: '手工记录的一次经历' } }));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Preview' })));
	await until(() => assert.match(container.textContent ?? '', /Text sent to the model/u));
	dispatchInDom(() => fireEvent.click(screen.getByRole('button', { name: 'Save memory' })));
	await until(async () => {
		const records = await service.listRecords(ctx);
		const manual = records.find(item => item.summary === '手工记录的一次经历');
		assert.ok(manual);
		assert.equal(manual.kind, 'episode');
		assert.equal(manual.evidenceKind, 'manual');
	});
});
