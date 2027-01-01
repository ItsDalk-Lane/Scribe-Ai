const literalMarkdown = [
	// Fenced blocks, including fenced examples inside quotes.
	/^ {0,3}(?:>[ \t]? {0,3})*(?<fence>`{3,}|~{3,})[^\r\n]*(?:\r\n?|\n)[\s\S]*?(?:^ {0,3}(?:>[ \t]? {0,3})*\k<fence>(?:`*|~*)[ \t]*(?=\r?$)|$(?![\s\S]))/,
	/^(?: {4}|\t)[^\r\n]*/,
	/<!--[\s\S]*?(?:-->|$(?![\s\S]))|%%[\s\S]*?(?:%%|$(?![\s\S]))/,
	/(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|\\[\\!]/,
];
const verbatim = new RegExp(literalMarkdown.map(({ source }) => source).join('|'), 'gmu');

export function maskMarkdownLiterals(markdown: string): string {
	return markdown.replace(verbatim, (part) => part.replace(/[^\r\n]/gu, (character) => ' '.repeat(character.length)));
}
