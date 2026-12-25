import assert from 'node:assert/strict';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryV2Error } from '../types';
import { makeService, ownerContext, tempDirectory, tempVault, workspaceObject, symlinkAlias } from './fixtures';

async function rejectsCode(promise: Promise<unknown>, code: MemoryV2Error['code']): Promise<MemoryV2Error> {
	let caught: unknown;
	try { await promise; } catch (error) { caught = error; }
	assert.ok(caught instanceof MemoryV2Error, '应抛出记忆 V2 错误');
	assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}`);
	return caught;
}

void test('工作区编号：真实路径别名共享，父子、同名与分组目录隔离，失效目录不回退库根', async t => {
	const vault = await tempVault(t);
	const alpha = await tempDirectory(t);
	const nested = join(alpha, 'nested');
	await mkdir(nested, { recursive: true });
	const parentRoot = await tempDirectory(t);
	const alpha2 = join(parentRoot, 'workspace');
	await mkdir(alpha2, { recursive: true });
	const sameNameA = await tempDirectory(t);
	const sameNameB = await tempDirectory(t);
	const alias = await symlinkAlias(t, alpha);
	const service = makeService(t, vault);
	const root = await service.resolveWorkspace({ mode: 'vault', path: vault });
	const a = await service.resolveWorkspace(workspaceObject(alpha));
	const aliasBinding = await service.resolveWorkspace(workspaceObject(alias));
	const child = await service.resolveWorkspace(workspaceObject(nested));
	const parent = await service.resolveWorkspace(workspaceObject(parentRoot));
	const otherA = await service.resolveWorkspace(workspaceObject(sameNameA));
	const otherB = await service.resolveWorkspace(workspaceObject(sameNameB));
	assert.equal(a.kind, 'directory');
	assert.equal(root.kind, 'vault-root');
	assert.equal(a.key, aliasBinding.key, '同一真实目录的别名必须共享工作区编号');
	assert.equal(a.canonicalPath, aliasBinding.canonicalPath);
	assert.notEqual(a.key, child.key, '父子目录必须隔离');
	assert.notEqual(a.key, parent.key);
	assert.notEqual(otherA.key, otherB.key, '同名目录必须隔离');
	assert.notEqual(root.key, a.key, '库根与子目录工作区隔离');
	const unavailable = join(alpha, 'missing');
	let failed: unknown;
	try { await service.resolveWorkspace(workspaceObject(unavailable)); } catch (error) { failed = error; }
	assert.ok(failed instanceof MemoryV2Error);
	assert.equal(failed.code, 'workspace-unavailable');
	const removed = await tempDirectory(t);
	await rm(removed, { recursive: true, force: true });
	failed = undefined;
	try { await service.resolveWorkspace(workspaceObject(removed)); } catch (error) { failed = error; }
	assert.ok(failed instanceof MemoryV2Error);
	assert.equal(failed.code, 'workspace-unavailable', '失效目录不能退回库根');
});

void test('独立笔记库：主库固定在笔记库私有目录，工作区在库外也不另建库', async t => {
	const vaultA = await tempVault(t);
	const vaultB = await tempVault(t);
	const workspace = await tempDirectory(t);
	await writeFile(join(workspace, 'ordinary-note.md'), '# 普通笔记\n');
	const beforeWorkspace = await readdir(workspace);
	const beforeVault = await readdir(vaultA);
	const serviceA = makeService(t, vaultA);
	const serviceB = makeService(t, vaultB);
	assert.deepEqual(await readdir(vaultA), beforeVault, '只读查询不应创建数据目录');
	assert.deepEqual(await serviceA.listRecords(ownerContext()), []);
	assert.equal(serviceA.dbPath, join(vaultA, '.scribe-ai', 'memory-v2', 'memory.sqlite'));
	const ctx = ownerContext({ workspace: workspaceObject(workspace) });
	await serviceA.updateLibrarySettings(ctx, { masterEnabled: true });
	const binding = await serviceA.resolveWorkspace(workspaceObject(workspace));
	const created = await serviceA.createRecord(ctx, {
		summary: '虚构库 A 的工作区约定', scopeType: 'workspace', confirmations: { scopeExpansion: true },
	});
	assert.equal(created.record.scope.type, 'workspace');
	assert.equal(created.record.scope.key, binding.key);
	const filesA = await readdir(join(vaultA, '.scribe-ai', 'memory-v2'));
	assert.ok(filesA.includes('memory.sqlite'));
	assert.deepEqual(await readdir(workspace), beforeWorkspace, '工作区目录不应出现新数据库或文件');
	assert.deepEqual(await serviceB.listRecords(ownerContext({ workspace: workspaceObject(workspace) })), [], '不同笔记库不共享记忆');
});

void test('跨区管理视图只读：可列出目标工作区与个人层，写入与越区读取被拒绝', async t => {
	const vault = await tempVault(t);
	const alphaDir = await tempDirectory(t, 'scribe-memv2-alpha-');
	const betaDir = await tempDirectory(t, 'scribe-memv2-beta-');
	const service = makeService(t, vault);
	const alpha = await service.resolveWorkspace(workspaceObject(alphaDir));
	const beta = await service.resolveWorkspace(workspaceObject(betaDir));
	const alphaCtx = ownerContext({ workspace: workspaceObject(alphaDir) });
	const betaCtx = ownerContext({ workspace: workspaceObject(betaDir) });
	await service.updateLibrarySettings(alphaCtx, { masterEnabled: true });
	const alphaRecord = await service.createRecord(alphaCtx, { summary: 'Alpha 专属规则', scopeType: 'workspace' });
	const alphaPersonal = await service.createRecord(alphaCtx, { summary: '本库个人共享规则', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const betaRecord = await service.createRecord(betaCtx, { summary: 'Beta 专属规则', scopeType: 'workspace' });
	const crossView = { ...alphaCtx, managementViewWorkspaceKey: beta.key };
	const management = await service.management(crossView);
	assert.equal(management.readOnly, true);
	assert.equal(management.workspaceKey, beta.key);
	const visible = await service.listRecords(crossView);
	const ids = visible.map(item => item.id).sort();
	assert.deepEqual(ids, [alphaPersonal.record.id, betaRecord.record.id].sort(), '跨区管理只显示个人层与所选工作区');
	assert.equal(await service.getRecord(crossView, alphaRecord.record.id), undefined, '不能借跨区视图读取其他工作区条目');
	await rejectsCode(service.createRecord(crossView, { summary: '不应写入', scopeType: 'workspace' }), 'denied');
	await rejectsCode(service.correctRecord(crossView, { id: betaRecord.record.id, expectedVersion: 1, summary: '不应覆盖' }), 'denied');
	await rejectsCode(service.setPin(crossView, { id: betaRecord.record.id, pinned: true, confirmations: { pin: true } }), 'denied');
	const normal = await service.management(alphaCtx);
	assert.equal(normal.readOnly, false);
	assert.equal(normal.workspaceKey, alpha.key);
});

void test('本地身份变化后隔离并预览重新绑定，旧授权不迁移', async t => {
	const vault = await tempVault(t);
	const first = makeService(t, vault);
	const ctx = ownerContext();
	await first.updateLibrarySettings(ctx, { masterEnabled: true });
	const record = await first.createRecord(ctx, { summary: '虚构个人规则', scopeType: 'personal', confirmations: { scopeExpansion: true } });
	const grant = await first.captureGrant(ctx, {
		request: { conversationId: 'conv-1', instruction: '记住这个规则', refs: [] },
		entry: 'agent', capturedBy: 'submit',
		recipient: { providerId: 'p', model: 'm', protocol: 'openai', baseUrl: 'https://model.example/v1', fingerprint: 'f1' },
	});
	await first.dispose();
	const second = makeService(t, vault, { ownerContext: 'owner-other' });
	const status = await second.status();
	assert.equal(status.available, false);
	assert.equal(status.reason, 'rebind-required');
	await rejectsCode(second.listRecords({ actor: 'owner-other' }), 'rebind-required');
	const preview = await second.previewRebind();
	assert.equal(preview.entries, 1);
	assert.equal(preview.grantsToRevoke >= 1, true);
	await rejectsCode(second.confirmRebind('wrong-token'), 'denied');
	const confirmed = await second.confirmRebind(preview.token);
	assert.equal(confirmed.rebound, true);
	assert.equal(confirmed.revokedGrants >= 1, true);
	const records = await second.listRecords({ actor: 'owner-other' });
	assert.equal(records.length, 1);
	assert.equal(records[0]!.id, record.record.id);
	assert.equal(await second.getGrant(grant.id).then(item => item?.revokedAt !== undefined), true, '旧接收方授权不能随重新绑定迁移');
	const evaluated = await second.evaluateTaskGrant({ actor: 'owner-other' }, { grant });
	assert.equal(evaluated.purposes.read.allowed, false);
	assert.notEqual(evaluated.state, 'allowed');
});