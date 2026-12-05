import { resolve } from 'node:path';

const writeStart = /^\s*(?:请(?:帮我)?\s*|(?:please|then)\s+)?(?:依次|分别|先)?\s*(?:创建|新建|写入|写出|写(?=\s|[`"“一两三四五六七八九十\d]|\[\[)|保存|修改|编辑|更新|(?:create|write|save|edit|update)\s+)\s*(?:(?:这)?(?:[一两三四五六七八九十]|\d+)篇笔记\s*[：:]?\s*)?/iu;

export function explicitNoteTargets(instruction: string, cwd: string): Map<string, string> {
	const targets = new Map<string, string>();
	const path = /(?:`[^`]+\.md`|"[^"]+\.md"|“[^”]+\.md”|\[\[[^\]|#]+\.md\]\]|[\p{L}\p{N}\p{M}_./\\:+-]+?\.md)/iyu;
	const separator = /\s*(?:[、，,]|以及|和|与|\band\b)\s*/iyu;
	const end = /\s*(?:(?:这)?(?:[一两三四五六七八九十]|\d+)篇(?:笔记)?|笔记)?\s*\.?\s*$/yu;
	// shortcut: 只用明确写入句的 .md 路径收窄续做范围，更广的表述沿用原有权限校验。
	const prose = instruction.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, '');
	for (const clause of prose.split(/[\r\n。；;！!？?]/u)) {
		const prefix = writeStart.exec(clause)?.[0];
		if (!prefix) continue;
		const listed: string[] = [];
		path.lastIndex = prefix.length;
		for (let match = path.exec(clause); match; match = path.exec(clause)) {
			listed.push(match[0].replace(/^(?:`|"|“|\[\[)|(?:`|"|”|\]\])$/gu, ''));
			end.lastIndex = path.lastIndex;
			if (end.test(clause)) {
				for (const target of listed) targets.set(resolve(cwd, target), target);
				break;
			}
			separator.lastIndex = path.lastIndex;
			if (!separator.test(clause)) break;
			path.lastIndex = separator.lastIndex;
		}
	}
	return targets;
}

/** A reference folder alone can be a source. Only explicit output paths seed writing rules. */
export function explicitWritingTargets(instruction: string, cwd: string) {
	const files = new Set(explicitNoteTargets(instruction, cwd).values());
	const folders = new Set<string>();
	const prose = instruction.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, '');
	const destination = /(?<folder>目录\s*|文件夹\s*|folder\s+)?(?:`(?<code>[^`]+)`|“(?<quoted>[^”]+)”|「(?<corner>[^」]+)」|"(?<english>[^"]+)"|\[\[(?<link>[^\]|#]+)\]\]|(?<plain>[\p{L}\p{N}\p{M}_./-]+))(?=$|[，,、\s]|的)/iu.source;
	const output = new RegExp('(?:保存到|写入到?|输出到|放到|save to|write to)\\s*' + destination, 'giu');
	const directEdit = new RegExp(destination, 'iyu');
	const folderFirst = /(?:在|in\s+)(?:(?:目录|文件夹|folder)\s*)?(?:`(?<code>[^`]+)`|“(?<quoted>[^”]+)”|「(?<corner>[^」]+)」|"(?<english>[^"]+)")\s*(?:目录|文件夹)?(?:下|内|中)?\s*(?:新建|创建|写入|保存|输出|create\s|write\s)/iu;
	for (const clause of prose.split(/[\r\n。；;！!？?]/u)) {
		const prefix = writeStart.exec(clause)?.[0];
		directEdit.lastIndex = prefix?.length ?? 0;
		const namedFile = prefix ? directEdit.exec(clause)?.groups : undefined;
		const destinations = [...clause.matchAll(output)].map(({ groups }) => groups);
		for (const target of destinations) {
			const path = target?.code ?? target?.quoted ?? target?.corner ?? target?.english ?? target?.link ?? target?.plain;
			if (!path) continue;
			if (!target?.folder && /\.md$/iu.test(path)) files.add(path);
			else folders.add(path.replace(/\/$/u, ''));
		}
		const file = namedFile?.code ?? namedFile?.quoted ?? namedFile?.corner ?? namedFile?.english ?? namedFile?.link ?? namedFile?.plain;
		if (file && /\.md$/iu.test(file)) files.add(file);
		const inFolder = folderFirst.exec(clause)?.groups;
		const folder = inFolder?.code ?? inFolder?.quoted ?? inFolder?.corner ?? inFolder?.english;
		if (folder) folders.add(folder.replace(/\/$/u, ''));
	}
	return { files, folders };
}
