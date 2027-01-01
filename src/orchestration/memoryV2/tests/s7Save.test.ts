import '../../../ui/tests/domWindow';
import assert from 'node:assert/strict';
import { setTimeout as schedule, clearTimeout as cancel } from 'node:timers';
import test, { type TestContext } from 'node:test';
import { mockModalHost } from '../../../interaction/tests/modalHost';
import type { SettingsHost } from '../../../interaction/memoryV2/SettingsData';
import { normalizeSettings } from '../../settings/defaults';
import { memoryLifecycle } from '../lifecycle';
import { createMemoryLifetime } from '../runtime';
import { routeDigest } from '../recipientConsent';
import { makeService, ownerContext, tempVault, TEST_OWNER } from './fixtures';
import type { ScribeSettings } from '../../../types';

const choice = { providerId: 'fictional', model: 'local' };
const context = ownerContext();
const policy = { masterEnabled: true, deepEnabled: true, deepAuthorized: true,   };

async function bounded(job: Promise<void>) {
	let timer: ReturnType<typeof schedule> | undefined;
	try {
		await Promise.race([job, new Promise<never>((_, reject) => {
			timer = schedule(() => reject(new Error('设置保存或撤权未结束')), 2000);
		})]);
	} finally { cancel(timer); }
}

async function setup(t: TestContext, withOrganizer = true) {
	mockModalHost(t);
	const { routeFor } = await import('../../../interaction/memoryV2/SettingsData');
	const { default: Plugin } = await import('../../../main');
	const vaultRoot = await tempVault(t);
	let address = 'a';
	let writes = 0;
	let disk = normalizeSettings({ providerModels: { fictional: ['local'] }, memoryV2: {
		runtime: 'v2', deep: { model: choice }, background: { model: withOrganizer ? choice : null },
	} });
	function mount() {
		const settings = structuredClone(disk);
		const lifetime = createMemoryLifetime(settings, TEST_OWNER);
		const models = { modelConnection: () => ({ api: 'openai-completions', baseUrl: 'https://' + address + '.example/v1' }),
			modelType: () => 'text', thinkingOptions: () => ({ levels: [] }), cancelCacheWarming() {} };
		const host = Object.create(Plugin.prototype) as SettingsHost & { saveSettings(): Promise<void> };
		const receiver = () => routeFor(host, choice);
		const organizer = () => withOrganizer ? receiver() : undefined;
		const service = makeService(t, vaultRoot, { lifetime: lifetime.scope, deep: { resolveReceiver: receiver },
			background: { idleDelayMs: 60000, resolveReceiver: organizer } });
		Object.assign(host, { settingsSave: Promise.resolve(), settingsListeners: new Set(),
			writeSettings: async (value: ScribeSettings) => { disk = structuredClone(value); writes++; },
			services: { settings, memoryV2: service, communication: { models } } });
		const runtime = memoryLifecycle({ settings, lifetime, memoryV2: service, vaultRoot, ownerContext: TEST_OWNER,
			destinations: () => ({ deep: receiver(), consolidate: organizer(), extract: undefined }),
			cancelWarming() {}, detach() {}, persistRevocations: () => host.saveSettings() });
		Object.assign(host.services, { memoryRuntime: runtime });
		assert.ok(receiver());
		return { service, host, context, settings, runtime, receiver };
	}
	const first = mount();
	await first.service.updateLibrarySettings(context, policy);
	return { first, mount, move: (name: string) => { address = name; }, saved: () => disk.memoryV2!, writeCount: () => writes };
}

for (const withOrganizer of [true, false]) {
	void test('原文与技能建议各自确认、单次保存和撤回，' + (withOrganizer ? '已选' : '未选') + '整理模型', async t => {
		const { first, saved, writeCount } = await setup(t, withOrganizer);
		t.after(() => first.runtime.stop('unload'));
		const { createElement } = await import('react');
		const { within, waitFor } = await import('@testing-library/react/pure');
		const { renderInDom, dispatchInDom, fireEvent } = await import('../../../ui/tests/renderInDom');
		const { MemoryV2SettingsPane } = await import('../../../interaction/memoryV2/MemoryV2SettingsPane');
		const { PortalProvider } = await import('../../../ui/host/PortalProvider');
		const portal = document.body.createDiv();
		t.after(() => portal.remove());
		const pane = createElement(MemoryV2SettingsPane, { ...first, context: { ...context, recipient: first.receiver() } });
		const view = renderInDom(t, createElement(PortalProvider, { root: portal, children: pane }));
		const chat = 'Source excerpts for the chat model';
		const deep = 'Source excerpts for deep recall';
		const skills = 'Skill suggestions';
		const enabled = new Set<string>();
		const controls = async (title: string) => {
			const row = (await view.findByText(title)).closest<HTMLElement>('.setting-item');
			assert.ok(row);
			return within(row);
		};
		async function toggle(title: string) {
			const row = await controls(title);
			const action = enabled.has(title) ? 'Revoke' : 'Authorize';
			const before = writeCount();
			dispatchInDom(() => fireEvent.click(row.getByText(action)));
			assert.equal(writeCount(), before);
			dispatchInDom(() => fireEvent.click(row.getByText('Confirm · ' + action)));
			await waitFor(() => assert.ok(view.container.querySelector('.smv2-settings[aria-busy="false"]')));
			assert.equal(view.container.querySelector('.smv2-topline [role]')?.textContent, 'Settings saved.');
			assert.equal(writeCount(), before + 1);
			if (!enabled.delete(title)) enabled.add(title);
			const options = saved();
			assert.equal(Boolean(options.originalTextAuthorized), enabled.has(chat));
			assert.equal(options.deep?.originalTextAuthorized, enabled.has(deep));
			assert.equal(options.background?.skillsEnabled, enabled.has(skills));
			assert.equal(options.deep?.originalTextRecipient, enabled.has(deep) ? routeDigest(first.receiver()) : undefined);
			assert.equal(options.background?.skillsRecipient, enabled.has(skills) ? routeDigest(first.receiver()) : undefined);
		}
		if (!withOrganizer) assert.ok((await controls(skills)).getByText('Authorize').closest('button')?.disabled);
		await toggle(chat);
		await toggle(deep);
		if (withOrganizer) await toggle(skills);
		await toggle(chat);
		await toggle(deep);
		if (withOrganizer) await toggle(skills);
	});
}

for (const mode of ['save', 'catalog', 'restart', 'both']) void test('S7 M05 设置队列与接收方撤权 ' + mode, async t => {
	const { first, mount, move, saved } = await setup(t);
	const input = first.settings.memoryV2!;
	await bounded(first.host.saveMemoryV2Options!({ ...input, deep: { ...input.deep!, originalTextAuthorized: true },
		background: { ...input.background!, skillsEnabled: true } }));
	await bounded(first.host.saveSettings());
	assert.equal(saved().deep!.originalTextRecipient, routeDigest(first.receiver()));
	assert.equal(saved().background!.skillsRecipient, routeDigest(first.receiver()));
	if (mode === 'restart') await first.runtime.stop('unload');
	move('b');
	const { host, runtime } = mode === 'restart' ? mount() : first;
	const jobs: Promise<void>[] = [];
	if (mode === 'save' || mode === 'both') jobs.push(host.saveSettings());
	if (mode !== 'save') jobs.push(runtime.connectionsChanged());
	await bounded(Promise.all(jobs).then(() => undefined));
	assert.equal(saved().deep!.originalTextAuthorized, false);
	assert.equal(saved().background!.skillsEnabled, false);
	assert.equal(saved().deep!.originalTextRecipient, undefined);
	assert.equal(saved().background!.skillsRecipient, undefined);
	await bounded(host.saveSettings());
	await bounded(runtime.stop('unload'));
	move('a');
	const reopened = mount();
	await bounded(reopened.runtime.connectionsChanged());
	const library = (await reopened.service.getSettings(context)).library;
	assert.equal(library.deepAuthorized, false);
	assert.equal('consolidateAuthorized' in library, false);
	await bounded(reopened.host.saveMemoryV2Runtime!('legacy'));
	assert.equal(saved().rolledBackFromV2, true);
});

void test('S7 M05 设置界面与真实保存队列衔接，授权、撤销、写错接收方和选项', async t => {
	const { first, saved } = await setup(t);
	const { applyAction, loadSettings, SettingsError } = await import('../../../interaction/memoryV2/SettingsData');
	for (const key of ['deep', 'background'] as const) {
		for (const active of [true, false]) {
			const before = await loadSettings(first);
			const next = key === 'deep' ? { ...before.plugin, deep: { ...before.plugin.deep!, originalTextAuthorized: active } }
				: { ...before.plugin, background: { ...before.plugin.background!, skillsEnabled: active } };
			await applyAction(first, before, async edit => edit.options(next), () => true);
			assert.equal(key === 'deep' ? saved().deep!.originalTextRecipient : saved().background!.skillsRecipient,
				active ? routeDigest(first.receiver()) : undefined);
		}
	}
	for (const mode of ['digest', 'field']) {
		const before = await loadSettings(first);
		const next = { ...before.plugin, deep: { ...before.plugin.deep!, originalTextAuthorized: true } };
		first.host.saveMemoryV2Options = async value => {
			first.settings.memoryV2 = { ...value, deep: { ...value.deep!, originalTextRecipient:
				mode === 'digest' ? '0'.repeat(64) : routeDigest(first.receiver()), paused: mode === 'field' } };
		};
		await assert.rejects(applyAction(first, before, edit => edit.options(next), () => true),
			e => e instanceof SettingsError && e.issue === 'partial');
		first.settings.memoryV2 = before.plugin;
	}
	await first.runtime.stop('unload');
});

for (const mode of ['changed', 'revoked', 'queued', 'pause', 'direct'] as const) {
	void test('S7 M05 过时选项不得恢复撤销的原文或技能 ' + mode, async t => {
		const { first, move, saved } = await setup(t);
		const { host, runtime, settings } = first;
		const initial = settings.memoryV2!;
		await bounded(host.saveMemoryV2Options!({ ...initial, originalTextAuthorized: true,
			deep: { ...initial.deep!, originalTextAuthorized: true }, background: { ...initial.background!, skillsEnabled: true } }));
		const stale = structuredClone(saved());
		const paused = { ...stale, background: { ...stale.background!, paused: true } };
		const revoked = { ...stale, originalTextAuthorized: false, deep: { ...stale.deep!, originalTextAuthorized: false },
			background: { ...stale.background!, skillsEnabled: false } };
		const save = (input: typeof stale) => mode === 'direct'
			? runtime.saveOptions(input, async value => { settings.memoryV2 = value; })
			: host.saveMemoryV2Options!(input);
		if (mode === 'changed') {
			move('b');
			await bounded(runtime.connectionsChanged());
			await bounded(save(paused));
		} else if (mode === 'revoked') {
			await bounded(save(revoked));
			await bounded(save(paused));
		} else {
			const firstSave = save(revoked);
			const second = mode === 'pause' ? host.saveMemoryV2Options!(paused, 'pause') : save(paused);
			await bounded(Promise.all([firstSave, second]).then(() => undefined));
		}
		const stored = mode === 'direct' ? settings.memoryV2! : saved();
		assert.equal(stored.background?.paused, true);
		assert.equal(stored.deep?.originalTextAuthorized, false);
		assert.equal(stored.deep?.originalTextRecipient, undefined);
		assert.equal(stored.background?.skillsEnabled, false);
		assert.equal(stored.background?.skillsRecipient, undefined);
		if (mode !== 'changed') assert.ok(!stored.originalTextAuthorized);
		await first.service.updateLibrarySettings(context, policy);
		const route = first.receiver();
		const grant = await first.service.captureGrant(ownerContext({entry:'agent',taskId:'test',conversationId:'demo',recipient:route}), {
			entry:'agent', capturedBy:'submit', request:{conversationId:'demo',instruction:'虚构资料',refs:[]},
			recipient:route, deepRecipient:route, deepOriginalAuthorized:settings.memoryV2?.deep?.originalTextAuthorized,
		});
		assert.notEqual(grant.deepOriginal, true);
		const current = settings.memoryV2!;
		await bounded(save({ ...current, deep: { ...current.deep!, originalTextAuthorized: true } }));
		assert.equal(settings.memoryV2!.deep!.originalTextRecipient, routeDigest(route));
		await bounded(runtime.stop('unload'));
	});
}

void test('S7 M05 授权排队期间接收方改变，不能给新地址授权', async t => {
	const { first, saved, move } = await setup(t);
	const input = first.settings.memoryV2!;
	const grant = first.host.saveMemoryV2Options!({ ...input, deep: { ...input.deep!, originalTextAuthorized: true },
		background: { ...input.background!, skillsEnabled: true } });
	move('b');
	await bounded(grant);
	await bounded(first.runtime.connectionsChanged());
	assert.equal(saved().deep!.originalTextAuthorized, false);
	assert.equal(saved().background!.skillsEnabled, false);
	await bounded(first.runtime.stop('unload'));
});

void test('S7 M05 接收方变更写入失败，后续普通保存可恢复且重启不恢复权限', async t => {
	const { first, saved, move, mount } = await setup(t);
	const input = first.settings.memoryV2!;
	await first.host.saveMemoryV2Options!({ ...input, deep: { ...input.deep!, originalTextAuthorized: true } });
	const io = first.host as unknown as { writeSettings: (value: ScribeSettings) => Promise<void> };
	const persist = io.writeSettings;
	io.writeSettings = async () => { throw new Error('模拟保存失败'); };
	move('b');
	await assert.rejects(bounded(first.runtime.connectionsChanged()), /模拟保存失败/u);
	assert.equal(first.settings.memoryV2!.deep!.originalTextAuthorized, false);
	io.writeSettings = persist;
	await bounded(first.host.saveSettings());
	assert.equal(saved().deep!.originalTextAuthorized, false);
	await first.runtime.stop('unload');
	move('a');
	const fresh = mount();
	await bounded(fresh.runtime.connectionsChanged());
	assert.equal(fresh.settings.memoryV2!.deep!.originalTextAuthorized, false);
	assert.equal((await fresh.service.getSettings(context)).library.deepAuthorized, false);
	await fresh.runtime.stop('unload');
});
