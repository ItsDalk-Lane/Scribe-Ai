import { resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import { fileToolInput, requiredText } from '../../tools/support/fileAccess';
import type { Message } from '../../types';

export interface ReceiptGroup {
	group: string;
	unit: string;
	receipts: { id: string; quantity: number; path: string; line: number; original: string }[];
}

export function wantsReceiptTotals(instruction: string): boolean {
	return /签收/u.test(instruction) && /回执/u.test(instruction) && /实到(?:件数|数量)|签收(?:数量|件数)/u.test(instruction);
}

export function namedReceiptBatches(instruction: string, assignment: string): string[] {
	const ids = /(?:批次(?:编号|号)?|交割号)[：:\s]*([A-Za-z][A-Za-z0-9]*-\d+(?:[、，,]\s*[A-Za-z][A-Za-z0-9]*-\d+)*)/u.exec(instruction)?.[1];
	const assigned = new Set(assignment.match(/(?<![\w-])[A-Za-z][A-Za-z0-9]*-\d+(?![\w-])/gu) ?? []);
	return [...new Set(ids?.split(/[、，,]\s*/u))].filter(id => assigned.has(id));
}

const text = { type: 'string', minLength: 1, maxLength: 200 };
const integer = { type: 'integer', minimum: 0 };
export const receiptGroupsSchema = {
	type: 'array', minItems: 1, maxItems: 64,
	description: '只由负责签收汇总的子助手填写。按批次列出截止前符合任务条件、已去重的每条原始回执。quantity 填该回执的实际件数。应用从本轮读取结果核对原行，分别给出回执条数和数量合计。',
	items: { type: 'object', additionalProperties: false, required: ['group', 'unit', 'receipts'], properties: {
		group: { ...text, description: '单个批次的完整交割号或批次编号。' },
		unit: { ...text, maxLength: 12, description: '原文数量的计量单位，例如「件」。' },
		receipts: { type: 'array', maxItems: 120, items: {
			type: 'object', additionalProperties: false, required: ['id', 'quantity', 'path', 'line'],
			properties: { id: text, quantity: integer, path: { ...text, maxLength: 1024 }, line: { ...integer, minimum: 1 } },
		} },
	} },
};

export function verifyReceiptGroups(value: unknown, messages: readonly Message[], cwd: string, expected: readonly string[] = []): ReceiptGroup[] {
	if (!Array.isArray(value) || !value.length || value.length > 64) throw new Error('请提供 1 至 64 个批次的 receipt_groups。');
	const groups = new Set<string>();
	const usedSource = new Set<string>();
	const requestedPaths = new Map(messages.flatMap(message => message.toolCalls?.flatMap(call => {
		const input = call.input as { file_path?: unknown } | undefined;
		return call.name === 'Read' && typeof input?.file_path === 'string'
			? [[call.id, resolve(cwd, input.file_path)] as const] : [];
	}) ?? []));
	const pages = messages.flatMap(message => {
		const page = message.fileRead;
		return message.role === 'tool' && message.toolName === 'Read' && message.isError === false
			&& !message.incomplete && !message.skipped && !message.truncated && page
			? [{ ...page, requested: requestedPaths.get(message.toolCallId ?? ''), lines: message.content.split('\n').slice(1) }] : [];
	}).reverse();
	const result = value.map((entry: unknown) => {
		const input = fileToolInput(entry, ['group', 'unit', 'receipts']);
		const group = requiredText(input, 'group').trim();
		const unit = requiredText(input, 'unit').trim();
		if (group.length > 200 || groups.has(group) || !/^\p{L}{1,12}$/u.test(unit)) throw new Error('批次编号须唯一，计量单位须与原文一致。');
		if (expected.length && !expected.includes(group)) throw new Error(`请按用户指定的批次编号逐一分组：${expected.join('、')}。`);
		groups.add(group);
		if (!Array.isArray(input.receipts) || input.receipts.length > 120) throw new Error('每批最多提交 120 条原始回执。');
		const ids = new Set<string>();
		const receipts = input.receipts.map((row: unknown) => {
			const receipt = fileToolInput(row, ['id', 'quantity', 'path', 'line']);
			const id = requiredText(receipt, 'id').trim();
			const path = requiredText(receipt, 'path').trim();
			const { line, quantity } = receipt;
			if (id.length > 200 || ids.has(id) || path.length > 1024 || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
				|| typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 0) {
				throw new Error(`批次 ${group} 的回执编号重复，或出处、数量格式无效。`);
			}
			const absolute = resolve(cwd, path);
			const source = pages.find(page => page.path === absolute || page.requested === absolute);
			const page = source && pages.find(page => page.path === source.path && page.fingerprint === source.fingerprint
				&& line > page.start && line <= page.end);
			const key = JSON.stringify([source?.path, line]);
			const raw = page?.lines[line - 1 - page.start];
			const prefix = `${line}\t`;
			const original = raw?.startsWith(prefix) ? raw.slice(prefix.length) : '';
			const amount = new RegExp(`(?<![\\d.,+−-])${quantity}\\s*${unit}(?![A-Za-z])`, 'u');
			const sourceBatches = original.match(/(?<![\w-])[A-Za-z][A-Za-z0-9]*-\d+(?![\w-])/gu)?.filter(id => expected.includes(id)) ?? [];
			if (usedSource.has(key) || !original.includes(id) || !amount.test(original) || sourceBatches.some(id => id !== group)) {
				throw new Error(`批次 ${group} 的出处 ${path}:L${line} 无法核对或重复。请依本轮实际读取的原行核对回执编号、数量和单位。`);
			}
			usedSource.add(key);
			ids.add(id);
			return { id, quantity, path, line, original };
		});
		return { group, unit, receipts };
	});
	if (expected.some(id => !groups.has(id))) throw new Error(`还缺少这些批次的逐条交稿：${expected.filter(id => !groups.has(id)).join('、')}。`);
	if (Buffer.byteLength(JSON.stringify(result)) > 12_000) throw new Error('逐条回执超过单份交稿上限，请按批次分开取证。');
	receiptTotals(result);
	return result;
}

export function receiptTotals(groups: readonly ReceiptGroup[]) {
	return groups.map(({ group, unit, receipts }) => {
		const receivedQuantity = receipts.reduce((sum, { quantity }) => sum + quantity, 0);
		if (!Number.isSafeInteger(receivedQuantity)) throw new Error(`批次 ${group} 合计超出精确整数范围。`);
		return { group, receivedQuantity, unit, receiptCount: receipts.length, receipts };
	});
}
