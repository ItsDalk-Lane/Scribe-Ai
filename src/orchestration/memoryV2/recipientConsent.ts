import { normalizeRecipientBinding } from './grants';
import { sha256 } from './scope';
import type { MemoryV2Internal } from './internal';
import type { SqliteDatabase } from '../knowledge/sqlite';
import type { MemoryV2LibrarySettings, MemoryV2RecipientBinding } from './types';

export const receivers = ['deep','extract','consolidate'] as const;
type Receiver = typeof receivers[number];
export type Routes = Record<Receiver,MemoryV2RecipientBinding|undefined>;
export function routeDigest(input?:MemoryV2RecipientBinding) {
	const value = normalizeRecipientBinding(input);
	return value && sha256(JSON.stringify([value.providerId,value.model,value.protocol,value.baseUrl,value.fingerprint]));
}
// 共享的是当前整理通道的摘要。另一个进程仍持有旧设置时不能领取下一批资料。
export function organizerKey(route?:MemoryV2RecipientBinding,paused=false,skills=false) {
	return sha256(JSON.stringify([routeDigest(route)??null,paused,skills]));
}

export function currentRoute(rt:MemoryV2Internal, purpose:Receiver) {
	try {
		const o = rt.options;
		if (o.destinations) return routeDigest(o.destinations()[purpose]);
		return routeDigest(purpose==='deep' ? o.deep?.resolveReceiver?.() : o.background?.resolveReceiver?.());
	} catch { return undefined; }
}

// 授权与实际接收方摘要同事务落盘，不能把已有开关应用于新地址。暂停不改变身份。
export function recordConsent(rt:MemoryV2Internal,db:SqliteDatabase,patch:Partial<MemoryV2LibrarySettings>) {
	if (!rt.options.lifetime && patch.masterEnabled!==false) return;
	for(const key of ['deep'] as const) {
		const value=patch[`${key}Authorized`];
		if(value===undefined && patch.masterEnabled!==false) continue;
		const id='consent:'+key;
		const digest=patch.masterEnabled!==false && value && currentRoute(rt,key);
		if(digest) db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(id,digest);
		else db.prepare('DELETE FROM meta WHERE key=?').run(id);
	}
}

export function checkConsent(rt:MemoryV2Internal,db:SqliteDatabase,settings:MemoryV2LibrarySettings) {
	if (!rt.options.lifetime) return settings;
	for (const key of ['deep'] as const) {
		const name=`${key}Authorized` as const;
		if(!settings[name]) continue;
		const row=db.prepare('SELECT value FROM meta WHERE key=?').get('consent:'+key) as {value?:string}|undefined;
		if(!row?.value || row.value!==currentRoute(rt,key)) settings[name]=false;
	}
	return settings;
}
