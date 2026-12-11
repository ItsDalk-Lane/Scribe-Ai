import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { FileSystemAdapter, Vault } from 'obsidian';
import { isMap, isScalar, parseDocument } from 'yaml';
import { isPublicVaultPath } from '../../interaction/vaultSuggestions';
import { isVisibleVaultRelativePath } from '../vaultPaths';
import type { AutomationRule } from './rules';

export type NoteRule = Extract<AutomationRule, { kind: 'note' }>;
type SummaryOptions = Pick<NoteRule, 'prompt' | 'model'>;
export interface SummaryNote {
	body: string;
	summary: string;
	write: (summary: string, signal: AbortSignal) => Promise<void>;
}

export interface NoteSummaries {
	hasFolder: (path: string) => boolean;
	read: (path: string) => Promise<SummaryNote | undefined>;
	generate: (body: string, rule: SummaryOptions, signal: AbortSignal) => Promise<{ summary: string; tokens?: number }>;
}

export function noteReceipt(body: string, summary: string, rule: NoteRule) {
	return createHash('sha256').update(JSON.stringify([body, summary, rule.prompt, rule.model])).digest('hex');
}

const key = '摘要';
export function summaryDocument(source: string) {
	const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
	const text = source.slice(bom.length);
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	if (!/^---[ \t]*(?:\r?\n|$)/u.test(text)) {
		return { body: text, summary: '', replace: (value: string) =>
			bom + ['---', key + ': ' + JSON.stringify(value), '---', text].join(eol) };
	}
	const header = /^(---[ \t]*\r?\n)([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/mu.exec(text);
	if (!header || header.index !== 0) throw new Error('笔记属性缺少结束分隔线。');
	const yaml = header[2]!;
	const doc = parseDocument(yaml);
	const map = doc.contents;
	if (doc.errors.length || map && !isMap(map)) throw new Error('笔记属性不是有效的 YAML 映射。');
	const value = doc.get(key, true);
	if (value != null && (!isScalar(value) || value.value != null && typeof value.value !== 'string')) {
		throw new Error('已有的摘要属性需要是文本。');
	}
	const body = text.slice(header[0].length);
	return { body, summary: isScalar(value) && typeof value.value === 'string' ? value.value : '', replace(summary: string) {
		const quoted = JSON.stringify(summary);
		let updated: string;
		if (!doc.has(key) && !map?.flow) updated = yaml + key + ': ' + quoted + eol;
		else if (isScalar(value) && value.range && value.range[0] < value.range[1]
			&& value.type !== 'BLOCK_LITERAL' && value.type !== 'BLOCK_FOLDED') {
			updated = yaml.slice(0, value.range[0]) + quoted + yaml.slice(value.range[1]);
		} else {
			doc.set(key, summary);
			updated = doc.toString({ lineWidth: 0 }).replace(/\r?\n/gu, eol);
		}
		return bom + header[1] + updated + header[3] + body;
	} };
}

export function vaultNoteSummaries(vault: Vault, generate: NoteSummaries['generate']): NoteSummaries {
	const base = (vault.adapter as FileSystemAdapter).getBasePath();
	const visible = (path: string) => isVisibleVaultRelativePath(path) && isPublicVaultPath(vault, path);
	async function checkPath(path: string) {
		const target = join(await realpath(base), path);
		if (relative(target, await realpath(target)) || (await stat(target)).nlink !== 1) {
			throw new Error('摘要规则仅支持指定文件夹内的普通笔记。');
		}
	}
	return {
		generate, hasFolder: path => visible(path) && !!vault.getFolderByPath(path),
		async read(path) {
			const file = vault.getFileByPath(path);
			if (!file || !visible(path) || file.extension.toLowerCase() !== 'md') return;
			await checkPath(path);
			const original = summaryDocument(await vault.read(file));
			return { ...original, async write(summary, signal) {
				await checkPath(path);
				await vault.process(file, current => {
					signal.throwIfAborted();
					if (file.path !== path || vault.getFileByPath(path) !== file) throw new Error('笔记已移动或删除。');
					const latest = summaryDocument(current);
					if (latest.body !== original.body || latest.summary !== original.summary) throw new Error('笔记已再次编辑，本次摘要未写入。');
					return latest.summary === summary ? current : latest.replace(summary);
				});
			} };
		},
	};
}
