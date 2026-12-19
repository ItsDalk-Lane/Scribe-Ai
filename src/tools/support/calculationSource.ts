import { calculationMethods } from './calculationCapabilities';

// 仅在预先声明输入时使用。先载入完整数据，再将纯计算交给模型脚本。
// 只改变文件块的次序。保留行号、同文件内的记录次序及每个来源的原始编号。
export const calculationSource = String.raw`
	const calculate = async (dataset, reverse) => {
		const {rows, issues, files} = dataset;
		if (reverse) {
			files.reverse();
			// 同一文件内比较结果相等，稳定排序保留原来的行次序。
			rows.sort((a,b)=>b.source-a.source);
			issues.sort((a,b)=>b.source-a.source);
		}
		const tables = Object.create(null);
		const values = rows.map(row => {
			(tables[row.format] ??= []).push(row.value);
			return row.value;
		});
		// 只记录精确等值的异型键冲突，不自动转换标识符或把正常缺失判为错误。
		let keyTypeConflict = false;
		class Lookup extends Map {
			has(key) {
				if (super.has(key)) return true;
				if (!keyTypeConflict) {
					if (Number.isSafeInteger(key)) keyTypeConflict = super.has(String(key));
					else if (typeof key === 'string' && key.length <= 17) {
						const n = Number(key);
						keyTypeConflict = Number.isSafeInteger(n) && String(n) === key && super.has(n);
					}
				}
				return false;
			}
			get(key) {
				const value = super.get(key);
				if (value === undefined) this.has(key);
				return value;
			}
		}
		const build = (items, key, unique) => {
			if (!Array.isArray(items) || !(typeof key === 'function' || typeof key === 'string'))
				throw new Error('Expected an array and a key function or field name.');
			const result = new Lookup();
			for (const item of items) {
				const k = typeof key === 'function' ? key(item) : Object.hasOwn(item,key) ? item[key] : undefined;
				if (!['string','number','boolean'].includes(typeof k) || (typeof k === 'number' && !Number.isFinite(k)))
					throw new Error('Missing or non-scalar key. Use an explicit scalar or encode composite fields with JSON.stringify.');
				if (unique) {
					if (Map.prototype.has.call(result,k)) throw new Error('Duplicate index key. Use group for one-to-many relationships.');
					result.set(k,item);
				} else if (Map.prototype.has.call(result,k)) result.get(k).push(item);
				else result.set(k,[item]);
			}
			return result;
		};
		// 每级只比较上一级的并列者。保留每级数量，不能用最终去重后的数量代替前一级。
		let priorities = 0;
		const compare = (a, b) => {
			if (Array.isArray(a) && Array.isArray(b)) {
				for (let i = 0; i < Math.min(a.length, b.length); i++) {
					const c = compare(a[i], b[i]);
					if (c) return c;
				}
				return a.length - b.length;
			}
			if (typeof a !== typeof b || !(typeof a === 'string' || (Number.isFinite(a) && Number.isFinite(b))))
				throw new Error('Each priority needs comparable strings, finite numbers or arrays. Normalize types first.');
			return a < b ? -1 : a > b ? 1 : 0;
		};
		const select = (items, ...keys) => {
			if (!Array.isArray(items) || !keys.length || keys.some(key => typeof key !== 'function'))
				throw new Error('Use data.select(array, keyFn, ...) in priority order.');
			const counts = [];
			for (const key of keys) {
				const kept = [];
				let best;
				for (const item of items) {
					const value = key(item);
					compare(value, value);
					const c = kept.length ? compare(value, best) : -1;
					if (c < 0) { best = value; kept.length = 0; }
					if (c <= 0) kept.push(item);
				}
				items = kept;
				counts.push(items.length);
			}
			if (items.length) priorities = Math.max(priorities, keys.length);
			return {items,counts};
		};
		// 在线产生的候选只保留当前并列者。第 i 个键更优时，前缀仍并列，后缀的旧计数全部失效。
		// 数组版仍逐级收窄，避免提前访问已淘汰行中可能不存在的次级字段。
		const selector = (...keys) => {
			if (!keys.length || keys.some(key => typeof key !== 'function'))
				throw new Error('Use data.selector(keyFn, ...) in priority order.');
			let best = [], counts = keys.map(()=>0), items = [];
			return Object.freeze({
				add(item) {
					const next = [], tally = counts.slice();
					let better = !items.length;
					for (let i = 0; i < keys.length; i++) {
						const value = keys[i](item);
						compare(value, value);
						next.push(value);
						const c = better ? -1 : compare(value, best[i]);
						if (c > 0) { counts = tally; return; }
						if (c < 0) better = true;
						tally[i] = better ? 1 : tally[i] + 1;
					}
					counts = tally;
					if (better) { best = next; items = []; }
					items.push(item);
				},
				finish() {
					if (items.length) priorities = Math.max(priorities, keys.length);
					return {items:items.slice(),counts:counts.slice()};
				}
			});
		};
		let failed = false, checks = 0, used = 0;
		const methods = {
			field: runnable.field, select, selector, items: flatten,
			index: (items, key) => build(items,key,true),
			group: (items, key) => build(items,key,false),
			assert(ok, message) {
				if (ok !== true) {
					failed = true;
					if (typeof ok !== 'boolean') throw new Error('Assertion requires a boolean, got ' + typeof ok + '. Use an explicit comparison.');
					throw new Error(typeof message === 'string' ? message : 'Data assertion failed.');
				}
				checks++;
			}
		};
		const data = {rows, values, files, issues, tables};
		${JSON.stringify(calculationMethods)}.forEach((name, i) => {
			const fn = methods[name];
			if (!fn) throw new Error('Unknown calculation method: ' + name);
			data[name] = (...args) => {
				const value = fn(...args);
				used |= 1 << i;
				return value;
			};
		});
		Object.freeze(data);
		const answer = await program(data);
		if (failed) throw new Error('A data assertion failed. Resolve it before returning an answer.');
		if (answer === undefined) throw new Error('Missing result. End the function body with explicit return { ... }; a final expression alone is discarded.');
		// JSON 默认会静默抛掉 undefined 或把无穷大变成 null。分析结果必须可无损序列化。
		const encoded = stringify(answer, (_, value) => {
			if ((typeof value === 'number' && !Number.isFinite(value)) ||
				['undefined','symbol','function'].includes(typeof value) || value instanceof Map || value instanceof Set)
				throw new Error('Return finite JSON values. Convert maps and sets and handle missing values explicitly.');
			return value;
		});
		return {encoded,checks,priorities,used,keyTypeConflict};
	};
`;
