import { resolve } from 'node:path';
import type { Message } from '../types';
import { unwrapToolCall } from '../tools/deferredTools';
import { askUserQuestionName } from '../tools/askUserQuestion';
import { isToolNotApproved } from '../tools/support/approvalDecision';
import { readCoverage } from '../tools/support/readCoverage';
import { toolExecutionInput } from '../tools/support/toolInput';
import { explicitNoteTargets } from './noteTargets';
import { endsWithNextAction } from './continuationText';
import { completedBatchItems, pairedMessages } from './toolResultPairing';

// 决策前展示进度，收尾时判断是否需要再核对。绝不从回复、引用或工具正文构造操作、授权或路径。
const discussion = /(?:如何|怎么|怎样|能否|可否|能不能|是否可以|为什么|只(?:要|需|给|做)(?:分析|计划|方案|步骤|解释)|仅供参考|只在聊天|不要|不用|无需|禁止|不得|先别|取消|如果|假如|例如|示例|翻译|改写|润色|\b(?:how (?:do|to|can)|explain|example|translate|do not|don't|never|if)\b)/iu;
const otherFilesScope = /^(?:不要|不用|不得|禁止)\s*(?:修改|编辑|更改|改动|删除|移动|创建|新建|写入)\s*其他的?(?:文件|笔记)$/u;
const writes = /(?:保存[到至为]|存[到至]|写入|导出[为到至]|(?:创建|新建|修改|更新|编辑)[^。，\n]{0,100}(?:文件|笔记|\.\w+\b)(?=$|[。，、\s,！!])|\b(?:save|export|write)\b[^\n]{0,160}\b(?:to|as|into)\b|\b(?:create|update|edit)\b[^\n]{0,100}(?:\bfile\b|\.\w+\b))/iu;
const writeClaim = /(?:已(?:经)?(?:成功)?(?:保存|写入|创建|新建|导出|更新|编辑|修改)|\b(?:saved|created|updated|exported|wrote)\b)/iu;
const alternative = /(?:仅|只|先|改为|代替|暂时)(?:能|是|有|做了|保存了|写入了|提供了|生成了)?[^。\n]{0,14}(?:索引|清单|链接|标题|目录|模板|样例|占位|摘要)|(?:原文|正文|全文|内容)(?:并|还|暂|仍)?(?:未|没|无法)|\b(?:only|instead)\b.{0,28}\b(?:index|links|titles|outline|sample|template|summary)\b/iu;
const exhaustive = /(?:所有|全部|每一|逐个|逐一|逐篇|全文|通读|完整读取|\b(?:all|every|entire|full text)\b)/iu;
const boundary = /(?:[?？]$|请(?:你|您|先|提供|补充|选择|指定|确认|授权|批准|登录|上传|告诉)|需要(?:你|您|用户)|等待(?:批准|确认)|未获(?:授权|批准)|无权|拒绝|不允许|不能协助|我不能|我无法提供|政策|合规|隐私|版权|安全限制|登录墙|强制登录|付费墙|(?:必须|要求)(?:先)?(?:登录|验证|付费)|\b(?:please (?:provide|confirm|choose|sign in)|need your|permission denied|not authorized|can't help|cannot assist|policy|privacy|copyright|paywall|login required)\b)/iu;
const assumption = /(?:可能|推测|猜测|似乎|大概|也许|恐怕|看起来).{0,20}(?:无法|不能|不支持|没有权限|不可用|需要登录|被拦截)|(?:当前|这里|我).{0,6}(?:没有|缺少|未提供).{0,16}(?:工具|能力)|\b(?:probably|might|seems? to)\b.{0,25}\b(?:blocked|unavailable|inaccessible|require)\b/iu;
const lookup = new Set(['Glob', 'Grep', 'ObsidianSearch', 'Read', 'ReadFiles', 'web_search', 'web_fetch', 'search_tools', 'BrowserRead', 'BrowserAct', 'read_skill']);
const changes = new Set(['Write', 'Edit', 'NotebookEdit']);

// 只对完全由链接条目构成的成品作提示。含有正文、嵌入、代码或无法确认的格式都留给模型判断。
function linksOnly(markdown: string) {
	let links = 0;
	for (const raw of markdown.split(/\r?\n/u)) {
		const line = raw.trim();
		if (!line || /^#{1,6}\s/u.test(line)) continue;
		const item = line.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/u, '');
		if (!/^(?:\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|https?:\/\/\S+)$/iu.test(item)) return false;
		links++;
	}
	return links > 0;
}

export interface DeliveryGap {
	detail: string;
	/** 即使补查已耗尽也只在过程区展示，不能把下一步打算当作成果。 */
	progressOnly?: boolean;
	/** 不要求继续的边界同样需要如实保留缺口。 */
	stop?: boolean;
}

export function deliveryReminder(gap: DeliveryGap) {
	return 'Delivery check. ' + gap.detail + ' Follow the user’s original requirements and actual tool receipts; complete only remaining authorized steps. Do not redo already succeeded or unknown-outcome operations. If requirements are already satisfied, need a user decision, or hit a real limit, state the evidence and unfinished items directly without bypassing restrictions.';
}

export function declinedQuestion(message: Message) {
	if (message.role !== 'tool' || message.toolName !== askUserQuestionName) return false;
	try {
		const response = JSON.parse(message.content) as { status?: string; answers?: unknown[] } | null;
		return response?.status !== 'answered' || !response.answers?.length;
	}
	catch { return true; }
}

/** 在下一次正常请求里展示可核实的缺口，不触发请求，不占用收尾补查。 */
export function deliveryProgress(instruction: string, messages: readonly Message[], cwd: string) {
	if (messages.at(-1)?.role !== 'tool') return;
	const gap = assessDelivery(instruction, undefined, messages, cwd);
	return gap && !gap.stop ? 'Current turn progress. ' + gap.detail : undefined;
}

export function deliveryGap(instruction: string, reply: string, messages: readonly Message[], cwd: string,
	progress?: 'marked' | 'reminded', onlyProgress = false): DeliveryGap | undefined {
	return assessDelivery(instruction, reply, messages, cwd, progress, onlyProgress);
}

/** 没有答复表示仍在执行，与模型返回空字符串不同。两个阶段共用同一套回执配对和范围核对。 */
function assessDelivery(instruction: string, reply: string | undefined, messages: readonly Message[], cwd: string,
	progress?: 'marked' | 'reminded', onlyProgress = false): DeliveryGap | undefined {
	const ongoing = reply === undefined;
	const text = reply?.trim() ?? '';
	const promised = text.length < 280 && !/[`“「>]/u.test(text) && !/[?？]$/u.test(text)
		&& (progress || /(?:我|\b(?:I|we|let me)\b)/iu.test(text)) && endsWithNextAction(text);
	// 提醒后的进度可以出现在问句任务中。即使模型漏了标记，也不能把只说下一步当成交付。
	const progressOnly = progress === 'marked' || Boolean(progress && (promised
		|| /我(?:[们們])?正在(?:再次|重新)?[尝嘗][试試]/u.test(text)));
	const progressGap: DeliveryGap = { detail: 'Reply stopped at a planned next step without an execution result for that step.', progressOnly: true };
	const blocked = progressOnly ? { ...progressGap, stop: true } : undefined;
	if (messages.some(m => m.id?.startsWith('steer:') || m.subagentActivity)) return blocked;
	const request = instruction.split(/\r?\n(?:```|~~~|>)/u, 1)[0]!.trim();
	if (!progressOnly && (onlyProgress || !request || /^(?:```|~~~|>)|[?？]$/u.test(request))) return;
	const targets = explicitNoteTargets(request, cwd);
	// 只在有明确目标时排除整句“限制其他文件”。同一目标的否定、条件和取消仍阻止补查。
	const clauses = request.replace(/https?:\/\/\S+/giu, ' ').split(/[。；;！!\r\n]/u);
	if (!progressOnly && clauses.some(clause => discussion.test(clause) && !(targets.size && otherFilesScope.test(clause.trim())))) return;

	const needsFile = targets.size > 0 || writes.test(request);
	const noRetry = (detail: string): DeliveryGap | undefined => blocked ?? (!ongoing && needsFile ? { detail, stop: true } : undefined);
	const statedBoundary = boundary.test(text);
	// 外部服务或命令可能已写入，不能把没看到本机回执当成失败。只保留答复明确申明的未完成项。
	const reportedGap = blocked ?? (needsFile && statedBoundary && /无法完成|不能完成|尚未完成|只完成了|部分完成|\b(?:could not complete|partially completed)\b/iu.test(text)
		? { detail: 'Reply explicitly stated that delivery requirements remain unfinished.', stop: true } : undefined);
	const completeScope = exhaustive.test(request) && !/(?:前\s*\d+|抽样|样例|举例|\b(?:first|sample|example)\b)/iu.test(request);
	if (ongoing && !needsFile && !completeScope) return;
	const coverage = readCoverage();
	const reads = new Map<string, { fingerprint: string; total: number; ranges: [number, number][] }>();
	let written = false;
	let unknownResult = false;
	let partialBatch: DeliveryGap | undefined;
	let unanswered = false;
	let directoryQuery = false;
	let fileQuery = false;
	const files = new Map<string, string>();
	let otherOutputs = false;
	let count = 0;
	let batches = 0;
	let catalogOnly = false;
	let staged = false;
	for (const { message, call: original } of pairedMessages(messages)) {
		if (message.role === 'assistant' && message.toolCalls?.length) {
			batches++;
			catalogOnly = false;
		}
		if (message.role !== 'tool') continue;
		if (!original) return targets.size && writeClaim.test(text)
			? noRetry('A tool receipt cannot be matched to the current operation. Verify the result before retrying.') : blocked;
		const call = unwrapToolCall(original);
		if (message.approvalReview === 'denied' || (message.isError && isToolNotApproved(message.content))) {
			// 拒绝后不补做。回复仍声称写入时，继续核对是否另有匹配的成功回执。
			if (!targets.size || !changes.has(call.name) || statedBoundary || !writeClaim.test(text)) return blocked;
			unknownResult = true;
			continue;
		}
		if (partialBatch && message.skipped) continue;
		if (message.skipped || message.approvalReview === 'incomplete') return blocked;
		// 写入、后续处理和结果交付可以分别失败。没有完整回执不能推翻已提交的事实。
		if (message.execution?.fileCommitted && changes.has(call.name)) {
			if (message.execution.completionIssues?.includes('annotation')) {
				return noRetry('The file was saved. The annotation status could not be confirmed. Check the annotation without repeating the edit.');
			}
			if (message.isError) return noRetry('The file was saved. A later step failed. Check the result without repeating the write.');
		}
		if (message.execution?.externalRequest?.state === 'uncertain') {
			return noRetry('The external request was sent. Its outcome is unknown. Verify it before retrying.');
		}
		const progress = message.execution?.progress;
		if (call.name === 'BatchFiles' && progress?.kind === 'batch' && changes.has(progress.operation)) {
			const items = completedBatchItems(call, progress);
			for (const { input } of items) {
				const item = input as Record<string, unknown>;
				const path = item.file_path ?? item.notebook_path;
				if (typeof path === 'string') targets.delete(resolve(cwd, path));
			}
			const issues = message.execution?.completionIssues?.length;
			if (message.isError || progress.completed !== progress.total || issues) {
				if (!writeClaim.test(text)) return blocked;
				const gap = noRetry(`The batch recorded ${progress.completed} of ${progress.total} file operations as completed. Check individual results before retrying.`);
				// 续做可能已补齐明确目标。只核对之后的回执，绝不提醒重放整批。
				if (issues || !items.length || !targets.size || progress.completed === progress.total) return gap;
				partialBatch = gap;
			}
			if (!items.length) return blocked;
			count++;
			written = otherOutputs = true;
			continue;
		}
		if (message.execution?.destructive || message.changedPaths?.length) return reportedGap;
		if (message.isError) { unknownResult = true; continue; }
		if (declinedQuestion(message)) { unanswered = true; continue; }
		count++;
		const input = toolExecutionInput(call.input) as Record<string, unknown> | undefined;
		if (ongoing && call.name === 'BrowserAct' && input?.steps) return;
		if (call.name === 'Glob' && input?.type === 'directory') directoryQuery = true;
		else if (['Glob', 'Grep', 'Read', 'ReadFiles', 'ObsidianSearch'].includes(call.name)) fileQuery = true;
		if (changes.has(call.name)) {
			written = true;
			const path = message.noteChange?.path ?? input?.file_path ?? input?.notebook_path;
			if (typeof path === 'string') targets.delete(resolve(cwd, path));
			const change = message.noteChange;
			if (change && 'after' in change) files.set(change.path, change.after);
			else otherOutputs = true;
		} else if (call.name === 'BrowserExtract') {
			if (input?.catalog === true) catalogOnly = true;
			const batch = input?.batch as { catalogId?: unknown; prefix?: unknown } | undefined;
			if (batch?.catalogId && batch.prefix === undefined) staged = true;
			else if (input?.saveTo || batch || input?.pages) written = otherOutputs = true;
		} else if (call.name === 'BrowserMerge' && input?.saveTo) {
			written = otherOutputs = true;
			staged = false;
		} else if (!lookup.has(call.name) && !message.execution?.readOnly) return reportedGap;
		if (!completeScope) continue;
		const page = message.execution?.searchPage;
		if (page && input) coverage.observe(call.name, count, input,
			{ callId: call.id, content: '', isError: false, execution: message.execution }, page);
		for (const read of message.fileReads ?? (message.fileRead ? [message.fileRead] : [])) {
			if (!read.lineCount) continue;
			const previous = reads.get(read.path);
			const ranges = previous?.fingerprint === read.fingerprint ? previous.ranges : [];
			ranges.push([read.start, read.end]);
			reads.set(read.path, { fingerprint: read.fingerprint, total: read.lineCount, ranges });
		}
	}
	// 不确定的操作结果或跳过提问只会阻止自动补做，不会让缺失的成果通过核对。
	if (partialBatch && targets.size) return partialBatch;
	const stop = unknownResult || unanswered || statedBoundary;
	if (progressOnly) return stop ? blocked : progressGap;
	if (ongoing && (stop || !count)) return;
	const unverifiedEmpty = directoryQuery && !fileQuery && !written
		&& /(?:为空|是空的|没有(?:任何)?文件|\bis empty\b|\bno files\b)/iu.test(text);
	const scope = 'A directory-name query did not inspect files and cannot confirm the folder is empty.';
	if (needsFile && staged && !written) {
		return { detail: 'Web records are only staged in this task with no file-write receipt yet. Verify the required scope before merging.', stop };
	}
	if (ongoing && !written && needsFile && catalogOnly) {
		return { detail: 'This catalog extraction retrieved only titles and links without verifying page contents or access conditions. No file-write receipt yet.' };
	}
	if (!ongoing && needsFile && (!written || targets.size)
		&& (count || writeClaim.test(text) || !text || promised || stop || targets.size || /^(?:已完成|完成|done)[。.!！]?$/iu.test(text))) {
		const detail = written ? `${targets.size} explicitly requested file(s) still lack a write receipt.` : 'No confirmed file write occurred in this turn to verify the requested saved output.';
		// 仅引用用户指定的原始文件名，避免把解析得到的本机绝对路径发给模型。
		const missing = [...targets.values()].slice(0, 5).filter(path => path.length <= 200);
		return { detail: detail + (missing.length ? ` Missing receipts for ${JSON.stringify(missing)}.` : '') + (unverifiedEmpty ? ' ' + scope : ''), stop };
	}
	if (unverifiedEmpty) return { detail: scope, stop };
	if (needsFile && written && /正文|原文|全文|内容|\b(?:contents?|full text)\b/iu.test(request)
		&& !/摘要|索引|目录表|模板|链接|\b(?:index|links|template|summary)\b/iu.test(request)) {
		if (!otherOutputs && files.size && [...files.values()].every(linksOnly)) {
			return { detail: 'Verifiable written files contain only headings and links without confirming the requested body content.', stop };
		}
		if (alternative.test(text)) return { detail: 'Reply mentions a substitute deliverable or missing content without confirming the actual delivered scope.', stop };
	}
	if (stop) return reportedGap;
	if (!ongoing && !text && !written && !messages.some(m => m.role === 'assistant' && !m.progressUpdate && m.content.trim())
		&& !/(?:不用|不要|不必|无需|空白?)(?:回复|回答|答复|输出)|保持沉默|\b(?:silent|no reply|empty (?:reply|response))\b/iu.test(request)) {
		return { detail: 'No reply or verifiable delivery result has been provided yet.' };
	}
	if (completeScope && !written) {
		const pending = coverage.summary()?.pending[0];
		if (pending) return { detail: pending.nextOffset === undefined ? 'Search receipt indicates incomplete coverage.'
			: `Search still has uncovered pages starting at nextOffset ${pending.nextOffset}.` };
		if (/全文|通读|完整读取|\b(?:entire|full text)\b/iu.test(request)) {
			for (const { total, ranges } of reads.values()) {
				let end = 0;
				for (const [start, last] of ranges.sort(([a], [b]) => a - b)) {
					if (start > end) break;
					end = Math.max(end, last);
				}
				if (end < total) return { detail: `The same file version was not read in full; earliest missing line is line ${end + 1}.` };
			}
		}
	}
	if (ongoing) {
		if (written && targets.size) return { detail: `${targets.size} requested file(s) still lack a write receipt.` };
		// 普通准备阶段只提醒一次。目录、未读完整和部分落盘有更精确的证据。
		if (!written && needsFile && batches === 2) return { detail: 'No file-write receipt yet. Distinguish verified restrictions from unverified assumptions.' };
		return;
	}
	if (promised) return progressGap;
	if (text.length < 400 && assumption.test(text) && (count || needsFile || /检查|查找|执行|读取|搜索|\b(?:find|check|run|read)\b/iu.test(request))) {
		return { detail: 'The technical obstacle may still be an assumption; distinguish verified facts from unknowns.' };
	}
	return;
}
