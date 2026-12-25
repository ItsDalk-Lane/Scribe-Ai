// S2 虚构数据实测：使用真实产品服务、真实会话存储与真实 SQLite 主库，输出脱敏检查结果。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createConversationStore } from '../../src/orchestration/storage/conversationStore';
import { createMemoryV2Service } from '../../src/orchestration/memoryV2/service';
import { resolveMemoryRuntime, routeMemoryRuntime } from '../../src/orchestration/memoryV2/runtime';
import { isEffectiveRecord } from '../../src/orchestration/memoryV2/rules';
import type { MemoryV2Context, MemoryV2Service } from '../../src/orchestration/memoryV2/service';
import type { Workspace } from '../../src/orchestration/workspace';
import type { Message } from '../../src/types';

const REPO = process.cwd();
const workRoot = join(REPO, 'docs/agent-memory-v2/s2-impl/.work');
const output = process.argv[2] ? process.argv[2] : join(workRoot, 's2-evidence.json');
const { DatabaseSync } = createRequire(join(REPO, 'package.json'))('node:sqlite') as {
	DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
};

const results: { name: string; ok: boolean }[] = [];
async function check(name: string, run: () => Promise<void> | void) {
	try {
		await run();
		results.push({ name, ok: true });
	} catch (error) {
		results.push({ name, ok: false });
		throw error;
	}
}

const OWNER = 'fixture-owner';
const DEVICE = 'fixture-device';
function owner(extra: Partial<MemoryV2Context> = {}): MemoryV2Context {
	return { actor: OWNER, ...extra };
}
function directoryWorkspace(path: string): Workspace {
	return { mode: 'directory', path, device: DEVICE, version: '11111111-1111-4111-8111-111111111111' };
}
async function makeService(vaultRoot: string, options: Parameters<typeof createMemoryV2Service>[0] = {} as never): Promise<MemoryV2Service> {
	return createMemoryV2Service({ vaultRoot, ownerContext: OWNER, deviceBinding: DEVICE, ...options });
}
async function rejectCode(promise: Promise<unknown>, code: string) {
	await assert.rejects(promise, (error: unknown) => {
		assert.equal((error as { code?: string }).code, code);
		return true;
	});
}

function startEntry(root: string, conversationId: string, taskId: string, instruction: string) {
	return {
		type: 'start', task: { id: taskId, status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId, instruction, refs: [], workspace: { mode: 'vault', path: root } } },
		model: { providerId: 'p', model: 'm' },
	} as never;
}
function messagesEntry(taskId: string, messages: Message[]) {
	return { type: 'messages', taskId, messages } as never;
}
function finishEntry(taskId: string, status = 'done') {
	return { type: 'finish', taskId, status, turn: 1, finishedAt: 20 } as never;
}
function ordinaryMessages(instruction: string, receipt: Partial<Message> = {}, withReceipt = true): Message[] {
	const messages: Message[] = [
		{ role: 'user', content: instruction },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] },
	];
	if (withReceipt) messages.push({ role: 'tool', toolCallId: 'call-1', toolName: 'Bash', content: '9 tests passed', isError: false, shellStatus: 'success', ...receipt });
	messages.push({ role: 'assistant', content: '已完成。' });
	return messages;
}
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function main() {
	await mkdir(workRoot, { recursive: true });
	const work = await realpath(await mkdtemp(join(workRoot, 'evidence-')));
	const fixture = { vaultA: join(work, 'vault-a'), vaultB: join(work, 'vault-b'), workspace: join(work, 'workspace'), alias: join(work, 'alias') };
	await mkdir(fixture.vaultA, { recursive: true });
	await mkdir(fixture.vaultB, { recursive: true });
	await mkdir(fixture.workspace, { recursive: true });
	await mkdir(join(fixture.workspace, 'child'), { recursive: true });
	await symlink(fixture.workspace, fixture.alias);

	const service = await makeService(fixture.vaultA);
	const ctxWork = owner({ workspace: directoryWorkspace(fixture.workspace) });

	await check('runtime-default-v2-and-legacy-disabled', async () => {
		let legacy = 0, v2 = 0;
		const base = { memoryV2: { runtime: 'legacy' as const } };
		const builders = { legacy: () => { legacy += 1; }, v2: () => { v2 += 1; } };
		assert.equal(resolveMemoryRuntime(base), 'legacy');
		assert.equal(routeMemoryRuntime(base, builders).mode, 'disabled');
		assert.deepEqual([legacy, v2], [0, 0]);
		assert.equal(routeMemoryRuntime(undefined, builders).mode, 'v2');
		assert.deepEqual([legacy, v2], [0, 1]);
		assert.equal(routeMemoryRuntime({ memoryV2: { runtime: 'v2' } }, builders).mode, 'v2');
		assert.deepEqual([legacy, v2], [0, 2]);
		assert.equal((await service.status()).exists, false);
	});

	await check('workspace-identity-alias-isolation-and-no-root-fallback', async () => {
		const base = await service.resolveWorkspace(directoryWorkspace(fixture.workspace));
		const alias = await service.resolveWorkspace(directoryWorkspace(fixture.alias));
		const child = await service.resolveWorkspace(directoryWorkspace(join(fixture.workspace, 'child')));
		const root = await service.resolveWorkspace({ mode: 'vault', path: fixture.vaultA });
		assert.equal(base.key, alias.key);
		assert.notEqual(base.key, child.key);
		assert.notEqual(base.key, root.key);
		await rejectCode(service.resolveWorkspace(directoryWorkspace(join(fixture.workspace, 'missing'))), 'workspace-unavailable');
	});

	await check('manual-create-preview-confirm-persist-restart', async () => {
		await service.updateLibrarySettings(ctxWork, { masterEnabled: true });
		const draft = { kind: 'cognition' as const, summary: '发布前先运行全部测试。', body: '发布前先在完整测试集运行一遍，再打包。', conditions: '准备发布时', scopeType: 'workspace' as const, pinned: true };
		const preview = await service.previewForm(ctxWork, draft);
		assert.equal(preview.requiresConfirmation.pin, true);
		assert.equal(preview.budget.resident.blockEnabled, true);
		await rejectCode(service.createRecord(ctxWork, draft), 'confirmation-required');
		const created = await service.createRecord(ctxWork, { ...draft, confirmations: { pin: true } });
		assert.equal(created.record.version, 1);
		const duplicate = await service.createRecord(ctxWork, { ...draft, confirmations: { pin: true } });
		assert.equal(duplicate.duplicate, true);
		assert.equal(duplicate.record.id, created.record.id);
		await service.dispose();
		const reopened = await makeService(fixture.vaultA);
		const loaded = await reopened.getRecord(ctxWork, created.record.id);
		assert.equal(loaded?.summary, '发布前先运行全部测试。');
		assert.equal(loaded?.pinned, true);
		assert.equal(loaded?.evidenceKind, 'manual');
		const dbDir = await readdir(join(fixture.vaultA, '.scribe-ai', 'memory-v2'));
		assert.ok(dbDir.includes('memory.sqlite'));
		assert.equal((await readdir(fixture.workspace)).includes('memory.sqlite'), false);
		const corrected = await reopened.correctRecord(ctxWork, { id: created.record.id, expectedVersion: 1, summary: '发布前先运行全部测试（修订）' });
		assert.equal(corrected.record.version, 2);
		await rejectCode(reopened.correctRecord(ctxWork, { id: created.record.id, expectedVersion: 1, summary: '旧版本覆盖' }), 'conflict');
		await reopened.dispose();
	});

	const service2 = await makeService(fixture.vaultA);
	await service2.updateLibrarySettings(ctxWork, { masterEnabled: true });

	await check('scope-personal-widening-confirmation-and-cross-area-readonly', async () => {
		const otherDir = join(work, 'workspace-other');
		await mkdir(otherDir, { recursive: true });
		const other = await service2.resolveWorkspace(directoryWorkspace(otherDir));
		const otherCtx = owner({ workspace: directoryWorkspace(otherDir) });
		const alphaRecord = await service2.createRecord(ctxWork, { summary: 'Alpha 专属规则', scopeType: 'workspace' });
		const personal = await service2.createRecord(ctxWork, { summary: '本库个人共享规则', scopeType: 'personal', confirmations: { scopeExpansion: true } });
		const betaRecord = await service2.createRecord(otherCtx, { summary: 'Beta 专属规则', scopeType: 'workspace' });
		const cross = { ...ctxWork, managementViewWorkspaceKey: other.key };
		const management = await service2.management(cross);
		assert.equal(management.readOnly, true);
		const visible = await service2.listRecords(cross);
		assert.deepEqual(visible.map(item => item.id).sort(), [personal.record.id, betaRecord.record.id].sort());
		assert.equal(await service2.getRecord(cross, alphaRecord.record.id), undefined);
		await rejectCode(service2.createRecord(cross, { summary: '不应写入', scopeType: 'workspace' }), 'denied');
	});

	await check('pins-order-unpin-disable-validity-and-budget-preview', async () => {
		const firstDir = join(work, 'pins-a');
		await mkdir(firstDir, { recursive: true });
		const pinsCtx = owner({ workspace: directoryWorkspace(firstDir) });
		await service2.updateLibrarySettings(pinsCtx, { residentBudgetTokens: 1_200 });
		const a = await service2.createRecord(pinsCtx, { summary: '第一条常驻短文', scopeType: 'personal', pinned: true, confirmations: { scopeExpansion: true, pin: true } });
		const b = await service2.createRecord(pinsCtx, { summary: '第二条常驻短文', scopeType: 'personal', pinned: true, confirmations: { scopeExpansion: true, pin: true } });
		const reordered = await service2.reorderPins(pinsCtx, { orderedIds: [b.record.id, a.record.id] });
		assert.equal(reordered.order[0], b.record.id);
		assert.equal((await service2.getRecord(pinsCtx, a.record.id))?.version, 1);
		const listPinned = await service2.listRecords(pinsCtx, { pinned: true });
		assert.equal(listPinned[0]!.id, b.record.id);
		const unpinned = await service2.setPin(pinsCtx, { id: b.record.id, pinned: false });
		assert.equal(unpinned.record.version, 1);
		assert.equal(unpinned.record.pinned, false);
		const timed = await service2.createRecord(pinsCtx, { summary: '限时规则', scopeType: 'personal', validity: { from: 100, until: 200 }, confirmations: { scopeExpansion: true } });
		assert.equal(isEffectiveRecord(timed.record, 100), true);
		assert.equal(isEffectiveRecord(timed.record, 200), false);
		await service2.updateLibrarySettings(pinsCtx, { residentBudgetTokens: 200 });
		const longText = '这是一条包含否定词“不要外发原文”的长规则，'.repeat(8);
		const overflow = await service2.previewForm(pinsCtx, { summary: longText, conditions: '仅当用户要求外发时', scopeType: 'personal', pinned: true });
		assert.ok(overflow.budget.resident.overflow.some(item => item.reason === '常驻超额'));
		const shortPreview = await service2.previewForm(pinsCtx, { summary: '短规则', scopeType: 'personal', pinned: true });
		assert.equal(shortPreview.budget.resident.overflow.length, 0);
		await service2.updateLibrarySettings(pinsCtx, { residentBudgetTokens: 1_200 });
	});

	await check('supersede-undo-forget-purge-source-blocks', async () => {
		const seedVault = join(work, 'vault-purge');
		await mkdir(seedVault, { recursive: true });
		const store = createConversationStore(join(seedVault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
		await store.append('conv-purge', [
			startEntry(seedVault, 'conv-purge', 'task-purge', '记住：虚构待清除约定'),
			messagesEntry('task-purge', ordinaryMessages('记住：虚构待清除约定', {}, false)),
			finishEntry('task-purge'),
			startEntry(seedVault, 'conv-purge', 'task-keep', '同一会话的另一条独立事实'),
			messagesEntry('task-keep', ordinaryMessages('同一会话的另一条独立事实', {}, false)),
			finishEntry('task-keep'),
		]);
		const purgeService = await makeService(seedVault, { conversations: store });
		const purgeCtx = owner({ workspace: { mode: 'vault', path: seedVault } });
		await purgeService.updateLibrarySettings(purgeCtx, { masterEnabled: true });
		const source = await purgeService.createSource(purgeCtx, { kind: 'message', conversationId: 'conv-purge', taskId: 'task-purge' });
		const created = await purgeService.createRecord(purgeCtx, { summary: '虚构待清除约定', sourceIds: [source.id], evidenceKind: 'unverified' });
		const corrected = await purgeService.correctRecord(purgeCtx, { id: created.record.id, expectedVersion: 1, summary: '虚构待清除约定（修订）' });
		const forgotten = await purgeService.forgetRecord(purgeCtx, { id: created.record.id, expectedVersion: corrected.record.version });
		const forgottenPreview = await purgeService.previewUndo(purgeCtx, forgotten.operationId);
		await purgeService.undo(purgeCtx, { operationId: forgotten.operationId, versions: forgottenPreview.versions });
		const restoredForDerived = (await purgeService.getRecord(purgeCtx, created.record.id))!;
		const derived = await purgeService.createDerivedItem(purgeCtx, { kind: 'topic', scopeType: 'workspace', inputs: [{ recordId: created.record.id, version: restoredForDerived.version }], content: '主题正文' });
		const prepare = await purgeService.preparePurge(purgeCtx, created.record.id);
		await rejectCode(purgeService.purgeRecord(purgeCtx, { id: created.record.id, token: 'wrong' }), 'denied');
		const purged = await purgeService.purgeRecord(purgeCtx, { id: created.record.id, token: prepare.token });
		assert.equal(purged.purged, true);
		assert.equal((await purgeService.getVersions(purgeCtx, created.record.id)).length, 0);
		assert.equal((await purgeService.getDerivedItem(purgeCtx, derived.id))?.status, 'invalid');
		await rejectCode(purgeService.createRecord(purgeCtx, { summary: '虚构待清除约定（修订）', sourceIds: [source.id], evidenceKind: 'unverified' }), 'blocked');
		const otherSource = await purgeService.createSource(purgeCtx, { kind: 'message', conversationId: 'conv-purge', taskId: 'task-keep' });
		const otherFact = await purgeService.createRecord(purgeCtx, { summary: '同一会话的另一条独立事实', sourceIds: [otherSource.id], evidenceKind: 'unverified' });
		assert.equal(otherFact.record.status, 'active');
		await purgeService.dispose();
	});

	await check('sources-unnumbered-segmented-archived-shared-fork-receipts', async () => {
		const sourceVault = join(work, 'vault-sources');
		await mkdir(sourceVault, { recursive: true });
		const store = createConversationStore(join(sourceVault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
		await store.append('conv-multi', [
			startEntry(sourceVault, 'conv-multi', 'task-a', '记住：虚构事实 A 优先核对原文'),
			messagesEntry('task-a', ordinaryMessages('记住：虚构事实 A 优先核对原文', {}, false)),
			finishEntry('task-a'),
			startEntry(sourceVault, 'conv-multi', 'task-b', '记住：虚构事实 B 保留来源链接'),
			messagesEntry('task-b', ordinaryMessages('记住：虚构事实 B 保留来源链接', {}, false)),
			finishEntry('task-b'),
		]);
		const forkSnapshot = await store.fork('conv-multi', 'task-b');
		const sourceService = await makeService(sourceVault, { conversations: store });
		const sourceCtx = owner({ workspace: { mode: 'vault', path: sourceVault } });
		await sourceService.updateLibrarySettings(sourceCtx, { masterEnabled: true });
		const a = await sourceService.createSource(sourceCtx, { kind: 'message', conversationId: 'conv-multi', taskId: 'task-a' });
		const aFork = await sourceService.createSource(sourceCtx, { kind: 'message', conversationId: forkSnapshot.id, taskId: 'task-a' });
		const b = await sourceService.createSource(sourceCtx, { kind: 'message', conversationId: 'conv-multi', taskId: 'task-b' });
		assert.equal(a.id, aFork.id);
		assert.notEqual(a.blockKey, b.blockKey);
		const recordA = await sourceService.createRecord(sourceCtx, { summary: '虚构事实 A 优先核对原文', sourceIds: [a.id], evidenceKind: 'unverified' });
		const recordB = await sourceService.createRecord(sourceCtx, { summary: '虚构事实 B 保留来源链接', sourceIds: [b.id], evidenceKind: 'unverified' });
		const combined = await sourceService.createRecord(sourceCtx, { summary: '两分支依据', sourceIds: [a.id, aFork.id, b.id, aFork.id], evidenceKind: 'unverified' });
		assert.equal(combined.record.sourceIds.length, 2);
		assert.equal(combined.record.independentSourceCount, 2);
		await sourceService.blockSource(sourceCtx, { sourceId: a.id, reason: '虚构来源屏蔽' });
		assert.notEqual((await sourceService.getRecord(sourceCtx, recordA.record.id))?.verification, 'ok');
		assert.equal((await sourceService.getRecord(sourceCtx, recordB.record.id))?.verification, 'ok');

		// 分段会话（两段明文）
		const segmentedVault = join(work, 'vault-segmented');
		await mkdir(segmentedVault, { recursive: true });
		const segDir = join(segmentedVault, '.scribe-ai', 'conversations', 'conv-seg');
		await mkdir(segDir, { recursive: true, mode: 0o700 });
		const env = { at: 1, rv: 1, vis: 'ui', sk: false };
		await writeFile(join(segDir, 'conv-seg.jsonl'), [
			JSON.stringify({ seq: 1, ...env, type: 'session', conversationId: 'conv-seg', createdAt: 1 }),
			JSON.stringify({ seq: 2, ...env, type: 'start', task: { id: 'task-seg', status: 'pending', createdAt: 1, updatedAt: 1, request: { conversationId: 'conv-seg', instruction: '分段会话的虚构原话', refs: [], workspace: { mode: 'vault', path: segmentedVault } } }, model: { providerId: 'p', model: 'm' } }),
		].join('\n') + '\n', { mode: 0o600 });
		await writeFile(join(segDir, 'conv-seg.seg2.jsonl'), [
			JSON.stringify({ seq: 3, ...env, type: 'segment', segment: 2, firstSeq: 4 }),
			JSON.stringify({ seq: 4, ...env, type: 'messages', taskId: 'task-seg', messages: ordinaryMessages('分段会话的虚构原话', {}, false) }),
			JSON.stringify({ seq: 5, ...env, type: 'finish', taskId: 'task-seg', status: 'done', turn: 1, finishedAt: 20 }),
		].join('\n') + '\n', { mode: 0o600 });
		const segStore = createConversationStore(join(segmentedVault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
		const segService = await makeService(segmentedVault, { conversations: segStore });
		const segCtx = owner({ workspace: { mode: 'vault', path: segmentedVault } });
		const segSource = await segService.createSource(segCtx, { kind: 'message', conversationId: 'conv-seg', taskId: 'task-seg' });
		assert.equal(segSource.status, 'active');

		// 归档 + 共享正文
		const archiveVault = join(work, 'vault-archive');
		await mkdir(archiveVault, { recursive: true });
		const archiveStore = createConversationStore(join(archiveVault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
		const shared = '共享系统正文🧩 保留 "引号" 与路径\\ 和空格。'.repeat(160);
		const payload = { system: shared, messages: [{ role: 'user', content: '整理发布步骤' }] };
		await archiveStore.append('conv-shared', [
			startEntry(archiveVault, 'conv-shared', 'task-shared', '整理发布步骤'),
			messagesEntry('task-shared', ordinaryMessages('整理发布步骤')),
			{ type: 'request', taskId: 'task-shared', snapshot: { taskId: 'task-shared', requestId: 'assistant:old:1', attempt: 0, send: 0, providerId: 'p', model: 'm', at: 2, api: 'test', baseUrl: 'https://example.invalid', address: 'https://example.invalid/api', method: 'POST', headers: {}, source: 'wire', body: payload, bodyBytes: Buffer.byteLength(JSON.stringify(payload)) } } as never,
			{ type: 'audit', taskId: 'task-shared', audit: { kind: 'prompt-sources', requestId: 'assistant:old:1', at: 2, sections: [{ tag: 'system-reminder', text: shared }] } } as never,
			finishEntry('task-shared'),
		]);
		await archiveStore.archiveInactive(1, Date.now() + 3 * 86_400_000);
		const reopenedArchive = createConversationStore(join(archiveVault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
		const archiveService = await makeService(archiveVault, { conversations: reopenedArchive });
		const archiveCtx = owner({ workspace: { mode: 'vault', path: archiveVault } });
		const archivedSource = await archiveService.createSource(archiveCtx, { kind: 'task', conversationId: 'conv-shared', taskId: 'task-shared' });
		assert.equal(archivedSource.status, 'active');
		assert.equal((await archiveService.verifySource(archiveCtx, archivedSource.id)).status, 'active');

		// 工具回执：完整成功才可升级为已验证经验
		const receiptVault = join(work, 'vault-receipt');
		await mkdir(receiptVault, { recursive: true });
		const receiptStore = createConversationStore(join(receiptVault, '.scribe-ai', 'conversations'), undefined, undefined, undefined, true);
		await receiptStore.append('conv-ok', [startEntry(receiptVault, 'conv-ok', 'task-ok', '运行测试验证'), messagesEntry('task-ok', ordinaryMessages('运行测试验证')), finishEntry('task-ok')]);
		await receiptStore.append('conv-trunc', [startEntry(receiptVault, 'conv-trunc', 'task-trunc', '运行测试验证'), messagesEntry('task-trunc', ordinaryMessages('运行测试验证', { execution: { truncated: true }, content: '输出被截断…' })), finishEntry('task-trunc')]);
		const receiptService = await makeService(receiptVault, { conversations: receiptStore });
		const rctx = owner({ workspace: { mode: 'vault', path: receiptVault } });
		await receiptService.updateLibrarySettings(rctx, { masterEnabled: true });
		const okSource = await receiptService.createSource(rctx, { kind: 'receipt', conversationId: 'conv-ok', taskId: 'task-ok', callId: 'call-1' });
		assert.equal(okSource.verification, 'verified');
		const verifiedRecord = await receiptService.createRecord(rctx, { summary: '验证过：测试通过', evidenceKind: 'verified', sourceIds: [okSource.id] });
		assert.equal(verifiedRecord.record.evidenceKind, 'verified');
		const truncSource = await receiptService.createSource(rctx, { kind: 'receipt', conversationId: 'conv-trunc', taskId: 'task-trunc', callId: 'call-1' });
		assert.equal(truncSource.verification, 'truncated');
		await rejectCode(receiptService.createRecord(rctx, { summary: '不应升级', evidenceKind: 'verified', sourceIds: [truncSource.id] }), 'source-invalid');
		await sourceService.dispose();
		await segService.dispose();
		await archiveService.dispose();
		await receiptService.dispose();
	});

	await check('settings-defaults-ranges-overrides', async () => {
		const settingsDir = join(work, 'settings-ws');
		await mkdir(settingsDir, { recursive: true });
		const settingsCtx = owner({ workspace: directoryWorkspace(settingsDir) });
		const ws = await service2.resolveWorkspace(directoryWorkspace(settingsDir));
		const initial = await service2.getSettings(settingsCtx);
		assert.deepEqual([initial.library.residentBudgetTokens, initial.library.recallBudgetTokens, initial.library.recallLimit], [1_200, 800, 3]);
		await rejectCode(service2.updateLibrarySettings(settingsCtx, { residentBudgetTokens: 199 }), 'invalid');
		await rejectCode(service2.updateLibrarySettings(settingsCtx, { recallBudgetTokens: 50_001 }), 'invalid');
		await rejectCode(service2.updateLibrarySettings(settingsCtx, { recallLimit: 11 }), 'invalid');
		assert.equal((await service2.getSettings(settingsCtx)).library.residentBudgetTokens, 1_200);
		await service2.updateWorkspaceSettings(settingsCtx, ws.key, { residentBudgetTokens: 2_000, recallLimit: 5 });
		const overridden = await service2.getSettings(settingsCtx);
		assert.equal(overridden.effective.residentBudgetTokens, 2_000);
		assert.equal(overridden.effective.recallLimit, 5);
		const restored = await service2.clearWorkspaceSettings(settingsCtx, ws.key);
		assert.deepEqual(restored.overrides, {});
		assert.deepEqual(restored.effective, initial.effective);
	});

	await check('grants-entry-matrix-binding-revoke-persistence', async () => {
		const grantVault = join(work, 'vault-grants');
		await mkdir(grantVault, { recursive: true });
		const grantService = await makeService(grantVault);
		const gctx = owner({ conversationId: 'conv-grant' });
		await grantService.updateLibrarySettings(gctx, { masterEnabled: true });
		const recipient = { providerId: 'provider-fixture', model: 'model-fixture', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', fingerprint: 'fp-fixture' };
		const request = { conversationId: 'conv-grant', instruction: '记住：先列风险', refs: [] };
		const grant = await grantService.captureGrant(gctx, { request, entry: 'agent', capturedBy: 'submit', recipient, taskId: 'task-grant' });
		assert.equal(grant.purposes.read.decision, 'allowed');
		const evaluation = await grantService.evaluateTaskGrant(gctx, { grant, current: { recipient, taskId: 'task-grant' } });
		assert.equal(evaluation.purposes.read.allowed, true);
		const changedModel = await grantService.evaluateTaskGrant(gctx, { grant, current: { recipient: { ...recipient, model: 'model-other' }, taskId: 'task-grant' } });
		assert.equal(changedModel.purposes.read.reason, 'recipient-changed');
		await grantService.revokeGrant(gctx, { grantId: grant.id, purposes: ['read'], reason: '本轮不用记忆' });
		const partial = await grantService.evaluateTaskGrant(gctx, { grant, current: { recipient, taskId: 'task-grant' } });
		assert.equal(partial.purposes.read.allowed, false);
		assert.equal(partial.purposes['tool-write'].allowed, true);
		const deniedRequest = { conversationId: 'conv-grant', instruction: '关闭时提交', refs: [] };
		await grantService.updateLibrarySettings(gctx, { masterEnabled: false });
		const denied = await grantService.captureGrant(gctx, { request: deniedRequest, entry: 'agent', capturedBy: 'queue', recipient });
		assert.equal(denied.purposes.read.decision, 'denied');
		await grantService.updateLibrarySettings(gctx, { masterEnabled: true });
		await grantService.dispose();
		const reopened = await makeService(grantVault);
		const reopenedEval = await reopened.evaluateTaskGrant({ actor: OWNER }, { grant: denied, current: { recipient } });
		assert.equal(reopenedEval.purposes.read.allowed, false);
		const legacyEval = await reopened.evaluateTaskGrant({ actor: OWNER }, { grant: undefined, current: { recipient } });
		assert.equal(legacyEval.state, 'missing');
		await reopened.dispose();
	});

	await check('identity-rebind-preview-and-grants-not-migrated', async () => {
		const identityVault = join(work, 'vault-identity');
		await mkdir(identityVault, { recursive: true });
		const first = await makeService(identityVault);
		await first.updateLibrarySettings({ actor: OWNER }, { masterEnabled: true });
		const record = await first.createRecord({ actor: OWNER }, { summary: '虚构个人规则', scopeType: 'personal', confirmations: { scopeExpansion: true } });
		const grant = await first.captureGrant({ actor: OWNER, conversationId: 'conv-i' }, { request: { conversationId: 'conv-i', instruction: '记住规则', refs: [] }, entry: 'agent', capturedBy: 'submit', recipient: { providerId: 'p', model: 'm', baseUrl: 'https://model.example/v1', protocol: 'openai', fingerprint: 'f' } });
		await first.dispose();
		const second = await makeService(identityVault, { ownerContext: 'fixture-owner-other' });
		assert.equal((await second.status()).reason, 'rebind-required');
		await rejectCode(second.listRecords({ actor: 'fixture-owner-other' }), 'rebind-required');
		const preview = await second.previewRebind();
		assert.equal(preview.entries, 1);
		await rejectCode(second.confirmRebind('wrong'), 'denied');
		const confirmed = await second.confirmRebind(preview.token);
		assert.equal(confirmed.rebound, true);
		assert.equal((await second.listRecords({ actor: 'fixture-owner-other' })).length, 1);
		assert.equal((await second.getGrant(grant.id))?.revokedAt !== undefined, true);
		assert.equal(record.record.id.length > 0, true);
		await second.dispose();
	});

	await check('storage-unavailable-too-new-and-migration-failure-preserve-bytes', async () => {
		const unavailableVault = join(work, 'vault-unavailable');
		await mkdir(unavailableVault, { recursive: true });
		const unavailable = await makeService(unavailableVault, { sqliteLoader: async () => undefined } as never);
		assert.equal((await unavailable.status()).reason, 'sqlite-unavailable');
		await rejectCode(unavailable.updateLibrarySettings({ actor: OWNER }, { masterEnabled: true }), 'unavailable');
		assert.equal((await readdir(unavailableVault)).includes('.scribe-ai'), false);
		const tooNewVault = join(work, 'vault-too-new');
		await mkdir(join(tooNewVault, '.scribe-ai', 'memory-v2'), { recursive: true });
		const tooNewPath = join(tooNewVault, '.scribe-ai', 'memory-v2', 'memory.sqlite');
		const raw = new DatabaseSync(tooNewPath);
		raw.exec("PRAGMA user_version = 99; CREATE TABLE future_only(x TEXT); INSERT INTO future_only VALUES ('keep');");
		raw.close();
		const tooNewBytes = await readFile(tooNewPath);
		const tooNew = await makeService(tooNewVault);
		assert.equal((await tooNew.status()).reason, 'too-new');
		await rejectCode(tooNew.updateLibrarySettings({ actor: OWNER }, { masterEnabled: true }), 'too-new');
		assert.equal(hash(await readFile(tooNewPath)), hash(tooNewBytes));
		const failedVault = join(work, 'vault-migration-failed');
		await mkdir(join(failedVault, '.scribe-ai', 'memory-v2'), { recursive: true });
		const failedPath = join(failedVault, '.scribe-ai', 'memory-v2', 'memory.sqlite');
		const old = new DatabaseSync(failedPath);
		old.exec("CREATE TABLE legacy_only(value TEXT); INSERT INTO legacy_only VALUES ('keep');");
		old.close();
		const before = await readFile(failedPath);
		const failed = await makeService(failedVault, { migrationFault: (stage: string) => { if (stage === 'after-schema') throw new Error('模拟中断'); } } as never);
		await rejectCode(failed.updateLibrarySettings({ actor: OWNER }, { masterEnabled: true }), 'migration-failed');
		assert.equal(hash(await readFile(failedPath)), hash(before));
		assert.equal((await failed.status()).reason, 'migration-failed');
		await unavailable.dispose();
		await tooNew.dispose();
		await failed.dispose();
	});

	await service2.dispose();
	await rm(work, { recursive: true, force: true, maxRetries: 5 });
	const summary = {
		generatedBy: 'scripts/memory-v2-s2/evidence.ts',
		fictionalDataOnly: true,
		checksTotal: results.length,
		checksPassed: results.filter(item => item.ok).length,
		checksFailed: results.filter(item => !item.ok).length,
		checks: results,
	};
	await mkdir(dirname(output), { recursive: true }).catch(() => undefined);
	await writeFile(output, JSON.stringify(summary, null, 2) + '\n');
	process.stdout.write(JSON.stringify({ checksTotal: summary.checksTotal, checksPassed: summary.checksPassed, checksFailed: summary.checksFailed }) + '\n');
	assert.equal(summary.checksFailed, 0);
}

main().catch((error) => {
	process.stderr.write(String(error instanceof Error ? error.stack ?? error.message : error) + '\n');
	process.exitCode = 1;
});
