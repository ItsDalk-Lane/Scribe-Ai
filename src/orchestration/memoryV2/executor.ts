import { randomUUID } from 'node:crypto';
import { clearInterval, setInterval } from 'node:timers';
import type { SqliteDatabase } from '../knowledge/sqlite';
import { inTransaction } from './db';

// 同一 PID 下的另一个窗口可能加载了独立模块。只有在本实例已结束、
// 但清理数据库时连接恰好关闭的情况下，才可确认同一进程的旧执行者已退出。
const released = new Set<string>();

function alive(owner:string, pid:number) {
	if (pid===process.pid) return !released.has(owner);
	if (!Number.isSafeInteger(pid) || pid<=0) return true;
	try { process.kill(pid,0); return true; }
	catch(error) { return (error as NodeJS.ErrnoException).code!=='ESRCH'; }
}

/** 不持有跨异步边界的事务。即使续租超时，活着的持有者也必须先结束本地工作。 */
export function takeExecutor(db:SqliteDatabase, stage:string, clock:()=>number, duration:number, abort:()=>void) {
	const token = randomUUID();
	const row = inTransaction(db,()=>{
		const current = db.prepare('SELECT * FROM executor WHERE id=1').get()!;
		if (typeof current.owner==='string' && alive(current.owner, Number(current.pid))) return;
		if (typeof current.owner==='string') released.delete(current.owner);
		return db.prepare(`UPDATE executor SET owner=?,pid=?,generation=generation+1,stage=?,expires=?,cancelled=0
			WHERE id=1 RETURNING generation,configuration`).get(token,process.pid,stage,clock()+duration);
	});
	if (!row) return;
	const generation = Number(row.generation);
	const config = Number(row.configuration);
	const where = 'id=1 AND owner=? AND generation=? AND configuration=? AND cancelled=0 AND expires>?';
	let stopped=false;
	const valid = () => !stopped && !!db.prepare('SELECT 1 FROM executor WHERE '+where).get(token,generation,config,clock());
	const timer = setInterval(()=>{
		if (stopped) return;
		try {
			const now=clock();
			if (db.prepare('UPDATE executor SET expires=? WHERE '+where).run(now+duration,token,generation,config,now).changes) return;
		} catch { /* 连接或租约失效 */ }
		stopped=true;
		abort();
	}, Math.max(5,Math.min(1000,Math.floor(duration/3))));
	timer.unref();
	return {
		valid,
		stage(name:string) {
			return !!db.prepare('UPDATE executor SET stage=? WHERE '+where).run(name,token,generation,config,clock()).changes;
		},
		release() {
			stopped=true;
			clearInterval(timer);
			try {
				db.prepare('UPDATE executor SET owner=NULL,pid=NULL,stage=NULL,expires=NULL WHERE id=1 AND owner=? AND generation=?').run(token,generation);
			} catch { released.add(token); }
		},
	};
}
