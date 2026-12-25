import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { MemoryV2Error } from '../types';
import { estimateTokens, residentPayload } from '../budget';
import { workspaceVersion } from '../../workspace';
import {
	conversationStore, finishEntry, makeService, messagesEntry, ownerContext, startEntry, tempDirectory, tempVault,
	TEST_DEVICE, workspaceObject,
} from './fixtures';
import type { Workspace } from '../../workspace';
import type { Message } from '../../../types';

const nodeRequire = createRequire(join(process.cwd(), 'package.json'));
const { DatabaseSync } = nodeRequire('node:sqlite') as {
	DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
		prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
		exec(sql: string): void; close(): void;
	};
};

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, `应抛出记忆 V2 错误，实际 ${String(caught)}`);
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}: ${caught.message}`);
	return caught;
}

async function rejectsAny(promise: Promise<unknown>): Promise<unknown> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught, '应拒绝操作');
	return caught;
}

function vaultWorkspace(vault: string): Workspace {
	return { mode: 'vault', path: vault };
}

async function enabled(t: TestContext, vault: string, overrides: Parameters<typeof makeService>[2] = {}) {
	const service = makeService(t, vault, overrides);
	const ctx = ownerContext({ workspace: vaultWorkspace(vault) });
	await service.updateLibrarySettings(ctx, { masterEnabled: true });
	return { service, ctx };
}

// 一、非 WAL / WAL 迁移失败不得覆盖其他连接在恢复窗口提交的数据
void test('S2-FIX2 修复1：默认回滚日志与 WAL 模式下迁移失败恢复窗口内另一连接的提交必须保留', async t => {
	for (const journalMode of ['delete', 'wal'] as const) {
		const vault = await tempVault(t, `scribe-fix2-db-${journalMode}-`);
		const dir = join(vault, '.scribe-ai', 'memory-v2');
		await mkdir(dir, { recursive: true });
		const dbPath = join(dir, 'memory.sqlite');
		const writer = new DatabaseSync(dbPath);
		writer.exec(`PRAGMA journal_mode = ${journalMode}; PRAGMA busy_timeout = 4000;`);
		writer.exec('CREATE TABLE legacy_rows(value TEXT);');
		writer.exec("INSERT INTO legacy_rows VALUES ('第一行已提交');");
		// 写入较大的历史数据，扩大迁移失败后异步读取/回写旧字节的窗口。
		writer.exec(`CREATE TABLE legacy_padding(blob BLOB); INSERT INTO legacy_padding VALUES (zeroblob(${journalMode === 'delete' ? 16_000_000 : 1_000_000}));`);
		let scheduled = false;
		const faulty = makeService(t, vault, {
			migrationFault: stage => {
				if (stage !== 'after-schema') return;
				scheduled = true;
				// 事务回滚完成后，另一连接在旧实现异步读取并回写主文件的窗口内提交第二行。
				setImmediate(() => {
					writer.exec("INSERT INTO legacy_rows VALUES ('第二行窗口内提交');");
				});
				throw new Error('模拟迁移中断');
			},
		});
		const ctx = ownerContext({ workspace: vaultWorkspace(vault) });
		await rejectsCode(faulty.updateLibrarySettings(ctx, { masterEnabled: true }), 'migration-failed');
		assert.equal(scheduled, true);
		// 等待并确认另一连接确实提交成功。
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline) {
			const count = Number((writer.prepare('SELECT COUNT(*) AS c FROM legacy_rows').get() as { c?: number })?.c ?? 0);
			if (count === 2) break;
			await new Promise<void>(resolve => window.setTimeout(resolve, 5));
		}
		const rowsBefore = Number((writer.prepare('SELECT COUNT(*) AS c FROM legacy_rows').get() as { c?: number })?.c ?? 0);
		assert.equal(rowsBefore, 2, `${journalMode} 模式下恢复窗口应有两条已提交行`);
		writer.close();
		await new Promise<void>(resolve => window.setTimeout(resolve, 30));
		const reader = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const rows = (reader.prepare('SELECT value FROM legacy_rows ORDER BY rowid').all() as { value: string }[]).map(row => row.value);
			assert.deepEqual(rows, ['第一行已提交', '第二行窗口内提交'], `${journalMode} 模式下重启后不得丢失另一连接已提交的数据`);
		} finally { reader.close(); }
	}
});

// 二、扩大共享只生成独立确认短摘要；常驻预览与资格
void test('S2-FIX2 修复2a：编辑扩大范围不携带原标题正文条件来源历史；跨作用域取代不建立可追溯关系；手工未验证经验不可常驻', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const dirA = await tempDirectory(t, 'scribe-fix2-a-');
	const dirB = await tempDirectory(t, 'scribe-fix2-b-');
	const ctxA = ownerContext({ workspace: workspaceObject(dirA) });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB) });
	await service.updateLibrarySettings(ctxA, { masterEnabled: true });
	const privateRecord = await service.createRecord(ctxA, {
		summary: '私有短摘要原始', title: 'PRIVATE-TITLE-原私有标题', body: 'PRIVATE-BODY-原私有正文',
		conditions: 'PRIVATE-COND-原私有条件', scopeType: 'workspace',
	});
	// 模拟旧界面编辑：仍回传标题、正文、条件，只更换短摘要并扩大到个人共享。
	const promoted = await service.correctRecord(ctxA, {
		id: privateRecord.record.id, expectedVersion: 1, summary: '对外确认的新短摘要',
		title: 'PRIVATE-TITLE-原私有标题', body: 'PRIVATE-BODY-原私有正文', conditions: 'PRIVATE-COND-原私有条件',
		scopeType: 'personal', confirmations: { scopeExpansion: true },
	});
	assert.notEqual(promoted.record.id, privateRecord.record.id);
	assert.equal(promoted.record.scope.type, 'personal');
	assert.equal(promoted.record.summary, '对外确认的新短摘要');
	const sharedJson = JSON.stringify(promoted.record);
	for (const secret of ['PRIVATE-TITLE', 'PRIVATE-BODY', 'PRIVATE-COND']) {
		assert.equal(sharedJson.includes(secret), false, `扩大共享不得带出 ${secret}`);
	}
	assert.equal(promoted.record.body, '对外确认的新短摘要', '共享副本正文只能是确认过的短摘要');
	assert.equal(promoted.record.conditions, '');
	assert.equal(promoted.record.title.includes('PRIVATE'), false);
	const oldA = await service.getRecord(ctxA, privateRecord.record.id);
	assert.equal(oldA?.body, 'PRIVATE-BODY-原私有正文');
	assert.equal(oldA?.version, 1, '原记录保持独立不受编辑影响');
	const inB = await service.getRecord(ctxB, promoted.record.id);
	assert.ok(inB, '个人共享记录在 B 可见');
	assert.equal(JSON.stringify(inB).includes('PRIVATE'), false);
	assert.equal(JSON.stringify(await service.getVersions(ctxB, promoted.record.id)).includes('PRIVATE'), false);

	// 跨作用域取代不得建立指向旧私有记录的关系，原记录保持独立。
	const superseded = await service.supersedeRecord(ctxA, {
		id: privateRecord.record.id, expectedVersion: 1, summary: '取代后的独立共享摘要', title: 'PRIVATE-TITLE-原私有标题',
		body: 'PRIVATE-BODY-原私有正文', conditions: 'PRIVATE-COND-原私有条件', scopeType: 'personal',
		confirmations: { scopeExpansion: true },
	});
	assert.equal(superseded.record.scope.type, 'personal');
	assert.equal(JSON.stringify(superseded.record).includes('PRIVATE'), false);
	const db = new DatabaseSync(service.dbPath, { readOnly: true });
	try {
		const relations = db.prepare('SELECT * FROM relations WHERE from_id = ? OR to_id = ?').all(superseded.record.id, superseded.record.id);
		assert.equal(relations.length, 0, '跨作用域取代不得建立可反向追溯私有原文的关系');
	} finally { db.close(); }
	const oldAfterSupersede = await service.getRecord(ctxA, privateRecord.record.id);
	assert.equal(oldAfterSupersede?.status, 'active', '跨作用域取代不改变另一作用域原记录状态');
	assert.equal(oldAfterSupersede?.body, 'PRIVATE-BODY-原私有正文');

	// 编辑新增常驻必须显式确认；未确认拒绝。
	await rejectsCode(service.correctRecord(ctxA, {
		id: privateRecord.record.id, expectedVersion: 1, summary: '私有短摘要原始', pinned: true,
	}), 'confirmation-required');
	const pinned = await service.correctRecord(ctxA, {
		id: privateRecord.record.id, expectedVersion: 1, summary: '私有短摘要原始', pinned: true, confirmations: { pin: true },
	});
	assert.equal(pinned.record.pinned, true);
	// 已是常驻的条目普通编辑无需再次确认常驻。
	const editedPinned = await service.correctRecord(ctxA, {
		id: privateRecord.record.id, expectedVersion: pinned.record.version, summary: '私有短摘要更新', pinned: true,
	});
	assert.equal(editedPinned.record.pinned, true);

	// 手工新建未经验证的经验不能常驻，也不能伪装为经验。
	await rejectsAny(service.createRecord(ctxA, {
		summary: '未经核实的方法', kind: 'experience', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	}));
	await rejectsAny(service.createRecord(ctxA, {
		summary: '未经核实的方法二', kind: 'experience', scopeType: 'workspace',
	}));
	const manualCognition = await service.createRecord(ctxA, {
		summary: '手工约定可作为认知保存并常驻', kind: 'cognition', scopeType: 'workspace', pinned: true, confirmations: { pin: true },
	});
	assert.equal(manualCognition.record.pinned, true);
});

void test('S2-FIX2 修复2b：预算预览与实际落盘序列化一致；编辑现有记录替换对应候选不重复计入', async t => {
	const vault = await tempVault(t);
	const { service, ctx } = await enabled(t, vault);
	await service.updateLibrarySettings(ctx, { residentBudgetTokens: 200 });
	// 81 个汉字（243 字节）在 200 预算下按真实编号和手工来源编号序列化后应超额。
	const summary = '汉'.repeat(81);
	const preview = await service.previewForm(ctx, { summary, scopeType: 'workspace', pinned: true });
	assert.equal(preview.budget.resident.overflow.some(item => item.reason === '常驻超额'), true, '预览必须按实际落盘编号口径显示超额');
	const saved = await service.createRecord(ctx, { summary, scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const card = {
		id: saved.record.id, version: saved.record.version, scope: saved.record.scope.type, text: saved.record.summary,
		when: saved.record.conditions, at: null, refs: saved.record.sourceIds.slice(0, 6), title: saved.record.title,
		pinnedGroup: 'manual' as const, rank: saved.record.pinOrder ?? 1,
	};
	const actualTokens = estimateTokens(residentPayload([card]));
	assert.ok(actualTokens > 200, `实际落盘预算应超过 200，实际 ${actualTokens}`);
	// 可装入场景：预览占用与实际占用一致。
	const smallVault = await tempVault(t);
	const small = await enabled(t, smallVault);
	await small.service.updateLibrarySettings(small.ctx, { residentBudgetTokens: 600 });
	const fitPreview = await small.service.previewForm(small.ctx, { summary: '短摘要可装入', scopeType: 'workspace', pinned: true });
	assert.equal(fitPreview.overflow.length, 0);
	const fitRecord = await small.service.createRecord(small.ctx, { summary: '短摘要可装入', scopeType: 'workspace', pinned: true, confirmations: { pin: true } });
	const fitCard = {
		id: fitRecord.record.id, version: fitRecord.record.version, scope: fitRecord.record.scope.type, text: fitRecord.record.summary,
		when: fitRecord.record.conditions, at: null, refs: fitRecord.record.sourceIds.slice(0, 6), title: fitRecord.record.title,
		pinnedGroup: 'manual' as const, rank: fitRecord.record.pinOrder ?? 1,
	};
	assert.equal(fitPreview.budget.resident.usedTokens, estimateTokens(residentPayload([fitCard])), '预览占用必须等于实际保存后的序列化占用');

	// 编辑现有记录：替换对应候选，不把原记录和新草稿重复计入两处。
	const editPreview = await small.service.previewForm(small.ctx, {
		recordId: fitRecord.record.id, summary: '编辑后的短摘要', scopeType: 'workspace', pinned: false,
	} as never);
	const residentIds = editPreview.budget.resident.items.map(item => item.id);
	const recallIds = editPreview.budget.recall.items.map(item => item.id);
	assert.equal(residentIds.includes(fitRecord.record.id), false, '编辑取消常驻时原记录不应仍占常驻候选');
	assert.equal(recallIds.filter(id => id === fitRecord.record.id).length, 1, '编辑后同一记录只计入一次');
	assert.equal(editPreview.budget.resident.usedTokens, 0);
});

// 三、真实服务装配下的目录签名核验与界面上下文保留
void test('S2-FIX2 修复3a：真实服务要求目录签名；界面上下文转换不得丢弃签名字段', async t => {
	const { mockModalHost } = await import('../../../interaction/tests/modalHost');
	mockModalHost(t);
	const { createServices } = await import('../../../services');
	const { fixture } = await import('../../../runtime/tests/agentFixture');
	const { normalizeSettings } = await import('../../settings/defaults');
	const { createConversationStore } = await import('../../storage/conversationStore');
	const { memoryV2ContextForApp } = await import('../../../interaction/memoryV2/MemoryV2Center');
	const f = await fixture(t);
	const dir = await tempDirectory(t, 'scribe-fix2-signed-');
	const sign = (payload: string) => createHash('sha256').update('fixture-sign:' + payload).digest('hex');
	const localState = {
		memoryScope: TEST_DEVICE, signWorkspace: sign, workspaceReceipt: () => undefined, workspaceRecord: undefined,
		retrievalPreferences: () => undefined, signAutomation: () => '', isCommandApproved: () => false,
		directoryRulesTrusted: () => false, workspaceGroups: () => [],
	} as never;
	const settings = normalizeSettings(null);
	settings.memoryV2 = { runtime: 'v2' };
	settings.memory = { enabled: true };
	const manifest = { id: 'scribe-ai', name: 'Scribe', version: '1.2.5', minAppVersion: '1.0.0' } as never;
	const services = createServices(f.app, settings, manifest, createConversationStore(join(f.cwd, 'conversations-fix2sig')), localState,
		join(f.cwd, 'cache-fix2sig'), async () => {}, {} as never, async () => {}, async () => {});
	try {
		const memory = services.memoryV2;
		assert.ok(memory, '真实服务应已装配 V2');
		await memory.updateLibrarySettings({ actor: TEST_DEVICE }, { masterEnabled: true });
		const base: Workspace = { mode: 'directory', path: dir, device: TEST_DEVICE };
		const valid: Workspace = { ...base, version: workspaceVersion(sign, base) };
		const invalid: Workspace = { ...base, version: '00000000-0000-4000-8000-000000000000' };
		const ctxValid = { actor: TEST_DEVICE, workspace: valid, conversationId: 'conv-fix2' };
		// 直接提交伪造签名目录对象应被拒绝。
		await rejectsCode(memory.resolveWorkspace(invalid), 'workspace-unavailable');
		const created = await memory.createRecord(ctxValid, { summary: '真实签名目录记录', scopeType: 'workspace' });
		assert.equal(created.record.scope.type, 'workspace');
		// 经管理表单上下文转换后必须保留签名，伪造对象仍被拒绝。
		const convertedInvalid = memoryV2ContextForApp(f.app, dir, 'conv-fix2', TEST_DEVICE, { workspace: invalid });
		assert.equal(convertedInvalid.workspace?.version, invalid.version, '上下文转换不得丢弃签名字段');
		await rejectsCode(memory.createRecord({ ...convertedInvalid, actor: TEST_DEVICE }, { summary: '伪造签名不应写入', scopeType: 'workspace' }), 'workspace-unavailable');
		const convertedValid = memoryV2ContextForApp(f.app, dir, 'conv-fix2', TEST_DEVICE, { workspace: valid });
		assert.equal(convertedValid.workspace?.version, valid.version);
		const createdThroughUi = await memory.createRecord({ ...convertedValid, actor: TEST_DEVICE }, { summary: '转换后真实签名目录记录', scopeType: 'workspace' });
		assert.equal(createdThroughUi.record.scope.type, 'workspace');

		// 存在活动会话编号但缺少工作区对象时明确拒绝，不能补入库根；普通对话不附加目录。
		assert.throws(() => memoryV2ContextForApp(f.app, f.cwd, 'conv-missing-workspace', TEST_DEVICE), /no verified workspace/u);
		const dialog = memoryV2ContextForApp(f.app, f.cwd, 'conv-dialog-fix2', TEST_DEVICE, { conversationKind: 'dialog' });
		assert.equal(dialog.workspace, undefined);
		assert.equal(dialog.conversationKind, 'dialog');
		// 仅凭目录路径（无签名的目录对象）不得被当成已验证目录。
		assert.throws(() => memoryV2ContextForApp(f.app, dir, undefined, TEST_DEVICE), /path is unverified/u);
	} finally {
		await services.memoryV2?.dispose();
	}
});

// 四、记录、派生、来源与依赖复核的范围与资格
void test('S2-FIX2 修复4a：同工作区跨会话、任务版本变化、受限入口与管理视图隔离；派生校验范围/过期/证据', async t => {
	const vault = await tempVault(t);
	const service = makeService(t, vault);
	const dirA = await tempDirectory(t, 'scribe-fix2-4a-');
	const dirB = await tempDirectory(t, 'scribe-fix2-4b-');
	const ctxA = ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-A' });
	const ctxA2 = ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-other' });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB), conversationId: 'conv-B' });
	await service.updateLibrarySettings(ctxA, { masterEnabled: true });
	const convRecord = await service.createRecord(ctxA, { summary: 'A 对话专属记忆', scopeType: 'conversation' });
	const taskCtx1 = ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-A', taskId: 'task-A', targetVersion: 'target-v1' });
	const taskRecord = await service.createRecord(taskCtx1, { summary: 'A 任务状态', kind: 'task', scopeType: 'task' });
	const taskCtx2 = ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-A', taskId: 'task-A', targetVersion: 'target-v2' });
	const workspaceRecord = await service.createRecord(ctxA, { summary: 'A 工作区规则', scopeType: 'workspace' });

	// 同工作区其他会话不能读取仅限原对话的记录、历史或任务记录。
	assert.equal((await service.listRecords(ctxA2)).some(item => item.id === convRecord.record.id), false);
	assert.equal(await service.getRecord(ctxA2, convRecord.record.id), undefined);
	assert.deepEqual(await service.getVersions(ctxA2, convRecord.record.id), []);
	assert.equal(await service.getRecord(taskCtx2, taskRecord.record.id), undefined, '任务目标版本变化后不能读取旧任务记录');
	assert.equal((await service.listRecords(taskCtx2)).some(item => item.id === taskRecord.record.id), false);

	// 受限入口不能列出工作区或个人记录。
	for (const entry of ['review', 'subagent', 'automation', 'selection', 'side'] as const) {
		const restricted = ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-A', entry });
		const visible = await service.listRecords(restricted);
		assert.equal(visible.length, 0, `${entry} 不得直接列出工作区记录`);
		assert.equal(await service.getRecord(restricted, workspaceRecord.record.id), undefined);
	}
	// 管理视图也不能借可选参数绕过入口限制或跨会话读取。
	const restrictedMgmt = { ...ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-A', entry: 'subagent' }), managementViewWorkspaceKey: workspaceRecord.record.scope.key };
	assert.equal((await service.listRecords(restrictedMgmt)).length, 0, '受限入口不能借管理视图参数读取');
	const mgmtNoConv = { ...ownerContext({ workspace: workspaceObject(dirA) }), managementViewWorkspaceKey: workspaceRecord.record.scope.key };
	assert.equal((await service.listRecords(mgmtNoConv)).some(item => item.id === convRecord.record.id), false, '管理视图不得读取其他会话专属记录');

	// 对话范围证据不能生成更宽的工作区主题。
	await rejectsAny(service.createDerivedItem(ctxA, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: convRecord.record.id, version: 1 }], content: '越权工作区主题',
	}));
	// 有效对话派生只能在原对话上下文读取，不能无上下文、受限入口或由其他工作区管理视图读取。
	const convDerived = await service.createDerivedItem(ctxA, {
		kind: 'topic', scopeType: 'conversation', inputs: [{ recordId: convRecord.record.id, version: 1 }], content: 'A 对话派生主题',
	});
	assert.equal(convDerived.status, 'valid');
	assert.equal(await (service as unknown as { getDerivedItem(id: string): Promise<unknown> }).getDerivedItem(convDerived.id), undefined, '无上下文派生读取必须拒绝');
	assert.equal(await service.getDerivedItem(ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-other', entry: 'subagent' }), convDerived.id), undefined);
	const mgmtB = { ...ctxB, managementViewWorkspaceKey: (await service.resolveWorkspace(workspaceObject(dirB))).key };
	assert.equal(await service.getDerivedItem(mgmtB, convDerived.id), undefined, 'B 管理视图不得读取 A 对话派生内容');
	assert.equal((await service.getDerivedItem(ctxA, convDerived.id))?.content, 'A 对话派生主题');
	assert.equal(await service.getDerivedItem(ctxA2, convDerived.id), undefined, '同工作区另一会话不得读取派生主题');

	// 过期记录不能生成有效主题。
	const expired = await service.createRecord(ctxA, {
		summary: '已过期的证据记录', scopeType: 'workspace', validity: { from: 1, until: 2 },
	});
	await rejectsAny(service.createDerivedItem(ctxA, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: expired.record.id, version: 1 }], content: '过期主题',
	}));
	// 派生记录不能充当独立证据再生成派生。
	await rejectsAny(service.createDerivedItem(ctxA, {
		kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: workspaceRecord.record.id, version: 99 }], content: '版本不符',
	}));
	const topicLike = await service.createRecord(ctxA, { summary: '主题条目', kind: 'topic', scopeType: 'workspace' }).catch(() => undefined);
	if (topicLike) {
		await rejectsAny(service.createDerivedItem(ctxA, {
			kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: topicLike.record.id, version: 1 }], content: '派生不能作为证据',
		}));
	}
});

void test('S2-FIX2 修复4b：手工来源继承所属记录权限；依赖复核依据完整依赖；已验证经验缺成功回执不能恢复', async t => {
	const vault = await tempVault(t);
	const eventWorkspace = vaultWorkspace(vault);
	const store = conversationStore(vault);
	const messages: Message[] = [
		{ role: 'user', content: '执行验证任务' },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-ok', name: 'Bash', input: { command: 'npm test' } }] },
		{ role: 'tool', toolCallId: 'call-ok', toolName: 'Bash', content: '全部通过', shellStatus: 'success', isError: false },
		{ role: 'assistant', content: '完成' },
	];
	await store.append('conv-fix2-src', [
		startEntry('conv-fix2-src', 'task-src', '执行验证任务', { workspace: eventWorkspace }),
		messagesEntry('task-src', messages),
		finishEntry('task-src'),
	]);
	const service = makeService(t, vault, { conversations: store });
	const dirA = await tempDirectory(t, 'scribe-fix2-src-a-');
	const dirB = await tempDirectory(t, 'scribe-fix2-src-b-');
	const ctxA = ownerContext({ workspace: workspaceObject(dirA), conversationId: 'conv-A' });
	const ctxB = ownerContext({ workspace: workspaceObject(dirB), conversationId: 'conv-B' });
	const ctxVault = ownerContext({ workspace: eventWorkspace, conversationId: 'conv-A' });
	await service.updateLibrarySettings(ctxVault, { masterEnabled: true });

	// A 工作区手工记录及其手工来源：B 不能读取、屏蔽或借来源写入。
	const manualA = await service.createRecord(ctxA, { summary: 'A 独立手工记忆', scopeType: 'workspace' });
	const manualSourceA = manualA.record.sourceIds[0]!;
	assert.ok(manualSourceA);
	assert.equal(await service.getSource(ctxB, manualSourceA), undefined, 'B 不能直接获得 A 的手工来源');
	await rejectsAny(service.blockSource(ctxB, { sourceId: manualSourceA, reason: '跨区屏蔽' }));
	const ownSource = await service.getSource(ctxA, manualSourceA);
	assert.ok(ownSource, 'A 应能读取自己的手工来源');
	const afterBlockAttempt = await service.getRecord(ctxA, manualA.record.id);
	assert.equal(afterBlockAttempt?.verification, 'ok', '跨区屏蔽不得使 A 的独立记录失效');
	await rejectsAny(service.createRecord(ctxB, { summary: 'B 借用 A 手工来源', sourceIds: [manualSourceA], evidenceKind: 'unverified' }));

	// 依赖复核：停用上游后，下游复核自身来源不能恢复 ok。
	const upstream = await service.createRecord(ctxVault, { summary: '上游约定', scopeType: 'workspace' });
	const messageSource = await service.createSource(ctxVault, { kind: 'message', conversationId: 'conv-fix2-src', taskId: 'task-src' });
	const downstream = await service.createRecord(ctxVault, { summary: '下游结论', sourceIds: [messageSource.id], evidenceKind: 'unverified' });
	await service.addRelation(ctxVault, { fromId: downstream.record.id, toId: upstream.record.id, kind: 'depends' });
	await service.disableRecord(ctxVault, { id: upstream.record.id, expectedVersion: 1 });
	assert.notEqual((await service.getRecord(ctxVault, downstream.record.id))?.verification, 'ok');
	const rechecked = await service.verifyRecordSources(ctxVault, downstream.record.id);
	assert.notEqual(rechecked.verification, 'ok', '上游停用时复核下游自身来源不得恢复为正常');

	// 已验证经验：唯一成功回执屏蔽后，只剩用户消息也不能恢复为正常已验证。
	const receipt = await service.createSource(ctxVault, { kind: 'receipt', conversationId: 'conv-fix2-src', taskId: 'task-src', callId: 'call-ok' });
	assert.equal(receipt.verification, 'verified');
	const verified = await service.createRecord(ctxVault, {
		summary: '测试通过后发布', kind: 'experience', evidenceKind: 'verified', sourceIds: [receipt.id, messageSource.id],
	});
	assert.equal(verified.record.evidenceKind, 'verified');
	await service.blockSource(ctxVault, { sourceId: receipt.id, reason: '屏蔽唯一成功回执' });
	assert.notEqual((await service.getRecord(ctxVault, verified.record.id))?.verification, 'ok');
	const recovered = await service.verifyRecordSources(ctxVault, verified.record.id);
	assert.notEqual(recovered.verification, 'ok', '缺少有效成功回执的已验证经验不得仅凭用户消息恢复');
	assert.equal(recovered.evidenceKind, 'verified', '验证性质不得被悄悄降级成普通结论');
	void ctxB;
});
