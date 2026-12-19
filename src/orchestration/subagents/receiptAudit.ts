import { resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import { inputObject, requiredText } from '../../tools/support/toolInput';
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

const text = { type: 'string', minLength: 1, maxLength: 200 } as const;
const integer = { type: 'integer', minimum: 0 } as const;
export const receiptGroupsSchema = {
	type: 'array', minItems: 1, maxItems: 64,
	description: 'Only for the agent totaling deliveries. Group unique original receipts by batch. Include each qualifying receipt before the cutoff and set quantity to the actual units received. The app checks lines read this turn and totals receipts and units separately.',
	items: { type: 'object', additionalProperties: false, required: ['group', 'unit', 'receipts'], properties: {
		group: { ...text, description: 'Full delivery or batch ID for one batch.' },
		unit: { ...text, maxLength: 12, description: 'Unit exactly as written in the source, e.g. pieces.' },
		receipts: { type: 'array', maxItems: 120, items: {
			type: 'object', additionalProperties: false, required: ['id', 'quantity', 'path', 'line'],
			properties: { id: text, quantity: integer, path: { ...text, maxLength: 1024 }, line: { ...integer, minimum: 1 } },
		} },
	} },
} as const;

export function verifyReceiptGroups(value: unknown, messages: readonly Message[], cwd: string, expected: readonly string[] = []): ReceiptGroup[] {
	if (!Array.isArray(value) || !value.length || value.length > 64) throw new Error('Provide 1 to 64 batches in receipt_groups.');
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
		const input = inputObject(entry, ['group', 'unit', 'receipts']);
		const group = requiredText(input, 'group').trim();
		const unit = requiredText(input, 'unit').trim();
		if (group.length > 200 || groups.has(group) || !/^\p{L}{1,12}$/u.test(unit)) throw new Error('Batch IDs must be unique and units must match the source text.');
		if (expected.length && !expected.includes(group)) throw new Error(`Group strictly by the user-specified batch IDs: ${expected.join(', ')}.`);
		groups.add(group);
		if (!Array.isArray(input.receipts) || input.receipts.length > 120) throw new Error('Submit at most 120 original receipts per batch.');
		const ids = new Set<string>();
		const receipts = input.receipts.map((row: unknown) => {
			const receipt = inputObject(row, ['id', 'quantity', 'path', 'line']);
			const id = requiredText(receipt, 'id').trim();
			const path = requiredText(receipt, 'path').trim();
			const { line, quantity } = receipt;
			if (id.length > 200 || ids.has(id) || path.length > 1024 || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
				|| typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 0) {
				throw new Error(`Batch ${group} has a duplicate receipt ID or invalid citation/quantity format.`);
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
				throw new Error(`Batch ${group} citation ${path}:L${line} could not be verified or is duplicated. Verify receipt ID, quantity, and unit against lines actually read in this turn.`);
			}
			usedSource.add(key);
			ids.add(id);
			return { id, quantity, path, line, original };
		});
		return { group, unit, receipts };
	});
	if (expected.some(id => !groups.has(id))) throw new Error(`Missing itemized submissions for batch(es): ${expected.filter(id => !groups.has(id)).join(', ')}.`);
	if (Buffer.byteLength(JSON.stringify(result)) > 12_000) throw new Error('Itemized receipts exceed the single-submission limit; split evidence gathering by batch.');
	receiptTotals(result);
	return result;
}

export function receiptTotals(groups: readonly ReceiptGroup[]) {
	return groups.map(({ group, unit, receipts }) => {
		const receivedQuantity = receipts.reduce((sum, { quantity }) => sum + quantity, 0);
		if (!Number.isSafeInteger(receivedQuantity)) throw new Error(`Batch ${group} total exceeds safe integer range.`);
		return { group, receivedQuantity, unit, receiptCount: receipts.length, receipts };
	});
}
