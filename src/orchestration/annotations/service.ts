import type { App } from 'obsidian';
import type { ChangeDesc } from '@codemirror/state';
import { isPublicVaultItem } from '../../interaction/vaultSuggestions';
import type { ScribeSettings } from '../../types';
import { annotationBlock, annotationKey, annotationLocation, contextOf, followsEdit, locateAll, annotationPlain, placementOf, repeatedQuote, type Placement } from './locate';
import type { Annotation, AnnotationKind, NewAnnotation } from './model';
import { annotationSettings } from './settings';
import { createAnnotationStore } from './store';

export interface AnnotationPeer {
	record: Annotation;
	note: string;
}

const consistent = (record: Annotation, doc: string) => record.fuzzy
	? doc.slice(record.fuzzy.from, record.fuzzy.to) === record.fuzzy.quote
	: Boolean(record.quote) && doc.slice(record.from, record.to) === record.quote
		&& (!record.repeatCount || record.repeatCount === repeatedQuote(doc, record.quote));

/** 批注按需加载，在内存里定位、跟踪和查询，写入时合并磁盘上的变更。 */
export function createAnnotations(app: App, settings: ScribeSettings, path: string) {
	const listeners = new Set<(notePath: string) => void>();
	const loaded = new Set<() => void>();
	const notify = (notePath: string) => { for (const listener of [...listeners]) listener(notePath); };
	const store = createAnnotationStore(path, notify);
	let notified = false;
	const load = async (): Promise<boolean> => {
		const ready = await store.load();
		if (ready && !notified) {
			notified = true;
			for (const listener of [...loaded]) listener();
		}
		return ready;
	};
	const noteText = async (notePath: string) => {
		const file = app.vault.getFileByPath(notePath);
		if (!file || !isPublicVaultItem(app.vault, file)) return undefined;
		try {
			const content = await app.vault.cachedRead(file);
			if (file.path !== notePath || !app.vault.getFileByPath(notePath) || content.includes('\0')) return undefined;
			return content.replace(/\r\n?/gu, '\n');
		}
		catch { return undefined; }
	};
	const remove = (record: Annotation) => {
		if (store.remove(record)) notify(record.path);
	};

	return {
		store,
		onStorageIssue: store.onIssue.bind(store),
		load,
		list: () => store.all(),
		recordsOf: (notePath: string) => store.recordsOf(notePath),
		subscribe(listener: (notePath: string) => void) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		/** 第一次读取成功后各调用一次：留给旧路径候选的确认框。 */
		onLoaded(listener: () => void) {
			loaded.add(listener);
			return () => { loaded.delete(listener); };
		},

		/** 编辑器用：把一次编辑映射到各条批注，对不上的按找回顺序整体定位；第 1、2 步采用后回写位置。 */
		resolve(notePath: string, doc: string, changes?: ChangeDesc): Placement[] {
			const records = store.recordsOf(notePath);
			if (!records.length) return [];
			let written = false, relocate = false;
			for (const record of records) {
				if (consistent(record, doc)) {
					record.lost = undefined;
					if (!record.repeatCount && !record.fuzzy) {
						const count = repeatedQuote(doc, record.quote);
						if (count) { record.repeatCount = count; written = true; }
					}
					continue;
				}
				if (changes && !record.lost && followsEdit(record, doc, changes)) written = true;
				else relocate = true;
			}
			if (!relocate) {
				if (written) store.commit();
				return records.map(placementOf);
			}
			const placements = locateAll(doc, records);
			for (const item of placements) {
				const { record } = item;
				record.lost = item.lost;
				record.fuzzy = item.fuzzy ? { from: item.from, to: item.to, quote: doc.slice(item.from, item.to) } : undefined;
				// 回写规则：模糊匹配的结果不回写。
				if (item.lost || item.fuzzy) continue;
				const context = contextOf(doc, item.from, item.to);
				if (record.from !== item.from || record.to !== item.to || record.before !== context.before || record.after !== context.after) {
					Object.assign(record, { from: item.from, to: item.to, ...context });
					written = true;
				}
			}
			if (written) store.commit();
			return placements;
		},

		create(record: NewAnnotation): Annotation {
			const added = store.add(record);
			notify(record.path);
			return added;
		},
		/** 返回是否产生了改动。清空即删除；内容没变不写盘。 */
		save(record: Annotation, body: string): boolean {
			if (!store.recordsOf(record.path).includes(record)) return false;
			if (!body.trim()) { remove(record); return true; }
			if (body === record.body) return false;
			record.body = body;
			record.applied = undefined;
			record.updatedAt = Date.now();
			store.commit();
			notify(record.path);
			return true;
		},
		remove,
		/** 删除确认时核对过的整组记录，一次更新存储和视图。 */
		removeNote(notePath: string, expected: readonly Annotation[]): boolean {
			const current = store.recordsOf(notePath);
			if (current.length !== expected.length || current.some((record, index) => record !== expected[index])) return false;
			if (store.remove(current)) notify(notePath);
			return true;
		},
		/** 重新附着到新选区；原始引文保留。 */
		attach(record: Annotation, from: number, to: number, doc: string) {
			const quote = doc.slice(from, to);
			Object.assign(record, { quote, plain: annotationPlain(record.path, quote), from, to, ...contextOf(doc, from, to),
				lost: undefined, fuzzy: undefined, applied: undefined, repeatCount: repeatedQuote(doc, quote), updatedAt: Date.now() });
			store.commit();
			notify(record.path);
		},

		/** 其他笔记里原文相同、并且能在所属笔记中定位的批注。 */
		async peers(record: Annotation): Promise<AnnotationPeer[]> {
			const key = record.quote.trim();
			const others = key ? store.all().filter(item => item.path !== record.path && item.quote.trim() === key) : [];
			const peers: AnnotationPeer[] = [];
			for (const item of others) {
				const text = await noteText(item.path);
				if (text !== undefined && !locateAll(text, [item])[0]?.lost) {
					peers.push({ record: item, note: item.path.slice(item.path.lastIndexOf('/') + 1).replace(/\.md$/iu, '') });
				}
			}
			return peers.sort((a, b) => a.record.createdAt - b.record.createdAt);
		},

		/** 聊天引用笔记时附带的批注段落；设置关闭或没有批注时不发。 */
		async block(notePath: string, content: string, lines?: [number, number]): Promise<string | undefined> {
			if (!annotationSettings(settings).sendWithNotes || !await load()) return undefined;
			const records = store.recordsOf(notePath);
			return records.length ? annotationBlock(content, records, lines) : undefined;
		},

		/** 原文恰好命中待处理批注时，自动审核前先区分按批注改稿和独立编辑。 */
		checkUnboundEdit(notePath: string, doc: string, quote: string) {
			const records = store.recordsOf(notePath);
			if (!records.length || !annotationSettings(settings).sendWithNotes) return;
			const normalized = quote.replace(/\r\n?/gu, '\n');
			if (locateAll(doc, records).some(p => !p.lost && !p.fuzzy && !p.record.applied
				&& doc.slice(p.from, p.to).replace(/\r\n?/gu, '\n') === normalized)) {
				throw new Error('The target quote has a pending annotation shared in this turn. Resubmit with that annotation’s full annotation_key to apply it, even if the quote occurs once. Pass null explicitly only for an ordinary edit independent of the annotation.');
			}
		},
		/** 只允许替换当前批注精确绑定的引文。返回的提交动作由文件写入成功回执触发。 */
		prepareEdit(notePath: string, doc: string, key: string, oldText: string, replacement: string) {
			const id = key.slice(0, key.lastIndexOf('.'));
			const entries = store.recordsOf(notePath);
			const item = locateAll(doc, entries).find(p => p.record.id === id && !p.lost && !p.fuzzy && !p.record.applied && annotationKey(p, doc) === key);
			const normalize = (v: string) => v.replace(/\r\n?/gu, '\n');
			if (!annotationSettings(settings).sendWithNotes || !item || !oldText || normalize(doc.slice(item.from, item.to)) !== normalize(oldText)) {
				throw new Error('The annotation changed, was already applied, or no longer matches the target text. Re-reference the note to verify the annotation.');
			}
			const { record, from, to } = item;
			const newline = doc.match(/\r\n|[\n\r]/u)?.[0] ?? '\n';
			const inserted = normalize(replacement).replaceAll('\n', newline);
			const after = doc.slice(0, from) + inserted + doc.slice(to);
			const location = annotationLocation(doc, item);
			const originalFrom = record.from, originalTo = record.to, revision = record.updatedAt;
			const verify = () => {
				if (!annotationSettings(settings).sendWithNotes || !store.recordsOf(notePath).includes(record)
					|| record.applied || annotationKey(item, doc, location.headings) !== key || record.from !== originalFrom || record.to !== originalTo) {
					throw new Error('The annotation changed during approval; please re-verify.');
				}
			};
			const [start, end] = location.lines;
			const line = start === end ? `line ${start}` : `lines ${start}–${end}`;
			const reason = ['Annotation target', ...(location.headings ?? []), `${line}, column ${location.column}`].join(' · ');
			const evidence = { id: record.id, kind: record.kind, body: record.body, quote: doc.slice(from, to), ...location };
			return { after, reason, evidence, replacement: inserted, verify,
				async commit(saved = after) {
					// 宿主可先通知编辑器重新定位。只更新同一条仍未被用户编辑或重挂的批注。
					if (!store.recordsOf(notePath).includes(record) || record.updatedAt !== revision) return false;
					// 人工改稿只有仍能定位到原来的替换范围时，才将这条批注登记为已处理。
					const newEnd = saved.length - (doc.length - to);
					if (newEnd < from || !saved.startsWith(doc.slice(0, from)) || !saved.endsWith(doc.slice(to))) return false;
					const quote = saved.slice(from, newEnd);
					Object.assign(record, { quote, plain: annotationPlain(record.path, quote), from, to: newEnd,
						...contextOf(saved, from, newEnd), repeatCount: repeatedQuote(saved, quote),
						applied: true, lost: quote ? undefined : true, fuzzy: undefined });
					store.commit();
					await store.flush();
					notify(notePath);
					return true;
				} };
		},

		async rename(oldPath: string, newPath: string) {
			if (!await load()) return;
			if (store.rename(oldPath, newPath)) { notify(oldPath); notify(newPath); }
		},
		/** 找不到所属笔记的批注，按旧路径分组。 */
		orphans(): Map<string, Annotation[]> {
			const groups = new Map<string, Annotation[]>();
			for (const record of store.all()) {
				if (app.vault.getFileByPath(record.path)) continue;
				groups.set(record.path, [...groups.get(record.path) ?? [], record]);
			}
			return groups;
		},
		/** 以旧路径为单位打包查找：大多数原文都命中的笔记才算候选，候选不唯一时不算。返回候选和命中的条数。 */
		async candidate(group: Annotation[]): Promise<{ path: string; found: number } | undefined> {
			const quotes = group.map(record => record.original.replace(/\r\n?/gu, '\n'));
			let found: { path: string; found: number } | undefined;
			// 自动找回只扫描原格式的候选，避免批量读取库中无关的媒体文件。手动重挂不限制格式。
			const extension = group[0]?.path.split('/').at(-1)?.match(/\.([^.]+)$/u)?.[1]?.toLowerCase() ?? '';
			const files = extension === 'md' ? app.vault.getMarkdownFiles()
				: app.vault.getFiles().filter(file => file.extension.toLowerCase() === extension);
			for (const file of files) {
				if (!isPublicVaultItem(app.vault, file)) continue;
				const text = await noteText(file.path);
				if (text === undefined) continue;
				const hits = quotes.filter(quote => quote && text.includes(quote)).length;
				// 过半命中才算大多数，恰好一半不算。
				if (hits * 2 <= quotes.length) continue;
				if (found) return undefined;
				found = { path: file.path, found: hits };
			}
			return found;
		},
		reassign(oldPath: string, newPath: string) {
			const group = store.recordsOf(oldPath);
			if (!group.length) return;
			for (const record of group) record.path = newPath;
			store.commit();
			notify(oldPath);
			notify(newPath);
		},
		edited: (notePath: string) => store.hold(notePath),
		saved: (notePath: string) => store.release(notePath),
		flush: () => store.flush(),
		dispose: () => store.dispose(),
	};
}

export type AnnotationService = ReturnType<typeof createAnnotations>;
export type { AnnotationKind };
