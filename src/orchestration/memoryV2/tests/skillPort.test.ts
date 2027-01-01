import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createSkillLibrary } from '../../../skills/library/index';
import { createMemorySkillPort, type MemorySkillDraftReview } from '../skillPort';
import { tempVault } from './fixtures';

void test('技能审核拒绝配置目录和未审批的共享目录', async t => {
	const vaultRoot = await tempVault(t);
	const configDir = 'test-vault-config';
	const config = join(vaultRoot, configDir);
	await mkdir(config);
	const library = createSkillLibrary(vaultRoot);
	const review: MemorySkillDraftReview = { async draft() { throw new Error('无效目标不应进入审核'); } };
	const shared = createMemorySkillPort({ library, review, sharedDirectories: () => [config], vaultRoot, configDir });
	await assert.rejects(shared.validateDestination(config), /配置目录|共享/u);
	await assert.rejects(shared.validateDestination(await tempVault(t)), /允许的共享目录/u);
	const local = createMemorySkillPort({ library, review, sharedDirectories: () => [config] });
	await assert.rejects(local.validateDestination(config), /本地技能库|共享目录/u);
});

void test('技能审核期间取消或撤回共享目录许可均不落盘，恢复许可后只写入确认的目录', async t => {
	const vaultRoot = await tempVault(t);
	const destination = await tempVault(t);
	const library = createSkillLibrary(vaultRoot);
	const name = 'shared-example';
	const content = ['---', 'name: ' + name, 'description: Check notes', '---', 'Read the notes.'].join('\n');
	const request = { name, content, destination, mode: 'create' as const };
	let allowed = true;
	const controller = new AbortController();
	const port = (duringReview: () => void) => createMemorySkillPort({
		vaultRoot, configDir: 'test-vault-config', library,
		sharedDirectories: () => allowed ? [destination] : [],
		review: { async draft(text, save, _signal, roots) {
			assert.deepEqual(roots, [destination]);
			duringReview();
			await save(text, destination);
			return true;
		} },
	});
	await assert.rejects(port(() => controller.abort()).reviewAndSave(request, controller.signal), /已取消保存/u);
	await assert.rejects(port(() => { allowed = false; }).reviewAndSave(request), /允许的共享目录/u);
	assert.deepEqual(await readdir(destination), []);
	assert.equal((await library.list()).some(row => row.name === name), false);
	allowed = true;
	const result = await port(() => {}).reviewAndSave(request);
	assert.equal(result.saved, true);
	assert.equal(await readFile(join(destination, name, 'SKILL.md'), 'utf8'), result.content);
	assert.equal((await library.list()).some(row => row.name === name), false);
});

void test('技能建议审核可取消，最终保存前重验权限、草稿名称和目标，安装不得覆盖同名技能', async t => {
	const root = await tempVault(t);
	const library = createSkillLibrary(root);
	await library.list();
	const name = 'memory-example';
	const content = ['---', 'name: ' + name, 'description: Check notes', '---', 'Read the notes.'].join('\n');
	const request = { name, content, destination: '', mode: 'create' as const };
	let changed = 0;
	const port = (draft: MemorySkillDraftReview['draft']) => createMemorySkillPort({
		library, review: { draft }, onChanged: () => { changed++; },
	});
	assert.deepEqual(await port(async () => false).reviewAndSave(request), { saved: false });
	await assert.rejects(port(async () => true).reviewAndSave(request), /未提交最终保存/u);
	await assert.rejects(port(async (text, save) => {
		await save(text.replace(name, 'other-skill'));
		return true;
	}).reviewAndSave(request), /名称|格式/u);
	await assert.rejects(port(async (text, save) => {
		await save(text, root);
		return true;
	}).reviewAndSave(request), /接收范围/u);
	const approved = port(async (text, save) => { await save(text + '\nReviewed.'); return true; });
	await assert.rejects(approved.reviewAndSave({ ...request, validateBeforeSave: async () => { throw new Error('已撤权'); } }), /已撤权/u);
	assert.equal(changed, 0);
	assert.equal((await library.list()).some(row => row.name === name), false);
	const result = await approved.reviewAndSave({ ...request, validateBeforeSave: async final => {
		assert.equal(final.destination, '');
		assert.match(final.content, /Reviewed/u);
	} });
	assert.equal(result.saved, true);
	assert.equal(result.name, name);
	assert.match(result.content!, /Reviewed/u);
	assert.equal(await library.readFile(name, 'SKILL.md'), result.content);
	await assert.rejects(approved.reviewAndSave(request), /已被占用|冲突/u);
	assert.equal(changed, 1);
});
