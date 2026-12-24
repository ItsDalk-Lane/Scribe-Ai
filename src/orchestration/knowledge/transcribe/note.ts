import { directoryName, fileNameWithoutExtension } from '../formats';

export interface TranscriptionPage {
	page: number;
	text: string;
}

export interface TranscriptionNoteInput {
	/** 原 PDF 的库内相对路径。 */
	sourcePath: string;
	/** 转写时原文件的内容指纹；原件变化后据此标记转写已过时。 */
	sourceHash: string;
	/** 转写模型标识（provider/model）。 */
	model: string;
	pages: TranscriptionPage[];
	transcribedAt: number;
}

function yamlString(value: string): string {
	return '"' + value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"') + '"';
}

/** 默认转写笔记路径：原 PDF 同目录，名称加「（转写）」后缀。 */
export function transcriptionNotePath(sourcePath: string, outputDirectory?: string): string {
	const directory = outputDirectory !== undefined ? outputDirectory : directoryName(sourcePath);
	const name = fileNameWithoutExtension(sourcePath) + '（转写）.md';
	return directory ? directory + '/' + name : name;
}

/**
 * 拼装转写笔记：YAML 溯源前 matter + 逐页标题。
 * 知识库分块不跨标题路径，逐页标题让检索命中天然定位到页；来源明示为转写笔记，不冒充 PDF 文字层。
 */
export function buildTranscriptionNote(input: TranscriptionNoteInput): string {
	const pages = [...input.pages].sort((a, b) => a.page - b.page);
	const frontmatter = [
		'---',
		'source: ' + yamlString(input.sourcePath),
		'sourceHash: ' + yamlString(input.sourceHash),
		'transcribedBy: ' + yamlString(input.model),
		'transcribedAt: ' + yamlString(new Date(input.transcribedAt).toISOString()),
		'pages: ' + pages.length,
		'verified: false',
		'---',
	].join('\n');
	const body = pages.map((page) => `## 第 ${page.page} 页\n\n${page.text.trim() || '[空白页]'}`).join('\n\n');
	return frontmatter + '\n\n'
		+ '> 本笔记由视觉模型从扫描件逐字转写，尚未人工核验；重要内容请对照原件核对。原件变化后本笔记不会自动更新。\n\n'
		+ body + '\n';
}