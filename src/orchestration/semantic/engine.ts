export type Corpus = 'notes' | 'chats';
export type Scope = Corpus | 'all';
export interface Fragment {
	key: string;
	hash: string;
	workspace: string;
	manualOnly?: boolean;
	text: string;
	heading: string;
	role?: 'user' | 'assistant';
	time?: number;
}
interface Posting {
	term: string;
	pairs: number[];
	stale: number;
}
interface Row extends Omit<Fragment, 'text' | 'heading'> {
	id: number;
	postings: Posting[];
	length: number;
	vector?: Float32Array;
}
export type VectorRow = Pick<Row, 'hash' | 'vector'>;
export interface Candidate {
	doc: string;
	key: string;
	hash: string;
	cosine?: number;
	semanticFloor?: number;
	lexical?: number;
	matchedTerms?: number;
	score: number;
}
export type Operation =
	| { type: 'put'; doc: string; parts: Fragment[]; cached: VectorRow[] }
	| { type: 'vectors'; doc: string; vectors: [string, Float32Array][] }
	| { type: 'remove'; doc: string }
	| { type: 'search'; docs: string[]; workspace?: string; query: string; vector?: Float32Array; before?: number; after?: number; role?: Fragment['role'] };

export type Result = VectorRow[] | Candidate[] | undefined;

// Self-contained so the production bundle can run the same engine in a Web Worker.
export function createIndex() {
	const docs = new Map<string, Row[]>();
	// One shared posting per term, with compact [row id, frequency] pairs.
	// IDs never get reused. Retired IDs have no reference back to vectors or source data.
	const inverted = new Map<string, Posting>();
	const live = new Map<number, Row>();
	let serial = 0;
	const normalize = (s: string) => s.normalize('NFKC').toLowerCase();
	function tokens(value: string) {
		const terms: string[] = [];
		for (const [term] of normalize(value).matchAll(/[\p{Script=Han}]+|[\p{Script=Latin}\p{N}]+(?:[._-][\p{Script=Latin}\p{N}]+)*|[\p{L}]+?/gu)) {
			if (/^\p{Script=Han}/u.test(term)) {
				const chars = Array.from(term);
				if (chars.length === 1) terms.push(term);
				for (let i = 1; i < chars.length; i++) terms.push(chars[i - 1]! + chars[i]!);
			} else {
				terms.push(term);
				if (/[._-]/u.test(term)) terms.push(...term.split(/[._-]/u).filter(w => w.length > 1));
			}
		}
		return terms;
	}
	function remove(doc: string) {
		const rows = docs.get(doc) ?? [];
		const touched = new Set<Posting>();
		for (const row of rows) {
			live.delete(row.id);
			for (const posting of row.postings) {
				posting.stale++;
				touched.add(posting);
			}
		}
		for (const posting of touched) {
			const pairs = posting.pairs;
			if (posting.stale * 2 === pairs.length) inverted.delete(posting.term);
			else if (posting.stale * 8 >= pairs.length) {
				const kept: number[] = [];
				for (let i = 0; i < pairs.length; i += 2) if (live.has(pairs[i]!)) kept.push(pairs[i]!, pairs[i + 1]!);
				posting.pairs = kept;
				posting.stale = 0;
			}
		}
		docs.delete(doc);
	}
	function put(doc: string, parts: Fragment[], cached: VectorRow[]) {
		const reuse = new Map(cached.map(row => [row.hash, row.vector]));
		remove(doc);
		const rows = parts.map(({ text, heading, ...location }) => {
			const words = new Map<string, number>();
			const body = tokens(text);
			for (const term of body) words.set(term, (words.get(term) ?? 0) + 1);
			for (const term of tokens(heading)) words.set(term, (words.get(term) ?? 0) + 2);
			const row: Row = { id: ++serial, key: location.key, hash: location.hash, workspace: location.workspace,
				time: location.time, role: location.role, manualOnly: location.manualOnly, postings: [], length: Math.max(body.length, 1), vector: reuse.get(location.hash) };
			live.set(row.id, row);
			for (const [term, count] of words) {
				let posting = inverted.get(term);
				if (!posting) {
					posting = { term, pairs: [], stale: 0 };
					inverted.set(term, posting);
				}
				posting.pairs.push(row.id, count);
				row.postings.push(posting);
			}
			return row;
		});
		docs.set(doc, rows);
		return rows?.map(({ hash, vector }) => ({ hash, vector }));
	}
	function search(op: Extract<Operation, { type: 'search' }>) {
		const allowed = new Map<Row, string>();
		let total = 0;
		for (const id of op.docs) for (const row of docs.get(id) ?? []) {
			if (op.workspace !== undefined && (op.workspace !== row.workspace || row.manualOnly)) continue;
			if (op.role && row.role !== op.role) continue;
			if (op.before !== undefined && (!row.time || row.time > op.before)) continue;
			if (op.after !== undefined && (!row.time || row.time < op.after)) continue;
			allowed.set(row, id);
			total += row.length;
		}
		const n = allowed.size;
		if (!n) return [];
		const avg = total / n;
		const lexical = new Map<Row, number>();
		// Question scaffolding should not outweigh a subject simply because it is rare in written notes.
		const terms = new Set(tokens(op.query).filter(term =>
			!/^(?:什么|是什|怎么|如何|哪里|在哪|多少|是否|需要|请问|可以|能否|我的|你的|那个|这个|哪些|哪天|a|an|the|and|how|is|in|of|to|at|on|what|when|where|why|my|i|do|did|are|please)$/u.test(term)));
		const ids = [...terms].filter(t => /[a-z]/u.test(t) && /\d/u.test(t) && /[._-]/u.test(t));
		const exact = new Set<Row>();
		const anchored = new Set<string>();
		// Code-only questions remain exact. A separate clause may refer to a preference
		// or a second source which does not repeat the project number.
		const mixed = ids.length && tokens(normalize(op.query).replace(/[a-z0-9]+(?:[._-][a-z0-9]+)+/gu, '')).length > 0;
		const clauses = mixed ? normalize(op.query).split(/[?？。!！,，;；\n]/u) : [];
		const independent = clauses.filter(c => !ids.some(id => c.includes(id)));
		const hasIndependent = independent.some(c => tokens(c).some(t => t.length > 1 && terms.has(t)));
		const preference = mixed && /偏好|喜好|记忆|聊天|以前|上次|之前|我(?:要|选|喜欢|决定)|\b(?:prefer\w*|remember|recall|chats?|previous\w*)\b/iu.test(op.query);
		const otherTerms = new Set((hasIndependent ? independent : preference ? clauses : [])
			.flatMap(c => tokens(c.replace(/[a-z0-9]+(?:[._-][a-z0-9]+)+/gu, '')))
			.filter(t => t.length > 1 && terms.has(t) && !/^(?:项目|编号|检索|搜索|查找|错误|代码|报错|查一|一下|记录|验证|project|code|error|search|find|id)$/u.test(t)));
		for (const term of terms) {
			const posting = inverted.get(term);
			if (!posting) continue;
			const { pairs } = posting;
			let df = 0;
			for (let i = 0; i < pairs.length; i += 2) {
				const row = live.get(pairs[i]!);
				if (row && allowed.has(row)) df++;
			}
			const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
			for (let i = 0; i < pairs.length; i += 2) {
				const row = live.get(pairs[i]!);
				if (!row || !allowed.has(row)) continue;
				if (ids.includes(term)) {
					exact.add(row);
					anchored.add(allowed.get(row)!);
				}
				const f = pairs[i + 1]!;
				const weight = idf * f * 2.2 / (f + 1.2 * (0.25 + 0.75 * row.length / avg));
				lexical.set(row, (lexical.get(row) ?? 0) + weight);
			}
		}
		type Hit = { row: Row; value: number };
		const words: Hit[] = [], semantic: Hit[] = [];
		function offer(list: Hit[], row: Row, value: number) {
			if (list.length === 40 && list[39]!.value >= value) return;
			let i = list.length;
			while (i && list[i - 1]!.value < value) i--;
			list.splice(i, 0, { row, value });
			if (list.length > 40) list.pop();
		}
		const query = op.vector;
		let sum = 0, squares = 0, samples = 0;
		for (const row of allowed.keys()) {
			if (ids.length && !exact.has(row)) {
				if (!mixed) continue;
				const sameNote = !row.role && anchored.has(allowed.get(row)!);
				if (!sameNote) {
					if (!otherTerms.size || (!row.role && !hasIndependent)) continue;
					const shared = row.postings.reduce((count, p) => count + Number(otherTerms.has(p.term)), 0);
					if (shared < (hasIndependent ? 1 : 2)) continue;
					// Shared words such as “error” must not turn a different identifier into a match.
					if (row.postings.some(p => /[a-z]/u.test(p.term) && /\d/u.test(p.term) && /[._-]/u.test(p.term))) continue;
				}
			}
			const weight = lexical.get(row);
			if (weight) offer(words, row, weight);
			const v = row.vector;
			if (v && query && v.length === query.length) {
				let dot = 0;
				for (let i = 0; i < v.length; i++) dot += v[i]! * query[i]!;
				sum += dot;
				squares += dot * dot;
				samples++;
				if (dot > 0) offer(semantic, row, dot);
			}
		}
		// A high average cosine (common with smaller encoders) is a poor match on its own.
		const average = sum / Math.max(1, samples);
		const deviation = Math.sqrt(Math.max(0, squares / Math.max(1, samples) - average ** 2));
		const floor = samples < 8 ? 0.55 : Math.min(0.95, Math.max(0.25, average + (samples < 32 ? 1.8 : 2.5) * deviation));
		const pool = new Map<Row, Candidate>();
		const protect = new Set<Row>();
		for (const list of [semantic, words]) list.forEach(({ row, value }, rank) => {
			const hit = pool.get(row) ?? { doc: allowed.get(row)!, key: row.key, hash: row.hash, score: 0 };
			if (list === words) {
				hit.lexical = value;
				hit.matchedTerms = row.postings.reduce((total, p) => total + Number(terms.has(p.term)), 0);
			} else { hit.cosine = value; hit.semanticFloor = floor; }
			hit.score += 1 / (61 + rank);
			if (list === words && exact.has(row)) hit.score += 1 / 60;
			if (rank < 3) protect.add(row);
			pool.set(row, hit);
		});
		const best = [...pool.keys()].sort((a, b) => pool.get(b)!.score - pool.get(a)!.score);
		const selected = new Set([...protect, ...best].slice(0, 20));
		return best.filter(row => selected.has(row)).map(row => pool.get(row)!);
	}
	return (op: Operation): Result => {
		switch (op.type) {
			case 'search': return search(op);
			case 'put': return put(op.doc, op.parts, op.cached);
			case 'remove': remove(op.doc); return;
			case 'vectors': {
				const updates = new Map(op.vectors);
				const rows = docs.get(op.doc);
				for (const row of rows ?? []) {
					const vector = updates.get(row.hash);
					if (vector) row.vector = vector;
				}
				return rows?.map(({ hash, vector }) => ({ hash, vector }));
			}
		}
	};
}

export function startEngine() {
	const source = 'const apply=(' + createIndex.toString() + ')();'
		+ 'onmessage=({data:{id,op}})=>{if(!op){self.close();return;}'
		+ 'try{postMessage({id,result:apply(op)})}catch{postMessage({id,failed:true})}}';
	const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
	let worker: Worker;
	try { worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
	let serial = 0;
	const pending = new Map<number, { resolve: (value: Result) => void; reject: (error: Error) => void }>();
	let stopped = false;
	function close() {
		if (stopped) return;
		stopped = true;
		// Allow the worker to finish its current operation and dispose its own heap on reload.
		worker.onmessage = null;
		worker.postMessage({});
		for (const job of pending.values()) job.reject(new Error('Search worker stopped.'));
		pending.clear();
	}
	worker.onerror = worker.onmessageerror = () => {
		close();
		worker.terminate();
	};
	worker.onmessage = ({ data }: MessageEvent<{ id: number; result?: Result; failed?: boolean }>) => {
		const job = pending.get(data.id);
		pending.delete(data.id);
		if (data.failed) job?.reject(new Error('Index operation failed.'));
		else job?.resolve(data.result);
	};
	return {
		close,
		run(op: Operation) {
			return new Promise<Result>((resolve, reject) => {
				if (stopped) throw new Error('Search worker stopped.');
				const id = ++serial;
				pending.set(id, { resolve, reject });
				worker.postMessage({ id, op });
			});
		},
	};
}
