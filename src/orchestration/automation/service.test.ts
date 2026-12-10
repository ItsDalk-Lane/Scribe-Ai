import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { ConversationSummary, RunState, SessionController, SessionRunOptions, TaskRequest } from '../../types';
import { createAutomationService } from './service';
import { minute, newRule, occurrence, ruleIssues } from './rules';

const day = 24 * 60 * minute;

async function fixture(t: TestContext, at = Date.UTC(2026, 11, 10, 12)) {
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
	const restart = () => createAutomationService({ path, sign, sessions, clock: () => now });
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
		for (let i = 0; i < 200 && other.snapshot().tasks.some(task => task.running); i++) await setTimeout(5);
		assert.equal(other.snapshot().tasks.some(task => task.running), false);
	};
	return { path, service, restart, rows, sent, cancelled, advance, stop, settled, setBusy: (value: boolean) => { busy = value; } };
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
