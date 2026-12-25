import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import test from 'node:test';
import { loadNodeSqlite } from '../../knowledge/sqlite';
import { MEMORY_V2_SCHEMA_VERSION, memoryV2DatabasePath } from '../db';
import { MemoryV2Error } from '../types';
import { makeService, ownerContext, tempVault, TEST_OWNER } from './fixtures';

const versions = [1, 2, 3, 4, 5, 6].flatMap(version => (version < 5 ? [false] : [false, true])
	.map(queued => ({ version, queued })));
for (const { version, queued } of versions) {
	for (const change of ['owner', 'vault']) {
		void test('旧记忆库 v' + version + ' 更换 ' + change + (queued ? ' 有排队任务' : ' 无排队任务') + ' 先只读预览，升级中断回滚后可重启确认', async t => {
			const Sqlite = await loadNodeSqlite();
			assert.ok(Sqlite);
			const source = await tempVault(t);
			const initial = makeService(t, source);
			await initial.updateLibrarySettings(ownerContext(), { masterEnabled: true });
			const record = await initial.createRecord(ownerContext(), { summary: '旧库中要保留的内容', scopeType: 'personal', confirmations: { scopeExpansion: true } });
			await initial.dispose();
			const target = change === 'vault' ? await tempVault(t) : source;
			const owner = change === 'owner' ? 'new-owner' : TEST_OWNER;
			const path = memoryV2DatabasePath(target);
			if (source !== target) {
				await mkdir(dirname(path), { recursive: true });
				await copyFile(memoryV2DatabasePath(source), path);
			}
			const db = new Sqlite.DatabaseSync(path);
			try {
				db.exec('DROP TABLE background_requests; ALTER TABLE background_jobs DROP COLUMN progress_json; ALTER TABLE background_jobs DROP COLUMN lease_expires_at; ALTER TABLE import_items DROP COLUMN content_version;');
				if (version < 6) db.exec('DROP TABLE background_events; DROP TABLE import_previews; ALTER TABLE background_jobs DROP COLUMN claim_token;');
				if (version < 5) db.exec('DROP TABLE background_jobs; DROP TABLE import_items; DROP TABLE import_batches;');
				if (version < 4) db.exec('ALTER TABLE grants DROP COLUMN original_text; ALTER TABLE grants DROP COLUMN deep_original;');
				if (version < 3) db.exec('DROP TABLE pending_writes; DROP TABLE write_undo_tokens; DROP TABLE deep_jobs;');
				if (version < 2) db.exec('ALTER TABLE record_versions DROP COLUMN event_date;');
				if (queued) db.exec("INSERT INTO background_jobs(id,kind,actor,library_id,status,dedupe_key,payload_json,created_at,updated_at) VALUES ('job','test','old','old','queued','key','{}',0,0);");
				db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(String(version));
				db.exec('PRAGMA user_version=' + version);
			} finally { db.close(); }
			const before = await readFile(path);
			const faulted = makeService(t, target, { ownerContext: owner, migrationFault: stage => {
				if (stage === 'after-schema') throw new Error('模拟中断');
			} });
			const status = await faulted.status();
			assert.equal(status.reason, 'rebind-required');
			assert.equal(status.schemaVersion, version);
			const preview = await faulted.previewRebind();
			assert.equal(preview.schemaVersion, version);
			assert.equal(preview.targetVersion, MEMORY_V2_SCHEMA_VERSION);
			assert.equal(preview.entries, 1);
			await assert.rejects(faulted.confirmRebind('wrong'), (error: unknown) => error instanceof MemoryV2Error && error.code === 'denied');
			assert.deepEqual(await readFile(path), before);
			await assert.rejects(faulted.confirmRebind(preview.token), (error: unknown) => error instanceof MemoryV2Error && error.code === 'migration-failed');
			await faulted.dispose();
			assert.deepEqual(await readFile(path), before);
			const fresh = makeService(t, target, { ownerContext: owner });
			const second = await fresh.previewRebind();
			assert.equal(second.schemaVersion, version);
			assert.equal((await fresh.confirmRebind(second.token)).rebound, true);
			assert.equal((await fresh.status()).schemaVersion, MEMORY_V2_SCHEMA_VERSION);
			assert.equal((await fresh.listRecords({ actor: owner }))[0]?.id, record.record.id);
			await fresh.dispose();
			const after = new Sqlite.DatabaseSync(path, { readOnly: true });
			try {
				assert.equal(after.prepare('PRAGMA user_version').get()?.user_version, MEMORY_V2_SCHEMA_VERSION);
				assert.equal(after.prepare("SELECT value FROM meta WHERE key='owner_context'").get()?.value, owner);
				assert.equal(after.prepare('SELECT COUNT(*) AS n FROM background_requests').get()?.n, 0);
				assert.equal(after.prepare("SELECT status FROM background_jobs WHERE id='job'").get()?.status, queued ? 'stale' : undefined);
				assert.ok(after.prepare('PRAGMA table_info(record_versions)').all().some(row => row.name === 'event_date'));
			} finally { after.close(); }
		});
	}
}
