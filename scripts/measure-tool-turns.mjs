import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { measureTaskRows } from './benchmark-browser.mjs';

// 只在请求与用量能逐一配对时分摊成本。后续工具请求可能是新步骤，不能自动算作重复核验。
function requestCosts(rows) {
	let pending;
	const steps = [];
	for (const row of rows) {
		if (row.type === 'request') {
			if (pending || !Number.isFinite(row.at)) return null;
			pending = row;
		}
		for (const { reportedUsage: usage, toolCalls } of row.messages ?? []) {
			if (!usage) continue;
			if (!pending || !Number.isFinite(row.at) || row.at < pending.at
				|| ![usage.prompt, usage.output, usage.total].every(Number.isSafeInteger)) return null;
			steps.push({
				stage: !steps.length ? 'first' : toolCalls?.length ? 'followUpTools' : 'followUpText',
				elapsedMs: row.at - pending.at, prompt: usage.prompt, output: usage.output, total: usage.total,
				explicitThinkingDisabled: pending.snapshot?.body?.enable_thinking === false,
			});
			pending = undefined;
		}
	}
	return pending ? null : steps;
}

// 只读取显式提供的本地记录。逐任务释放原文，输出中不带指令、工具参数、路径或正文。
export async function* measureTurns(lines) {
	const turns = new Map();
	let line = 0;
	for await (const text of lines) {
		line++;
		if (!text.trim()) continue;
		let row;
		try { row = JSON.parse(text); }
		catch { throw new Error('第 ' + line + ' 行不是完整记录。'); }
		const id = row.type === 'start' ? row.task?.id : row.taskId;
		if (!id) continue;
		if (row.type === 'start') turns.set(id, []);
		const rows = turns.get(id);
		if (!rows) continue;
		if (row.type === 'audit' ? row.audit.kind === 'tool' : ['start', 'messages', 'finish', 'request'].includes(row.type)) rows.push(row);
		if (row.type !== 'finish') continue;
		turns.delete(id);
		const messages = rows.flatMap(entry => entry.messages ?? []);
		const calls = messages.flatMap(m => m.toolCalls ?? []);
		const ids = new Set(calls.map(c => c.id));
		const receipts = messages.filter(m => m.role === 'tool');
		const returned = new Set(receipts.map(m => m.toolCallId));
		const audits = rows.flatMap(entry => entry.audit ?? []);
		const nested = audits.filter(a => a.phase === 'start' && !ids.has(a.callId)
			&& ids.has(a.callId.slice(0, a.callId.lastIndexOf('/'))) && /\/\d+$/u.test(a.callId));
		const first = audits.find(a => a.phase === 'end' && a.ok && ids.has(a.callId) && a.tool !== 'search_tools');
		const time = first?.at - rows[0].at;
		let archiveAttempts = 0, unconfirmed = 0;
		for (const receipt of receipts) {
			const progress = receipt.execution?.progress;
			if (progress?.kind === 'archive') {
				archiveAttempts += progress.ids.length + progress.failed.length;
				unconfirmed += progress.total - progress.ids.length;
			} else if (progress?.kind === 'batch') unconfirmed += progress.total - progress.completed;
		}
		yield {
			...measureTaskRows(rows), status: row.status,
			requestCosts: requestCosts(rows),
			searches: calls.filter(c => c.name === 'search_tools').length,
			nestedCalls: nested.length, archiveAttempts, unconfirmed,
			missingReceipts: calls.filter(c => !returned.has(c.id)).length, skipped: receipts.filter(m => m.skipped).length,
			firstNonSearchSuccessMs: Number.isFinite(time) && time >= 0 ? time : null,
		};
	}
	if (turns.size) throw new Error('存在未结束的任务，请检查记录是否完整。');
}

if (import.meta.main) {
	const files = process.argv.slice(2);
	if (!files.length) throw new Error('请按时间顺序提供同一对话的本地 JSONL 记录。');
	async function* lines() {
		for (const file of files) yield* createInterface({ input: createReadStream(file), crlfDelay: Infinity });
	}
	for await (const result of measureTurns(lines())) console.log(JSON.stringify(result));
}
