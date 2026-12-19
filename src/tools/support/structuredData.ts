// 仅处理已经通过读取授权、实际交付的行。表格保留字符串，类型转换和跨行关系交给脚本。
type Row = { line?: number; value: unknown };
type Issue = { line: number; reason: string };
type Line = { line: number; text: string };
export type ParsedData = { format: string; rows: Row[]; issues: Issue[] };

function columns(cells: string[], at: number) {
	const names = cells.map(cell => cell.trim());
	if (names.some(name => !name) || new Set(names).size !== names.length) {
		throw new Error('Missing or duplicate column names at line ' + at + '. Use TextFiles to disambiguate.');
	}
	return names;
}

function tableWriter(data: ParsedData) {
	// 表头会在每个对象中重复。先限制展开量，避免在沙箱字节上限生效前构造超大结果。
	let remaining = 1_000_000;
	return (names: string[], cells: string[], line: number) => {
		if (cells.length !== names.length) { data.issues.push({ line, reason: 'column count mismatch' }); return; }
		for (const name of names) remaining -= name.length + 6;
		if (remaining < 0) throw new Error('Table expansion exceeds the limit. Narrow the input or use TextFiles.');
		data.rows.push({ line, value: Object.fromEntries(names.map((name, i) => [name, cells[i]!])) });
	};
}

function delimited(data: ParsedData, lines: Line[], delimiter: string) {
	const addRow = tableWriter(data);
	let names: string[] | undefined;
	let cells: string[] = [], field = '', quoted = false, closed = false, start = 0;
	for (const { line, text } of lines) {
		if (!quoted) {
			if (!text.length) continue;
			start = line;
		}
		for (let i = 0; i < text.length; i++) {
			const c = text[i]!;
			if (quoted) {
				if (c !== '"') field += c;
				else if (text[i + 1] === '"') { field += c; i++; }
				else { quoted = false; closed = true; }
			} else if (c === delimiter) {
				cells.push(field);
				field = '';
				closed = false;
			} else if (closed || (c === '"' && field)) {
				throw new Error('Ambiguous quoted field at line ' + line + '. Check the delimiter or use TextFiles.');
			} else if (c === '"') quoted = true;
			else field += c;
		}
		if (quoted) { field += '\n'; continue; }
		cells.push(field);
		if (!names) names = columns(cells, line);
		else addRow(names, cells, start);
		cells = [];
		field = '';
		closed = false;
	}
	if (quoted) throw new Error('Unterminated quoted field at line ' + start + '.');
}

function pipeCells(text: string) {
	const cells: string[] = [];
	let cell = '';
	const s = text.trim();
	for (let i = s.startsWith('|') ? 1 : 0; i < s.length; i++) {
		const c = s[i]!;
		if (c === '\\' && (s[i + 1] === '|' || s[i + 1] === '\\')) cell += s[++i]!;
		else if (c === '|') { cells.push(cell.trim()); cell = ''; }
		else cell += c;
	}
	if (cell || !s.endsWith('|')) cells.push(cell.trim());
	return cells;
}

function markdown(data: ParsedData, lines: Line[]) {
	const addRow = tableWriter(data);
	let names: string[] | undefined, fence = '', found = false;
	for (let i = 0; i < lines.length; i++) {
		const { line, text } = lines[i]!;
		const marker = /^ {0,3}(```+|~~~+)/u.exec(text)?.[1];
		if (fence) {
			if (marker?.startsWith(fence) && marker === text.trim()) fence = '';
			continue;
		}
		if (marker) { names = undefined; fence = marker; continue; }
		if (!text.includes('|')) { names = undefined; continue; }
		if (names) { addRow(names, pipeCells(text), line); continue; }
		const separator = lines[i + 1]?.text;
		if (!separator?.includes('|')) continue;
		const bars = pipeCells(separator);
		if (!bars.length || !bars.every(cell => /^:?-+:?$/u.test(cell))) continue;
		names = columns(pipeCells(text), line);
		if (bars.length !== names.length) throw new Error('Mismatched Markdown header at line ' + line + '.');
		found = true;
		i++;
	}
	if (!found) throw new Error('No Markdown pipe table. Use TextFiles to parse prose.');
}

function jsonValue(text: string): unknown {
	return JSON.parse(text, (_key, value: unknown) => {
		if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
			throw new RangeError('Unsafe JSON number. Use TextFiles to preserve precision.');
		}
		return value;
	}) as unknown;
}

export function parseData(path: string, source: ReadonlyMap<number, string>): ParsedData {
	const format = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
	const data: ParsedData = { format, rows: [], issues: [] };
	const lines = Array.from(source, ([line, text]) => ({ line, text: line === 1 ? text.replace(/^\uFEFF/u, '') : text }));
	switch (format) {
		case 'csv': case 'tsv':
			delimited(data, lines, format === 'csv' ? ',' : '\t');
			break;
		case 'md':
			markdown(data, lines);
			break;
		case 'json': {
			let value: unknown;
			try { value = jsonValue(lines.map(row => row.text).join('\n')); }
			catch (error) {
				if (error instanceof SyntaxError) throw new Error('Invalid JSON document. Check its structure with TextFiles.');
				throw error;
			}
			const items: unknown[] = Array.isArray(value) ? value : [value];
			for (const item of items) data.rows.push({ value: item });
			break;
		}
		case 'ndjson': case 'jsonl':
			for (const { line, text } of lines) {
				if (!text.trim()) continue;
				try { data.rows.push({ line, value: jsonValue(text) }); }
				catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
					data.issues.push({ line, reason: 'invalid JSON' });
				}
			}
			break;
		case 'log': case 'txt':
			for (const { line, text } of lines) data.rows.push({ line, value: text });
			break;
		default: throw new Error('Unknown data format. Specify a narrower pattern or parse with TextFiles.');
	}
	return data;
}

// 对行文本只报告多行中稳定的分隔符和列数候选，不推断表头或改变记录本身。
function lineLayout(data: ParsedData) {
	if (data.format !== 'txt' && data.format !== 'log') return;
	const sample = data.rows.slice(0, 24).map(row => String(row.value)).filter(line => line.trim());
	if (sample.length < 2 || sample.some(line => line.length > 2048)) return;
	const candidates = ['\t', '|', ';', ','].flatMap(delimiter => {
		const width = sample[0]!.split(delimiter).length;
		return width > 1 && width <= 32 && sample.every(line => line.split(delimiter).length === width)
			? [{ delimiter, width }] : [];
	});
	return candidates.length === 1 ? candidates[0] : undefined;
}

// 描述只包含首条记录的字段与类型。附件额外检验该文件内是否一致，深度、节点或键过多则不作保证。
export function dataShape(data: ParsedData, profile = false) {
	return JSON.stringify(describeData(data, profile));
}

export function describeData(data: ParsedData, profile: boolean) {
	let left = 40, budget = 16_384, complete = true;
	const primitive = (value: unknown) => {
		if (value === null) return 'null';
		if (profile && Number.isSafeInteger(value)) return 'integer';
		if (profile && typeof value === 'string' && /^-?(?:0|[1-9][0-9]*)$/u.test(value) && Number.isSafeInteger(Number(value))) return 'integer string';
		return typeof value;
	};
	const describe = (value: unknown, depth: number): unknown => {
		if (--left < 0 || depth > 6) { complete = false; return '…'; }
		if (value === null || typeof value !== 'object') return primitive(value);
		if (Array.isArray(value)) return value.length ? [describe(value[0], depth + 1)] : [];
		const keys = Object.keys(value);
		if (keys.length > 16 || keys.some(key => key.length > 64)) complete = false;
		if (profile) keys.sort();
		return Object.fromEntries(keys.slice(0, 16).map(key =>
			[key.slice(0, 64), describe((value as Record<string, unknown>)[key], depth + 1)]));
	};
	const matches = (shape: unknown, value: unknown): boolean => {
		if (--budget < 0) return false;
		if (!value || typeof value !== 'object') return shape === primitive(value);
		if (Array.isArray(value)) return Array.isArray(shape) && (!value.length || (shape.length === 1 && value.every(item => matches(shape[0], item))));
		if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return false;
		const keys = Object.keys(value);
		return keys.length === Object.keys(shape).length && keys.every(key => Object.prototype.hasOwnProperty.call(shape, key)
			&& matches((shape as Record<string, unknown>)[key], (value as Record<string, unknown>)[key]));
	};
	const firstRecord = data.rows.length ? describe(data.rows[0]!.value, 0) : undefined;
	const uniform = profile && complete && data.rows.length > 0 && data.rows.every(row => matches(firstRecord, row.value));
	return { format: data.format, possibleLayout: lineLayout(data), firstRecord,
		...(profile && { validRows: data.rows.length, rejectedRows: data.issues.length,
			...(complete && budget >= 0 && data.rows.length > 0 && { uniform }) }) };
}

// 按实际交付的每条记录独立计量各层数组，供模型核对父子基数。超限则整体省略，不上报抽样值。
export function arrayTotals() {
	const counts = new Map<string, number>();
	let budget = 50_000;
	const visit = (value: unknown, path: string, depth: number) => {
		if (--budget < 0 || !value || typeof value !== 'object') return;
		if (depth > 10 || path.length > 96) { budget = -1; return; }
		if (Array.isArray(value)) {
			if (!counts.has(path) && counts.size >= 8) { budget = -1; return; }
			counts.set(path, (counts.get(path) ?? 0) + value.length);
			for (const item of value) {
				visit(item, path + '[]', depth + 1);
				if (budget < 0) break;
			}
		} else {
			for (const [key, item] of Object.entries(value)) {
				const segment = /^[\p{L}_][\p{L}\p{N}_]*$/u.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']';
				visit(item, path + segment, depth + 1);
				if (budget < 0) break;
			}
		}
	};
	return {
		add(data: ParsedData) {
			if (!['json', 'jsonl', 'ndjson'].includes(data.format)) return;
			for (const row of data.rows) {
				if (budget < 0) break;
				visit(row.value, '$', 0);
			}
		},
		summary() {
			return budget >= 0 && counts.size ? Array.from(counts, ([path, items]) => ({ path, items })) : undefined;
		},
	};
}
