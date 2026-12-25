import { clearHistoryIndex } from './history';
import { recordConsent, receivers } from './recipientConsent';
import { inTransaction } from './db';
import {
	actorOf, assertContextWritable, readLibrarySettings, readWorkspaceOverride, settingsConfigVersion, settingsViewFor,
	workspaceKeyOf,
} from './internal';
import { clearModelAuthorizationsInDb, invalidatePendingDeliveriesInDb, revokeAllGrantsInDb, revokePurposeInDb } from './grantRows';
import {
	normalizeLibrarySettings, normalizeWorkspaceOverride, validateLibraryPatch, validateWorkspacePatch,
} from './settings';
import type { MemoryV2Internal } from './internal';
import { MemoryV2Error, type MemoryV2Context, MemoryV2LibrarySettings, MemoryV2SettingsView, MemoryV2WorkspaceOverride,
} from './types';

function saveLibrary(db: import('../knowledge/sqlite').SqliteDatabase, library: MemoryV2LibrarySettings, now: number): number {
	const previous = settingsConfigVersion(db);
	const next = previous + 1;
	db.prepare(`INSERT INTO settings(scope_key, values_json, updated_at, config_version) VALUES ('library', ?, ?, ?)
		ON CONFLICT(scope_key) DO UPDATE SET values_json = excluded.values_json, updated_at = excluded.updated_at, config_version = excluded.config_version`)
		.run(JSON.stringify(library), now, next);
	return next;
}

export async function getSettings(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, workspaceKey?: string): Promise<MemoryV2SettingsView> {
	actorOf(rt, ctx);
	const current = await workspaceKeyOf(rt, ctx);
	const key = workspaceKey !== undefined ? workspaceKey : current;
	const db = await rt.db.readDb();
	const view = settingsViewFor(rt, db, key ?? null);
	if (workspaceKey === undefined && current !== null) {
		// 普通对话采用库级值，不读取工作区覆盖。
		if (ctx?.conversationKind === 'dialog') return settingsViewFor(rt, db, null);
	}
	return view;
}

export async function updateLibrarySettings(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, patch: Partial<MemoryV2LibrarySettings>): Promise<MemoryV2SettingsView> {
	actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	const validated = validateLibraryPatch(patch);
	const db = await rt.db.writeDb();
	const view = inTransaction(db, () => {
		actorOf(rt, ctx);
		const now = rt.now();
		const current = readLibrarySettings(db);
		const next = normalizeLibrarySettings({ ...current, ...validated });
		if (!next.historyEnabled) next.historyArchived = false;
		if (next.historyEnabled !== current.historyEnabled || next.historyArchived !== current.historyArchived) {
			db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('history-policy-version',?)")
				.run(String(settingsConfigVersion(db) + 1));
		}
		recordConsent(rt,db,validated);
		saveLibrary(db, next, now);
		if ((next.masterEnabled === false && current.masterEnabled === true) || validated.masterEnabled === false) {
			revokeAllGrantsInDb(db, 'master-off', now);
			invalidatePendingDeliveriesInDb(db, 'master-off', now);
			clearModelAuthorizationsInDb(db, now);
		} else {
			// 旧接收方可能仍有单次历史批次授权。显式撤权不依赖自动学习开关曾经打开。
			if (validated.extractAuthorized === false || (validated.extractEnabled === false && (current.extractEnabled || current.extractAuthorized))) {
				revokePurposeInDb(db, 'auto-extract', 'extract-disabled', now);
			}
			if (validated.consolidateAuthorized === false || (validated.consolidateEnabled === false && (current.consolidateEnabled || current.consolidateAuthorized))) {
				revokePurposeInDb(db, 'consolidate', 'consolidate-disabled', now);
			}
			if (validated.deepAuthorized === false || (validated.deepEnabled === false && (current.deepEnabled || current.deepAuthorized))) {
				revokePurposeInDb(db, 'deep', 'deep-disabled', now);
			}
		}
		return settingsViewFor(rt, db, currentWorkspaceKey);
	});
	// 事务落盘后即终止对应的实际发送，包括从记忆中心直接收回的授权。
	if (validated.historyEnabled !== undefined || validated.historyArchived !== undefined || validated.masterEnabled === false) clearHistoryIndex(rt);
	const lifetime = rt.options.lifetime;
	if (validated.masterEnabled === false) lifetime?.cancel(['extract', 'consolidate', 'deep', 'vector']);
	else {
		if (validated.localSemantic === false) lifetime?.cancel(['vector']);
		if (validated.extractAuthorized === false || validated.extractEnabled === false) lifetime?.cancel(['extract']);
		if (validated.consolidateAuthorized === false || validated.consolidateEnabled === false) lifetime?.cancel(['consolidate']);
		if (validated.historyEnabled === false || validated.historyArchived === false || validated.deepAuthorized === false || validated.deepEnabled === false) lifetime?.cancel(['deep']);
	}
	return view;
}

export async function updateWorkspaceSettings(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, workspaceKey: string, patch: MemoryV2WorkspaceOverride): Promise<MemoryV2SettingsView> {
	actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	if (!workspaceKey || workspaceKey !== currentWorkspaceKey) {
		throw new MemoryV2Error('denied', '工作区覆盖只能由当前已验证工作区的所有者设置。', { reason: 'workspace-mismatch' });
	}
	const validated = validateWorkspacePatch(patch);
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const now = rt.now();
		const previous = readWorkspaceOverride(db, workspaceKey);
		const next = normalizeWorkspaceOverride({ ...previous, ...validated });
		const version = settingsConfigVersion(db) + 1;
		db.prepare(`INSERT INTO settings(scope_key, values_json, updated_at, config_version) VALUES (?, ?, ?, ?)
			ON CONFLICT(scope_key) DO UPDATE SET values_json = excluded.values_json, updated_at = excluded.updated_at, config_version = excluded.config_version`)
			.run('workspace:' + workspaceKey, JSON.stringify(next), now, version);
		return settingsViewFor(rt, db, workspaceKey);
	});
}

export async function clearWorkspaceSettings(rt: MemoryV2Internal, ctx: MemoryV2Context | undefined, workspaceKey: string): Promise<MemoryV2SettingsView> {
	actorOf(rt, ctx);
	await assertContextWritable(rt, ctx);
	const currentWorkspaceKey = await workspaceKeyOf(rt, ctx);
	if (!workspaceKey || workspaceKey !== currentWorkspaceKey) {
		throw new MemoryV2Error('denied', '只能恢复当前工作区的继承设置。', { reason: 'workspace-mismatch' });
	}
	const db = await rt.db.writeDb();
	return inTransaction(db, () => {
		actorOf(rt, ctx);
		const now = rt.now();
		const version = settingsConfigVersion(db) + 1;
		db.prepare('DELETE FROM settings WHERE scope_key = ?').run('workspace:' + workspaceKey);
		const library = readLibrarySettings(db);
		saveLibrary(db, library, now);
		// 配置版本仍需单调递增，使旧快照失效。
		db.prepare('UPDATE settings SET config_version = MAX(config_version, ?) WHERE scope_key = ?').run(version, 'library');
		return settingsViewFor(rt, db, workspaceKey);
	});
}

export async function recheckRecipients(rt:MemoryV2Internal,ctx:MemoryV2Context) {
	const db=await rt.db.readDb();
	if(!db || !rt.options.lifetime?.accepts(undefined)) return;
	const raw=readLibrarySettings(db), effective=readLibrarySettings(db,rt);
	const patch:Partial<MemoryV2LibrarySettings>={};
	for(const key of receivers) {
		const name=(key+'Authorized') as 'deepAuthorized'|'extractAuthorized'|'consolidateAuthorized';
		if(raw[name]&&!effective[name]) patch[name]=false;
	}
	if(Object.keys(patch).length) await updateLibrarySettings(rt,ctx,patch);
}
