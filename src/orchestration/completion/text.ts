/** 补全管线共用的纯文本工具：码点窗口、句末边界与 Markdown 配对计数。 */

const HIGH = /[\ud800-\udbff]/u;
const LOW = /[\udc00-\udfff]/u;

/** 从 from 往回数 count 个码点，不切断代理对。 */
export function back(text: string, from: number, count: number): number {
	let index = Math.max(0, Math.min(from, text.length));
	for (let n = 0; n < count && index > 0; n++) {
		index--;
		if (index > 0 && LOW.test(text.charAt(index)) && HIGH.test(text.charAt(index - 1))) index--;
	}
	return index;
}

/** 从 from 往后数 count 个码点，不切断代理对。 */
export function forward(text: string, from: number, count: number): number {
	let index = Math.max(0, Math.min(from, text.length));
	for (let n = 0; n < count && index < text.length; n++) {
		index++;
		if (index < text.length && LOW.test(text.charAt(index)) && HIGH.test(text.charAt(index - 1))) index++;
	}
	return index;
}

export function occurrences(text: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) count++;
	return count;
}

const CHINESE_END = '。！？；…';
const LATIN_END = '.!?;';
const CLOSERS = '」』”’）】》';
const PAIRED_CLOSERS = ['**', '~~', '==', '`'];
const WEB_ADDRESS = /\b(?:[a-z][a-z\d+.-]{0,24}:\/\/|www\.)[^\s<>"'()[\]{}，。！？；、…]+/giu;
const ABBREVIATION = /\b(?:e\.g\.|i\.e\.|(?:[A-Z]\.){2,}|Mr\.|Ms\.|Mrs\.|Dr\.|Prof\.)(?=[ \t]+[a-z\d])/gi;
const LIST_INDEX = /^[ \t]*\d{1,3}\./gm;

/** 句末标点之后的截断位置（含紧跟的闭合符号）。URL 内的句点和行首列表序号不算边界。 */
export function sentenceEnds(text: string): number[] {
	const ends: number[] = [];
	const addresses = text.matchAll(WEB_ADDRESS);
	const abbreviations = text.matchAll(ABBREVIATION);
	const indexes = text.matchAll(LIST_INDEX);
	let address = addresses.next().value;
	let abbreviation = abbreviations.next().value;
	let index = indexes.next().value;
	for (let i = 0; i < text.length; i++) {
		const char = text.charAt(i);
		const chinese = CHINESE_END.includes(char);
		if (!chinese && !LATIN_END.includes(char)) continue;
		if (!chinese) {
			const next = text.charAt(i + 1);
			if (next && !/\s/u.test(next)) continue;
		}
		while (address && i >= address.index + address[0].length) address = addresses.next().value;
		if (address && i >= address.index) continue;
		while (abbreviation && i >= abbreviation.index + abbreviation[0].length) abbreviation = abbreviations.next().value;
		if (abbreviation && i >= abbreviation.index) continue;
		if (char === '.') {
			while (index && i >= index.index + index[0].length) index = indexes.next().value;
			if (index && i === index.index + index[0].length - 1) continue;
		}
		let end = i + 1;
		while (end < text.length && CHINESE_END.includes(text.charAt(end))) end++;
		for (;;) {
			if (end < text.length && CLOSERS.includes(text.charAt(end))) { end++; continue; }
			const paired = PAIRED_CLOSERS.find((marker) => text.startsWith(marker, end));
			if (!paired) break;
			end += paired.length;
		}
		ends.push(end);
		i = end - 1;
	}
	return ends;
}

/** 分句标点之后的截断位置，只在开启 clauseFallback 时用作更靠前的回退边界。 */
export function clauseEnds(text: string): number[] {
	const ends: number[] = [];
	for (let i = 0; i < text.length; i++) if ('，、,'.includes(text.charAt(i))) ends.push(i + 1);
	return ends;
}

const PAIRED_MARKERS = ['**', '__', '~~', '==', '`'];
const WORD = /[\p{L}\p{N}]/u;

/** 单个 *、_、$ 的保守判定：两侧都是空白或都在单词内部时不计数，$ 后紧跟数字视为货币。 */
function singleDelimiters(text: string, char: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charAt(i) !== char) continue;
		const prev = text.charAt(i - 1);
		const next = text.charAt(i + 1);
		if (char === '$' && /\d/u.test(next)) continue;
		if (WORD.test(prev) && WORD.test(next)) continue;
		if (!/\S/u.test(prev) && !/\S/u.test(next)) continue;
		count++;
	}
	return count % 2;
}

/** 字符串里未配对的行内标记总数。只用于比较补全前后的增减，不追求语法级精确。 */
export function unpaired(text: string): number {
	let rest = text;
	let total = 0;
	for (const marker of PAIRED_MARKERS) {
		total += occurrences(rest, marker) % 2;
		rest = rest.split(marker).join('');
	}
	total += Math.max(0, occurrences(rest, '[[') - occurrences(rest, ']]'));
	rest = rest.split('[[').join('').split(']]').join('');
	total += Math.max(0, occurrences(rest, '[') - occurrences(rest, ']'));
	total += Math.max(0, occurrences(rest, '(') - occurrences(rest, ')'));
	for (const char of ['*', '_', '$']) total += singleDelimiters(rest, char);
	return total;
}
