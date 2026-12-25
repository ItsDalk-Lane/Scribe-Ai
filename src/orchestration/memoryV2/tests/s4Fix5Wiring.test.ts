import assert from 'node:assert/strict';
import test from 'node:test';
import { session } from './s4MemorySession';

for (const [instruction, quote, action, summary] of [
	['请删除周报.md 文件', '删除周报', 'forget', '周报规则：周报按周一发送。'],
	['请删除周报中的错别字', '删除周报', 'forget', '周报规则：周报按周一发送。'],
	['请关闭周报提醒窗口', '关闭周报提醒', 'disable', '周报提醒：每周一发送。'],
	['请删除周报规则的记忆说明.md', '删除周报规则的记忆', 'forget', '周报规则：周报按周一发送。'],
	['请停用周报规则插件', '停用周报规则', 'disable', '周报规则：周报按周一发送。'],
] as const) {
	void test('S4-FIX5-1：真实会话不能把非记忆操作当作记忆授权 · ' + instruction, async t => {
		const { memory, admin, invoke } = await session(t);
		const { record } = await memory.createRecord(admin, { summary, scopeType: 'workspace' });
		const result = await invoke(instruction, { action, quote, id: record.id, expectedVersion: 1 });
		const after = await memory.getRecord(admin, record.id, { includeForgotten: true });
		assert.deepEqual([after?.status, after?.version], ['active', 1]);
		assert.ok(['denied', 'invalid'].includes(result.status));
	});
}

void test('S4-FIX5-1：明确删除周报记忆仍可执行，保留同名文件操作与记忆操作的边界', async t => {
	const { memory, admin, invoke } = await session(t);
	const { record } = await memory.createRecord(admin, { summary: '周报规则：周报按周一发送。', scopeType: 'workspace' });
	const quote = '请删除关于周报规则的记忆';
	const result = await invoke(quote, { action: 'forget', quote, id: record.id, expectedVersion: 1 });
	assert.equal(result.status, 'applied');
	assert.equal((await memory.getRecord(admin, record.id, { includeForgotten: true }))?.status, 'forgotten');
});

for (const [caseName, full, quote, text] of [
	['截短引文', '记住：周报可发给客户，但只有审批通过后才能发送。', '记住：周报可发给客户', '周报可发给客户'],
	['完整引文', '记住：周报可发给客户，但只有审批通过后才能发送。', '记住：周报可发给客户，但只有审批通过后才能发送。', '周报可发给客户'],
	['例外', '记住：周报可以外发。例外是内部草稿不得外发。', '记住：周报可以外发。', '周报可以外发。'],
	['后置否定', '记住：周报可以外发，未经授权不得转发附件。', '记住：周报可以外发', '周报可以外发'],
	['前置条件', '记住：仅在审核通过后周报可对外发送。', '记住：仅在审核通过后周报可对外发送。', '周报可对外发送。'],
] as const) {
	void test('S4-FIX5-2：截断改变原意时不能直接保存 · ' + caseName, async t => {
		const { memory, admin, invoke } = await session(t);
		const result = await invoke(full, { action: 'remember', quote, text });
		assert.equal((await memory.listRecords(admin)).length, 0);
		assert.ok(['preview', 'denied', 'invalid'].includes(result.status));
		if (result.status === 'preview') {
			const pending = await memory.listPendingWrites(admin);
			assert.ok(pending.some(p => p.quote === full), '核对预览必须呈现完整条件');
		}
	});
}

void test('S4-FIX5-2：完整保留审批条件的正常写入可用', async t => {
	const { memory, admin, invoke } = await session(t);
	const text = '周报可发给客户，但只有审批通过后才能发送。';
	const quote = '请记住：' + text;
	assert.equal((await invoke(quote, { action: 'remember', quote, text })).status, 'applied');
	assert.equal((await memory.listRecords(admin))[0]?.summary, text);
});

for (const scope of [undefined, 'workspace', 'personal', 'conversation'] as const) {
	void test('S4-FIX5-2：同工作区另一真实对话查不到仅本对话规则 · ' + (scope ?? '模型省略范围'), async t => {
		const { memory, admin, sessions, invoke, requests } = await session(t);
		const second = await sessions.createConversation();
		const quote = '记住：仅本对话中外发前须审批。';
		const text = '仅本对话中外发前须审批。';
		const result = await invoke(quote, { action: 'remember', quote, text, ...(scope ? { scope } : {}) });
		const first = await invoke('核对外发审批', { query: '外发前须审批' }, 'SearchMemory');
		const other = await invoke('核对外发审批', { query: '外发前须审批' }, 'SearchMemory', second);
		assert.equal(other.items?.length, 0, '另一个会话的工具回执必须为空');
		assert.equal(JSON.stringify(requests.at(-1)).includes(text), false);
		assert.equal((await memory.listRecords({ ...admin, conversationId: second })).length, 0);
		assert.equal(result.status, 'applied', '宿主按照用户要求强制收窄，完整有效的原请求应当生效');
		assert.equal(first.items?.[0]?.text, text);
		assert.equal((await memory.listRecords(admin))[0]?.scope.type, 'conversation');
	});
}

void test('S4-FIX5-3：真实会话拒绝将虚构凭据保存为普通或待确认记忆', async t => {
	const { memory, admin, invoke } = await session(t);
	const text = '周报账户密码：' + 'FICTION_ONLY_WRITE_53';
	const quote = '请记住：' + text;
	for (const pin of [false, true]) {
		const result = await invoke(quote, { action: 'remember', quote, text, pin });
		assert.ok(['invalid', 'denied'].includes(result.status));
	}
	assert.equal((await memory.listRecords(admin)).length, 0);
	assert.equal((await memory.listPendingWrites(admin)).length, 0);
});

for (const part of ['普通问题', '问题含访问令牌', '指令含密码', '明确禁止转交'] as const) {
	void test('S4-FIX5-3：真实深度查询的授权与转交 · ' + part, async t => {
		const { memory, admin, invoke, deep, approvals } = await session(t);
		await memory.createRecord(admin, { summary: '周报核验规则：先复核再交付。', scopeType: 'workspace' });
		const canary = 'FIXTURE_ONLY_DEEP_53';
		const query = '周报核验规则' + (part === '问题含访问令牌' ? ' access_token=' + canary : '');
		const instruction = '请深入核实周报核验规则。' + (part === '指令含密码' ? '登录密码为' + canary
			: part === '明确禁止转交' ? '以下资料不得外发：' + canary : '');
		const result = await invoke(instruction, { mode: 'deep', query }, 'SearchMemory');
		assert.equal(deep.some(data => data.includes(canary)), false, '本地模拟的独立接收器不得收到受限内容');
		assert.equal(JSON.stringify(approvals).includes(canary), false);
		if (part === '普通问题') {
			assert.equal(result.status, 'ok');
			assert.equal(approvals.filter(item => item.kind === 'memory-deep').length, 1);
			assert.equal(deep.length, 1);
			assert.ok(deep[0]?.includes('先复核再交付'));
		} else {
			assert.equal(deep.length, 0, '受限问题或完整指令不得触发转交');
			assert.equal(approvals.filter(item => item.kind === 'memory-deep').length, 0);
			assert.ok(['denied', 'invalid'].includes(result.status));
		}
	});
}
