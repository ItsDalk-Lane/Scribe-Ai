import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ManagedSkillLibrary } from '../../skills/library/contracts';
import { parseSkillFile } from '../../skills/library/skillFormat';
import { assertSkillSharedDirectory, installSharedPackage } from '../../skills/installTarget';

export interface MemorySkillTargetSummary {
	name: string;
	description: string;
	version: string;
	editable: boolean;
}

export interface MemorySkillReviewRequest {
	mode: 'create' | 'update';
	name: string;
	content: string;
	/** 空表示库内技能目录，否则为已允许的共享目录。 */
	destination: string;
	expectedVersion?: string;
	expectedContentHash?: string;
	expectedContent?: string;
	/** 最终保存前由记忆整理服务实时复核开关、来源数量、依据与目标版本。 */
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
	list(): Promise<MemorySkillTargetSummary[]>;
	read(name: string): Promise<{ content: string; version: string } | undefined>;
	destinations(): readonly string[];
	/** 阶段5/确认前校验接收范围；共享目录必须具备完整范围审批能力。 */
	validateDestination(destination: string): Promise<void>;
	reviewAndSave(request: MemorySkillReviewRequest, signal?: AbortSignal): Promise<MemorySkillReviewResult>;
}

export type SkillPortConflictCode =
	| 'skill-version-conflict'
	| 'skill-conflict'
	| 'target-conflict'
	| 'invalid-draft'
	| 'invalidated'
	| 'disabled'
	| 'expired'
	| 'save-cancelled'
	| 'conflict';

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
 * 把技能建议接入项目现有的技能审核与保存流程：
 * 新建走 previewDraft/install（或共享目录安装），更新走带预期原文校验的 saveFile。
 * 这里不会绕过审核弹窗直接落盘；最终保存回调会重新校验目标名称、版本、接收范围、
 * 实时权限/来源以及审核后的最终草稿。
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
	async function recheckUpdate(request: MemorySkillReviewRequest): Promise<{ current: string; version: string }> {
		const row = await info(request.name);
		if (!row || row.error) throw new MemorySkillPortConflictError('skill-conflict', '目标技能不存在或不可编辑。');
		if (row.source.kind === 'builtin') throw new MemorySkillPortConflictError('skill-conflict', '内置技能不能更新。');
		const current = await library.readFile(request.name, 'SKILL.md');
		const currentVersion = row.revision ?? sha256(current);
		if (request.expectedVersion !== undefined && currentVersion !== request.expectedVersion) {
			throw new MemorySkillPortConflictError('skill-version-conflict', '技能版本已变化。');
		}
		if (request.expectedContentHash !== undefined && sha256(current) !== request.expectedContentHash) {
			throw new MemorySkillPortConflictError('skill-version-conflict', '技能说明已变化。');
		}
		if (request.expectedContent !== undefined && current !== request.expectedContent) {
			throw new MemorySkillPortConflictError('skill-version-conflict', '技能原文已变化。');
		}
		return { current, version: currentVersion };
	}
	return {
		async list() {
			const rows = await library.list({ withRevisions: true });
			return rows.map(row => ({
				name: row.name,
				description: row.description,
				version: row.revision ?? '',
				editable: row.source.kind !== 'builtin' && !row.error,
			}));
		},
		async read(name) {
			let row: Awaited<ReturnType<typeof info>>;
			try { row = await info(name); } catch { return undefined; }
			if (!row || row.error) return undefined;
			let content: string;
			try { content = await library.readFile(name, 'SKILL.md'); } catch { return undefined; }
			return { content, version: row.revision ?? sha256(content) };
		},
		destinations,
		validateDestination,
		async reviewAndSave(request, signal) {
			const controller = signal ?? new AbortController().signal;
			const assertLive = () => {
				if (controller.aborted) throw new MemorySkillPortConflictError('save-cancelled', '已取消保存。');
			};
			assertLive();
			const allowed = destinations();
			if (request.mode === 'update' && request.destination) {
				throw new MemorySkillPortConflictError('target-conflict', '更新既有技能只能保存到技能库。');
			}
			await validateDestination(request.destination);
			if (request.mode === 'update') await recheckUpdate(request);
			assertLive();
			let savedName = request.name;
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
				// 最终落盘前再次核对实时权限、来源、数量和目标版本，避免审核期间撤权/删来源/换目标仍保存。
				await request.validateBeforeSave?.({ content: text, destination });
				assertLive();
				try {
					if (request.mode === 'update') {
						const latest = await recheckUpdate(request);
						assertLive();
						savedName = await library.saveFile(request.name, 'SKILL.md', text, latest.current);
						try {
							savedContent = await library.readFile(savedName, 'SKILL.md');
						} catch {
							savedContent = text;
						}
					} else {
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
							savedName = request.name;
						} finally {
							library.discard(preview);
						}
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