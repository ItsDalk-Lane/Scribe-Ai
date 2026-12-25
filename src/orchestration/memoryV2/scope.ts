import { createHash } from 'node:crypto';
import { stat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Workspace } from '../workspace';
import { MemoryV2Error, type MemoryV2WorkspaceBinding } from './types';

export const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export async function libraryIdForVault(vaultRoot: string): Promise<string> {
	let root: string;
	try {
		root = await realpath(vaultRoot);
		if (!(await stat(root)).isDirectory()) throw new Error('not-directory');
	} catch {
		throw new MemoryV2Error('workspace-unavailable', '当前笔记库根目录不可用。');
	}
	return sha256('scribe-memory-v2-library\0' + root);
}

export interface ResolveWorkspaceOptions {
	vaultRoot: string;
	ownerContext: string;
	deviceBinding?: string;
	workspace?: Workspace;
	libraryId?: string;
	verifyWorkspace?: (workspace: Workspace) => Promise<boolean> | boolean;
}

/** 解析并核验工作区：只按真实目录与设备绑定建立稳定编号，失效目录不回退库根。 */
export async function resolveWorkspaceBinding(options: ResolveWorkspaceOptions): Promise<MemoryV2WorkspaceBinding> {
	const libraryId = options.libraryId ?? await libraryIdForVault(options.vaultRoot);
	const deviceBinding = options.deviceBinding ?? options.ownerContext;
	let vaultReal: string;
	try { vaultReal = await realpath(options.vaultRoot); } catch { throw new MemoryV2Error('workspace-unavailable', '当前笔记库根目录不可用。'); }
	const workspace = options.workspace;
	if (!workspace || workspace.mode === 'vault') {
		if (workspace?.path && workspace.path !== options.vaultRoot) {
			const real = await realpath(workspace.path).catch(() => undefined);
			if (!real || real !== vaultReal) throw new MemoryV2Error('workspace-unavailable', '库根工作区与当前笔记库不一致。');
		}
		return {
			key: sha256('scribe-memory-v2-workspace\0' + JSON.stringify(['vault-root', libraryId, vaultReal, deviceBinding])),
			kind: 'vault-root', canonicalPath: vaultReal, deviceBinding, libraryId,
		};
	}
	if (!isAbsolute(workspace.path)) throw new MemoryV2Error('workspace-unavailable', '工作区必须是真实绝对目录。');
	if (workspace.device !== undefined && workspace.device !== deviceBinding) {
		throw new MemoryV2Error('workspace-unavailable', '此工作区由另一台设备或本地身份选择。');
	}
	if (options.verifyWorkspace && !await options.verifyWorkspace(workspace)) {
		throw new MemoryV2Error('workspace-unavailable', '工作区信任校验未通过。');
	}
	let canonical: string;
	try {
		canonical = await realpath(workspace.path);
		if (!(await stat(canonical)).isDirectory()) throw new Error('not-directory');
	} catch {
		throw new MemoryV2Error('workspace-unavailable', '原工作区目录不存在、无法访问或真实位置已变化。');
	}
	return {
		key: sha256('scribe-memory-v2-workspace\0' + JSON.stringify(['directory', libraryId, canonical, deviceBinding])),
		kind: 'directory', canonicalPath: canonical, deviceBinding, libraryId,
	};
}

/** 本对话键包含会话编号及其原有绑定；普通对话不强加目录。 */
export function conversationScopeKey(conversationId: string, bindingWorkspaceKey: string | null | undefined): string {
	return sha256('scribe-memory-v2-conversation\0' + JSON.stringify([conversationId, bindingWorkspaceKey ?? null]));
}

export function taskScopeKey(conversationKey: string, taskId: string, targetVersion: string): string {
	return sha256('scribe-memory-v2-task\0' + JSON.stringify([conversationKey, taskId, targetVersion]));
}

/** 目标任务版本：绑定真实请求中影响目标的完整相关字段，不包含时间、随机号或临时候选。 */
export function targetVersionOf(request: {
	instruction: string;
	refs?: unknown[];
	approvedPlanTaskId?: string;
	approvedPlanMode?: string;
	approvedPlanRevision?: string;
	revisesPlanTaskId?: string;
	intent?: string;
	conversationKind?: string;
	target?: unknown;
	goalRound?: unknown;
	automation?: unknown;
	selection?: unknown;
	reviewMaterial?: string;
	subagentCallerTaskId?: string;
	conversationSource?: unknown;
	subagentNotice?: unknown;
	knowledgeLookup?: unknown;
	chatQuotes?: unknown[];
	instructionText?: string;
}): string {
	const refs = Array.isArray(request.refs)
		? request.refs.map((item) => {
			if (!item || typeof item !== 'object') return null;
			const ref = item as { path?: unknown; kind?: unknown; lines?: unknown; pastedImage?: unknown; addedExternal?: unknown };
			return [typeof ref.path === 'string' ? ref.path : null, ref.kind ?? null, Array.isArray(ref.lines) ? ref.lines : null,
				ref.pastedImage === true, ref.addedExternal === true];
		})
		: null;
	const target = request.target && typeof request.target === 'object'
		? (() => { const value = request.target as { kind?: unknown; id?: unknown; label?: unknown }; return [value.kind ?? null, value.id ?? null, value.label ?? null]; })()
		: null;
	const selection = request.selection && typeof request.selection === 'object'
		? (() => { const value = request.selection as { path?: unknown; title?: unknown; text?: unknown; lines?: unknown }; return [value.path ?? null, value.title ?? null, value.text ?? null, value.lines ?? null]; })()
		: null;
	const conversationSource = request.conversationSource && typeof request.conversationSource === 'object'
		? (() => { const value = request.conversationSource as { conversationId?: unknown; title?: unknown; sideChat?: unknown; sideChatId?: unknown }; return [value.conversationId ?? null, value.title ?? null, value.sideChat === true, value.sideChatId ?? null]; })()
		: null;
	const subagentNotice = request.subagentNotice && typeof request.subagentNotice === 'object'
		? (() => { const value = request.subagentNotice as { id?: unknown; agentId?: unknown; kind?: unknown }; return [value.id ?? null, value.agentId ?? null, value.kind ?? null]; })()
		: null;
	const knowledgeLookup = request.knowledgeLookup && typeof request.knowledgeLookup === 'object'
		? (() => { const value = request.knowledgeLookup as { query?: unknown; mode?: unknown; limit?: unknown }; return [value.query ?? null, value.mode ?? null, value.limit ?? null]; })()
		: null;
	return sha256('scribe-memory-v2-target\0' + JSON.stringify([
		typeof request.instruction === 'string' ? request.instruction.trim() : '',
		refs,
		request.approvedPlanTaskId ?? null,
		request.approvedPlanMode ?? null,
		request.approvedPlanRevision ?? null,
		request.revisesPlanTaskId ?? null,
		request.intent ?? null,
		request.conversationKind ?? null,
		target,
		request.goalRound === true,
		request.automation === true,
		selection,
		request.reviewMaterial ?? null,
		request.subagentCallerTaskId ?? null,
		conversationSource,
		subagentNotice,
		knowledgeLookup,
		Array.isArray(request.chatQuotes) ? request.chatQuotes : null,
		request.instructionText ?? null,
	]));
}
