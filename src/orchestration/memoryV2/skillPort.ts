import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ManagedSkillLibrary } from '../../skills/library/contracts';
import { parseSkillFile } from '../../skills/library/skillFormat';
import { assertSkillSharedDirectory, installSharedPackage } from '../../skills/installTarget';

export interface MemorySkillReviewRequest {
	mode: 'create';
	name: string;
	content: string;
	/** 空表示库内技能目录，否则为已允许的共享目录。 */
	destination: string;
	/** 最终保存前实时复核授权、整理任务及其依据。 */
	validateBeforeSave?: (input: { content: string; destination: string }) => Promise<void>;
}

export interface MemorySkillReviewResult {
	saved: boolean;
	name?: string;
	version?: string;
	/** 审核流程最终实际落盘的内容；记录必须与实际一致。 */
	content?: string;
}

/** 既有技能审核与保存流程的最小接入接口。 */
export interface MemorySkillDraftReview {
	draft(content: string, save: (text: string, target?: string) => Promise<void>, signal: AbortSignal, roots: string[]): Promise<boolean>;
}

export interface MemorySkillPort {
	/** 确认前校验接收范围；共享目录必须具备完整范围审批能力。 */
	validateDestination(destination: string): Promise<void>;
	reviewAndSave(request: MemorySkillReviewRequest, signal?: AbortSignal): Promise<MemorySkillReviewResult>;
}

export type SkillPortConflictCode =
	| 'skill-version-conflict'
	| 'skill-conflict'
	| 'target-conflict'
	| 'invalid-draft'
	| 'save-cancelled';

export class MemorySkillPortConflictError extends Error {
	constructor(public readonly code: SkillPortConflictCode, message: string) {
		super(message);
		this.name = 'MemorySkillPortConflictError';
	}
}

function sha256(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

function conflictFromLibraryError(error: unknown): unknown {
	if (error instanceof MemorySkillPortConflictError) return error;
	const message = error instanceof Error ? error.message : String(error);
	if (/已.*修改|已变化|已改变|changed|replaced|stale/u.test(message)) {
		return new MemorySkillPortConflictError('skill-version-conflict', '技能已被修改，请重新生成建议。');
	}
	if (/已存在|already exists|同名|conflict/u.test(message)) {
		return new MemorySkillPortConflictError('skill-conflict', '技能名称或来源发生冲突。');
	}
	return error;
}

function assertDraftIdentity(content: string, targetName: string): void {
	if (typeof content !== 'string' || !content.trim()) {
		throw new MemorySkillPortConflictError('invalid-draft', '审核草稿不能为空。');
	}
	try {
		const parsed = parseSkillFile(content, targetName);
		if (parsed.frontmatter.name !== targetName) {
			throw new MemorySkillPortConflictError('target-conflict', '审核草稿不能修改目标技能名称。');
		}
	} catch (error) {
		if (error instanceof MemorySkillPortConflictError) throw error;
		throw new MemorySkillPortConflictError('invalid-draft', '审核草稿格式无效或修改了目标技能名称。');
	}
}

/**
 * 记忆只提交新技能建议。审核后再次核对目标名称、范围、授权和依据，
 * 由技能库处理同名冲突与安装，已有技能不在这里更新。
 */
export function createMemorySkillPort(options: {
	library: ManagedSkillLibrary;
	review: MemorySkillDraftReview;
	sharedDirectories?: () => readonly string[];
	/** 供共享目录路径安全检查使用；未配置时只允许保存到本地技能库。 */
	vaultRoot?: string;
	configDir?: string;
	/** 技能保存通知，生产接入用于刷新技能列表。 */
	onChanged?: () => void;
}): MemorySkillPort {
	const { library, review } = options;
	const destinations = () => options.sharedDirectories?.() ?? [];
	async function info(name: string) {
		const rows = await library.list({ withRevisions: true });
		return rows.find(row => row.name === name);
	}
	async function versionOf(name: string, content: string): Promise<string> {
		const row = await info(name).catch(() => undefined);
		return row?.revision ?? sha256(content);
	}
	async function validateDestination(destination: string): Promise<void> {
		if (!destination) return;
		if (!options.vaultRoot || !options.configDir || !options.sharedDirectories) {
			throw new MemorySkillPortConflictError('target-conflict', '共享目录未配置审批与范围检查，仅支持保存到本地技能库。');
		}
		const allowed = destinations();
		if (!allowed.includes(destination)) {
			throw new MemorySkillPortConflictError('target-conflict', '接收范围不在允许的共享目录中。');
		}
		try {
			await assertSkillSharedDirectory(destination, options.vaultRoot, options.configDir);
		} catch (error) {
			throw new MemorySkillPortConflictError('target-conflict', error instanceof Error ? error.message : '共享目录位置无效。');
		}
	}
	return {
		validateDestination,
		async reviewAndSave(request, signal) {
			const controller = signal ?? new AbortController().signal;
			const assertLive = () => {
				if (controller.aborted) throw new MemorySkillPortConflictError('save-cancelled', '已取消保存。');
			};
			assertLive();
			const allowed = destinations();
			await validateDestination(request.destination);
			assertLive();
			const savedName = request.name;
			let savedContent = request.content;
			let committed = false;
			const saved = await review.draft(request.content, async (text, target) => {
				assertLive();
				const destination = target ?? '';
				if (destination !== request.destination) {
					throw new MemorySkillPortConflictError('target-conflict', '接收范围与确认时不一致。');
				}
				assertDraftIdentity(text, request.name);
				await validateDestination(destination);
				assertLive();
				// 最终落盘前再次核对实时权限、来源、证据及任务状态，避免审核期间撤权/删来源/换目标仍保存。
				await request.validateBeforeSave?.({ content: text, destination });
				assertLive();
				try {
					const preview = await library.previewDraft(text);
					try {
						if (preview.name !== request.name) {
							throw new MemorySkillPortConflictError('target-conflict', '审核草稿不能修改目标技能名称。');
						}
						if (preview.status !== 'new') throw new MemorySkillPortConflictError('skill-conflict', '技能名称已被占用。');
						assertLive();
						if (destination) {
							const pkg = library.previewPackage(preview);
							await installSharedPackage(pkg, destination, () => [...destinations()], controller);
							const mainFile = pkg.files.find(file => file.path === 'SKILL.md');
							savedContent = mainFile ? new TextDecoder().decode(mainFile.data) : text;
							try { savedContent = await readFile(join(destination, request.name, 'SKILL.md'), 'utf8'); } catch { /* 保留安装包内容作为回执。 */ }
						} else {
							assertLive();
							await library.install(preview, controller);
							try { savedContent = await library.readFile(request.name, 'SKILL.md'); } catch { savedContent = text; }
						}
					} finally {
						library.discard(preview);
					}
					committed = true;
					options.onChanged?.();
				} catch (error) {
					throw conflictFromLibraryError(error);
				}
			}, controller, [...allowed]);
			if (!saved) return { saved: false };
			if (!committed) throw new MemorySkillPortConflictError('invalid-draft', '审核流程未提交最终保存。');
			return { saved: true, name: savedName, version: await versionOf(savedName, savedContent), content: savedContent };
		},
	};
}
