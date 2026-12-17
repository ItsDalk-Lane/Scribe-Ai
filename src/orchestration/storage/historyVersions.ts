import type { HistoryRank } from './historyOrder';

// 与既有空标记的组号保持一致。分组只用来扩大核对范围，不能证明文件未改写。
export const writerGroups = 16;
export function writeGroup(id: string) {
	if (id.length === 36 && id[8] === '-' && /^[0-9a-f]{2}/u.test(id)) return (parseInt(id.slice(0, 2), 16) >>> 1) % writerGroups;
	let value = 0;
	for (let i = 0; i < id.length; i++) value = Math.imul(value ^ id.charCodeAt(i), 16777619);
	return (value ^ (value >>> 16)) & (writerGroups - 1);
}

interface Sample {
	directory: string;
	version: string;
	compressed: boolean;
	archived: boolean;
	updatedAt: number;
}

// 只在一次冷查询和原有归档检查同时进行时交接已经核实的文件版本。
// 不接收查询之前的读取，不以缺少样本、组内数量或合计值推断任何一行。
export class HistorySamples {
	private readonly samples = new Map<string, Sample>();

	constructor(private readonly limit: number) {}

	get full() { return this.samples.size >= this.limit; }

	clear() { this.samples.clear(); }

	add(id: string, sample: Sample) {
		if (!this.full) this.samples.set(id, sample);
	}

	matches(row: HistoryRank) {
		const sample = this.samples.get(row.id);
		if (!sample) return false;
		this.samples.delete(row.id);
		const proof = row.proof;
		return !!proof && proof.directory === sample.directory && proof.parts === 1
			&& !!row.archived === sample.archived
			&& proof.flags === Number(sample.compressed) && proof.version === sample.version
			&& (row.state === 'hidden' || row.updatedAt === sample.updatedAt);
	}
}
