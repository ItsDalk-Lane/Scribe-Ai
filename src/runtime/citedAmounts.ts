import type { Message } from '../types';

const unit = /(?<![\d.,+-])(\d[\d,]*(?:\.\d+)?)\s*(件|份|元|台|套|箱|公斤|吨|%)/gu;

function amounts(text: string) {
	return [...new Set(Array.from(text.matchAll(unit), ([, number, measure]) => `${number!.replaceAll(',', '')}${measure}`))];
}

export function checkCitedAmounts(instruction: string, answer: string, history: readonly Message[]): string {
	if (!/(?:行号|单行|line numbers?)/iu.test(instruction)
		|| /旧版|(?:当时|之前|早先)[^。！？\n]{0,12}版本|原版本|版本对照/u.test(instruction)) return answer;
	const sources = new Map<string, { revision: string; rows: Map<number, string> }>();
	const ambiguous = new Set<string>();
	for (const message of history) {
		if (message.role !== 'tool' || message.toolName !== 'Read' || message.isError !== false || message.truncated || message.skipped || !message.fileRead) continue;
		const [header, ...lines] = message.content.split('\n');
		const path = /^(.*\.md)(?:（第 \d+–\d+ 行）| \(lines \d+–\d+\))$/u.exec(header ?? '')?.[1];
		if (!path || ambiguous.has(path)) continue;
		const revision = message.fileRead.fingerprint;
		const source = sources.get(path) ?? { revision, rows: new Map() };
		if (source.revision !== revision) { sources.delete(path); ambiguous.add(path); continue; }
		for (const row of lines) {
			const parsed = /^(\d+)\t(.*)$/u.exec(row);
			if (parsed) source.rows.set(Number(parsed[1]), parsed[2]!);
			const clipped = /^Line (\d+) is too long/u.exec(row) ?? /^第 (\d+) 行过长/u.exec(row);
			if (clipped) source.rows.delete(Number(clipped[1]));
		}
		sources.set(path, source);
	}
	if (!sources.size) return answer;
	let fence: string | undefined;
	return answer.split('\n').map(line => {
		const mark = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
		if (mark && (!fence || mark[0] === fence[0] && mark.length >= fence.length)) {
			fence = fence ? undefined : mark;
			return line;
		}
		if (fence) return line;
		const [amount, ...other] = amounts(line);
		if (!amount || other.length) return line;
		const matching = [...sources].filter(([path]) => line.includes(path));
		if (matching.length !== 1) return line;
		const [path, { rows }] = matching[0]!;
		const start = line.indexOf(path) + path.length;
		if (line.indexOf(path, start) >= 0) return line;
		const citation = /^([`\]）)\s|]*[：:#]?\s*(?:第\s*|L)?\s*\**)(\d+)(?!\d)(?=\**(?:\s*行|\b))(?![–—-]\d)/u.exec(line.slice(start));
		if (!citation || !rows.has(Number(citation[2])) || amounts(rows.get(Number(citation[2]))!).includes(amount)) return line;
		const hits = [...rows].filter(([, text]) => amounts(text).includes(amount));
		if (hits.length !== 1) return line;
		const position = start + citation[1]!.length;
		return line.slice(0, position) + hits[0]![0] + line.slice(position + citation[2]!.length);
	}).join('\n');
}
