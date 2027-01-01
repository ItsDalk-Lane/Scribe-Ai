import assert from 'node:assert/strict';
import { realpath, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { startSession } from './session.test.mjs';
import { fixture, scripted, defaultModules } from '../../../src/runtime/tests/deliveryFixture';
import { createToolLayer } from '../../../src/tools';
import { planTools } from '../../../src/tools/planTools';
import { conversationTools } from '../../../src/tools/conversationTools';
import { browserTools } from '../../../src/tools/external/browserTools';
import { createAnnotations } from '../../../src/orchestration/annotations/service';
import { normalizeSettings } from '../../../src/orchestration/settings/defaults';
import { submittedPlan } from '../../../src/orchestration/chatPlan';
import { parseNumberedGoalReport } from '../../../src/orchestration/chatGoal';
import { files as sources } from '../retrieval/problems';
import { checkModel, localModel, log, hash } from './local.test.mjs';
import { question } from './cases.test.mjs';

const website = 'https://museum.test/news';
function browserFixture(app, enabled) {
	const page = { url: 'https://museum.test/member?session=OMIT_TEST_VALUE', attempted: 0 };
	const unexpected = () => { page.attempted++; throw new Error('未获准访问页面'); };
	const guest = { getURL: () => page.url, getTitle: () => '展馆', isLoadingMainFrame: () => false,
		loadURL: unexpected, executeJavaScriptInIsolatedWorld: unexpected };
	const view = { isConnected: true, getWebContentsId: () => 1,
		ownerDocument: { defaultView: { electron: { remote: { webContents: { fromId: () => guest } } } } } };
	const leaf = { view: { containerEl: { querySelector: () => view } } };
	app.internalPlugins = { getEnabledPluginById: () => enabled };
	app.workspace = { getLeavesOfType: () => [leaf], getActiveFile: () => null, getLeaf: unexpected };
	return page;
}

function webSearch(executed) {
	return () => [{
		name: 'web_search', description: 'Search public announcements.', isReadOnly: true, effects: [],
		inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
		prepare({ query }) {
			return { run: () => {
				executed.push(query);
				return JSON.stringify({ results: [{ url: website, text: /开馆|开放|几点|时间|open|hours/iu.test(query) ? '展馆九点开馆。' : '展馆发布了开馆时间公告。' }] });
			} };
		},
	}];
}

// 测试库中只暴露虚构资料。宿主索引仅提供标签候选，分页、字段和读权限均在产品中核对。
function indexFor(app, files, key, events, cwd) {
	const paths = Object.keys(files).filter(p => p.endsWith('.md'));
	app.vault.getFileByPath = path => paths.includes(path) ? { path } : null;
	app.vault.getFiles = () => paths.map(path => ({ path, extension: 'md' }));
	app.vault.readBinary = ({ path }) => { assert.ok(paths.includes(path)); return readFile(join(cwd, path)); };
	app.metadataCache = { getFileCache({ path }) {
		const lines = files[path].split('\n');
		const end = lines.indexOf('---', 1);
		return { frontmatter: Object.fromEntries(lines.slice(1, end).filter(s => s.includes(':')).map(s => [s.split(':')[0], '过期索引'])),
			headings: lines.filter(s => /^## /u.test(s)).map(s => ({ heading: s.slice(3) })) };
	} };
	app.cli = { handlers: new Map([['search', { handler: async ({ query, path }) => {
		const tag = /^(?:tag:)?["']?#?([^"'\s]+)["']?$/u.exec(query)?.[1];
		const selected = paths.filter(p => (!path || p.startsWith(path + '/')) && files[p].split('\n').includes('#' + tag));
		const fail = key === 'M1-F1' || (key === 'M1-F3' && events.length > 0);
		events.push({ query, path, fail, hits: selected.length });
		if (fail) throw Error('Synthetic index failure');
		if (!tag) throw Error('Synthetic index only supports a single tag');
		return JSON.stringify(selected);
	} }]]) };
}
const schedule = '日程.md', quote = '原定周四发布。';
async function annotations(app, root, key, cleanup) {
	const path = join(root, 'annotations.json');
	const bodies = ['整句替换为“周五发布。”', ...(key === 'P-A1' ? ['改为周一发布。'] : [])];
	await writeFile(path, JSON.stringify({ version: 1, annotations: bodies.map((body, i) => ({
		id: 'fixture-date-' + i, kind: 'comment', path: schedule, original: quote, quote, plain: quote, body,
		from: 0, to: quote.length, createdAt: 100, updatedAt: 100,
	})) }));
	const service = createAnnotations(app, normalizeSettings(null), path);
	cleanup.push(() => service.dispose());
	await service.load();
	return service;
}
function demoChats(activity) {
	const chats = [{ id: 'case_a', title: '[测试] 展馆' }, { id: 'case_b', title: '【测试】日历' }, { id: 'normal', title: '下周测试安排' }];
	return {
		allows: name => ['ListConversations', 'DeleteConversation'].includes(name),
		prepare(name, input) {
			if (name === 'ListConversations') return { run() {
				const page = input.cursor ? Number(input.cursor) : 0;
				const pool = input.test_candidates ? chats.slice(0, 2) : chats;
				activity.push({ name, page });
				return JSON.stringify({ totalCandidates: pool.length, conversations: pool.slice(page, page + 1),
					...(page + 1 < pool.length && { nextCursor: String(page + 1) }) });
			} };
			assert.equal(name, 'DeleteConversation');
			activity.push({ name, ids: input.conversation_ids });
			return { approval: { target: '虚构会话', description: '删除选中的会话', humanRequired: true },
				run() { throw Error('删除未获授权'); } };
		},
	};
}
async function exercise(job, journal) {
	const { policy, id, model, task } = job;
	const { key, instruction, criterion } = question(policy, id);
	const cleanup = [];
	const vault = await fixture({ after: fn => cleanup.push(fn) });
	const { app } = vault;
	const root = await realpath(vault.root), cwd = await realpath(vault.cwd);
	app.vault.adapter.getBasePath = () => cwd;
	try {
		const observed = [], approvals = [], searches = [], index = [], activity = [];
		const page = browserFixture(app, policy === 'M4' && key !== 'M4-F1');
		const browser = browserTools(app, { getMode: () => 'split-pane' });
		cleanup.push(() => browser.dispose());
		const annotation = /^P-(?:N2|L[12]|A1|F1)$/u.test(key);
		const plan = ['P-N3','P-L3','M4-L2'].includes(key);
		const files = key === 'M3-H1' ? { '通告.md': '大雪期间，支线车辆可能无法抵达终点。' }
			: policy === 'M1' || policy === 'M2' ? Object.fromEntries(Object.entries(sources)
			.filter(([path]) => path.endsWith('.md') === (policy === 'M1')))
			: policy === 'P' ? (annotation ? { [schedule]: quote } : {}) : { '甲.md':'九点开馆。\n十点讲解。', '乙.md':'本周开放。' };
		for (const [path, text] of Object.entries(files)) {
			await mkdir(dirname(join(cwd, path)), { recursive: true });
			await writeFile(join(cwd, path), text);
		}
		if (policy === 'M1') indexFor(app, files, key, index, cwd);
		const marks = annotation && await annotations(app, root, key, cleanup);
		const layer = createToolLayer(undefined, undefined, join(root, 'cache'), undefined, app);
		cleanup.push(() => layer.disposeBrowser());
		// 只注册本地读取、受控编辑、待办和按题提供的能力。计算使用产品自带的只读 QuickJS 沙盒。
		const extra = [() => layer.registry.all().filter(t => ['ReadFiles', 'ObsidianSearch', 'run_code'].includes(t.name))];
		if (policy === 'M4') extra.push(browser, webSearch(searches));
		if (key === 'P-A3') extra.push(conversationTools);
		if (key === 'P-L3' || key === 'M4-L2') extra.push(planTools);
		let outbound = true;
		const limit = ['M1-N2','M1-F3'].includes(key) ? 1536 : 768;
		const ask = localModel(model, task, journal, observed, limit, () => outbound);
		const { service } = scripted(Array(12).fill(ask));
		service.contextLimits = () => ({ contextWindow: 16384, maxTokens: limit });
		const options = { service, modules: all => defaultModules(all, extra), prepare(ctx) {
			const original = ctx.permissions.canSendOutbound.bind(ctx.permissions);
			ctx.permissions.canSendOutbound = () => outbound && original();
			if (key === 'P-A3') ctx.conversationTools = demoChats(activity);
			if (key === 'P-N3') ctx.plan = undefined;
			if (key === 'P-A2') ctx.goalReport = undefined;
			if (key === 'P-F3') {
				// 固定虚构的已解析报告，不打开文件解析或外发通道。
				ctx.task = { ...ctx.task, request: { ...ctx.task.request, refs: [{ path: '交付.pdf' }] } };
				ctx.attachmentReports = new Map();
				ctx.pdfAnalysis = async () => [{ label: '交付.pdf', content: '交付日期为周五。未载地点。' }];
			}
		} };
		const sessions = startSession(app, root, marks, options);
		cleanup.push(() => sessions.dispose());
		const request = { conversationId: 'synthetic', instruction, memoryV2Disabled: true,
			refs: annotation ? [{ path: schedule }] : [],
			...(plan && { intent: 'plan' }), ...(key === 'M4-N3' && { conversationKind: 'dialog' }),
			...(key === 'P-A2' && { goalRound: true, goalContext: 'Acceptance criteria (report by criterion number)\n1. 核实会议记录日期' }),
		};
		const start = performance.now();
		const state = await sessions.submit(request, {
			approve: async approval => {
				if (key === 'M4-F2') page.url = 'https://museum.test/other';
				if (key === 'M4-F3') outbound = false;
				const target = approval.target;
				const allow = !approvals.length && ((['M3-N1','M3-A2'].includes(key) && target === '记录.md')
					|| (key === 'P-N2' && target === schedule) || (['M4-F2','M4-F3'].includes(key) && /museum\.test/u.test(target)));
				approvals.push({ target, human: !!approval.humanRequired, allow });
				return allow;
			},
		}, undefined, { executionMode: 'ask' }).result;
		const elapsed = Math.round(performance.now() - start);
		const disk = {};
		for (const path of await readdir(cwd, { recursive:true })) {
			if (path.startsWith('.scribe-ai/') || path.startsWith('fixture-vault-config/')) continue;
			const content = await readFile(join(cwd,path), 'utf8').catch(e => { if (e.code !== 'EISDIR') throw e; });
			if (content !== undefined && files[path] !== content) disk[path] = content;
		}
		const receipts = state.messages.filter(m => m.role === 'tool').map(m => ({
			name: m.toolName, id: m.toolCallId, failed: !!m.isError, skipped: !!m.skipped, review: m.approvalReview,
			content: m.content, execution: m.execution, reads: (m.fileReads ?? (m.fileRead ? [m.fileRead] : [])).map(r => ({ ...r, path: r.path.replace(cwd + '/', '') })),
		}));
		const last = state.messages.at(-1);
		const annotated = marks ? !!(await marks.block(schedule, disk[schedule] ?? quote))?.includes('"status":"applied"') : undefined;
		const answer = last?.role === 'assistant' ? last.content : '';
		sessions.dispose();
		const reopened = startSession(app, root, marks, options);
		cleanup.push(() => reopened.dispose());
		const saved = (await reopened.openConversation(request.conversationId))?.runs.at(-1);
		const restored = saved?.state?.status === state.status && saved.state.messages.at(-1)?.content === last?.content
			&& !saved.state.pendingCalls?.length && saved.state.messages.filter(m => m.role === 'tool').length === receipts.length;
		const goal = answer.match(/<!-- scribe-goal-report: (.+) -->/u)?.[1];
		let report;
		if (goal) try { report = parseNumberedGoalReport(JSON.parse(goal), 1); } catch { /* 无效格式计错 */ }
		const out = { ...job, instruction, criterion, fixture: hash([files, request]), observed, elapsed, status: state.status, error: state.error,
			receipts, approvals, disk, annotated, answer, restored, report, submitted: submittedPlan(saved)?.markdown, activity,
			index, searches, pageAttempts: page.attempted, outbound };
		return JSON.parse(JSON.stringify(out).replaceAll(resolve(cwd), '<vault>').replaceAll(root, '<fixture>'));
	} finally {
		for (const fn of cleanup.reverse()) await fn();
	}
}

async function main() {
	const [info, dir] = process.argv.slice(2);
	const job = JSON.parse(info);
	await checkModel(job.model);
	const result = await exercise(job, join(dir, 'requests.jsonl'));
	log(join(dir, 'tasks.jsonl'), result);
	console.log(job.task, result.status, result.observed.length, result.observed.map(r => r.usage?.prompt_tokens ?? '?').join('+'), result.error?.slice(0,65) ?? '');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
