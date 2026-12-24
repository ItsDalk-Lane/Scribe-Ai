import { createHash } from 'node:crypto';
import type { RunContext } from '../../types';
import { toolAbsolutePath } from '../../tools/support/pathUtils';
import type { SavedDirectoryRulesDelivery } from './contextDelivery';
import type { PromptSection } from './promptXml';

export const directoryRuleFingerprint = (text: string): string => createHash('sha256').update(text).digest('hex');

/** 输出路径规则的当时核验说明；不存在的文件只描述交付当时状态，避免旧信息被当成当前事实。 */
export function outputRulesNote(uncreated: readonly string[]): string {
	return 'The application has checked applicable rules for the explicitly specified output locations; the full rule text is in <project-rules> on this message. Follow those rules directly for the specified paths without searching directories or re-reading rule files.'
		+ (uncreated.length ? ` At the time this request was sent, output location(s) ${JSON.stringify(uncreated)} did not yet exist as files; verify current state before assuming they are still absent.` : '');
}

export interface ReplayedDirectoryRules {
	/** 与首次交付同序的核验说明与规则段；全部失效时省略。 */
	additions: PromptSection[];
	kept: readonly SavedDirectoryRulesDelivery['items'][number][];
	uncreated: string[];
}

/**
 * 回放显式输出路径的目录规则：逐条核对信任状态、目标写入权限、规则来源与内容版本。
 * 仍成立的规则按原顺序与当时的核验说明返回；失效项撤下，不拿新版顶替旧位置。
 */
export async function replayDirectoryRules(ctx: RunContext, delivery: SavedDirectoryRulesDelivery): Promise<ReplayedDirectoryRules | undefined> {
	if (!ctx.directoryRules?.trusted()) return undefined;
	const kept: SavedDirectoryRulesDelivery['items'][number][] = [];
	const sections: PromptSection[] = [];
	const targets = new Set<string>();
	for (const item of delivery.items) {
		const target = toolAbsolutePath(ctx.cwd, item.target);
		const rulePath = toolAbsolutePath(ctx.cwd, item.path);
		if (!ctx.permissions.canWrite(target) || !ctx.permissions.canRead(rulePath)) continue;
		let rules: { path: string; text: string; mtimeMs?: number }[] = [];
		try { rules = await ctx.directoryRules.forPath(item.target, item.directory); } catch { rules = []; }
		const live = rules.find((rule) => rule.path === item.path && directoryRuleFingerprint(rule.text) === item.fingerprint);
		if (!live) continue;
		kept.push(item);
		targets.add(item.target);
		sections.push({ tag: 'project-rules', text: `${item.path}\n${live.text}`,
			source: { kind: 'file', path: item.path, fingerprint: item.fingerprint, ...(live.mtimeMs !== undefined && { mtimeMs: live.mtimeMs }) } });
	}
	if (!sections.length) return undefined;
	const uncreated = delivery.uncreated.filter((target) => targets.has(target));
	return {
		additions: [{ tag: 'system-reminder', text: outputRulesNote(uncreated) }, ...sections],
		kept, uncreated,
	};
}

/** 同一任务后续步骤与发送前复核：逐条核对仍与交付时同一版本和权限。 */
export function directoryRulesPreserved(expected: ReplayedDirectoryRules, live: ReplayedDirectoryRules | undefined): boolean {
	if (!live) return false;
	if (expected.kept.length !== live.kept.length || expected.uncreated.length !== live.uncreated.length) return false;
	return expected.kept.every((item, index) => live.kept[index]!.path === item.path && live.kept[index]!.target === item.target
		&& live.kept[index]!.fingerprint === item.fingerprint)
		&& expected.uncreated.every((target, index) => live.uncreated[index] === target);
}
