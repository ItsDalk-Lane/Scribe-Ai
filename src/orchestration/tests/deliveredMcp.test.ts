import assert from 'node:assert/strict';
import test from 'node:test';
import { commitDeliveries, isSavedContextDelivery, type DeliveryHost, type SavedContextDelivery, type SavedMcpDelivery, type SavedSkillsDelivery } from '../context/contextDelivery';
import { mcpAnchor, mcpItems, mcpKey, mcpSaved, mcpSection, mcpUpdate, replayMcp, type McpItem, type OwnedMcpDelivery } from '../context/deliveredMcp';
import type { McpReference } from '../../tools/external/mcpTools';

const key = 'a'.repeat(64), other = 'b'.repeat(64);
const reference = (alpha = 'Alpha 使用说明。'): McpReference => ({
	instructions: [{ server: 'alpha', connection: key, name: 'Alpha', text: alpha }, { server: 'beta', connection: other, name: 'Beta', text: 'Beta 使用说明。' }],
	tools: [{ server: 'alpha', connection: key, name: 'a1', label: 'Alpha / a1' }, { server: 'beta', connection: other, name: 'b1', label: 'Beta / b1' }],
});
const header = 'Only some authorized tool names are shown. Search by a single English tool name to get the parameters before calling.\n';
const block = (server: string, text: string) => `Reference instructions from MCP server ${server}:\n${text}`;
const deliver = (current: McpReference, after = 0, task = 'turn'): OwnedMcpDelivery => {
	const section = mcpSection(mcpItems(current))!;
	return { task, delivery: { kind: 'mcp', after, key: mcpKey(section), entries: mcpSaved(mcpItems(current)) } };
};
type Replay = ReturnType<typeof replayMcp>;
const all: Parameters<typeof replayMcp>[2] = () => true;

void test('MCP 参考块：渲染与此前发送的格式一致，记录里只有身份与版本指纹', () => {
	const items = mcpItems(reference());
	const section = mcpSection(items)!;
	assert.equal(section.text, [block('Alpha', 'Alpha 使用说明。'), block('Beta', 'Beta 使用说明。'), block('Tool catalog', header + 'Alpha / a1\nBeta / b1')].join('\n\n'));
	assert.deepEqual(section.sources?.map(({ path }) => path), ['Alpha', 'Beta', 'Tool catalog']);
	assert.deepEqual(section.sources?.map(({ fingerprint }) => fingerprint.length), [64, 64, 64]);
	assert.equal(mcpSection([]), undefined, '没有任何条目时不产生参考块');
	const { delivery: snapshot } = deliver(reference());
	assert.doesNotMatch(JSON.stringify(snapshot), /使用说明/u, '不保存说明正文；目录行只留当初显示的“服务 / 工具”');
	assert.match(JSON.stringify(snapshot), /Alpha \/ a1/u);
	assert.equal(isSavedContextDelivery(snapshot), true);
});

void test('MCP 参考块：回放前逐项核对，失效的条目跳过、其余原样，全部失效则整条不再发送', () => {
	const { delivery: snapshot, task } = deliver(reference());
	const text = (state: Replay, after = 0, owner = task) => state.sections.get(mcpAnchor(owner, after))?.text;
	// 没有变化：与当初发送完全一致，重连（在线内容相同）与目录顺序波动都不影响。
	assert.deepEqual(replayMcp([{ task, delivery: snapshot }], reference(), all).sections.get(mcpAnchor(task, 0)), mcpSection(mcpItems(reference())));
	const reordered: McpReference = { ...reference(), tools: [...reference().tools].reverse() };
	assert.deepEqual(replayMcp([{ task, delivery: snapshot }], reordered, all).sections.get(mcpAnchor(task, 0)), mcpSection(mcpItems(reference())), '目录按交付时的顺序回放');
	// 工具撤权或不再是可发现：只去掉那一行，其余原样。
	const denied = replayMcp([{ task, delivery: snapshot }], reference(), (entry) => entry.kind !== 'tool' || entry.name !== 'a1');
	assert.equal(text(denied), [block('Alpha', 'Alpha 使用说明。'), block('Beta', 'Beta 使用说明。'), block('Tool catalog', header + 'Beta / b1')].join('\n\n'));
	// 服务停用或移出请求（授权复核不再通过）：它的说明与目录行一并撤下。
	const withoutBeta = replayMcp([{ task, delivery: snapshot }], { instructions: reference().instructions.slice(0, 1), tools: reference().tools.slice(0, 1) },
		(entry) => entry.server !== 'beta');
	assert.equal(text(withoutBeta), [block('Alpha', 'Alpha 使用说明。'), block('Tool catalog', header + 'Alpha / a1')].join('\n\n'));
	// 说明改版或换了连接配置：旧说明不再回放，也不拿新版顶替旧位置。
	assert.equal(text(replayMcp([{ task, delivery: snapshot }], reference('Alpha 使用说明 v2。'), all)),
		[block('Beta', 'Beta 使用说明。'), block('Tool catalog', header + 'Alpha / a1\nBeta / b1')].join('\n\n'));
	const rerouted: McpReference = { ...reference(), instructions: reference().instructions.map((item) => item.server === 'beta' ? { ...item, connection: key } : item) };
	assert.equal(text(replayMcp([{ task, delivery: snapshot }], rerouted, (entry) => entry.server !== 'beta')),
		[block('Alpha', 'Alpha 使用说明。'), block('Tool catalog', header + 'Alpha / a1')].join('\n\n'));
	// 目录全部撤权：只剩说明；服务都不在线（没有当前内容可核对）：整条都不再发送。
	assert.equal(text(replayMcp([{ task, delivery: snapshot }], reference(), () => false)), [block('Alpha', 'Alpha 使用说明。'), block('Beta', 'Beta 使用说明。')].join('\n\n'));
	assert.equal(replayMcp([{ task, delivery: snapshot }], undefined, () => false).sections.get(mcpAnchor(task, 0)), null);
});

void test('MCP 参考块：记录按「原任务 + 位置」各归各的，同样的文字换了连接地址也不会被认成同一条', () => {
	// 第一轮交付快照；之后同一服务换了连接地址，内容一字不差，在第二轮开头重新完整交付。
	const first = deliver(reference());
	const moved = 'c'.repeat(64);
	const mirror: McpReference = { ...reference(), instructions: reference().instructions.map((item) => ({ ...item, connection: moved })),
		tools: reference().tools.map((item) => ({ ...item, connection: moved })) };
	const second = deliver(mirror, 0, 'next');
	// 地址换过之后：第一轮那条失效，第二轮那条有效；换回原地址则相反。两条互不覆盖，也不会消失。
	const atHome: Parameters<typeof replayMcp>[2] = (entry) => entry.connection !== moved;
	const atMirror = replayMcp([first, second], mirror, (entry) => entry.connection === moved);
	assert.equal(atMirror.sections.get(mcpAnchor('turn', 0)), null);
	assert.deepEqual(atMirror.sections.get(mcpAnchor('next', 0)), mcpSection(mcpItems(mirror)));
	const backHome = replayMcp([first, second], reference(), atHome);
	assert.deepEqual(backHome.sections.get(mcpAnchor('turn', 0)), mcpSection(mcpItems(reference())));
	assert.equal(backHome.sections.get(mcpAnchor('next', 0)), null);
	// 同一轮里的快照与之后的增量各在自己的位置上：增量只交付过 Beta 的说明与那一行，之后那一行被撤权，增量里只剩仍有效的说明。
	const beta: McpReference = { instructions: [reference().instructions[1]!], tools: [reference().tools[1]!] };
	const partial = replayMcp([first, deliver(beta, 5)], reference(), (entry) => entry.kind !== 'tool' || entry.name !== 'b1');
	assert.equal(partial.sections.get(mcpAnchor('turn', 0))?.text,
		[block('Alpha', 'Alpha 使用说明。'), block('Beta', 'Beta 使用说明。'), block('Tool catalog', header + 'Alpha / a1')].join('\n\n'));
	assert.equal(partial.sections.get(mcpAnchor('turn', 5))?.text, block('Beta', 'Beta 使用说明。'), '增量里失效的那一行撤下，其余照常');
	assert.equal(replayMcp([first, deliver({ instructions: [], tools: [reference().tools[1]!] }, 5)], reference(), () => false).sections.get(mcpAnchor('turn', 5)), null,
		'这一条增量里的条目全部失效');
});

void test('MCP 参考块：只在有新内容时追加——新的或有更新的说明、新出现的可发现工具；加载、顺序波动与已交付的都不重发', () => {
	const state = replayMcp([deliver(reference())], reference(), all);
	assert.deepEqual(mcpUpdate(state, reference()), [], '没有变化不追加');
	assert.deepEqual(mcpUpdate(state, { ...reference(), tools: [] }), [], '工具从待发现变为已加载不追加');
	assert.deepEqual(mcpUpdate(state, { ...reference(), tools: [...reference().tools].reverse() }), [], '顺序波动不追加');
	// 说明改版：新版追加一次；Beta 没变就不重复注入。
	const revised = reference('Alpha 使用说明 v2。');
	const update: McpItem[] = mcpUpdate(state, revised);
	assert.deepEqual(update.map(({ kind, name }) => [kind, name]), [['instructions', 'Alpha']]);
	assert.equal(mcpSection(update)!.text, block('Alpha', 'Alpha 使用说明 v2。'));
	// 追加之后不再重复；新服务连上时只追加它的说明与工具。
	const settled = replayMcp([deliver(reference()), deliver(revised, 2)], revised, all);
	assert.deepEqual(mcpUpdate(settled, revised), []);
	const gamma = { server: 'gamma', connection: 'd'.repeat(64) };
	const grown: McpReference = { ...revised,
		instructions: [...revised.instructions, { ...gamma, name: 'Gamma', text: 'Gamma 使用说明。' }],
		tools: [...revised.tools, { ...gamma, name: 'g1', label: 'Gamma / g1' }] };
	const added = mcpUpdate(settled, grown);
	assert.equal(mcpSection(added)!.text, [block('Gamma', 'Gamma 使用说明。'), block('Tool catalog', header + 'Gamma / g1')].join('\n\n'));
});

void test('交付记录：技能正文按完整状态只留最新，MCP 每条增量各自保留；结构无效的记录整条跳过', async () => {
	const skill = { id: '/skills/outline/SKILL.md', name: 'outline', reference: 's_outline00001', file: 'SKILL.md', offset: 0, digest: 'e'.repeat(64) };
	const skills = (after: number, receipts = 0): SavedSkillsDelivery => ({ kind: 'skills', after, scope: ['notes'], paths: ['notes/a.md'],
		selected: [{ anchor: '', route: key, items: [skill] }],
		receipts: Array.from({ length: receipts }, (_, index) => ({ index: index + 1, basis: 'auto' as const, route: key, item: { ...skill, file: 'example.md' } })),
		listings: [{ index: 2, basis: 'auto' as const, route: key, id: skill.id, files: 'SKILL.md\nexample.md' }] });
	assert.equal(isSavedContextDelivery(skills(3, 2)), true);
	assert.equal(isSavedContextDelivery(skills(3, 3)), false, '回执位置超出本轮已保存的消息范围');
	assert.equal(isSavedContextDelivery({ ...skills(3), receipts: [{ index: 1, basis: 'auto', route: key, item: { ...skill, digest: 'bad' } }] }), false);
	assert.equal(isSavedContextDelivery({ ...skills(3), receipts: [{ index: 1, basis: 'auto', route: key, item: { ...skill, file: 'example.md' } }, { index: 2, basis: 'auto', item: { ...skill, file: 'guide.md' } }] }),
		false, '每一条都要记下交付给的接收方');
	assert.equal(isSavedContextDelivery({ ...skills(3), selected: [], receipts: [], listings: [] }), false, '没有任何内容的记录不收');
	assert.equal(isSavedContextDelivery({ ...skills(3, 0), listings: [{ index: 2, basis: 'auto', route: key, id: skill.id, files: 'SKILL.md' }] }), true, '只有配套文件清单回执的记录也收');
	assert.equal(isSavedContextDelivery({ ...skills(3, 0), listings: [{ index: 2, basis: 'auto', id: skill.id, files: 'SKILL.md' }] }), false, '清单回执同样要记下接收方');
	// 同一任务中途换接收方：旧条目保留原路由，新交付的条目记下新路由。
	const rerouted = skills(3, 1);
	rerouted.receipts.push({ index: 2, basis: 'selected', route: other, item: { ...skill, file: 'guide.md' } });
	assert.equal(isSavedContextDelivery(rerouted), true);
	const mcp = (name: string, after = 2): SavedMcpDelivery => ({ kind: 'mcp', after, key: 'f'.repeat(64), entries: [{ kind: 'tool', server: 'example', connection: other, name, label: `Example / ${name}` }] });
	assert.equal(isSavedContextDelivery(mcp('record')), true);
	assert.equal(isSavedContextDelivery({ ...mcp('record'), entries: [] }), false);
	assert.equal(isSavedContextDelivery({ ...mcp('record'), entries: [{ kind: 'tool', server: 'example', connection: 'not-a-hash', name: 'x', label: 'x' }] }), false);

	// 写失败不影响已发出的请求：技能的最新状态取代没写成的旧状态，MCP 的每条增量都随之后的提交补上。
	const disk: SavedContextDelivery[] = [];
	let failures = 0;
	const host: DeliveryHost = { saved: new Map(), record: async (deliveries) => {
		if (failures-- > 0) throw new Error('disk full');
		disk.push(...deliveries);
	} };
	failures = 1;
	await commitDeliveries(host, [skills(1), mcp('a')]);
	assert.deepEqual(host.unsaved?.map((item) => item.kind), ['skills', 'mcp']);
	await commitDeliveries(host, [skills(1, 1), mcp('b')]);
	assert.deepEqual(disk.map((item) => [item.kind, item.after, item.kind === 'skills' ? item.receipts.length : item.kind === 'mcp' && item.entries[0]?.kind === 'tool' ? item.entries[0].name : '']),
		[['skills', 1, 1], ['mcp', 2, 'a'], ['mcp', 2, 'b']], 'MCP 的两条增量都保留，技能只留最新的一份');
	assert.equal(host.unsaved, undefined);
	assert.ok(host.committed?.skills && host.committed.mcp);
	await commitDeliveries(host, [skills(9, 1), mcp('b')]);
	assert.equal(disk.length, 3, '内容不变不重复写');
});
