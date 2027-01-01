// 可选的离线基线维护。用户手动刷新时使用相同的解析规则，普通构建不访问文档。
import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { effortDocuments as files, googleEfforts, groqEfforts, cerebrasEfforts, openaiEfforts, openaiPageIds } from '../src/communication/effortDocuments.ts';
export { googleEfforts, groqEfforts, cerebrasEfforts, openaiEfforts };

async function download(url) {
	const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
	if (!response.ok) throw new Error(url + ' ' + response.status);
	return (await response.text()).replaceAll('\r\n', '\n');
}

export async function collectEfforts(read = download) {
	const [google, cerebras, groq, index] = await Promise.all(Object.values(files).map(read));
	const ids = openaiPageIds(index);
	const openai = [];
	for (let i = 0; i < ids.length; i += 4) {
		const group = await Promise.all(ids.slice(i, i + 4).map(async id =>
			openaiEfforts(await read('https://developers.openai.com/api/docs/models/' + id + '.md'), id)));
		openai.push(...group.flat());
	}
	const data = { google: googleEfforts(google), cerebras: cerebrasEfforts(cerebras), groq: groqEfforts(groq), openai };
	return Object.entries(data).flatMap(([provider, rows]) => {
		if (!rows.length || new Set(rows.map(row => row.model)).size !== rows.length) {
			throw new Error('Empty or duplicate effort records for ' + provider);
		}
		return rows.sort((a, b) => a.model < b.model ? -1 : 1).map(row => ({ provider, ...row }));
	});
}

export function checkReplacement(previous, rows) {
	const missing = previous.filter(old => !rows.some(row => old.provider === row.provider && old.model === row.model));
	if (missing.length) throw new Error('Review missing effort records before replacing the catalog: '
		+ missing.map(row => row.provider + '/' + row.model).join(', '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const target = new URL('../src/communication/modelEfforts.json', import.meta.url);
	const staging = new URL(target.href + '.' + process.pid + '.tmp');
	const rows = await collectEfforts();
	const old = JSON.parse(await readFile(target, 'utf8'));
	checkReplacement(old.rows, rows);
	const checkedAt = new Date().toISOString().slice(0, 10);
	const lines = rows.map(row => '\t\t' + JSON.stringify(row));
	await writeFile(staging, '{\n\t"checkedAt": "' + checkedAt + '",\n\t"rows": [\n' + lines.join(',\n') + '\n\t]\n}\n');
	await rename(staging, target);
	console.log('Updated ' + rows.length + ' reasoning records from ' + Object.keys(files).length + ' providers.');
}

