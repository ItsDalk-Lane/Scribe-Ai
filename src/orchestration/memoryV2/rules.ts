import type { MemoryV2Record, MemoryV2Validity } from './types';
import { MemoryV2Error } from './types';

/** 有效期采用开始时刻包含、结束时刻不包含的区间；未填写的一端开放。 */
export function isWithinValidity(validity: MemoryV2Validity, at: number): boolean {
	if (validity.from !== undefined && at < validity.from) return false;
	if (validity.until !== undefined && at >= validity.until) return false;
	return true;
}

export function isValidityEmpty(validity: MemoryV2Validity): boolean {
	return validity.from === undefined && validity.until === undefined;
}

/** 只有当前有效、未停用、未过期且来源核验通过的条目才可以自动加载。 */
export function isEffectiveRecord(record: Pick<MemoryV2Record, 'status' | 'validity' | 'verification'>, at = Date.now()): boolean {
	return record.status === 'active' && record.verification === 'ok' && isWithinValidity(record.validity, at);
}

export function normalizeValidity(value: MemoryV2Validity | undefined): MemoryV2Validity {
	if (!value) return {};
	const parse = (raw: unknown, label: string): number | undefined => {
		if (raw === undefined || raw === null) return undefined;
		if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new MemoryV2Error('invalid', `${label}必须是有效时间。`);
		if (raw < 0) throw new MemoryV2Error('invalid', `${label}不能为负数。`);
		return Math.floor(raw);
	};
	const from = parse(value.from, '有效期开始时间');
	const until = parse(value.until, '有效期结束时间');
	if (from !== undefined && until !== undefined && from >= until) {
		throw new MemoryV2Error('invalid', '有效期结束时间必须晚于开始时间。');
	}
	return { ...(from !== undefined ? { from } : {}), ...(until !== undefined ? { until } : {}) };
}

export function isWiderScope(from: string, to: string): boolean {
	const rank: Record<string, number> = { task: 0, conversation: 1, workspace: 2, personal: 3 };
	return (rank[to] ?? 0) > (rank[from] ?? 0);
}