import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { tempDirectory, workspaceObject } from './fixtures';
import {
	tempVault, makeService, ownerContext, TEST_OWNER, fictionalWorkspaceId, oldEntry3,
	writeOldEntry, writeOldJournal, writeOldTopic, openDb, PENDING_TRANSACTION,
} from './s5Fix3Harness';
import { serializeMemoryMarkdown } from '../../memory/markdown';
import type { MemoryV2Context } from '../types';

async function fixture(t: TestContext) {
	const vault = await tempVault(t);
	const service = makeService(t, vault, { verifyWorkspace: () => true });
	await service.updateLibrarySettings(ownerContext(), { masterEnabled: true });
	const ctx: MemoryV2Context = { actor: TEST_OWNER, workspace: { mode: 'vault', path: vault } };
	const oldId = fictionalWorkspaceId();
	const workspaceMapping = { [oldId]: (await service.resolveWorkspace(ctx.workspace)).key };
	const scope = { kind: 'workspace' as const, workspaceId: oldId };
	const preview = (memoryRoot?: string) => service.previewLegacyImport(ctx, { workspaceMapping, memoryRoot });
	const confirm = (p: Awaited<ReturnType<typeof preview>>, mapping = workspaceMapping) =>
		service.confirmLegacyImport(ctx, { token: p.token, selectedKeys: p.items.map(item => item.legacyKey), workspaceMapping: mapping });
	return { vault, service, ctx, scope, oldId, workspaceMapping, preview, confirm };
}

void test('S5-FIX3-I01 旧决定和写有测试通过的经验缺少来源时均保持待核', async t => {
	const s = await fixture(t);
	await writeOldEntry(s.vault, oldEntry3('old-d', '备份保留三份', s.scope));
	await writeOldEntry(s.vault, oldEntry3('old-e', '每次校验清单', s.scope,
		{ category: 'experience', verification: '测试通过。', experience: { steps: ['校验清单'], success: '已验证' } }));
	const p = await s.preview();
	const result = await s.confirm(p);
	const states = (await s.service.listRecords(s.ctx, {})).map(item => item.status);
	t.diagnostic(JSON.stringify({ imported: result.imported, states }));
	assert.equal(result.imported, 2);
	assert.deepEqual(p.items.map(item => item.status), ['pending', 'pending']);
	assert.deepEqual(states, ['pending', 'pending']);
});

void test('S5-FIX3-I02 其他身份旧主题只计数量及跳过原因', async t => {
	const s = await fixture(t);
	await writeOldTopic(s.vault, 'ignore-title', '示例不公开正文', 'separate-identity', '不可见摘要');
	const p = await s.preview();
	assert.equal(p.counts.topics, 1);
	assert.equal(p.counts.ownIdentityTopics, 0);
	assert.doesNotMatch(JSON.stringify(p), /ignore-title|separate-identity|示例不公开正文|不可见摘要/u);
	assert.ok(p.skipped.some(item => item.reason === 'identity-mismatch'));
	assert.equal(p.items.length, 0);
});

void test('S5-FIX3-I03 未确认及已确认的预览都不留标题、摘要、条件或正文，清除后仍不可恢复', async t => {
	const s = await fixture(t);
	const file = await writeOldEntry(s.vault, oldEntry3('purge-test', '样本独立摘要873', s.scope,
		{ title: '虚构标题873', conditions: ['仅测试条件873'], notes: '虚构正文873' }));
	const original = await readFile(file, 'utf8');
	const p = await s.preview();
	await s.preview();
	await s.confirm(p);
	const [record] = await s.service.listRecords(s.ctx, {});
	assert.ok(record);
	await s.service.forgetRecord(s.ctx, { id: record.id, expectedVersion: record.version });
	const purge = await s.service.preparePurge(s.ctx, record.id);
	await s.service.purgeRecord(s.ctx, { id: record.id, token: purge.token });
	const db = await openDb(s.service.dbPath);
	const rows = db.prepare('SELECT payload_json FROM import_previews').all() as { payload_json: string }[];
	db.close();
	t.diagnostic(JSON.stringify({ previews: rows.length, retained: rows.filter(r => /样本独立摘要873|虚构标题873|仅测试条件873|虚构正文873/u.test(r.payload_json)).length }));
	assert.equal(rows.length, 2);
	assert.doesNotMatch(JSON.stringify(rows), /样本独立摘要873|虚构标题873|仅测试条件873|虚构正文873/u);
	assert.equal(await readFile(file, 'utf8'), original);
});

void test('S5-FIX3-I04 只改证据版本、正文不变也应使旧预览失效', async t => {
	const s = await fixture(t);
	const entry = oldEntry3('changed-evidence', '已确认的模板', s.scope);
	const file = await writeOldEntry(s.vault, entry);
	const p = await s.preview();
	await writeFile(file, serializeMemoryMarkdown({ ...entry, version: 2, evidence: [{
		id: 'e1', source: { kind: 'task', taskId: 'task-1', conversationId: 'conv-1', sourceVersion: 'v2' },
		active: true, addedAt: 1,
	}] }), 'utf8');
	await assert.rejects(s.confirm(p));
	assert.equal((await s.service.listRecords(s.ctx, {})).length, 0);
});

void test('S5-FIX3-I05 嵌套根事务变化按完整目录重核且不能半批导入', async t => {
	const s = await fixture(t);
	const root = join('合成库', '旧项目', '历史');
	await writeOldEntry(s.vault, oldEntry3('default-ok', '默认模板', s.scope));
	await writeOldEntry(s.vault, oldEntry3('new-journal', '项目模板', s.scope), root);
	const p = await s.preview(root);
	assert.equal(p.items.length, 2);
	await writeOldJournal(s.vault, PENDING_TRANSACTION, root);
	await assert.rejects(s.confirm(p));
	assert.equal((await s.service.listRecords(s.ctx, {})).length, 0);
});

void test('S5-FIX3-I06 已核验的其他工作区也不能替换首次确认的目标', async t => {
	const s = await fixture(t);
	const workspace = workspaceObject(await tempDirectory(t));
	const second = await s.service.resolveWorkspace(workspace);
	await s.service.createRecord({ ...s.ctx, workspace }, { scopeType: 'workspace', kind: 'cognition', summary: '其他工作区' });
	await writeOldEntry(s.vault, oldEntry3('bound-scope', '仅原范围', s.scope));
	const p = await s.preview();
	await assert.rejects(s.confirm(p, { [s.oldId]: second.key }));
	assert.equal((await s.service.listRecords({ ...s.ctx, workspace }, {})).length, 1);
});

void test('S5-FIX3-I07 第二批撤销产生第三版，下次导入产生第四版，保留历史及来源关联', async t => {
	const s = await fixture(t);
	const put = async (v: number) => {
		await writeOldEntry(s.vault, oldEntry3('versions', '内容第' + v + '版', s.scope, { version: v }));
		const r = await s.confirm(await s.preview());
		assert.equal(r.imported, 1);
		return r.batchId;
	};
	await put(1);
	const second = await put(2);
	const undone = await s.service.undoLegacyImport(s.ctx, second);
	assert.equal(undone.undone, 1);
	const [restored] = await s.service.listRecords(s.ctx, {});
	assert.ok(restored);
	await put(3);
	const db = await openDb(s.service.dbPath);
	const rows = db.prepare('SELECT version, summary FROM record_versions WHERE record_id=? ORDER BY version').all(restored.id) as { version: number; summary: string }[];
	const sources = db.prepare('SELECT version FROM record_sources WHERE record_id=? ORDER BY version').all(restored.id) as { version: number }[];
	db.close();
	t.diagnostic(JSON.stringify({ restored: restored.version, versions: rows.map(r => r.version), sources: sources.map(r => r.version) }));
	assert.equal(restored.version, 3);
	assert.equal(restored.summary, '内容第1版');
	assert.deepEqual(rows.map(r => r.version), [1, 2, 3, 4]);
	assert.deepEqual(rows.map(r => r.summary), ['内容第1版', '内容第2版', '内容第1版', '内容第3版']);
	assert.deepEqual(sources.map(r => r.version), [1, 2, 3, 4]);
	assert.equal((await s.service.listRecords(s.ctx, {})).length, 1);
});

void test('S5-FIX3-I08 并发确认同一预览只有一次成功且不产生重复批次', async t => {
	const s = await fixture(t);
	await writeOldEntry(s.vault, oldEntry3('single-token', '单次导入', s.scope));
	const p = await s.preview();
	const outcomes = await Promise.allSettled([s.confirm(p), s.confirm(p)]);
	const db = await openDb(s.service.dbPath);
	const batches = db.prepare('SELECT COUNT(*) AS n FROM import_batches').get() as { n: number };
	db.close();
	assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
	assert.equal(batches.n, 1);
});

// 同一批中只允许一种来源版本，确认前校验所有文件，不能以遍历次序替用户做选择。
void test('S5-FIX3-I09 同一旧身份在两个目录中内容矛盾时不自动覆盖', async t => {
	const s = await fixture(t);
	const entry = oldEntry3('parallel-content', '项目范围', s.scope);
	await writeOldEntry(s.vault, entry);
	await writeOldEntry(s.vault, { ...entry, summary: '另一个版本' }, '过往目录');
	const p = await s.preview('过往目录');
	assert.equal(p.items.length, 2);
	await assert.rejects(s.confirm(p));
	assert.equal((await s.service.listRecords(s.ctx, {})).length, 0);
});

void test('S5-FIX3-I10 已停用旧项遇到未完成事务仍不能导入', async t => {
	const s = await fixture(t);
	await writeOldEntry(s.vault, oldEntry3('disabled-tx', '关闭内容', s.scope, { status: 'disabled' }));
	await writeOldJournal(s.vault, PENDING_TRANSACTION);
	const p = await s.preview();
	assert.equal(p.items[0]?.status, 'disabled');
	assert.equal((await s.confirm(p)).imported, 0);
});

void test('S5-FIX3-I11 导入第二项失败时不留半批，恢复后同一预览能重新确认', async t => {
	const s = await fixture(t);
	await writeOldEntry(s.vault, oldEntry3('one-test', '第一份资料', s.scope));
	await writeOldEntry(s.vault, oldEntry3('two-test', '第二份资料', s.scope));
	const p = await s.preview();
	const db = await openDb(s.service.dbPath, false);
	try {
		db.exec("CREATE TRIGGER fixture_failed_import BEFORE INSERT ON records WHEN (SELECT COUNT(*) FROM records)=1 BEGIN SELECT RAISE(ABORT, '模拟第二项中断'); END;");
		await assert.rejects(s.confirm(p), /模拟第二项中断/u);
		for (const table of ['records', 'record_versions', 'record_sources', 'sources', 'operations', 'import_items', 'import_batches']) {
			const row = db.prepare('SELECT COUNT(*) AS n FROM ' + table).get();
			assert.equal(row?.n, 0, table + '不应留下半批数据');
		}
		db.exec('DROP TRIGGER fixture_failed_import');
		assert.equal((await s.confirm(p)).imported, 2);
		await assert.rejects(s.confirm(p));
	} finally {
		db.close();
	}
});
