import assert from 'node:assert/strict';
import { openDb } from './s5Fix2Harness';

/**
 * 构造前两轮已导入且曾处于有效状态的历史记录，用于原有撤销和人工保护回归。
 * 新导入的无来源决定必须先断言为待确认。仅在隔离测试数据库中模拟旧版导入后的起始状态。
 */
export async function seedPreviousActiveImport(dbPath: string, id: string): Promise<void> {
	const db = await openDb(dbPath, false);
	try {
		const current = db.prepare('SELECT status, current_version FROM records WHERE id = ?').get(id);
		assert.equal(current?.status, 'pending');
		assert.equal(current?.current_version, 1);
		assert.ok(db.prepare('SELECT id FROM import_items WHERE record_id = ?').get(id));
		db.prepare("UPDATE record_versions SET status = 'active' WHERE record_id = ? AND version = 1").run(id);
		db.prepare("UPDATE records SET status = 'active', verification = 'ok' WHERE id = ?").run(id);
	} finally {
		db.close();
	}
}
