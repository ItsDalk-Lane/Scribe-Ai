import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { App, FileSystemAdapter } from 'obsidian';
import { createSkillLibrary } from '../../skills/library';
import { checkDependency } from '../../skills/library/dependencies';
import type { ImportPreview } from '../../skills/library/contracts';
import { createLiveSkillCache, discoverLiveSkills, skillDirectory, skillNotePaths, skillScope, skillText } from '../../skills/discovery';
import type { DiscoveredSkill, SkillScanIssue } from '../../skills/discovery';
import { installSharedPackage } from '../../skills/installTarget';
import { skillReadDigest } from '../../skills/readReceipt';
import type { SkillReadReceipt } from '../../skills/readReceipt';
import type { NoteRef, ScribeSettings } from '../../types';
import { normalizeSkillSettings } from '../settings/defaults';
import { isWithinPath } from '../../tools/support/pathUtils';

export const INSTALLER_ID = 'scribe:skill-installer';
const installerGuide = 'Help the user list official curated skills or install an official curated skill or a specified skill directory from a public GitHub repository. Use list_curated_skills to list curated skills and install_skill to install one. Pass a repository directory URL or curated skill name; the installation preview lets the user choose where to save it.';
export interface SkillReviewActions {
	draft(content: string, save: (text: string, target?: string) => Promise<void>, signal: AbortSignal, roots: string[]): Promise<boolean>;
	install(preview: ImportPreview, save: (target?: string) => Promise<void>, signal: AbortSignal, roots: string[]): Promise<boolean>;
}

async function waitForSkillReview(work: ((active: boolean) => void) | undefined, signal: AbortSignal, review: () => Promise<boolean>) {
	work?.(false);
	try {
		return await review();
	} finally {
		if (!signal.aborted) work?.(true);
	}
}

export function createSkillRegistry(app: App, settings: ScribeSettings, save: () => Promise<void>, review: SkillReviewActions,
	mcpConnected?: (name: string) => boolean) {
	const cwd = (app.vault.adapter as FileSystemAdapter).getBasePath();
	const pluginVersion = (id: string) => {
		const plugins = (app as App & { plugins?: { enabledPlugins?: Set<string>; manifests?: Record<string, { version: string }> } }).plugins;
		return plugins?.enabledPlugins?.has(id) ? plugins.manifests?.[id]?.version : undefined;
	};
	const library = createSkillLibrary(cwd, { pluginVersion, mcpConnected });
	const options = () => settings.skillSettings ??= normalizeSkillSettings();
	const listeners = new Set<() => void>();
	let budget: { listed?: number; shortened: boolean; omitted: string[] } = { shortened: false, omitted: [] as string[] };
	const notify = () => listeners.forEach((listener) => listener());
	const scope = (refs?: NoteRef[], activeNote = app.workspace?.getActiveFile?.()?.path) => skillScope(refs, activeNote);
	const notePaths = (refs?: NoteRef[], activeNote = app.workspace?.getActiveFile?.()?.path) => skillNotePaths(refs, activeNote);
	const cache = createLiveSkillCache();
	async function inspect(refs?: NoteRef[], activeNote?: string, folders = scope(refs, activeNote)) {
		const prefs = options();
		const issues: SkillScanIssue[] = [];
		const [managed, live] = await Promise.all([
			library.list().catch((error: unknown) => {
				issues.push({ path: library.directory, reason: error instanceof Error ? error.message : '无法读取技能库。' });
				return [];
			}),
			discoverLiveSkills(cwd, app.vault.configDir, folders, prefs.sharedDirectories, new Set(prefs.disabledIds), { cache, issues }).catch((error: unknown) => {
				issues.push({ path: cwd, reason: error instanceof Error ? error.message : '无法扫描技能目录。' });
				return [];
			}),
		]);
		for (const skill of managed) if (skill.error) issues.push({ path: skill.path, reason: skill.error });
		const labels = { builtin: '内置', agent: 'Agent 创建', system: '系统导入', local: '本地', github: 'GitHub' };
		const local: DiscoveredSkill[] = managed.filter((item) => !item.error).map((s) => ({
			id: s.path, name: s.name, managed: s.name, description: s.description, sourceLabel: labels[s.source.kind], sourceKind: s.source.kind,
			displayName: s.displayName, defaultPrompt: s.defaultPrompt,
			enabled: s.enabled, manual: s.userInvocable, implicit: s.allowImplicit, paths: s.paths, dependencies: s.dependencies,
		}));
		const ids = new Set(local.map((item) => item.id));
		const items: DiscoveredSkill[] = [...local, ...live.filter((item) => !ids.has(item.id)), {
			id: INSTALLER_ID, name: 'skill-installer', description: 'Install skills from the official curated list or a public GitHub repository.',
			sourceLabel: '聊天安装入口', sourceKind: 'installer', enabled: true, manual: true, implicit: false,
		}];
		return { items, issues };
	}
	async function list(refs?: NoteRef[], activeNote?: string, folders?: string[]) {
		return (await inspect(refs, activeNote, folders)).items;
	}
	async function readSource(skill: DiscoveredSkill, file: string): Promise<string> {
		if (skill.id === INSTALLER_ID) {
			if (file !== 'SKILL.md') throw new Error('The installer entry has no companion files.');
			return installerGuide;
		}
		return skill.managed ? library.readFile(skill.managed, file) : skillText(skillDirectory(skill), file);
	}
	async function modelText(skill: DiscoveredSkill, file: string, source: string, ignoreMcp = false, legacy = false): Promise<string> {
		if (file !== 'SKILL.md' || skill.id === INSTALLER_ID) return source;
		const statuses = await Promise.all((skill.dependencies ?? []).map(async (dependency) => {
			const status = await checkDependency(dependency, { pluginVersion, mcpConnected: ignoreMcp ? undefined : mcpConnected });
			if (legacy) return skill.managed ? `${status.name}：${status.detail}` : `外部工具服务 ${status.name} ${status.ready ? '已连接' : '尚未连接'}。`;
			const detail = dependency.type === 'mcp' && status.ready ? 'connected'
				: status.detail === '未发现所需工具' ? 'required tool not found' : status.detail;
			return skill.managed ? `${status.name}: ${detail}` : `External tool service ${status.name} is ${status.ready ? 'connected' : 'not connected'}.`;
		}));
		return statuses.length ? source + (legacy ? '\n\n当前依赖状态\n' : '\n\nCurrent dependency status\n') + statuses.join('\n') : source;
	}
	async function sharedDirectory(path: string) {
		const actual = await realpath(path);
		const config = join(await realpath(cwd), app.vault.configDir);
		const canonicalConfig = await realpath(config).catch(() => config);
		if (isWithinPath(config, actual) || isWithinPath(canonicalConfig, actual)) throw new Error('请选择 Obsidian 配置目录以外的技能文件夹。');
		return actual;
	}
	async function commit(preview: ImportPreview, signal: AbortSignal, target?: string, checkAccess?: () => void) {
		signal.throwIfAborted();
		if (target) {
			await sharedDirectory(target);
			await installSharedPackage(library.previewPackage(preview), target, () => options().sharedDirectories, signal, checkAccess);
		}
		else await library.install(preview, signal, checkAccess);
		notify();
	}
	return {
		library, scope, notePaths, inspect, list, options, notify, sharedDirectory,
		subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
		budgetStatus: () => budget,
		reportBudget(next: typeof budget) {
			if (JSON.stringify(next) !== JSON.stringify(budget)) { budget = next; notify(); }
		},
		async setEnabled(id: string, enabled: boolean) {
			if (id === INSTALLER_ID) throw new Error('这是聊天安装入口。');
			const managed = (await library.list()).find((s) => s.path === id);
			if (managed) await library.setEnabled(managed.name, enabled);
			else {
				const prefs = options();
				const previous = prefs.disabledIds;
				const next = [...new Set(enabled ? previous.filter((x) => x !== id) : [...previous, id])];
				prefs.disabledIds = next;
				try { await save(); }
				catch (error) {
					if (options().disabledIds === next) options().disabledIds = previous;
					throw error;
				}
			}
			notify();
		},
		isCreator(skill: DiscoveredSkill) {
			return skill.managed === 'skill-creator' && skill.sourceKind === 'builtin';
		},
		async read(skill: DiscoveredSkill, file = 'SKILL.md'): Promise<string> {
			return modelText(skill, file, await readSource(skill, file));
		},
		async readForCall(skill: DiscoveredSkill, file: string) {
			const source = await readSource(skill, file);
			return { source, text: await modelText(skill, file, source) };
		},
		async readRecorded(receipt: SkillReadReceipt, folders: string[]): Promise<string> {
			const skill = (await list([], '', folders)).find((s) => s.enabled && s.id === receipt.id && (!receipt.name || s.name === receipt.name));
			if (!skill) throw new Error('Skill is disabled or outside the current authorized scope.');
			const source = await readSource(skill, receipt.file);
			// 老记录的摘要包含依赖提示。新记录按原文件核对，不受之后依赖状态变化影响。
			const matches = receipt.fileDigest !== undefined
				? skillReadDigest(source) === receipt.fileDigest
				: skillReadDigest(await modelText(skill, receipt.file, source, true, false)) === receipt.digest
					|| skillReadDigest(await modelText(skill, receipt.file, source, true, true)) === receipt.digest;
			if (!matches) throw new Error('Skill file has changed.');
			return source;
		},
		async propose(content: string, signal: AbortSignal, work?: (active: boolean) => void, checkAccess?: () => void) {
			const saved = await waitForSkillReview(work, signal, () => review.draft(content, async (text, target) => {
				const preview = await library.previewDraft(text);
				try {
					if (!target && preview.status !== 'new') throw new Error('A skill with this name already exists; rename the draft before saving.');
					await commit(preview, signal, target, checkAccess);
				} finally { library.discard(preview); }
			}, signal, [...options().sharedDirectories]));
			return saved ? 'Skill draft saved.' : 'User cancelled; draft was not installed.';
		},
		async install(source: string, signal: AbortSignal, work?: (active: boolean) => void, checkOutbound?: () => void, checkAccess?: () => void) {
			const stack = /^mcode-stack(?:\/(ronny|jiachen|req-tpm|youfang))?$/u.exec(source);
			const url = stack ? `https://github.com/MiniMax-AI/mcode-stack/tree/main/stacks/${stack[1] ?? 'ronny'}`
				: /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(source)
				? 'https://github.com/openai/skills/tree/main/skills/.curated/' + source : source;
			const preview = await library.previewGithub(url, signal, checkOutbound);
			try {
				const saved = await waitForSkillReview(work, signal,
					() => review.install(preview, (target) => commit(preview, signal, target, checkAccess), signal, [...options().sharedDirectories]));
				return saved ? `Installed ${preview.name}.` : 'User cancelled installation.';
			} finally { library.discard(preview); }
		},
		creatorPath: join(library.directory, 'skill-creator', 'SKILL.md'),
	};
}

export type SkillRegistry = ReturnType<typeof createSkillRegistry>;
