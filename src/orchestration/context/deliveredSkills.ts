import type { PromptCheckpoint } from './promptContext';
import type { PromptSection } from './promptXml';

export interface SkillCatalogEntry {
	id: string;
	version: string;
	line: string;
	/** 随活动笔记/路径范围适用的局部技能，不固定在开场快照。 */
	projectScoped?: true;
}
export interface SkillCatalogInfo {
	/** 当前技能目录是否带有逐项身份/版本元数据（旧测试桩/旧记录没有）。 */
	hasMetadata: boolean;
	/** 当前授权范围内所有自动技能（含因预算被省略的项）的身份 → 版本。 */
	items: Map<string, string>;
	/** 当前已知属于局部范围（活动笔记/引用/路径）的技能身份与目录行。 */
	localIds: Set<string>;
	localLines: Set<string>;
	/** 本次实际渲染出的目录行（用于无元数据的旧会话与旧检查点逐行核对）。 */
	lines: Set<string>;
	listed: SkillCatalogEntry[];
	/** 预算省略的技能数量（只用于本轮提示，不当作撤销）。 */
	omitted: number;
}

export function skillCatalogInfo(result: {
	guidance?: string;
	catalog?: { items?: { id: string; version: string; projectScoped?: boolean }[]; listed?: SkillCatalogEntry[]; omitted?: number };
} | undefined): SkillCatalogInfo {
	const guidanceLines = (result?.guidance ?? '').split('\n').filter((line) => line.length > 0);
	const catalog = result?.catalog;
	if (catalog && Array.isArray(catalog.items) && Array.isArray(catalog.listed)) {
		const listed = catalog.listed.map((entry) => ({ ...entry, ...(entry.projectScoped && { projectScoped: true as const }) }));
		return {
			hasMetadata: true,
			items: new Map(catalog.items.map((item) => [item.id, item.version])),
			localIds: new Set(catalog.items.filter((item) => item.projectScoped === true).map((item) => item.id)),
			localLines: new Set(listed.filter((entry) => entry.projectScoped === true).map((entry) => entry.line)),
			lines: new Set(listed.map((entry) => entry.line)),
			listed,
			omitted: Number.isSafeInteger(catalog.omitted) && Number(catalog.omitted) > 0 ? Number(catalog.omitted) : 0,
		};
	}
	const listed = guidanceLines.map((line) => ({ id: line, version: line, line }));
	return {
		hasMetadata: false,
		items: new Map(listed.map((entry) => [entry.id, entry.version])),
		localIds: new Set<string>(),
		localLines: new Set<string>(),
		lines: new Set(guidanceLines),
		listed,
		omitted: 0,
	};
}

export interface SkillReplayPlan {
	/** 每个历史技能目录检查点复核后的内容；null 表示整段撤下。 */
	sections: Map<PromptCheckpoint, PromptSection | null>;
	deliveredIds: Set<string>;
	deliveredLines: Set<string>;
	/** 历史里交付过稳定（非局部范围）目录条目；只有这类条目全部失效才提示整块撤销。 */
	hadStable: boolean;
}

/**
 * 技能目录按稳定来源/身份/版本逐项冻结与复核：撤销或改版的旧行从原位置撤下，
 * 仍有效的行留在原处；跨多个旧块重复出现的同一项只保留最早的一份，避免恢复时复活多份旧目录。
 */
export function planSkillCatalogReplay(recorded: readonly PromptCheckpoint[], current: SkillCatalogInfo): SkillReplayPlan {
	const sections = new Map<PromptCheckpoint, PromptSection | null>();
	const deliveredIds = new Set<string>();
	const deliveredLines = new Set<string>();
	let hadStable = false;
	for (const item of recorded) {
		if (item.key !== 'skills' || item.section.tag !== 'available-skills') continue;
		const lines = item.section.text.split('\n').filter((line) => line.length > 0);
		const metadata: { id: string; version: string; projectScoped?: boolean }[] | undefined =
			item.section.catalog && item.section.catalog.length === lines.length && current.hasMetadata ? item.section.catalog : undefined;
		const keptLines: string[] = [];
		const keptMetadata: { id: string; version: string; projectScoped?: boolean }[] = [];
		if (metadata) {
			for (let index = 0; index < lines.length; index++) {
				const meta = metadata[index]!;
				const line = lines[index]!;
				// 旧开场记录可能缺少 projectScoped：当前已知是局部技能时也从开场拆出，之后在任务附近补交付。
				const local = meta.projectScoped === true || current.localIds.has(meta.id);
				if (!local) hadStable = true;
				if (local && item.after === 0) continue;
				if (current.items.get(meta.id) !== meta.version) continue;
				if (deliveredIds.has(meta.id)) continue;
				deliveredIds.add(meta.id);
				deliveredLines.add(line);
				keptLines.push(line);
				keptMetadata.push({ ...meta, ...(local && { projectScoped: true as const }) });
			}
		} else {
			if (lines.length) hadStable = lines.some((line) => !current.localLines.has(line));
			for (const line of lines) {
				const local = current.localLines.has(line);
				if (local && item.after === 0) continue;
				if (!current.lines.has(line) || deliveredLines.has(line)) continue;
				deliveredLines.add(line);
				keptLines.push(line);
			}
		}
		const { catalog: _old, ...rest } = item.section;
		sections.set(item, keptLines.length ? {
			...rest,
			text: keptLines.join('\n'),
			...(keptMetadata.length === keptLines.length && keptMetadata.length > 0 && { catalog: keptMetadata }),
		} : null);
	}
	return { sections, deliveredIds, deliveredLines, hadStable };
}

/** 相对已交付过的仍有效条目，这次只需追加的新增或改版行。 */
export function skillCatalogNewEntries(current: SkillCatalogInfo, plan: SkillReplayPlan) {
	return current.listed.filter((entry) => !plan.deliveredLines.has(entry.line)
		&& !(current.hasMetadata && plan.deliveredIds.has(entry.id)));
}
