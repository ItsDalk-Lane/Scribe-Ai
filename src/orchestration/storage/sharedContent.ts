import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type { ConversationEntry, StreamBatch, StreamDelta } from '../../types';

// 只引用同一不可变前缀里的原始字节。压缩归档不改变解压后的位置，分叉必须重新编码。
// 普通引用指向 JSON 字符串或容器的内部（不含引号或括号）。负数以 -1 - offset 表示本行 data 中的字节位置。
// 流引用指向一组原始增量行，并给出需要拼接的内容块。两种引用都不递归。
type Source = [offset: number, bytes: number] | [offset: number, bytes: number, kind: StreamDelta['kind'], block: number];
// 插入位置使用未展开 data 的字符串下标，来源使用 UTF-8 字节位置，便于按需读取。
type Insertion = [at: number, ...Source];
type Frame = { seq: number; rv: 2; type: 'shared'; sk: false; at?: number; vis?: ConversationEntry['vis']; bytes: number; hash: string; refs: Insertion[] };
export const segmentByteLimit = 32 * 1024 * 1024;
const maxRefs = 16_384;
const indexLimit = 4 * 1024 * 1024;
const dataKey = ',"data":';
const digest = (line: string) => createHash('sha256').update(line).digest('base64url');
const escaped = (value: string) => JSON.stringify(value).slice(1, -1);
const invalid = () => new Error('对话共享内容缺失或校验失败。');
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

export function isSharedLine(line: string): boolean {
	return /^\{"seq":\d+,"rv":2,"type":"shared",/u.test(line);
}

export function isDeltaLine(line: string): boolean {
	return /^\{"seq":\d+,"rv":3,"type":"delta",/u.test(line);
}

function isDiagnostic(entry: ConversationEntry) {
	return entry.type === 'request' || (entry.type === 'audit'
		&& (entry.audit.kind === 'prompt-sources' || entry.audit.kind === 'auxiliary-output'));
}

// 主聊天回放和轨迹列表只用调用身份、附件指纹及状态。即使某个诊断引用失效，
// 也应能继续读聊天；复制、迁移校验和打开详情时必须展开并核验正文。
export function diagnosticMetadata(line: string): string | undefined {
	const split = line.indexOf(dataKey);
	if (split < 0 || !line.endsWith('}')) throw invalid();
	if (!line.slice(0, split).includes('"vis":"audit"')) return;
	const data = line.slice(split + dataKey.length, -1);
	return isDiagnostic(JSON.parse(data) as ConversationEntry) ? data : undefined;
}

function frameOf(line: string) {
	const split = line.indexOf(dataKey);
	if (split < 0 || split > 1024 * 1024 || !line.endsWith('}')) throw invalid();
	const frame = JSON.parse(line.slice(0, split) + '}') as Frame;
	if (!count(frame.seq) || !count(frame.bytes) || frame.bytes > segmentByteLimit || !Array.isArray(frame.refs)
		|| !frame.refs.length || frame.refs.length > maxRefs || typeof frame.hash !== 'string') throw invalid();
	const start = split + dataKey.length;
	return { frame, data: line.slice(start, -1), start };
}

// 迁移与离线统计需要逐行读取已解压的整段。按实际字节定位，不能用还原后的长度推进。
export async function* decodedLines(bytes: Buffer, committedOnly = false) {
	const restore = contentReader((start, length) => Promise.resolve(bytes.subarray(start, start + length)));
	for (let from = 0; from < bytes.length;) {
		const newline = bytes.indexOf(10, from);
		if (newline < 0 && committedOnly) return;
		const line = bytes.toString('utf8', from, newline < 0 ? bytes.length : newline);
		yield isSharedLine(line) || isDeltaLine(line) ? await restore(line, from) : line;
		if (newline < 0) return;
		from = newline + 1;
	}
}

function inner(row: ConversationEntry) {
	return row.type === 'subagent' && row.record.kind === 'run' ? row.record.entry : row;
}

function streamOf(row: ConversationEntry) {
	const entry = inner(row);
	const batch = entry.type === 'stream' ? entry.batch
		: entry.type === 'audit' && entry.audit.kind === 'auxiliary-stream' ? entry.audit.batch : undefined;
	if (!batch || !('taskId' in entry)) return;
	const auxiliary = entry.type === 'audit' || batch.channel === 'auxiliary';
	const key = JSON.stringify([row.type === 'subagent' ? row.agentId : null, entry.taskId, batch.requestId, batch.attempt, batch.send, auxiliary]);
	return { key, batch, auxiliary };
}

// 每条短记录只指向本段中一条较早的完整行（含换行）。不依赖上一条增量、内存缓存或侧文件。
// 只提取下列可变字段，模板逐字相同才共用基础行。新字段、重试、子线程边界等变化自动分开。
type Delta = { seq: number; rv: 3; type: 'delta'; sk: false; ref: [number, number]; v: (number | string)[]; crc: number };
const baseLimit = 8192;
const maxBases = 64;
const invalidDelta = () => new Error('对话增量缺少基础记录或校验失败。');

// 只修改从磁盘行解析的私有副本。写入时用零值提取模板，读取时按同一顺序填回原值。
function eventFields(row: ConversationEntry, delta?: Delta) {
	if (row.rv !== 1 || !row.seq || !count(row.seq) || row.at === undefined || !count(row.at)) return;
	const entry = inner(row);
	const usage = entry.type === 'audit' && entry.audit.kind === 'model-usage-checkpoint' ? entry.audit : undefined;
	const auxiliary = entry.type === 'audit' && entry.audit.kind === 'auxiliary-stream' ? entry.audit : undefined;
	const batch = entry.type === 'stream' ? entry.batch : auxiliary?.batch;
	if (usage ? usage.receipt.usageStatus !== 'provisional' : !batch || batch.end || batch.deltas.length !== 1) return;
	const at = row.at;
	const values: Delta['v'] = [];
	const number = (value: number, relative = false) => {
		const next = delta ? delta.v[values.length] : 0;
		if (!count(value) || typeof next !== 'number' || !Number.isSafeInteger(next)) throw invalidDelta();
		values.push(relative ? value - at : value);
		const restored = relative ? row.at! + next : next;
		if (!count(restored)) throw invalidDelta();
		return restored;
	};
	row.seq = delta?.seq ?? 0;
	row.at = number(at);
	if (usage) {
		usage.at = number(usage.at, true);
		for (const counters of [usage.receipt.estimatedUsage, usage.receipt.reportedUsage]) {
			if (counters?.output !== undefined) counters.output = number(counters.output);
			if (counters?.total !== undefined) counters.total = number(counters.total);
		}
	} else if (batch) {
		if (auxiliary) auxiliary.at = number(auxiliary.at, true);
		batch.at = number(batch.at, true);
		const part = batch.deltas[0]!;
		part.dt = number(part.dt);
		const text = delta ? delta.v[values.length] : '';
		if (typeof text !== 'string' || typeof part.text !== 'string') throw invalidDelta();
		values.push(part.text);
		part.text = text;
	}
	if (delta && values.length !== delta.v.length) throw invalidDelta();
	return values;
}

function expandDelta(delta: Delta, raw: string) {
	const row = JSON.parse(raw) as ConversationEntry;
	if (!row.seq || row.seq >= delta.seq || !eventFields(row, delta)) throw invalidDelta();
	const line = JSON.stringify(row);
	if (crc32(line) !== delta.crc) throw invalidDelta();
	return line;
}

function deltaFrame(line: string, offset: number) {
	const delta = JSON.parse(line) as Delta;
	if (delta.rv !== 3 || delta.type !== 'delta' || delta.sk !== false || !count(delta.seq)
		|| !count(delta.crc) || !Array.isArray(delta.v) || !Array.isArray(delta.ref)
		|| delta.ref.length !== 2 || !count(delta.ref[0]) || !count(delta.ref[1]) || delta.ref[1] < 2
		|| delta.ref[1] > baseLimit || delta.ref[0] + delta.ref[1] > offset) throw invalidDelta();
	return delta;
}

function baseLine(bytes: Buffer, size: number) {
	if (bytes.length !== size || bytes.indexOf(10) !== size - 1) throw invalidDelta();
	return bytes.toString('utf8', 0, size - 1);
}

async function streamText(raw: Buffer, start: number, kind: StreamDelta['kind'], block: number,
	restore: (line: string, offset: number) => Promise<string>) {
	let key: string | undefined;
	const fragments: string[] = [];
	for (let from = 0; from < raw.length;) {
		const end = raw.indexOf(10, from);
		if (end === -1) throw invalid();
		let line = raw.toString('utf8', from, end);
		if (isDeltaLine(line)) line = await restore(line, start + from);
		const item = streamOf(JSON.parse(line) as ConversationEntry);
		if (!from) {
			if (!item) throw invalid();
			key = item.key;
		}
		from = end + 1;
		if (!item || item.key !== key) continue;
		for (const delta of item.batch.deltas) {
			if (delta.kind === kind && delta.contentIndex === block) fragments.push(delta.text);
		}
	}
	return escaped(fragments.join(''));
}

type ReadBytes = (offset: number, length: number) => Promise<Buffer>;

// 同一次扫描中复用已核验的字节，避免每轮请求都重新读历史或重新拼接长回复。
export function contentReader(read: ReadBytes) {
	const cache = new Map<string, string>();
	const bases = new Map<string, string>();
	const restoreDelta = async (line: string, offset: number) => {
		const delta = deltaFrame(line, offset);
		const [start, size] = delta.ref;
		const key = start + '/' + size;
		let raw = bases.get(key);
		if (!raw) {
			raw = baseLine(await read(start, size), size);
			if (bases.size >= maxBases) bases.clear();
			bases.set(key, raw);
		}
		return expandDelta(delta, raw);
	};
	let cached = 0;
	return async (line: string, offset: number): Promise<string> => {
		if (isDeltaLine(line)) return restoreDelta(line, offset);
		const { frame, data } = frameOf(line);
		const result: string[] = [];
		let local: Buffer | undefined;
		let from = 0, bytes = Buffer.byteLength(data), readBytes = 0;
		for (const ref of frame.refs) {
			if (!Array.isArray(ref) || (ref.length !== 3 && ref.length !== 5)) throw invalid();
			const [at, start, length] = ref;
			if (!count(at) || at < from || at > data.length || !Number.isSafeInteger(start)
				|| !count(length) || !length || length > segmentByteLimit) throw invalid();
			let text: string;
			if (start < 0) {
				local ??= Buffer.from(data);
				const index = -start - 1;
				if (ref.length !== 3 || index + length > local.length) throw invalid();
				text = local.toString('utf8', index, index + length);
			} else {
				if (start + length > offset) throw invalid();
				const key = ref.slice(1).join('/');
				const previous = cache.get(key);
				if (previous !== undefined) text = previous;
				else {
					readBytes += length;
					if (readBytes > segmentByteLimit * 2) throw invalid();
					const buffer = await read(start, length);
					if (buffer.length !== length) throw invalid();
					if (ref.length === 5) {
						if (!count(ref[4]) || !['text', 'thinking', 'tool-input'].includes(ref[3])) throw invalid();
						text = await streamText(buffer, start, ref[3], ref[4], restoreDelta);
					} else text = buffer.toString('utf8');
					if (cached + text.length <= indexLimit && cache.size < maxRefs) {
						cache.set(key, text);
						cached += text.length;
					}
				}
			}
			bytes += Buffer.byteLength(text);
			if (bytes > frame.bytes) throw invalid();
			result.push(data.slice(from, at), text);
			from = at;
		}
		result.push(data.slice(from));
		const restored = result.join('');
		if (bytes !== frame.bytes || digest(restored) !== frame.hash || !restored.startsWith('{"seq":' + frame.seq + ',')) throw invalid();
		return restored;
	};
}

// 只在可复用的正文值里切分，不解释正文里长得像引用的对象。跳过字符串内的转义引号。
function stringEnd(line: string, start: number) {
	for (let i = start + 1; i < line.length; i++) {
		if (line[i] === '"') return i;
		if (line[i] === '\\') i++;
	}
	throw invalid();
}

function containerEnd(line: string, start: number) {
	let depth = 1;
	for (let i = start + 1; i < line.length; i++) {
		const char = line[i];
		if (char === '"') i = stringEnd(line, i);
		else if (char === '[' || char === '{') depth++;
		else if ((char === ']' || char === '}') && !--depth) return i;
	}
	throw invalid();
}

// 输入来自本项目的紧凑 JSON 序列化。原文无法逐字匹配（例如转义、裁剪、结构变化）就保留实际值。
function fields(line: string, body: (start: number, end: number, name: string) => void) {
	const pattern = /"(instruction|content|text|thinking|arguments|input|output|messages|system|instructions|systemPrompt|systemInstruction|prompt|tools|toolConfig|input_schema|bodyText|bodyBase64|body|data|url|image_url|audio|bytes|file_data|inlineData)":/gu;
	for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
		const start = pattern.lastIndex;
		const name = match[1]!;
		const char = line[start];
		if (char !== '"' && !(name === 'input' && char === '{')
			&& !((name === 'tools' || name === 'toolConfig' || name === 'arguments') && (char === '[' || char === '{'))) continue;
		const end = char === '"' ? stringEnd(line, start) : containerEnd(line, start);
		pattern.lastIndex = end + 1;
		if (end > start + 1) body(start + 1, end, name);
	}
}

interface StreamPart {
	kind: StreamDelta['kind'];
	block: number;
	start: number;
	end: number;
	fragments: string[];
}

type TextIndex = Map<string, Source>;

// 索引是可丢弃的写入加速缓存。失效或超过上限时只多存字面量，绝不依赖它读回数据。
export class ContentWriter {
	private readonly chat: TextIndex = new Map();
	private readonly diagnostic: TextIndex = new Map();
	private readonly bases = new Map<string, Delta['ref']>();
	private readonly streams = new Map<string, { bytes: number; parts: Map<string, StreamPart> }>();
	private indexed = 0;
	private streaming = 0;

	private remember(index: TextIndex, value: string, source: Source) {
		if (!value || index.has(value) || value.length > indexLimit) return;
		if (this.indexed + value.length > indexLimit || this.chat.size + this.diagnostic.size >= maxRefs) {
			this.chat.clear();
			this.diagnostic.clear();
			this.indexed = 0;
		}
		this.indexed += value.length;
		// 切片可能保留整行历史请求。让缓存只持有正文自己的内存。
		index.set(Buffer.from(value).toString('utf8'), source);
	}

	private stream(key: string, batch: StreamBatch, auxiliary: boolean, start: number, end: number) {
		if (end > segmentByteLimit) return;
		if (this.streaming + end - start > indexLimit || (this.streams.size >= 16 && !this.streams.has(key))) {
			this.streams.clear();
			this.streaming = 0;
		}
		if (end - start > indexLimit) return;
		let stream = this.streams.get(key);
		if (!stream) {
			stream = { bytes: 0, parts: new Map() };
			this.streams.set(key, stream);
		}
		const { parts } = stream;
		stream.bytes += end - start;
		this.streaming += end - start;
		for (const delta of batch.deltas) {
			if (!count(delta.contentIndex) || !['text', 'thinking', 'tool-input'].includes(delta.kind)) continue;
			const id = delta.kind + ':' + delta.contentIndex;
			let part = parts.get(id);
			if (!part) {
				part = { kind: delta.kind, block: delta.contentIndex, start, end, fragments: [] };
				parts.set(id, part);
			}
			part.end = end;
			part.fragments.push(delta.text);
		}
		if (!batch.end) return;
		this.streams.delete(key);
		this.streaming -= stream.bytes;
		if (batch.end.outcome !== 'ok') return;
		for (const part of parts.values()) {
			this.remember(auxiliary ? this.diagnostic : this.chat, escaped(part.fragments.join('')),
				[part.start, part.end - part.start, part.kind, part.block]);
		}
	}

	// 冷启动仅从实际存在的字面量和流重建字典，绝不把还原过的请求当成新的物理来源。
	seed(raw: string, offset: number, segment: Buffer) {
		if (isDeltaLine(raw)) {
			const delta = deltaFrame(raw, offset);
			const [start, size] = delta.ref;
			const line = expandDelta(delta, baseLine(segment.subarray(start, start + size), size));
			const stream = streamOf(JSON.parse(line) as ConversationEntry);
			if (stream) this.stream(stream.key, stream.batch, stream.auxiliary, offset, offset + Buffer.byteLength(raw) + 1);
			return;
		}
		const packed = isSharedLine(raw) ? frameOf(raw) : undefined;
		const line = packed?.data ?? raw;
		const entry = JSON.parse(line) as ConversationEntry;
		this.process(entry, line, offset + (packed?.start ?? 0), true);
	}

	encode(entry: ConversationEntry, line: string, offset: number) {
		const item = inner(entry);
		if (entry.seq && offset < segmentByteLimit && (item.type === 'stream' || (item.type === 'audit'
			&& (item.audit.kind === 'model-usage-checkpoint' || item.audit.kind === 'auxiliary-stream')))) {
			const row = JSON.parse(line) as ConversationEntry;
			const v = eventFields(row);
			if (v) {
				const shape = JSON.stringify(row);
				const ref = this.bases.get(shape);
				const size = Buffer.byteLength(line) + 1;
				if (ref) {
					const frame: Delta = { seq: entry.seq, rv: 3, type: 'delta', sk: false, ref, v, crc: crc32(line) };
					const compact = JSON.stringify(frame);
					if (Buffer.byteLength(compact) + 1 < size) line = compact;
				} else if (size <= baseLimit && offset + size <= segmentByteLimit) {
					if (this.bases.size >= maxBases) this.bases.clear();
					this.bases.set(shape, [offset, size]);
				}
			}
		}
		return this.process(entry, line, offset, false);
	}

	private process(row: ConversationEntry, line: string, offset: number, seed: boolean) {
		const entry = inner(row);
		const stream = streamOf(row);
		if (stream) {
			this.stream(stream.key, stream.batch, stream.auxiliary, offset, offset + Buffer.byteLength(line) + 1);
			return line;
		}
		const diagnostic = isDiagnostic(entry);
		if (!diagnostic && entry.type !== 'start' && entry.type !== 'messages') return line;
		const bytes = Buffer.byteLength(line);
		if (bytes > segmentByteLimit || offset + bytes > segmentByteLimit) return line;
		const index = diagnostic ? this.diagnostic : this.chat;
		const pending: TextIndex = new Map();
		const refs: Insertion[] = [];
		const pieces: string[] = [];
		let from = 0, chars = 0, stored = 0, budget = 0;
		const copy = (end: number) => {
			const s = line.slice(from, end);
			pieces.push(s);
			chars += s.length;
			stored += Buffer.byteLength(s);
			from = end;
		};
		const part = (start: number, end: number) => {
			if (end <= start) return;
			const text = line.slice(start, end);
			const source = this.chat.get(text) ?? index.get(text) ?? pending.get(text);
			if (seed) {
				if (!source) {
					copy(start);
					this.remember(index, text, [offset + stored, Buffer.byteLength(text)]);
				}
				return;
			}
			copy(start);
			if (source && refs.length < maxRefs && budget + source[1] <= segmentByteLimit * 2) {
				refs.push([chars, ...source]);
				budget += source[1];
				from = end;
			} else if (!source) pending.set(text, [-stored - 1, Buffer.byteLength(text)]);
		};
		fields(line, (start, end, name) => {
			if (entry.type === 'start' && name !== 'instruction') return;
			if (entry.type === 'request' && (name === 'content' || name === 'text' || name === 'input')) {
				const content = line.slice(start, end);
				const open = '<user-request>\\n';
				const wrapper = content.indexOf(open);
				if (wrapper >= 0) {
					const body = wrapper + open.length;
					const close = content.indexOf('\\n</user-request>', body);
					if (close > body && this.chat.has(content.slice(body, close))) {
						part(start + body, start + close);
						return;
					}
				}
			}
			if (entry.type === 'messages' && name === 'content') {
				for (const message of entry.messages) {
					if (!message.taskPrompt?.instruction || message.taskPrompt.instruction >= message.content.length) continue;
					const prefix = escaped(message.content.slice(0, message.taskPrompt.instruction));
					if (line.startsWith(prefix, start) && start + prefix.length <= end && this.chat.has(prefix)) {
						part(start, start + prefix.length);
						part(start + prefix.length, end);
						return;
					}
				}
			}
			part(start, end);
		});
		if (seed) return line;
		let header = '';
		if (refs.length) {
			const frame: Frame = { seq: row.seq!, rv: 2, type: 'shared', sk: false, at: row.at, vis: row.vis, bytes, hash: digest(line), refs };
			header = JSON.stringify(frame).slice(0, -1) + dataKey;
		}
		const dataOffset = offset + Buffer.byteLength(header);
		for (const [text, [start, length]] of pending) this.remember(index, text, [dataOffset - start - 1, length]);
		if (!header) return line;
		copy(line.length);
		return header + pieces.join('') + '}';
	}
}

