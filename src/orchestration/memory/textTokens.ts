const stopTerms = new Set([
	'如何', '什么', '是什', '怎么', '怎样', '哪些', '哪个', '是否', '可以', '能否', '请问', '我的', '你的',
	'我要', '我想', '需要', '帮我', '请帮', '一下', '这个', '那个', '之前', '以前', '上次', '时候',
	'应该', '为什么', '多少', '哪里', '在哪', '现在', '当前', '有没', '没有', '还是', '以及', '然后',
	'a', 'an', 'the', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'to', 'of', 'in', 'on', 'at', 'for',
	'how', 'what', 'when', 'where', 'why', 'which', 'who', 'my', 'i', 'we', 'you', 'do', 'does', 'did',
	'please', 'can', 'could', 'should', 'would', 'about', 'with', 'from', 'this', 'that', 'it', 'me',
]);

export function normalize(text: string): string {
	return text.normalize('NFKC').toLowerCase();
}

/** 中文按相邻两字、拉丁词按单词切分，避免依赖分词模型。 */
export function memoryTokens(text: string): string[] {
	const result: string[] = [];
	const matches = normalize(text).matchAll(/[\p{Script=Han}]+|[\p{Script=Latin}\p{N}]+(?:[._-][\p{Script=Latin}\p{N}]+)*/gu);
	for (const [term] of matches) {
		if (/^\p{Script=Han}/u.test(term)) {
			const chars = Array.from(term);
			if (chars.length === 1) {
				if (!stopTerms.has(chars[0]!)) result.push(chars[0]!);
				continue;
			}
			for (let i = 1; i < chars.length; i++) {
				const pair = chars[i - 1]! + chars[i]!;
				if (!stopTerms.has(pair)) result.push(pair);
			}
			// 较短的完整中文词直接命中时保留整体身份，避免两字组合丢失原词。
			if (chars.length <= 4 && !stopTerms.has(term)) result.push(term);
		} else {
			if (!stopTerms.has(term)) result.push(term);
			if (/[._-]/u.test(term)) for (const part of term.split(/[._-]/u)) {
				if (part.length > 1 && !stopTerms.has(part)) result.push(part);
			}
		}
	}
	return [...new Set(result)];
}
