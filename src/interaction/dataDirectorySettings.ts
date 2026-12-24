import { tr } from './locales/translate';
import { lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Notice, Setting } from 'obsidian';
import type ScribeAiPlugin from '../main';
import { openSystemDirectory } from './openSystemDirectory';
import { clearSpillFiles, sweepSpillFiles } from '../tools/support/spillCleanup';
import { retainedImagePaths } from '../orchestration/storage/retainedImages';
import { conversationIdPattern } from '../orchestration/storage/paths';
import { uiText } from './uiText';

const RETENTION_DAYS = [7, 30, 90, 180, 0] as const;

function cacheIdle(plugin: ScribeAiPlugin) {
	const { orchestration, mediaVideos, tools } = plugin.services;
	return !orchestration.sessions.isBusy() && !tools.shellJobs.hasActiveCache() && !mediaVideos?.hasActiveCache();
}

async function maintainIndexes(plugin: ScribeAiPlugin, current: () => boolean) {
	const { communication, orchestration } = plugin.services;
	// 可重建的公共目录、历史排序分页相互独立。异常时各自保留原件。
	await communication.publicCatalogCache?.maintain?.(current).catch(() => {});
	await orchestration.conversations.reclaimHistoryPages?.(current).catch(() => {});
}

/** 缓存清理统计会话及工具输出子目录。 */
function directoryBytes(path: string): number {
	let entries;
	try { entries = readdirSync(path, { withFileTypes: true }); }
	catch { return 0; }
	let total = 0;
	for (const entry of entries) {
		const child = join(path, entry.name);
		try {
			if (entry.isDirectory()) total += directoryBytes(child);
			else if (entry.isFile()) total += statSync(child).size;
		} catch { /* 统计期间文件消失，忽略。 */ }
	}
	return total;
}

function conversationCacheBytes(root: string): number {
	try {
		return readdirSync(root, { withFileTypes: true }).reduce((total, entry) => entry.isDirectory() && conversationIdPattern.test(entry.name)
			? total + directoryBytes(join(root, entry.name, 'cache')) : total, 0);
	} catch { return 0; }
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ['KB', 'MB', 'GB'];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
	return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function openDirectory(data: string, selected: string): void {
	let path: string;
	try {
		const root = join(realpathSync(dirname(data)), basename(data));
		if (!lstatSync(root).isDirectory()) throw new Error();
		path = selected === data ? root : join(root, basename(selected));
		if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
		if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error();
	} catch {
		new Notice(tr('the-data-directory-is-unavailable-check-the-vault'));
		return;
	}
	void openSystemDirectory(path).catch(() => {});
}

/** 高级设置中的「数据目录」：位置、保留期与缓存清理 */
export function renderDataDirectorySettings(panel: HTMLElement, plugin: ScribeAiPlugin): void {
	const text = uiText();
	const settings = plugin.services.settings;
	const { paths, logs } = plugin.services;

	new Setting(panel).setName(text.dataDirectory).setHeading();

	for (const [name, path] of [[text.appData, paths.data], [text.appLogs, paths.logs]] as const) {
		const setting = new Setting(panel).setName(name).setDesc(path);
		setting.descEl.addClass('scribe-data-path');
		setting.addButton((button) => button.setButtonText(text.openDirectory).onClick(() => openDirectory(paths.data, path)));
	}

	const retention = (name: string, description: string, current: number, apply: (days: number) => void,
		choices: readonly number[] = RETENTION_DAYS, disabled = text.keepForever) => {
		const label = (days: number) => !days ? disabled : days === 1 ? '24 h' : `${days} ${text.days}`;
		new Setting(panel).setName(name).setDesc(description).addDropdown((dropdown) => {
			for (const days of choices) dropdown.addOption(String(days), label(days));
			// 旧配置里可能存过选项之外的天数，保留它以免下拉框显示为空。
			if (!choices.includes(current)) dropdown.addOption(String(current), label(current));
			dropdown.setValue(String(current)).onChange(async (value) => {
				apply(Number(value));
				await plugin.saveSettings();
			});
		});
	};
	retention(text.logRetentionDays, text.logRetentionDescription, settings.logRetentionDays, (days) => {
		settings.logRetentionDays = days;
		logs.sweep(days);
	});
	retention(text.spillCleanupDays, text.spillCleanupDaysDescription, settings.spillCleanupDays, (days) => {
		settings.spillCleanupDays = days;
	});
	retention(text.conversationArchiveDays, text.conversationArchiveDescription, settings.conversationArchiveDays, (days) => {
		settings.conversationArchiveDays = days;
	}, [1, 3, ...RETENTION_DAYS], text.disableArchive);

	new Setting(panel).setName(text.toolConcurrency).setDesc(text.toolConcurrencyDescription).addDropdown((dropdown) => {
		for (const value of [1, 2, 3, 4, 5, 6, 7, 8]) dropdown.addOption(String(value), String(value));
		dropdown.setValue(String(settings.toolConcurrency)).onChange(async (value) => {
			settings.toolConcurrency = Math.max(1, Math.min(8, Number(value) || 1));
			await plugin.saveSettings();
		});
	});

	const cache = new Setting(panel).setDesc(text.clearCacheDescription);
	const updateCache = () => {
		const size = logs.size() + conversationCacheBytes(paths.cache);
		cache.setName(size ? `${text.clearCache} (${formatBytes(size)})` : text.clearCache);
	};
	updateCache();
	// 用样式类而不是新版设置按钮 API，保持对最低支持版本可用。
	cache.addButton((button) => button.setButtonText(text.clearCache).setClass('mod-warning').onClick(async () => {
		button.setDisabled(true);
		try {
			const services = plugin.services;
			const current = () => plugin.services === services && cacheIdle(plugin);
			if (!current()) throw new Error('缓存仍在使用。');
			await maintainIndexes(plugin, current);
			await clearSpillFiles(paths.cache, () => retainedImagePaths(services.orchestration.conversations), current);
			if (!current()) throw new Error('缓存仍在使用。');
			logs.clear();
			new Notice(text.cacheCleared);
		} catch {
			new Notice(text.cacheClearFailed);
		} finally {
			button.setDisabled(false);
			updateCache();
		}
	}));
}

/** 启动时复用一次目录遍历。运行期间只压缩闲置对话，不额外触发日志或临时文件删除。 */
export async function sweepRetainedFiles(plugin: ScribeAiPlugin, isActive = () => true, archiveOnly = false): Promise<void> {
	const { settings, logs, paths, orchestration } = plugin.services;
	const now = Date.now();
	const days = settings.logRetentionDays;
	const idle = settings.conversationArchiveDays;
	const current = () => isActive() && settings.conversationArchiveDays === idle
		&& (archiveOnly || settings.logRetentionDays === days);
	if (!current()) return;
	let cleanDiagnostics: ((id: string) => boolean) | undefined;
	try {
		if (!archiveOnly) {
			if (logs.beginSweep) cleanDiagnostics = logs.beginSweep(days, now);
			else logs.sweep(days, now);
		}
	} catch { /* 全局诊断目录异常不影响经过独立权限核对的会话。 */ }
	try {
		await orchestration.conversations.archiveInactive(idle, now, cleanDiagnostics, current);
	} catch { /* 保留原始对话，留待下次核对。 */ }
	if (archiveOnly || !isActive()) return;
	await maintainIndexes(plugin, isActive);
	try {
		const spillDays = settings.spillCleanupDays;
		await sweepSpillFiles({
			cacheDirectory: paths.cache, cleanupPeriodDays: spillDays,
			current: () => isActive() && settings.spillCleanupDays === spillDays && cacheIdle(plugin),
		}, () => retainedImagePaths(orchestration.conversations));
	} catch { /* 清理失败时留待下次。 */ }
}
