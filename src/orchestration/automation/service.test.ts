import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { ConversationSummary, RunState, SessionController, SessionRunOptions, TaskRequest } from '../../types';
import { summaryDocument, type NoteSummaries } from './noteSummary';
import { automationRunning, createAutomationService, type HookExecutor, type HookResult } from './service';
import { hookHourlyLimit, hookPrompt, type HookEvent } from './hookRules';
import { minute, newRule, occurrence, ruleIssues } from './rules';

const day = 24 * 60 * minute;

async function fixture(t: TestContext, at = Date.UTC(2026, 11, 10, 12), notes?: NoteSummaries, hooks?: HookExecutor) {
	const root = await mkdtemp(join(tmpdir(), 'scribe-automation-test-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, 'automations.json');
	const sign = (value: string) => createHmac('sha256', 'test').update(value).digest('hex');
	const rows: ConversationSummary[] = [];
	const sent: { request: TaskRequest; options?: SessionRunOptions; resolve: (state: RunState) => void }[] = [];
	const cancelled: string[] = [];
	let now = at, nextId = 0, busy = false;
	const sessions: Pick<SessionController, 'isBusy' | 'createConversation' | 'listConversations' | 'submit' | 'cancel'> = {
		isBusy: () => busy,
		createConversation(remember) {
			assert.equal(remember, false);
			return Promise.resolve('generated-' + ++nextId);
		},
		listConversations: async () => rows,
		submit(request, observer, _, options) {
			assert.equal(observer?.askUser, undefined);
			assert.equal(observer?.approve, undefined);
			let resolve!: (state: RunState) => void;
			const result = new Promise<RunState>(done => { resolve = done; });
			sent.push({ request, options, resolve });
			return { taskId: 'turn-' + sent.length, result };
		},
		cancel: async taskId => { cancelled.push(taskId); },
	};
	const restart = () => createAutomationService({ path, sign, sessions, notes, hooks, clock: () => now });
	const service = restart();
	await service.load();
	const advance = (ms: number) => { now += ms; };
	const stop = (status: RunState['status'] = 'done') => {
		const latest = sent.at(-1)!;
		if (!rows.some(row => row.id === latest.request.conversationId)) {
			rows.push({ id: latest.request.conversationId, title: latest.request.instruction, updatedAt: now });
		}
		latest.resolve({ taskId: 'turn-' + sent.length, turn: 3, status, messages: [],
			pendingCalls: [], auxiliaryUsage: [{ kind: 'review', reportedUsage: { total: 22 } }] });
	};
	const settled = async (other = service) => {
		for (let i = 0; i < 200 && other.snapshot().tasks.some(automationRunning); i++) await setTimeout(5);
		assert.equal(other.snapshot().tasks.some(automationRunning), false);
	};
	return { path, sign, service, restart, rows, sent, cancelled, advance, stop, settled, setBusy: (value: boolean) => { busy = value; } };
}

const scheduledRule = () => {
	const rule = newRule('scheduled');
	assert.equal(rule.kind, 'scheduled');
	return { ...rule, title: 'Daily', prompt: 'Summarize notes', schedule: { ...rule.schedule, zone: 'UTC' as const } };
};

const idleRule = () => {
	const rule = newRule('idle');
	assert.equal(rule.kind, 'idle');
	return { ...rule, title: 'Idle', prompt: 'Collect todos' };
};

void test('calendar rules validate, skip nonexistent month days and find exact Cron/RRULE occurrences', () => {
	const at = Date.UTC(2026, 11, 31, 10);
	const schedule = scheduledRule().schedule;
	assert.equal(occurrence({ ...schedule, frequency: 'monthly', monthDay: 31 }, at, at), Date.UTC(2027, 0, 31, 9));
	assert.equal(occurrence({ ...schedule, frequency: 'workdays' }, at, at + day), Date.UTC(2027, 0, 4, 9));
	const cron = { ...schedule, frequency: 'custom' as const, expression: '0 9 * * 1-5' };
	assert.equal(occurrence(cron, at, Date.UTC(2027, 0, 1, 9), true), Date.UTC(2027, 0, 1, 9));
	assert.ok(ruleIssues({ ...scheduledRule(), schedule: { ...cron, expression: 'not cron' } }, at).includes('expression'));
	const rrule = { ...cron, expression: 'RRULE:FREQ=DAILY;COUNT=2;BYHOUR=17;BYMINUTE=30' };
	const first = Date.UTC(2026, 11, 31, 17, 30), second = first + day;
	assert.equal(occurrence(rrule, at, at), first);
	assert.equal(occurrence(rrule, at, second + day, true), second);
	assert.equal(occurrence(rrule, at, second), undefined);
	assert.ok(ruleIssues({ ...scheduledRule(), schedule: { ...schedule, frequency: 'once', date: '2027-02-30' } }, at).includes('date'));
});

void test('a restart coalesces missed runs, persists the outcome and reuses the correct conversation', async t => {
	const f = await fixture(t);
	const created = await f.service.edit(undefined, { ...scheduledRule(), target: 'reuse' });
	assert.equal(created.nextAt, Date.UTC(2026, 11, 11, 9));
	f.service.dispose();
	f.advance(day * 3);
	const reopened = f.restart();
	await reopened.load();
	await Promise.all([reopened.tick(), reopened.tick()]);
	assert.equal(f.sent.length, 1);
	assert.equal(reopened.snapshot().tasks[0]?.running?.scheduledFor, Date.UTC(2026, 11, 13, 9));
	assert.equal(f.sent[0]?.options?.executionMode, 'auto-review');
	assert.equal(f.sent[0]?.options?.rememberConversation, false);
	assert.equal(f.sent[0]?.request.automation, true);
	f.stop();
	await f.settled(reopened);
	const conversationId = f.sent[0].request.conversationId;
	const task = reopened.snapshot().tasks[0]!;
	assert.equal(task.runs[0]?.conversationId, conversationId);
	assert.equal(task.runs[0]?.tokens, 22);
	assert.equal(task.nextAt, Date.UTC(2026, 11, 14, 9));

	await reopened.change(task.id, 'pause');
	f.advance(day * 2);
	await reopened.tick();
	assert.equal(f.sent.length, 1);
	assert.equal((await reopened.change(task.id, 'resume')).nextAt, Date.UTC(2026, 11, 16, 9));
	await reopened.run(task.id);
	assert.equal(f.sent[1]?.request.conversationId, conversationId);
	assert.equal(f.sent[1]?.options?.requireExistingConversation, true);
	f.stop();
	await f.settled(reopened);
	assert.equal(reopened.snapshot().tasks[0]?.nextAt, Date.UTC(2026, 11, 16, 9));
});

void test('idle tasks respect input, active chats, overnight windows and daily repeat', async t => {
	const f = await fixture(t, +new Date(2026, 11, 10, 23, 40));
	const first = idleRule();
	const second = idleRule();
	const daily = await f.service.edit(undefined, { ...first, idle: { ...first.idle, window: true, start: '23:00', end: '02:00', repeat: 'daily' } });
	const once = await f.service.edit(undefined, { ...second, title: 'Second' });

	f.advance(9 * minute);
	f.service.activity();
	f.advance(9 * minute);
	await f.service.tick();
	assert.equal(f.sent.length, 0);
	f.advance(minute);
	f.setBusy(true);
	await f.service.tick();
	assert.equal(f.sent.length, 0);
	f.setBusy(false);
	await f.service.tick();
	await f.service.tick();
	assert.equal(f.sent.length, 1);
	assert.equal(f.service.snapshot().tasks[0]?.running?.id !== undefined, true);
	f.stop();
	await f.settled();
	await f.service.tick();
	assert.equal(f.sent.length, 2);
	f.stop();
	await f.settled();
	await f.service.tick();
	assert.equal(f.sent.length, 2);
	assert.equal(f.service.snapshot().tasks.find(task => task.id === once.id)?.status, 'ended');
	assert.equal(f.service.snapshot().tasks.find(task => task.id === daily.id)?.status, 'active');

	f.advance(10 * minute); // The same overnight window continues into the next local day.
	await f.service.tick();
	assert.equal(f.sent.length, 3);
	f.stop('failed');
	await f.settled();
	f.advance(2 * 60 * minute);
	await f.service.tick();
	assert.equal(f.sent.length, 3);
	assert.equal(f.service.snapshot().tasks.find(task => task.id === daily.id)?.runs[0]?.failure, 'failed');
});

void test('an interrupted one-shot cannot replay and untrusted task data cannot launch', async t => {
	const f = await fixture(t);
	const rule = scheduledRule();
	const task = await f.service.edit(undefined, { ...rule, schedule: { ...rule.schedule, frequency: 'once', date: '2026-12-11' } });
	await f.service.run(task.id);
	assert.equal(f.sent.length, 1);
	const crashed = await readFile(f.path, 'utf8');
	await f.service.remove(task.id);
	assert.deepEqual(f.cancelled, ['turn-1']);
	f.service.dispose();
	f.stop('cancelled');
	await writeFile(f.path, crashed);
	const recovered = f.restart();
	await recovered.load();
	assert.equal(recovered.snapshot().tasks[0]?.status, 'ended');
	assert.equal(recovered.snapshot().tasks[0]?.runs[0]?.failure, 'interrupted');
	await recovered.tick();
	assert.equal(f.sent.length, 1);
	recovered.dispose();

	const tampered = crashed.replace('Summarize notes', 'Changed on disk');
	await writeFile(f.path, tampered);
	const changed = f.restart();
	await assert.rejects(changed.load(), /unsigned/u);
	await changed.tick();
	assert.equal(changed.snapshot().status, 'error');
	assert.equal(await readFile(f.path, 'utf8'), tampered);
});

void test('note saves wait for quiet, survive writeback notifications and keep only the newest revision', async t => {
	const path = 'Inbox/Sub/A.md';
	let body = 'first', summary = '', reads = 0;
	const calls: string[] = [];
	let respond!: (value: { summary: string }) => void;
	const f = await fixture(t, 0, {
		hasFolder: folder => folder === 'Inbox',
		async read(file) {
			assert.equal(file, path);
			const snapshot = body;
			reads++;
			return { body, summary, async write(value, signal) {
				signal.throwIfAborted();
				assert.equal(body, snapshot);
				summary = value;
				f.service.noteChanged(path);
			} };
		},
		generate(input) {
			calls.push(input);
			return new Promise(resolve => { respond = resolve; });
		},
	});
	const rule = { ...newRule('note'), title: 'Summary', prompt: 'One sentence', folder: 'Inbox' };
	const task = await f.service.edit(undefined, rule);
	f.service.noteChanged('Inbox2/A.md');
	f.service.noteChanged('Inbox/.hidden/B.md');
	f.service.noteChanged('Inbox/asset.png');
	f.service.noteChanged(path);
	f.advance(1800);
	body = 'second';
	f.service.noteChanged(path);
	f.advance(1800);
	await f.service.tick();
	assert.equal(reads, 0);
	f.advance(200);
	await f.service.tick();
	assert.deepEqual(calls, ['second']);
	body = 'third';
	f.service.noteChanged(path);
	f.advance(3000);
	await f.service.tick();
	respond({ summary: 'outdated' });
	await f.settled();
	assert.equal(summary, '');
	await f.service.tick();
	respond({ summary: 'latest' });
	await f.settled();
	f.advance(3000);
	await f.service.tick();
	assert.deepEqual(calls, ['second', 'third']);
	assert.equal(summary, 'latest');
	assert.equal(f.service.snapshot().tasks[0]?.status, 'active');
	assert.deepEqual(f.service.snapshot().tasks[0]?.runs.map(run => run.ok), [true, false]);
	f.service.noteChanged(path);
	await f.service.change(task.id, 'pause');
	await f.service.change(task.id, 'resume');
	f.advance(3000);
	const beforePause = reads;
	await f.service.tick();
	assert.equal(reads, beforePause);
	f.service.dispose();
	const reopened = f.restart();
	await reopened.load();
	reopened.noteChanged(path);
	f.advance(3000);
	await reopened.tick();
	assert.deepEqual(calls, ['second', 'third']);
});

void test('summary edits preserve the note body, unrelated properties and comments across consecutive writes', () => {
	const body = '# Title\r\n\r\nBody.\r\n';
	const original = '\uFEFF---\r\ntags: [one, two]  # keep\r\n---\r\n' + body;
	const summary = '决定: 采用 "A" #1';
	const first = summaryDocument(original).replace(summary);
	assert.equal(first, original.replace('---\r\n# Title', '摘要: ' + JSON.stringify(summary) + '\r\n---\r\n# Title'));
	const again = summaryDocument(first);
	assert.equal(again.body, body);
	assert.equal(again.summary, summary);
	assert.equal(summaryDocument(again.replace('最后')).summary, '最后');
	for (const source of ['---\n摘要: |\n  multi\n  line\nkeep: yes\n---\nbody', '---\n摘要:    # comment\n---\nbody',
		'---\n{tags: [one]}\n---\nbody', '---\n---\nbody', 'body']) {
		const edited = summaryDocument(summaryDocument(source).replace(summary));
		assert.equal(edited.body, 'body');
		assert.equal(edited.summary, summary);
	}
	assert.throws(() => summaryDocument('---\ninvalid: [\n---\nbody'));
	assert.throws(() => summaryDocument('---\nmissing: end'));
});

void test('hooks debounce separately by rule and file, check the settled properties and preserve rename paths', async t => {
	const calls: Array<{ event: HookEvent; end: (value: HookResult) => void }> = [];
	const f = await fixture(t, 0, undefined, {
		validate() {}, readProperties: async path => ({ type: path.endsWith('ignored.md') ? 'draft' : 'meeting' }),
		run: async (_rule, _id, event) => new Promise(end => { calls.push({ event, end }); }),
	});
	const rule = newRule('hook');
	const task = await f.service.edit(undefined, { ...rule, title: 'Meeting notes', prompt: '{{oldPath}} → {{filePath}}', hook: {
		trigger: 'file-renamed', action: 'agent-task', pathGlob: 'Meetings/**.md', frontmatterFilter: { type: 'meeting' },
	} });
	const event = (path: string, oldPath = 'Inbox/Start.md') => f.service.receiveHook({ trigger: 'file-renamed', path, oldPath });
	event('Meetings/a.md');
	f.advance(5000);
	await f.service.tick();
	assert.equal(calls.length, 0);
	assert.equal(task.status, 'paused');
	await f.service.change(task.id, 'resume');
	event('Meetings/a.md');
	event('Meetings/folder/b.md');
	event('Meetings/ignored.md');
	event('Meetings2/a.md');
	f.advance(2000);
	event('Meetings/a.md', 'Inbox/Second.md');
	f.advance(3000);
	await f.service.tick();
	assert.deepEqual(calls.map(({ event }) => hookPrompt('{{fileName}}', event)), ['b.md']);
	f.advance(2000);
	await f.service.tick();
	assert.deepEqual(calls.map(({ event }) => hookPrompt('{{oldPath}} → {{filePath}}', event)),
		['Inbox/Start.md → Meetings/folder/b.md', 'Inbox/Second.md → Meetings/a.md']);
	event('Meetings/a.md');
	calls.forEach(({ end }) => end({ tokens: 1 }));
	await f.settled();
	event('Meetings/a.md');
	f.advance(5000);
	await f.service.tick();
	assert.equal(calls.length, 2);
	assert.equal(f.service.snapshot().tasks[0]?.runs.length, 2);
});

void test('a file hook skips its own cached and uncached output, including slow events, while another rule can consume it', async t => {
	const calls: string[] = [];
	const owners = new Map<string, string>();
	const f = await fixture(t, 0, undefined, { validate() {}, async ownsOutput(path, id) { return owners.get(path) === id; },
		async run(_rule, id, event) {
			if ('path' in event) calls.push(id + '/' + event.path);
			return {};
		} });
	const rule = { ...newRule('hook'), title: 'First', prompt: 'Read', hook: {
		trigger: 'file-created' as const, action: 'agent-task' as const, outputPath: 'Result.md', debounceMs: 0,
	} };
	const first = await f.service.edit(undefined, rule);
	const second = await f.service.edit(undefined, { ...rule, title: 'Next', hook: { ...rule.hook, pathGlob: 'Result*.md' } });
	for (const task of [first, second]) await f.service.change(task.id, 'resume');
	for (const path of ['Input.md', 'Result.md', 'Result-1.md']) {
		if (path !== 'Input.md') owners.set(path, first.id);
		if (path === 'Result-1.md') f.advance(75_000);
		f.service.receiveHook({ trigger: 'file-created', path, frontmatter: path === 'Result.md' ? { hook: first.id } : undefined });
		await f.service.tick();
		await f.settled();
	}
	assert.deepEqual(calls, [first.id + '/Input.md', second.id + '/Result.md', second.id + '/Result-1.md']);
	f.service.dispose();
});

void test('file Agent jobs have a rolling default hourly limit even at low frequency', async t => {
	assert.equal(hookHourlyLimit({ trigger: 'file-created', action: 'agent-task', maxRunsPerHour: 0 }), 0);
	assert.equal(hookHourlyLimit({ trigger: 'agent-turn-ended', action: 'agent-task' }), 0);
	assert.equal(hookHourlyLimit({ trigger: 'file-modified', action: 'rewrite' }), 0);
	let count = 0;
	const f = await fixture(t, 0, undefined, { validate() {}, async run() { count++; return {}; } });
	const task = await f.service.edit(undefined, { ...newRule('hook'), title: 'Cost cap', prompt: 'Read',
		hook: { trigger: 'file-created', action: 'agent-task', debounceMs: 0 } });
	await f.service.change(task.id, 'resume');
	for (let n = 0; n <= 12; n++) {
		f.service.receiveHook({ trigger: 'file-created', path: n + '.md' });
		await f.service.tick();
		await f.settled();
		f.advance(minute);
	}
	assert.equal(count, 12);
	f.advance(47 * minute);
	f.service.receiveHook({ trigger: 'file-created', path: 'next.md' });
	await f.service.tick();
	await f.settled();
	assert.equal(count, 13);
	f.service.dispose();
});

void test('agent turns merge counts and retain the latest outcome, while hourly limits survive restart', async t => {
	const prompts: string[] = [];
	const f = await fixture(t, 0, undefined, { validate() {}, async run(rule, _id, event) {
		prompts.push(hookPrompt(rule.prompt, event));
		return {};
	} });
	const task = await f.service.edit(undefined, { ...newRule('hook'), title: 'Turn audit',
		prompt: '{{turnCount}} {{toolCallCount}} {{turnOutcome}} {{sessionTitle}} {{userMessage}}',
		hook: { trigger: 'agent-turn-ended', action: 'agent-task', maxRunsPerHour: 1 } });
	await f.service.change(task.id, 'resume');
	const first: HookEvent = { trigger: 'agent-turn-ended', turnCount: 1,
		turn: { toolCallCount: 2, outcome: 'failed', sessionTitle: 'First', userMessage: 'first' } };
	f.service.receiveHook(first);
	f.advance(2500);
	f.service.receiveHook({ ...first, turn: { toolCallCount: 3, outcome: 'cancelled', sessionTitle: 'Last', userMessage: 'last' } });
	f.advance(5000);
	await f.service.tick();
	await f.settled();
	assert.deepEqual(prompts, ['2 5 cancelled Last last']);
	f.service.dispose();
	const reopened = f.restart();
	await reopened.load();
	f.advance(31_000);
	reopened.receiveHook(first);
	f.advance(5000);
	await reopened.tick();
	assert.equal(prompts.length, 1);
	f.advance(60 * 60 * 1000);
	reopened.receiveHook(first);
	f.advance(5000);
	await reopened.tick();
	await f.settled(reopened);
	assert.deepEqual(prompts, ['2 5 cancelled Last last', '1 2 failed First first']);
});

void test('hook failure and loop thresholds pause the rule, and resuming clears either threshold', async t => {
	let reject = true, attempts = 0;
	const f = await fixture(t, 0, undefined, { validate() {}, async run() {
		attempts++;
		if (reject) throw new Error('unavailable');
		return {};
	} });
	const task = await f.service.edit(undefined, { ...newRule('hook'), title: 'Watch', hook: {
		trigger: 'file-deleted', action: 'command', commandId: 'test:command', debounceMs: 0, cooldownMs: 0,
	} });
	const fire = async () => {
		f.service.receiveHook({ trigger: 'file-deleted', path: `old-${attempts}.md` });
		await f.service.tick();
		await f.settled();
	};
	await f.service.change(task.id, 'resume');
	for (let i = 0; i < 4; i++) await fire();
	assert.equal(attempts, 3);
	assert.equal(f.service.snapshot().tasks[0]?.hookRuntime?.pausedBy, 'failures');
	assert.equal(f.service.snapshot().tasks[0]?.runs[0]?.error, 'unavailable');
	reject = false;
	await f.service.change(task.id, 'resume');
	for (let i = 0; i < 6; i++) await fire();
	assert.equal(attempts, 8);
	assert.equal(f.service.snapshot().tasks[0]?.hookRuntime?.pausedBy, 'loop');
	await f.service.change(task.id, 'resume');
	await fire();
	assert.equal(attempts, 9);
});

void test('upgrade renames the old default and an in-flight lifecycle run is never replayed', async t => {
	const f = await fixture(t, 0, undefined, { validate() {}, run: async (_rule, _id, _event, signal) => {
		await setTimeout(20_000, undefined, { signal });
		return {};
	} });
	const legacyRule = { ...newRule('note'), title: '笔记摘要', folder: 'Inbox', prompt: '保留自定义要求' };
	const legacy = { version: 1, tasks: [{ id: 'legacy', rule: legacyRule, status: 'active', anchor: 0, queuedAt: 0, runs: [] }] };
	f.service.dispose();
	await writeFile(f.path, JSON.stringify({ ...legacy, signature: f.sign(JSON.stringify(legacy)) }));
	const upgraded = f.restart();
	await upgraded.load();
	const saved = upgraded.snapshot().tasks[0];
	assert.deepEqual(saved?.rule, { ...legacyRule, title: '生命周期钩子' });
	assert.equal(saved?.status, 'active');
	const stored = JSON.parse(await readFile(f.path, 'utf8')) as { version: number };
	assert.equal(stored.version, 2);
	const task = await upgraded.edit(undefined, { ...newRule('hook'), title: 'New', hook: {
		trigger: 'file-created', action: 'summarize', debounceMs: 0,
	} });
	await upgraded.change(task.id, 'resume');
	upgraded.receiveHook({ trigger: 'file-created', path: 'Other.md' });
	await upgraded.tick();
	assert.equal(upgraded.snapshot().tasks[1]?.hookRuntime?.running.length, 1);
	upgraded.dispose();
	const afterCrash = f.restart();
	await afterCrash.load();
	assert.equal(afterCrash.snapshot().tasks[1]?.runs[0]?.failure, 'interrupted');
	assert.equal(afterCrash.snapshot().tasks[1]?.hookRuntime?.running.length, 0);
});
