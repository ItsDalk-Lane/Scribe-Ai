import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { MemoryV2Database } from '../db';
import { tempVault, TEST_OWNER, TEST_DEVICE } from './fixtures';

for (const ddl of ['DROP INDEX wiki_incoming','DROP TRIGGER wiki_invalidate','DROP VIEW wiki_members',
	'ALTER TABLE wiki_gaps DROP COLUMN solution','DROP TABLE wiki_wake','ALTER TABLE directory DROP COLUMN uses']) {
	void test('Wiki W08 结构变化阻断新旧连接 '+ddl,async t=>{
		const vaultRoot=await tempVault(t);
		const options={vaultRoot,ownerContext:TEST_OWNER,deviceBinding:TEST_DEVICE};
		const store=new MemoryV2Database(options);
		await store.writeDb();
		const other=new DatabaseSync(ddl.includes('directory')?join(vaultRoot,'.scribe-ai/memory-v2/resident.sqlite'):store.path);
		try {other.exec(ddl);} finally {other.close();}
		assert.equal((await store.status()).available,false);
		await assert.rejects(store.writeDb());
		store.close();
		const fresh=new MemoryV2Database(options);
		assert.equal((await fresh.status()).available,false);
		fresh.close();
	});
}
