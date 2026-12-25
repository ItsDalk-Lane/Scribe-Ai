/** 用格式选择处理规则，不用它判断文件能否使用编辑功能。 */
export const markdownText = (path: string) => /\.(?:md|markdown|mdown|mkd|mdx)$/iu.test(path);

const structured = new Set((
	'js jsx mjs cjs ts tsx mts cts vue svelte astro html htm xml svg css scss sass less php ' +
	'py pyw rb rs go java kt kts scala c h cc cpp cxx hpp cs fs fsx swift m mm dart lua r jl ' +
	'sh bash zsh fish ps1 cmd bat sql graphql gql proto pl ex exs erl elm clj hs nix tf tex ' +
	'json json5 jsonc jsonl ndjson ipynb yaml yml toml ini cfg conf config properties env ' +
	'csv tsv lock dockerfile makefile gradle cmake diff patch asm v vim base canvas'
).split(' '));

export type TextFormat = { kind: 'markdown' | 'text' } | { kind: 'code'; syntax: string };

export function textFormat(name: string, language?: string): TextFormat {
	if (markdownText(name)) return { kind: 'markdown' };
	const extension = name.split('.').at(-1)?.toLowerCase() ?? '';
	if (structured.has(extension)) return { kind: 'code', syntax: extension };
	if (['txt', 'text', 'log'].includes(extension)) return { kind: 'text' };
	// 插件可以为自定义后缀提供语法。借用 Markdown 视图打开的普通文本仍按原文处理。
	if (language && !/^(?:markdown|hypermd|gfm|text|plaintext|plain text)$/iu.test(language) && /^[\w+#. -]{1,40}$/u.test(language)) {
		return { kind: 'code', syntax: language };
	}
	return { kind: 'text' };
}
