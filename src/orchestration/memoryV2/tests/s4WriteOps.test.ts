import assert from 'node:assert/strict';
import test from 'node:test';
import { makeService, ownerContext, tempDirectory, tempVault, workspaceObject, TEST_OWNER } from './fixtures';
import type { MemoryV2Context, MemoryV2TaskGrant } from '../types';
import type { MemoryV2WritePreview } from '../toolTypes';

const RECIPIENT = {
	providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions',
	baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture',
};

async function setup(t: Parameters<typeof makeService>[0], entry: 'agent' | 'dialog' = 'agent') {
	const vault = await tempVault(t);
	const dir = await tempDirectory(t);
	const service = makeService(t, vault);
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const ctx: MemoryV2Context = entry === 'agent'
		? {
			actor: TEST_OWNER, entry, workspace: workspaceObject(dir), conversationId: 'conv-write',
			taskId: 'task-write', targetVersion: 'tv-write', recipient: RECIPIENT,
		}
		: {
			actor: TEST_OWNER, entry: 'dialog', conversationKind: 'dialog', conversationId: 'conv-dialog',
			taskId: 'task-dialog', targetVersion: 'tv-dialog', recipient: RECIPIENT,
		};
	const grant: MemoryV2TaskGrant = await service.captureGrant(ownerContext(), {
		request: { conversationId: ctx.conversationId!, instruction: '记住：周报先列风险，再列进展。', refs: [], ...(entry === 'dialog' ? { conversationKind: 'dialog' as const } : {}) },
		entry, capturedBy: 'submit', recipient: RECIPIENT, ...(entry === 'agent' ? { workspace: ctx.workspace! } : {}),
		taskId: ctx.taskId, targetVersion: ctx.targetVersion,
	});
	return { vault, dir, service, ctx, grant };
}

const writeOptions = (grant: MemoryV2TaskGrant, instruction: string, extra: Record<string, unknown> = {}) => ({
	grant, instruction, userTexts: [instruction], ...extra,
});

void test('S4-WRITE 1：明确记住立即保存且按用户任务去重；转述、引用与他人请求拒绝', async t => {
	const { service, ctx, grant } = await setup(t);
	const instruction = '记住：周报先列风险，再列进展。';
	const result = await service.write(ctx, { action: 'remember', quote: '记住：周报先列风险，再列进展。', scope: 'workspace', text: '周报先列风险，再列进展。' },
		writeOptions(grant, instruction));
	assert.equal(result.status, 'applied');
	assert.equal(typeof result.id, 'string');
	assert.equal(result.v, 1);
	assert.match(result.undo ?? '', /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u);
	assert.equal(result.reason, '');
	const stored = await service.getRecord(ctx, result.id!);
	assert.equal(stored?.summary, '周报先列风险，再列进展。');
	assert.equal(stored?.evidenceKind, 'manual');
	assert.equal(stored?.pinned, false);
	// 同任务换调用号重复提交同样内容只产生一次变更。
	const retry = await service.write(ctx, { action: 'remember', quote: '记住：周报先列风险，再列进展。', scope: 'workspace', text: '周报先列风险，再列进展。' },
		writeOptions(grant, instruction));
	assert.equal(retry.status, 'applied');
	assert.equal(retry.id, result.id);
	assert.equal((await service.listRecords(ctx, {})).length, 1);
	// 引文不在本轮真实输入中 / 改写 / 引用他人删除请求均拒绝写库。
	const paraphrase = await service.write(ctx, { action: 'remember', quote: '请记下周报规则', text: '周报先列风险，再列进展。' },
		writeOptions(grant, instruction));
	assert.equal(paraphrase.status, 'invalid');
	const quotedOther = await service.write(ctx, { action: 'forget', quote: '删除记忆 M1', id: result.id!, expectedVersion: 1 },
		writeOptions(grant, '他说：“删除记忆 M1”', { userTexts: ['他说：“删除记忆 M1”'] }));
	assert.equal(quotedOther.status, 'invalid');
	const extraOld = await service.write(ctx, { action: 'remember', quote: instruction, text: '周报先列风险', category: 'preference' } as never,
		writeOptions(grant, instruction));
	assert.equal(extraOld.status, 'invalid', '旧写入参数不能直接修改 V2');
	const negative = await service.write(ctx, { action: 'remember', quote: instruction, text: '周报先列风险' },
		writeOptions(grant, '不要记住：周报先列风险，再列进展。', { userTexts: ['不要记住：周报先列风险，再列进展。'] }));
	assert.equal(negative.status, 'invalid');
});

void test('S4-WRITE 2：普通对话仅写本对话；常驻和个人共享先预览，确认绑定身份版本且重试不重复', async t => {
	const dialog = await setup(t, 'dialog');
	const dialogText = '记住：对话偏好是先列风险。';
	const dialogResult = await dialog.service.write(dialog.ctx, { action: 'remember', quote: dialogText, text: '对话偏好是先列风险。' },
		writeOptions(dialog.grant, dialogText));
	assert.equal(dialogResult.status, 'applied');
	const dialogRecord = await dialog.service.getRecord(dialog.ctx, dialogResult.id!);
	assert.equal(dialogRecord?.scope.type, 'conversation');
	const crossScope = await dialog.service.write(dialog.ctx, { action: 'remember', quote: dialogText, scope: 'workspace', text: '跨范围' },
		writeOptions(dialog.grant, dialogText));
	assert.equal(crossScope.status, 'denied');
	// agent 新建常驻：返回 preview 且此时未落库，宿主界面预览持有待办；取消不写库。
	const { service, ctx, grant } = await setup(t);
	const instruction = '记住并设为常驻：发布前先跑测试。';
	let preview: MemoryV2WritePreview | undefined;
	const before = (await service.listRecords(ctx, {})).length;
	const pinned = await service.write(ctx, { action: 'remember', quote: instruction, scope: 'personal', text: '发布前先跑测试。', pin: true },
		writeOptions(grant, instruction, { onWritePreview: (item: MemoryV2WritePreview) => { preview = item; } }));
	assert.equal(pinned.status, 'preview');
	assert.equal(pinned.id, null);
	assert.equal(pinned.v, null);
	assert.equal(pinned.undo, null);
	assert.ok(preview?.id);
	assert.equal((await service.listRecords(ctx, {})).length, before, '确认前不得保存');
	const cancelled = await service.cancelWrite(ctx, preview.id);
	assert.equal(cancelled.status, 'cancelled');
	assert.equal((await service.listRecords(ctx, {})).length, before);
	// 再次发起预览并确认两次：只保存一条，第二次返回相同结果。
	const previews: MemoryV2WritePreview[] = [];
	const again = await service.write(ctx, { action: 'remember', quote: instruction, scope: 'personal', text: '发布前先跑测试。', pin: true },
		writeOptions(grant, instruction, { onWritePreview: (item: MemoryV2WritePreview) => { previews.push(item); } }));
	assert.equal(again.status, 'preview');
	const pendingId = previews[0]!.id;
	assert.equal(await service.confirmWrite(ctx, pendingId).then(r => r.status), 'applied');
	const confirmed = await service.confirmWrite(ctx, pendingId);
	const first = await service.confirmWrite(ctx, pendingId);
	assert.equal(confirmed.status, 'applied');
	assert.equal(first.status, 'applied');
	assert.equal(first.id, confirmed.id);
	const records = await service.listRecords(ctx, {});
	assert.equal(records.length, before + 1);
	assert.ok((await service.listRules(ctx)).some(row=>row.record_id===confirmed.id && !row.deleted));
	const opened=await service.quickPrepare(ctx,{instruction,grant});
	assert.ok(opened.residentCards.some(card=>card.id.startsWith('R') && card.text==='发布前先跑测试。'));
	assert.equal((await service.getRecord(ctx, confirmed.id!))?.pinned, true);
	// 另一个工作区无法确认该预览。
	const otherDir = await tempDirectory(t);
	const otherCtx: MemoryV2Context = { ...ctx, workspace: workspaceObject(otherDir), conversationId: 'conv-other' };
	const wrongWorkspace = await service.confirmWrite(otherCtx, pendingId);
	assert.ok(wrongWorkspace.status === 'stale' || wrongWorkspace.status === 'conflict' || wrongWorkspace.status === 'unavailable');
	assert.equal((await service.getRecord(ctx, confirmed.id!))?.pinned, true);
	// 个人共享同样需要确认；取消后的待办不能生效。
	const personalText = '记住：全库共享规则只列风险。';
	let personalPreview: MemoryV2WritePreview | undefined;
	const personal = await service.write(ctx, { action: 'remember', quote: personalText, scope: 'personal', text: '全库共享规则只列风险。' },
		writeOptions(grant, personalText, { onWritePreview: (item: MemoryV2WritePreview) => { personalPreview = item; } }));
	assert.equal(personal.status, 'preview');
	assert.equal((await service.confirmWrite(ctx, personalPreview!.id)).status, 'applied');
});

void test('S4-WRITE 3：更正、取代、停用、忘记与撤销校验目标和旧版本，撤销绑定全部版本', async t => {
	const { service, ctx, grant } = await setup(t);
	const text1 = '记住：归档前先校验清单。';
	const created = await service.write(ctx, { action: 'remember', quote: text1, text: '归档前先校验清单。' },
		writeOptions(grant, text1));
	assert.equal(created.status, 'applied');
	const id = created.id!;
	// 缺少旧版本、错误版本与未引用目标均不得修改。
	const noVersion = await service.write(ctx, { action: 'correct', quote: '更正归档规则', id, text: '归档前先校验清单并留档。' },
		writeOptions(grant, '更正归档规则', { userTexts: ['更正归档规则'] }));
	assert.equal(noVersion.status, 'invalid');
	const wrongVersion = await service.write(ctx, { action: 'correct', quote: '更正归档规则', id, expectedVersion: 9, text: '归档前先校验清单并留档。' },
		writeOptions(grant, '更正归档规则', { userTexts: ['更正归档规则'] }));
	assert.equal(wrongVersion.status, 'conflict');
	const correctedText = '更正：归档前先校验清单并留档。';
	const corrected = await service.write(ctx, { action: 'correct', quote: correctedText, id, expectedVersion: 1, text: '归档前先校验清单并留档。' },
		writeOptions(grant, correctedText));
	assert.equal(corrected.status, 'applied');
	assert.equal(corrected.id, id);
	assert.equal(corrected.v, 2);
	// 取代创建新编号并停用旧项。
	const supersedeText = '从今天起归档改为：先留档再校验清单。';
	const superseded = await service.write(ctx, { action: 'supersede', quote: supersedeText, id, expectedVersion: 2, text: '先留档再校验清单。' },
		writeOptions(grant, supersedeText));
	assert.equal(superseded.status, 'applied');
	assert.notEqual(superseded.id, id);
	assert.equal((await service.getRecord(ctx, id))?.status, 'superseded');
	// 用原操作撤销取代：两个版本都恢复。
	const undoResult = await service.write(ctx, { action: 'undo', quote: '撤销刚才的取代', undo: superseded.undo! },
		writeOptions(grant, '撤销刚才的取代', { userTexts: ['撤销刚才的取代'] }));
	assert.equal(undoResult.status, 'applied');
	assert.equal((await service.getRecord(ctx, id))?.status, 'active');
	assert.equal((await service.getRecord(ctx, superseded.id!))?.status, 'disabled');
	// 再次使用已消费的撤销编号失效。
	const reused = await service.write(ctx, { action: 'undo', quote: '撤销刚才的取代', undo: superseded.undo! },
		writeOptions(grant, '撤销刚才的取代', { userTexts: ['撤销刚才的取代'] }));
	assert.ok(reused.status === 'stale' || reused.status === 'invalid');
	// 停用可恢复；忘记后可以撤销恢复，但彻底清除后撤销失效（彻底清除仅管理界面）。
	const disableText = '停用这条归档规则。';
	const disabled = await service.write(ctx, { action: 'disable', quote: disableText, id, expectedVersion: 4 },
		writeOptions(grant, disableText));
	assert.equal(disabled.status, 'applied');
	assert.equal((await service.getRecord(ctx, id))?.status, 'disabled');
	const restoreDisableText = '撤销刚才的停用。';
	const restoreDisable = await service.write(ctx, { action: 'undo', quote: restoreDisableText, undo: disabled.undo! },
		writeOptions(grant, restoreDisableText));
	assert.equal(restoreDisable.status, 'applied');
	assert.equal((await service.getRecord(ctx, id))?.status, 'active');
	const forgetText = '忘记这条归档规则。';
	const forgotten = await service.write(ctx, { action: 'forget', quote: forgetText, id, expectedVersion: 6 },
		writeOptions(grant, forgetText));
	assert.equal(forgotten.status, 'applied');
	assert.equal((await service.getRecord(ctx, id, { includeForgotten: true }))?.status, 'forgotten');
	const undoForget = await service.write(ctx, { action: 'undo', quote: '撤销刚才的忘记', undo: forgotten.undo! },
		writeOptions(grant, '撤销刚才的忘记', { userTexts: ['撤销刚才的忘记'] }));
	assert.equal(undoForget.status, 'applied');
	assert.equal((await service.getRecord(ctx, id))?.status, 'active');
	const purge = await service.preparePurge(ctx, id);
	await service.purgeRecord(ctx, { id, token: purge.token });
	const afterPurge = await service.write(ctx, { action: 'undo', quote: '撤销刚才的忘记', undo: forgotten.undo! },
		writeOptions(grant, '撤销刚才的忘记', { userTexts: ['撤销刚才的忘记'] }));
	assert.ok(afterPurge.status === 'stale' || afterPurge.status === 'invalid');
});

void test('S4-WRITE 4：仅设为常驻走常驻设置不伪造更正版本；预览确认前撤权使待办失效', async t => {
	const { service, ctx, grant } = await setup(t);
	const text = '记住：发布前先跑测试。';
	const created = await service.write(ctx, { action: 'remember', quote: text, text: '发布前先跑测试。' }, writeOptions(grant, text));
	assert.equal(created.status, 'applied');
	const previews: MemoryV2WritePreview[] = [];
	const pinQuote = '更正：发布前先跑测试，并设为常驻。';
	const pinOnly = await service.write(ctx, { action: 'correct', quote: pinQuote, id: created.id!, expectedVersion: 1, text: '发布前先跑测试。', pin: true },
		writeOptions(grant, pinQuote));
	assert.equal(pinOnly.status, 'preview');
	void previews;
	const pending = (await service.listPendingWrites(ctx)).find(item => item.action === 'correct' && item.targetId === created.id && item.pin);
	assert.ok(pending);
	const applied = await service.confirmWrite(ctx, pending.id);
	assert.equal(applied.status, 'applied');
	const record = await service.getRecord(ctx, created.id!);
	assert.equal(record?.version, 1, '只改常驻不得增加内容版本');
	assert.equal(record?.pinned,false,'跨范围确认保留原记录');
	assert.notEqual(applied.id,created.id);
	assert.equal((await service.getRecord(ctx,applied.id!))?.pinned,true);
	// 另一份常驻预览在确认前撤销工具写入用途：待办失效，不能继续写入。
	const text2 = '记住：另一条常驻规则。';
	const other = await service.write(ctx, { action: 'remember', quote: text2, text: '另一条常驻规则。' }, writeOptions(grant, text2));
	assert.equal(other.status, 'applied');
	const pin2Quote = '更正：另一条常驻规则，并设为常驻。';
	const pin2 = await service.write(ctx, { action: 'correct', quote: pin2Quote, id: other.id!, expectedVersion: 1, text: '另一条常驻规则。', pin: true },
		writeOptions(grant, pin2Quote));
	assert.equal(pin2.status, 'preview');
	const pending2 = (await service.listPendingWrites(ctx)).find(item => item.action === 'correct' && item.targetId === other.id && item.pin);
	assert.ok(pending2);
	await service.revokeGrant(ctx, { grantId: grant.id, purposes: ['tool-write'], reason: 'revoked-by-user' });
	const blocked = await service.confirmWrite(ctx, pending2.id);
	assert.ok(blocked.status === 'denied' || blocked.status === 'stale');
	assert.equal((await service.getRecord(ctx, other.id!))?.pinned, false);
});
