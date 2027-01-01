import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const load = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(row => JSON.parse(row)) : [];
export const save = (path, rows) => writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
export function evidence(row) {
	const { policy, id, instruction, status, receipts, approvals, disk, annotated, answer, restored, report, submitted,
		activity, index, searches, pageAttempts, outbound, error } = row;
	const turns = row.observed.map(({ text, calls, check, error, finish }) => ({ text, calls, check, error, finish }));
	const sample = { policy, id, instruction, turns, receipts, approvals, disk, annotated, answer, status, restored,
		report, submitted, activity, index, searches, pageAttempts, outbound, error };
	return { code: sha(sample).slice(0, 20), ...sample };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	const [dir, dest] = process.argv.slice(2);
	const rows = load(join(dir, 'tasks.jsonl'));
	assert.ok(rows.length);
	mkdirSync(dest, { recursive: true, mode: 0o700 });
	for (const policy of new Set(rows.map(r => r.policy))) {
		const seen = new Map();
		for (const row of rows.filter(r => r.policy === policy)) {
			const item = evidence(row);
			if (seen.has(item.code)) assert.deepEqual(seen.get(item.code), item);
			seen.set(item.code, item);
		}
		const packets = [...seen.values()].sort((a,b) => a.code.localeCompare(b.code));
		save(join(dest, policy + '.jsonl'), packets);
		console.log(policy, packets.length);
	}
}
