import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import type { NoteRef, RunContext, SavedRun, ToolContext } from '../../types';
import { normalizeVaultRelativePath, resolveToolPath } from '../../tools/support/pathUtils';
import { createPermissionPolicy } from '../policies/permissions';
import { wasSharedRef } from '../runResume';
import { isCachedImagePath } from '../storage/paths';

export const dialogAttachmentList = 'conversation-attachments';

type AttachmentScope = Pick<RunContext, 'task' | 'permissions' | 'signal'>;
type HistoricalAnalysis = (scope: AttachmentScope, ref: NoteRef) => Promise<string | undefined>;

export interface DialogAttachmentAccess {
	entries: ReadonlyMap<string, NoteRef>;
	open(ref: NoteRef, signal: AbortSignal): Promise<AttachmentScope>;
	analyze?: HistoricalAnalysis;
}

export function dialogAttachmentLabel(ref: NoteRef): string {
	if (ref.pastedImage) return 'Attached image ' + basename(ref.path);
	return isAbsolute(ref.path) ? basename(ref.path) : ref.path;
}

export function createDialogAttachments(ctx: RunContext, configDir: string, runs: readonly SavedRun[],
	analyze?: HistoricalAnalysis): DialogAttachmentAccess | undefined {
	const conversationId = ctx.task.request.conversationId;
	const entries = new Map<string, NoteRef>();
	const seen = new Set<string>();
	for (const { request, state } of runs) {
		if (request.conversationKind !== 'dialog' || request.conversationId !== conversationId
			|| !state.messages.some(({ role }) => role === 'user')) continue;
		// Other attachments in an interjection already had to fit the active turn's scope.
		const pastedDuringTurn: NoteRef[] = state.messages.flatMap(({ role, id, imageRefs }) => role === 'user' && id?.startsWith('steer:')
			? (imageRefs ?? []).flatMap(({ kind, path }) => kind === 'pasted' ? [{ path, pastedImage: true as const }] : []) : []);
		for (const ref of [...request.refs, ...pastedDuringTurn]) {
			if (ref.kind === 'folder' || !wasSharedRef(ref)) continue;
			if (ref.pastedImage) {
				if (!isCachedImagePath(ref.path, conversationId)) continue;
			} else if (!isAbsolute(ref.path)) {
				const path = normalizeVaultRelativePath(ref.path);
				if (!path || path === configDir || path.startsWith(configDir + '/')
					|| path === '.scribe-ai' || path.startsWith('.scribe-ai/')) continue;
			}
			const key = JSON.stringify([ref.path, ref.lines, Boolean(ref.pastedImage)]);
			if (seen.has(key)) continue;
			seen.add(key);
			entries.set(`conversation-attachment:${entries.size + 1}`, ref);
		}
	}
	if (!entries.size) return;
	return {
		entries, analyze,
		async open(ref, signal) {
			signal.throwIfAborted();
			const task = { ...ctx.task, request: { ...ctx.task.request, refs: [ref] } };
			const permissions = await createPermissionPolicy(ctx.cwd, configDir, [ref], () => false, undefined, false,
				undefined, undefined, true);
			permissions.canSendOutbound = () => ctx.permissions.canSendOutbound();
			const expected = resolve(await realpath(ctx.cwd), ref.path);
			// Pasted images are the one private asset explicitly owned by this conversation.
			if (ref.pastedImage && isCachedImagePath(ref.path, conversationId)) {
				const allowed = permissions.canRead.bind(permissions);
				const requested = resolve(ctx.cwd, ref.path);
				permissions.canRead = (path) => path === requested || path === expected || allowed(path);
			}
			const source = { cwd: ctx.cwd, signal, task, permissions } satisfies Pick<ToolContext, 'cwd' | 'signal' | 'task' | 'permissions'>;
			const target = await resolveToolPath(source, ref.path, 'read');
			if (target.absolutePath !== expected || !target.stat?.isFile() || target.stat.nlink !== 1) {
				throw new Error('The historical attachment moved or is no longer a regular file; please re-attach it.');
			}
			return { task, permissions, signal };
		},
	};
}
