import assert from 'node:assert/strict';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { MemoryV2Database, inTransaction } from '../db';
import { makeService,ownerContext,tempVault, TEST_DEVICE, TEST_OWNER } from './fixtures';

void test('A01 新库对完全隔离旧资料，A02 两侧发布同时回滚', async t => {
	const vaultRoot = await tempVault(t);
	const dir = join(vaultRoot, '.scribe-ai/memory-v2');
	await mkdir(dir, { recursive: true });
	const old = ['memory.sqlite','vectors.json','old-session.json'].map(name => join(dir,name));
	await Promise.all(old.map(path => writeFile(path,'旧资料')));
	const before = await Promise.all(old.map(path => stat(path)));
	const options = { vaultRoot, ownerContext: TEST_OWNER, deviceBinding: TEST_DEVICE };
	const store = new MemoryV2Database(options);
	const db = await store.writeDb();
	assert.equal(store.path, join(dir,'archive.sqlite'));
	assert.deepEqual(db.prepare('PRAGMA database_list').all().filter(r=>r.name!=='temp').map(r=>r.file),[store.path,join(dir,'resident.sqlite')]);
	for (const side of ['main','resident']) {
		assert.equal(db.prepare('PRAGMA '+side+'.journal_mode').get()?.journal_mode,'delete');
		assert.equal(db.prepare('PRAGMA '+side+'.synchronous').get()?.synchronous,2);
	}
	const pair = () => db.prepare("SELECT key,value FROM meta WHERE key IN ('pair_id','published') EXCEPT SELECT key,value FROM resident.meta").all();
	assert.deepEqual(pair(),[]);
	db.exec("CREATE TEMP TRIGGER fail BEFORE UPDATE ON resident.meta WHEN new.key='published' BEGIN SELECT RAISE(ABORT,'rollback'); END;");
	assert.throws(()=>inTransaction(db,()=>db.exec("INSERT INTO meta VALUES('probe','old'); UPDATE meta SET value=value+1 WHERE key='published'; UPDATE resident.meta SET value=value+1 WHERE key='published'")),/rollback/);
	store.close();
	const next = new MemoryV2Database(options);
	const reopened = await next.writeDb();
	assert.equal(reopened.prepare("SELECT value FROM meta WHERE key='probe'").get(),undefined);
	assert.equal(reopened.prepare("SELECT value FROM meta WHERE key='published'").get()?.value,'0');
	next.close();
	assert.deepEqual(await Promise.all(old.map(path => stat(path))),before);
	for(const path of old) assert.equal(await readFile(path,'utf8'),'旧资料');
});

for(const reason of ['missing','pair','too-new','wal','role']) void test('A02 拒绝破损库对 '+reason, async t => {
	const vaultRoot = await tempVault(t);
	const options = { vaultRoot, ownerContext: TEST_OWNER, deviceBinding: TEST_DEVICE };
	const initial = new MemoryV2Database(options);
	await initial.writeDb();
	initial.close();
	const path = join(vaultRoot,'.scribe-ai/memory-v2/resident.sqlite');
	if(reason==='missing') await unlink(path);
	else {
		const raw = new DatabaseSync(path);
		raw.exec(reason==='too-new'?'PRAGMA user_version=999':reason==='wal'?'PRAGMA journal_mode=WAL':"UPDATE meta SET value='broken' WHERE key='"+(reason==='role'?'role':'pair_id')+"'");
		raw.close();
	}
	const before = await readFile(initial.path);
	const store = new MemoryV2Database(options);
	assert.equal((await store.status()).available,false);
	await assert.rejects(store.writeDb());
	store.close();
	assert.deepEqual(await readFile(initial.path),before);
	if(reason==='missing') await assert.rejects(stat(path),/ENOENT/);
});

for(const point of ['record','directory','publish']) void test('A02 写入中断后重开只能看到同一旧版本 '+point,async t=>{
	const vault=await tempVault(t);
	const service=makeService(t,vault);
	const ctx=ownerContext({workspace:{mode:'vault',path:vault}});
	await service.updateLibrarySettings(ctx,{masterEnabled:true});
	const r=await service.createRecord(ctx,{summary:'初始条目',subject:'初始对象',scopeType:'workspace'});
	const target=point==='record'?'records':point==='directory'?'directory':'meta';
	const db=new DatabaseSync(point==='record'?service.dbPath:join(vault,'.scribe-ai/memory-v2/resident.sqlite'));
	const event=point==='directory'?'INSERT':'UPDATE';
	db.exec(`CREATE TRIGGER inject AFTER ${event} ON ${target} BEGIN SELECT RAISE(ABORT,'test-only'); END;`);
	await assert.rejects(service.correctRecord(ctx,{id:r.record.id,expectedVersion:1,summary:'新条目',subject:'新对象'}));
	await service.dispose();
	db.exec('DROP TRIGGER inject');
	db.close();
	const second=makeService(t,vault);
	const view=await second.libraryView(ctx);
	assert.equal(view.topics.length,1);
	assert.equal(view.topics[0]?.title,'初始对象');
	assert.equal(view.topics[0]?.members[0]?.summary,'初始条目');
	assert.match(view.sheet.topics[0]!.text,/初始对象/u);
});
