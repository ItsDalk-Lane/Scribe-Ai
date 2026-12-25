const normalize = (value) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

export function searchSections(index, query) {
	const phrase = normalize(query);
	if (!phrase) return [];
	const terms = [...new Set(phrase.split(' '))];
	return index.flatMap((entry) => {
		const title = normalize(entry.title);
		const heading = normalize(entry.heading);
		const body = normalize(entry.text);
		const source = title + ' ' + heading + ' ' + body + ' ' + normalize(entry.category);
		if (!terms.every((term) => source.includes(term))) return [];
		const score = (title === phrase ? 32 : title.includes(phrase) ? 16 : 0)
			+ (heading === phrase ? 24 : heading.includes(phrase) ? 12 : 0)
			+ (body.includes(phrase) ? 4 : 0)
			+ terms.reduce((total, term) => total + (heading.includes(term) ? 3 : 0) + (title.includes(term) ? 2 : 0), 0);
		const archived = entry.path.endsWith('workflows/memory/');
		return [{ entry, score, archived }];
	}).sort((a, b) => Number(a.archived) - Number(b.archived) || b.score - a.score).map(({ entry }) => entry);
}

export function excerpt(text, query) {
	const spaces = text.replace(/\s+/gu, ' ');
	const normalized = normalize(spaces);
	const offsets = normalize(query).split(' ').map((term) => normalized.indexOf(term)).filter((offset) => offset >= 0);
	const start = offsets.length ? Math.max(0, Math.min(...offsets) - 22) : 0;
	const end = start + 108;
	return (start ? '…' : '') + spaces.slice(start, end).trim() + (spaces.length > end ? '…' : '');
}
