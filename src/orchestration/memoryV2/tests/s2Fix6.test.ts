import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { MemoryV2Error } from '../types';
import type { Message } from '../../../types';
import type { Workspace } from '../../workspace';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ordinaryMessages, ownerContext, startEntry, tempVault,
} from './fixtures';

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

async function enabled(t: TestContext, vault: string, overrides: Parameters<typeof makeService>[2] = {}) {
	const service = makeService(t, vault, overrides);
	const ctx = ownerContext({ workspace: vaultWorkspace(vault) });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	return { service, ctx };
}

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}: ${caught.message}`);
	return caught;
}

async function rejectsAny(promise: Promise<unknown>): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	return caught;
}

function verifiedMessages(callId = 'call-fix6-ok'): Message[] {
	return [
		{ role: 'user', content: '执行验证任务' },
		{ role: 'assistant', content: '', toolCalls: [{ id: callId, name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: callId, toolName: 'Bash', content: '全部通过', shellStatus: 'success', isError: false },
		{ role: 'assistant', content: '完成' },
	];
}

void test('S2-FIX6 1a：手工条目直接来源被屏蔽后禁止新设常驻，非结论编辑不得替换来源或解除屏蔽，可独立录入新结论', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	const created = await service.createRecord(ctx, {
		title: '手工条目原标题', summary: '手工条目原短文', body: '手工条目原正文', scopeType: 'workspace',
	});
	const originalSourceId = created.record.sourceIds[0]!;
	assert.ok(originalSourceId);

	await service.blockSource(ctx, { sourceId: originalSourceId, reason: '虚构屏蔽手工来源' });
	const blocked = (await service.getRecord(ctx, created.record.id))!;
	assert.equal(blocked.verification, 'invalid');
	assert.equal((await service.getSource(ctx, originalSourceId))?.status, 'blocked');

	// 常驻预览、直接设置常驻与编辑新增常驻都必须拒绝，且不能归因为上游依赖失效。
	const previewErr = await rejectsCode(service.previewForm(ctx, {
		recordId: blocked.id, title: blocked.title, summary: blocked.summary, body: blocked.body,
		conditions: blocked.conditions, scopeType: 'workspace', pinned: true,
	}), 'invalid');
	assert.notEqual(previewErr.details?.reason, 'dependency-invalidated', '直接来源屏蔽不应误报为上游依赖失效');

	const setPinErr = await rejectsCode(service.setPin(ctx, {
		id: blocked.id, pinned: true, confirmations: { pin: true },
	}), 'invalid');
	assert.notEqual(setPinErr.details?.reason, 'dependency-invalidated');

	const editPinErr = await rejectsCode(service.correctRecord(ctx, {
		id: blocked.id, expectedVersion: blocked.version, title: blocked.title, summary: blocked.summary,
		body: blocked.body, conditions: blocked.conditions, scopeType: 'workspace',
		pinned: true, confirmations: { pin: true },
	}), 'invalid');
	assert.notEqual(editPinErr.details?.reason, 'dependency-invalidated');
	assert.equal((await service.getRecord(ctx, blocked.id))?.version, 1, '拒绝新增常驻时不得写入新版本');
	assert.equal((await service.getRecord(ctx, blocked.id))?.pinned, false);

	// 仅改标题或未改变结论的保存（非设常驻）不得替换原被屏蔽来源，复核后不得恢复正常。
	const titleOnly = await service.correctRecord(ctx, {
		id: blocked.id, expectedVersion: 1, title: '手工条目修改后的标题', summary: blocked.summary,
		body: blocked.body, conditions: blocked.conditions, scopeType: 'workspace', pinned: false,
	});
	assert.deepEqual(titleOnly.record.sourceIds, [originalSourceId], '仅修改标题不得替换原被屏蔽的手工来源');
	assert.equal(titleOnly.record.verification, 'invalid');

	const rechecked = await service.verifyRecordSources(ctx, blocked.id);
	assert.equal(rechecked.verification, 'invalid', '复核后被屏蔽来源的手工条目不得恢复正常');
	assert.deepEqual(rechecked.sourceIds, [originalSourceId]);

	// 实际加载预览（常驻与召回）均不得包含该受限条目，也不能生成主题。
	const loadPreview = await service.previewForm(ctx, { summary: '独立观察草稿', scopeType: 'workspace', pinned: false });
	assert.equal(loadPreview.budget.resident.items.some(item => item.id === blocked.id), false);
	assert.equal(loadPreview.budget.recall.items.some(item => item.id === blocked.id), false);
	const editRecallPreview = await service.previewForm(ctx, {
		recordId: blocked.id, title: titleOnly.record.title, summary: titleOnly.record.summary,
		body: titleOnly.record.body, conditions: titleOnly.record.conditions, scopeType: 'workspace', pinned: false,
	});
	assert.equal(editRecallPreview.budget.recall.items.some(item => item.id === blocked.id), false, '失效条目编辑预览不得计入召回');
	await rejectsAny(service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: blocked.id, version: titleOnly.record.version }], content: '不得生成主题',
	}));

	// 重启后原来源仍被屏蔽，复核与预览保持受限。
	await service.dispose();
	const reopened = makeService(t, vault);
	assert.equal((await reopened.getSource(ctx, originalSourceId))?.status, 'blocked');
	const afterRestart = await reopened.verifyRecordSources(ctx, blocked.id);
	assert.equal(afterRestart.verification, 'invalid');
	assert.equal(afterRestart.pinned, false);
	assert.deepEqual(afterRestart.sourceIds, [originalSourceId]);
	const restartPreview = await reopened.previewForm(ctx, { summary: '重启观察草稿', scopeType: 'workspace', pinned: true });
	assert.equal(restartPreview.budget.resident.items.some(item => item.id === blocked.id), false);
	assert.equal(restartPreview.budget.recall.items.some(item => item.id === blocked.id), false);

	// 明确录入独立新结论仍可正常创建并设为常驻。
	const independent = await reopened.createRecord(ctx, {
		title: '独立新结论', summary: '用户重新录入的独立结论', body: '独立结论正文',
		scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	assert.equal(independent.record.verification, 'ok');
	assert.equal(independent.record.pinned, true);
	const withIndependent = await reopened.previewForm(ctx, { summary: '独立结论可见性检查', scopeType: 'workspace', pinned: false });
	assert.equal(withIndependent.budget.resident.items.some(item => item.id === independent.record.id), true);
});

void test('S2-FIX6 1b：已验证经验屏蔽唯一成功回执后仅改标题不得替换手工来源或复核复活，正常路径保留', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	await store.append('conv-fix6-exp', [
		startEntry('conv-fix6-exp', 'task-fix6-exp', '执行验证任务', { workspace: vaultWorkspace(vault) }),
		messagesEntry('task-fix6-exp', verifiedMessages('call-fix6-exp')),
		finishEntry('task-fix6-exp'),
	]);
	const { service, ctx } = await enabled(t, vault, { conversations: store });
	const receipt = await service.createSource(ctx, {
		kind: 'receipt', conversationId: 'conv-fix6-exp', taskId: 'task-fix6-exp', callId: 'call-fix6-exp',
	});
	assert.equal(receipt.verification, 'verified');

	const verified = await service.createRecord(ctx, {
		title: '已验证经验原标题', summary: '测试通过后再发布', body: '完整步骤：先运行测试再发布',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id], scopeType: 'workspace',
	});
	await service.blockSource(ctx, { sourceId: receipt.id, reason: '屏蔽唯一成功回执' });
	assert.equal((await service.getRecord(ctx, verified.record.id))?.verification, 'invalid');

	// 仅修改标题，短文和正文均不变：不得降级生成新的手工来源，必须保留原验证性质与被屏蔽回执。
	const renamed = await service.correctRecord(ctx, {
		id: verified.record.id, expectedVersion: 1, title: '已验证经验仅改标题',
		summary: verified.record.summary, body: verified.record.body, conditions: verified.record.conditions,
		kind: 'experience', scopeType: 'workspace', pinned: false,
	});
	assert.equal(renamed.record.version, 2);
	assert.equal(renamed.record.evidenceKind, 'verified', '仅改标题不得把已验证经验降级为手工版本');
	assert.deepEqual(renamed.record.sourceIds, [receipt.id], '仅改标题不得生成新的手工来源替换原回执');
	assert.equal(renamed.record.verification, 'invalid');
	const allSources = await service.listSources(ctx, verified.record.id);
	assert.equal(allSources.some(item => item.kind === 'manual'), false, '不得生成新的手工来源');

	// 复核后仍为失效，不得进入召回/常驻预算预览，也不得生成主题。
	const rechecked = await service.verifyRecordSources(ctx, verified.record.id);
	assert.equal(rechecked.verification, 'invalid', '唯一成功回执被屏蔽后复核不得恢复正常');
	const preview = await service.previewForm(ctx, { summary: '召回预览观察', scopeType: 'workspace', pinned: false });
	assert.equal(preview.budget.recall.items.some(item => item.id === verified.record.id), false, '受限经验不得进入召回预算预览');
	assert.equal(preview.budget.resident.items.some(item => item.id === verified.record.id), false);
	await rejectsAny(service.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: verified.record.id, version: renamed.record.version }], content: '不得生成主题',
	}));

	// 重启后保持一致。
	await service.dispose();
	const reopened = makeService(t, vault, { conversations: conversationStore(vault) });
	assert.equal((await reopened.getSource(ctx, receipt.id))?.status, 'blocked');
	const restartedCheck = await reopened.verifyRecordSources(ctx, verified.record.id);
	assert.equal(restartedCheck.verification, 'invalid');
	assert.deepEqual(restartedCheck.sourceIds, [receipt.id]);
	const restartPreview = await reopened.previewForm(ctx, { summary: '重启召回观察', scopeType: 'workspace', pinned: false });
	assert.equal(restartPreview.budget.recall.items.some(item => item.id === verified.record.id), false);
	await rejectsAny(reopened.createDerivedItem(ctx, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: verified.record.id, version: renamed.record.version }], content: '重启后仍不得生成主题',
	}));

	// 正向基线：未屏蔽的有效已验证经验仅改标题仍保留验证资格与回执，可正常常驻。
	await store.append('conv-fix6-exp-ok', [
		startEntry('conv-fix6-exp-ok', 'task-fix6-exp-ok', '执行验证任务', { workspace: vaultWorkspace(vault) }),
		messagesEntry('task-fix6-exp-ok', verifiedMessages('call-fix6-exp-ok')),
		finishEntry('task-fix6-exp-ok'),
	]);
	const okReceipt = await reopened.createSource(ctx, {
		kind: 'receipt', conversationId: 'conv-fix6-exp-ok', taskId: 'task-fix6-exp-ok', callId: 'call-fix6-exp-ok',
	});
	const okExp = await reopened.createRecord(ctx, {
		title: '正常经验原标题', summary: '先验证再合入', body: '先跑测试再合入主干',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [okReceipt.id], scopeType: 'workspace',
	});
	const okRenamed = await reopened.correctRecord(ctx, {
		id: okExp.record.id, expectedVersion: 1, title: '正常经验新标题',
		summary: okExp.record.summary, body: okExp.record.body, kind: 'experience',
		scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	assert.equal(okRenamed.record.evidenceKind, 'verified');
	assert.equal(okRenamed.record.pinned, true);
	assert.deepEqual(okRenamed.record.sourceIds, [okReceipt.id]);
});

void test('S2-FIX6 2a：来源排除、屏蔽、事件原话变化与上游依赖失效分别拦截常驻，预览/直接设置/编辑提交口径一致', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const workspace = vaultWorkspace(vault);
	await store.append('conv-fix6-excl', [
		startEntry('conv-fix6-excl', 'task-excl', '记住：来源将被排除的原话', { workspace }),
		messagesEntry('task-excl', ordinaryMessages('记住：来源将被排除的原话', { withReceipt: false })),
		finishEntry('task-excl'),
	]);
	await store.append('conv-fix6-blk', [
		startEntry('conv-fix6-blk', 'task-blk', '记住：来源将被屏蔽的原话', { workspace }),
		messagesEntry('task-blk', ordinaryMessages('记住：来源将被屏蔽的原话', { withReceipt: false })),
		finishEntry('task-blk'),
	]);
	await store.append('conv-fix6-chg', [
		startEntry('conv-fix6-chg', 'task-chg', '记住：事件原话将被改写', { workspace }),
		messagesEntry('task-chg', ordinaryMessages('记住：事件原话将被改写', { withReceipt: false })),
		finishEntry('task-chg'),
	]);
	let excludeConv = false;
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: async ref => excludeConv && ref.conversationId === 'conv-fix6-excl'
			? { allowed: false, permanent: false, reason: 'message-excluded' }
			: { allowed: true },
	});
	const ctx = ownerContext({ workspace });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });

	const srcExcl = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-fix6-excl', taskId: 'task-excl' });
	const srcBlk = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-fix6-blk', taskId: 'task-blk' });
	const srcChg = await service.createSource(ctx, { kind: 'message', conversationId: 'conv-fix6-chg', taskId: 'task-chg' });

	const recExcl = await service.createRecord(ctx, { summary: '依赖排除来源的条目', sourceIds: [srcExcl.id], evidenceKind: 'unverified', scopeType: 'workspace' });
	const recBlk = await service.createRecord(ctx, { summary: '依赖屏蔽来源的条目', sourceIds: [srcBlk.id], evidenceKind: 'unverified', scopeType: 'workspace' });
	const recChg = await service.createRecord(ctx, { summary: '依赖变化原话的条目', sourceIds: [srcChg.id], evidenceKind: 'unverified', scopeType: 'workspace' });

	// 1) 来源排除 -> verification = 'invalid'
	excludeConv = true;
	await service.verifySource(ctx, srcExcl.id);
	assert.equal((await service.getRecord(ctx, recExcl.record.id))?.verification, 'invalid');

	// 2) 来源屏蔽 -> verification = 'invalid'
	await service.blockSource(ctx, { sourceId: srcBlk.id, reason: '虚构屏蔽来源' });
	assert.equal((await service.getRecord(ctx, recBlk.record.id))?.verification, 'invalid');

	// 3) 事件原话变化 -> verification = 'pending'
	const chgFile = join(vault, '.scribe-ai', 'conversations', 'conv-fix6-chg', 'conv-fix6-chg.jsonl');
	const raw = await readFile(chgFile, 'utf8');
	await writeFile(chgFile, raw.replace('事件原话将被改写', '事件原话已被修改为别的内容'));
	await service.handleConversationChanged('conv-fix6-chg');
	assert.equal((await service.getRecord(ctx, recChg.record.id))?.verification, 'pending');

	for (const { label, record } of [
		{ label: '来源排除', record: (await service.getRecord(ctx, recExcl.record.id))! },
		{ label: '来源屏蔽', record: (await service.getRecord(ctx, recBlk.record.id))! },
		{ label: '事件原话变化', record: (await service.getRecord(ctx, recChg.record.id))! },
	]) {
		const pErr = await rejectsCode(service.previewForm(ctx, {
			recordId: record.id, title: record.title, summary: record.summary, body: record.body,
			conditions: record.conditions, scopeType: 'workspace', pinned: true,
		}), 'invalid');
		assert.notEqual(pErr.details?.reason, 'dependency-invalidated', `${label}不应误报为上游依赖失效`);

		const dErr = await rejectsCode(service.setPin(ctx, { id: record.id, pinned: true, confirmations: { pin: true } }), 'invalid');
		assert.notEqual(dErr.details?.reason, 'dependency-invalidated', `${label}直接设置常驻不应误报为上游依赖失效`);

		const eErr = await rejectsCode(service.correctRecord(ctx, {
			id: record.id, expectedVersion: record.version, title: record.title, summary: record.summary,
			body: record.body, conditions: record.conditions, scopeType: 'workspace',
			pinned: true, confirmations: { pin: true },
		}), 'invalid');
		assert.notEqual(eErr.details?.reason, 'dependency-invalidated', `${label}编辑新增常驻不应误报为上游依赖失效`);

		const after = (await service.getRecord(ctx, record.id))!;
		assert.equal(after.version, 1, `${label}拒绝后不得生成新版本`);
		assert.equal(after.pinned, false, `${label}拒绝后不得设为常驻`);

		// 不得借跨范围扩大共享绕过直接来源限制。
		await rejectsCode(service.previewForm(ctx, {
			recordId: record.id, summary: record.summary, scopeType: 'personal', pinned: false,
		}), 'invalid');
		await rejectsCode(service.correctRecord(ctx, {
			id: record.id, expectedVersion: 1, summary: record.summary, scopeType: 'personal',
			confirmations: { scopeExpansion: true },
		}), 'invalid');
	}

	// 实际加载预览（常驻与召回）中上述三条全部为零。
	const loadedPreview = await service.previewForm(ctx, { summary: '加载预览核对', scopeType: 'workspace', pinned: false });
	for (const id of [recExcl.record.id, recBlk.record.id, recChg.record.id]) {
		assert.equal(loadedPreview.budget.resident.items.some(item => item.id === id), false);
		assert.equal(loadedPreview.budget.recall.items.some(item => item.id === id), false);
	}

	// 对比上游依赖失效：原因码明确为 dependency-invalidated，与直接来源失效区分。
	const upstream = await service.createRecord(ctx, { summary: '上游前提', scopeType: 'workspace' });
	const downstream = await service.createRecord(ctx, { summary: '依赖上游的下游条目', scopeType: 'workspace' });
	await service.addRelation(ctx, { fromId: downstream.record.id, toId: upstream.record.id, kind: 'depends' });
	await service.disableRecord(ctx, { id: upstream.record.id, expectedVersion: 1 });
	const depErr = await rejectsCode(service.setPin(ctx, { id: downstream.record.id, pinned: true, confirmations: { pin: true } }), 'invalid');
	assert.equal(depErr.details?.reason, 'dependency-invalidated', '上游依赖失效仍应明确标识为 dependency-invalidated');
});

void test('S2-FIX6 2b：预览到提交之间撤权被事务及实时核验拒绝，合法取消常驻与正常编辑保留', async t => {
	const vault = await tempVault(t);
	const store = conversationStore(vault);
	const workspace = vaultWorkspace(vault);
	await store.append('conv-fix6-toctou', [
		startEntry('conv-fix6-toctou', 'task-t1', '执行验证任务一', { workspace }),
		messagesEntry('task-t1', verifiedMessages('call-t1')),
		finishEntry('task-t1'),
		startEntry('conv-fix6-toctou', 'task-t2', '执行验证任务二', { workspace }),
		messagesEntry('task-t2', verifiedMessages('call-t2')),
		finishEntry('task-t2'),
	]);
	let excludeT2 = false;
	const service = makeService(t, vault, {
		conversations: store,
		authorizeSource: async ref => excludeT2 && ref.taskId === 'task-t2'
			? { allowed: false, permanent: false, reason: 'revoked-before-commit' }
			: { allowed: true },
	});
	const ctx = ownerContext({ workspace, conversationId: 'conv-fix6-toctou' });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });

	const r1 = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-fix6-toctou', taskId: 'task-t1', callId: 'call-t1' });
	const e1 = await service.createRecord(ctx, {
		title: '经验一', summary: '经验一短文', body: '经验一正文',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [r1.id], scopeType: 'workspace',
	});
	// 预览通过后再屏蔽回执 -> 提交必须失败，保持版本 1 且未常驻。
	const preview1 = await service.previewForm(ctx, {
		recordId: e1.record.id, title: e1.record.title, summary: e1.record.summary, body: e1.record.body,
		kind: 'experience', scopeType: 'workspace', pinned: true,
	});
	assert.equal(preview1.budget.resident.items.some(item => item.id === e1.record.id), true);
	await service.blockSource(ctx, { sourceId: r1.id, reason: '预览后保存前屏蔽原回执' });
	await rejectsCode(service.correctRecord(ctx, {
		id: e1.record.id, expectedVersion: 1, title: e1.record.title, summary: e1.record.summary, body: e1.record.body,
		kind: 'experience', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	}), 'invalid');
	assert.equal((await service.getRecord(ctx, e1.record.id))?.version, 1);
	assert.equal((await service.getRecord(ctx, e1.record.id))?.pinned, false);

	// 预览通过后未调用 verifySource，仅来源授权被排除 -> 提交前实时复核与事务检查也必须拒绝。
	const r2 = await service.createSource(ctx, { kind: 'receipt', conversationId: 'conv-fix6-toctou', taskId: 'task-t2', callId: 'call-t2' });
	const e2 = await service.createRecord(ctx, {
		title: '经验二', summary: '经验二短文', body: '经验二正文',
		kind: 'experience', evidenceKind: 'verified', sourceIds: [r2.id], scopeType: 'workspace',
	});
	const preview2 = await service.previewForm(ctx, {
		recordId: e2.record.id, title: e2.record.title, summary: e2.record.summary, body: e2.record.body,
		kind: 'experience', scopeType: 'workspace', pinned: true,
	});
	assert.equal(preview2.budget.resident.items.some(item => item.id === e2.record.id), true);
	excludeT2 = true;
	await rejectsAny(service.correctRecord(ctx, {
		id: e2.record.id, expectedVersion: 1, title: e2.record.title, summary: e2.record.summary, body: e2.record.body,
		kind: 'experience', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	}));
	await rejectsAny(service.setPin(ctx, { id: e2.record.id, pinned: true, confirmations: { pin: true } }));
	assert.equal((await service.getRecord(ctx, e2.record.id))?.version, 1);
	assert.equal((await service.getRecord(ctx, e2.record.id))?.pinned, false);

	// 已常驻手工条目直接来源被屏蔽后，合法取消常驻（直接取消与编辑取消）保留，且不替换原证据或解除屏蔽。
	const pinnedA = await service.createRecord(ctx, {
		summary: '已常驻待直接取消 A', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const pinnedB = await service.createRecord(ctx, {
		summary: '已常驻待编辑取消 B', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	const srcA = pinnedA.record.sourceIds[0]!;
	const srcB = pinnedB.record.sourceIds[0]!;
	await service.blockSource(ctx, { sourceIds: [srcA, srcB], reason: '屏蔽已常驻手工来源' });
	const unpinnedA = await service.setPin(ctx, { id: pinnedA.record.id, pinned: false });
	assert.equal(unpinnedA.record.pinned, false);
	assert.equal(unpinnedA.record.verification, 'invalid');
	assert.deepEqual(unpinnedA.record.sourceIds, [srcA]);
	const unpinnedB = await service.correctRecord(ctx, {
		id: pinnedB.record.id, expectedVersion: 1, title: pinnedB.record.title, summary: pinnedB.record.summary,
		body: pinnedB.record.body, scopeType: 'workspace', pinned: false,
	});
	assert.equal(unpinnedB.record.pinned, false);
	assert.equal(unpinnedB.record.verification, 'invalid');
	assert.deepEqual(unpinnedB.record.sourceIds, [srcB], '取消常驻不得替换被屏蔽的原来源');
	assert.equal((await service.verifyRecordSources(ctx, pinnedB.record.id)).verification, 'invalid', '取消常驻后复核仍应保持失效');

	// 正常编辑路径保留。
	const normal = await service.createRecord(ctx, { summary: '正常手工条目原短文', scopeType: 'workspace' });
	const edited = await service.correctRecord(ctx, {
		id: normal.record.id, expectedVersion: 1, summary: '正常手工条目更新短文', scopeType: 'workspace',
	});
	assert.equal(edited.record.version, 2);
	assert.equal(edited.record.verification, 'ok');
	assert.equal(edited.record.summary, '正常手工条目更新短文');
});
