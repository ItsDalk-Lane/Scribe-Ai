export type XmlEvent =
	| { type: 'open'; name: string; local: string; attrs: Record<string, string>; selfClosing: boolean }
	| { type: 'close'; name: string; local: string }
	| { type: 'text'; text: string };

export function xmlLocalName(name: string): string {
	const index = name.indexOf(':');
	return index < 0 ? name : name.slice(index + 1);
}

export function xmlDecodeEntities(value: string): string {
	if (!value.includes('&')) return value;
	return value.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/gu, (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
		if (named) {
			switch (named) {
				case 'amp': return '&';
				case 'lt': return '<';
				case 'gt': return '>';
				case 'quot': return '"';
				case 'apos': return "'";
				default: return match;
			}
		}
		const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? '', 10);
		if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
		return String.fromCodePoint(code);
	});
}

function readName(xml: string, start: number, terminators = /[\s/>]/u): { name: string; end: number } {
	let index = start;
	while (index < xml.length && !terminators.test(xml[index]!)) index++;
	return { name: xml.slice(start, index), end: index };
}

function skipWhitespace(xml: string, start: number): number {
	let index = start;
	while (index < xml.length && /\s/u.test(xml[index]!)) index++;
	return index;
}

/** 轻量 XML 事件扫描器：不展开外部实体，支持提前中止，适合 DOCX/XLSX 大体积 XML。 */
export function* iterateXmlEvents(xml: string): Generator<XmlEvent> {
	let index = 0;
	const length = xml.length;
	while (index < length) {
		const lt = xml.indexOf('<', index);
		if (lt < 0) {
			const text = xmlDecodeEntities(xml.slice(index));
			if (text) yield { type: 'text', text };
			return;
		}
		if (lt > index) {
			const text = xmlDecodeEntities(xml.slice(index, lt));
			if (text) yield { type: 'text', text };
		}
		if (xml.startsWith('<!--', lt)) {
			const end = xml.indexOf('-->', lt + 4);
			if (end < 0) throw new Error('XML 注释未闭合。');
			index = end + 3;
			continue;
		}
		if (xml.startsWith('<![CDATA[', lt)) {
			const end = xml.indexOf(']]>', lt + 9);
			if (end < 0) throw new Error('XML CDATA 未闭合。');
			if (end > lt + 9) yield { type: 'text', text: xml.slice(lt + 9, end) };
			index = end + 3;
			continue;
		}
		if (xml.startsWith('<?', lt)) {
			const end = xml.indexOf('?>', lt + 2);
			if (end < 0) throw new Error('XML 处理指令未闭合。');
			index = end + 2;
			continue;
		}
		if (xml.startsWith('<!', lt)) {
			const end = xml.indexOf('>', lt + 2);
			if (end < 0) throw new Error('XML 声明未闭合。');
			index = end + 1;
			continue;
		}
		if (xml.startsWith('</', lt)) {
			const end = xml.indexOf('>', lt + 2);
			if (end < 0) throw new Error('XML 结束标签未闭合。');
			const name = xml.slice(lt + 2, end).trim();
			yield { type: 'close', name, local: xmlLocalName(name) };
			index = end + 1;
			continue;
		}
		let cursor = skipWhitespace(xml, lt + 1);
		const tag = readName(xml, cursor);
		if (!tag.name) throw new Error('XML 标签名缺失。');
		cursor = tag.end;
		const attrs: Record<string, string> = {};
		let selfClosing = false;
		while (cursor < length) {
			cursor = skipWhitespace(xml, cursor);
			const ch = xml[cursor];
			if (ch === '>') {
				cursor++;
				break;
			}
			if (ch === '/' && xml[cursor + 1] === '>') {
				selfClosing = true;
				cursor += 2;
				break;
			}
			const attrName = readName(xml, cursor, /[\s=/>]/u);
			if (!attrName.name) throw new Error('XML 属性名缺失。');
			cursor = skipWhitespace(xml, attrName.end);
			let value = '';
			if (xml[cursor] === '=') {
				cursor = skipWhitespace(xml, cursor + 1);
				const quote = xml[cursor];
				if (quote === '"' || quote === "'") {
					const end = xml.indexOf(quote, cursor + 1);
					if (end < 0) throw new Error('XML 属性值未闭合。');
					value = xmlDecodeEntities(xml.slice(cursor + 1, end));
					cursor = end + 1;
				} else {
					const end = cursor;
					while (cursor < length && !/[\s>]/u.test(xml[cursor]!)) cursor++;
					value = xmlDecodeEntities(xml.slice(end, cursor));
				}
			}
			attrs[attrName.name] = value;
			const local = xmlLocalName(attrName.name);
			if (local !== attrName.name && attrs[local] === undefined) attrs[local] = value;
		}
		yield { type: 'open', name: tag.name, local: xmlLocalName(tag.name), attrs, selfClosing };
		index = cursor;
	}
}

export function xmlAttr(attrs: Record<string, string>, name: string): string | undefined {
	if (attrs[name] !== undefined) return attrs[name];
	for (const [key, value] of Object.entries(attrs)) {
		if (xmlLocalName(key) === name) return value;
	}
	return undefined;
}