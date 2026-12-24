import { createHash } from 'node:crypto';
import type { SavedMcpDelivery, SavedMcpEntry } from './contextDelivery';
import type { PromptSection, PromptSource } from './promptXml';
import { mcpCatalogHeader, type McpReference } from '../../tools/external/mcpTools';

/** 放进 MCP 参考块的一项：服务说明（带版本指纹）或目录行。 */
export type McpItem =
	| { kind: 'instructions'; server: string; connection: string; fingerprint: string; name: string; text: string }
	| Extract<SavedMcpEntry, { kind: 'tool' }>;

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const source = (path: string, text: string): PromptSource => ({ kind: 'mcp', path, fingerprint: digest(text) });
const block = (server: string, text: string): string => `Reference instructions from MCP server ${server}:\n${text}`;
const instructionKey = ({ server, connection, fingerprint }: { server: string; connection: string; fingerprint: string }): string =>
	`${server}\n${connection}\n${fingerprint}`;
const toolKey = ({ server, name }: { server: string; name: string }): string => `${server}\n${name}`;

/** 当前内容换成条目：说明按正文算版本指纹，目录行带着当初显示的“服务 / 工具”。 */
export function mcpItems(reference: McpReference): McpItem[] {
	return [
		...reference.instructions.map(({ server, connection, name, text }): McpItem =>
			({ kind: 'instructions', server, connection, fingerprint: digest(text), name, text })),
		...reference.tools.map(({ server, connection, name, label }): McpItem => ({ kind: 'tool', server, connection, name, label })),
	];
}

/**
 * 渲染 MCP 参考块：先服务说明，后工具目录。
 * 首次交付、增量与回放共用同一拼法，回放才能与当初发送逐字节一致；没有任何条目时为 undefined。
 */
export function mcpSection(items: readonly McpItem[]): PromptSection | undefined {
	const instructions = items.filter((item): item is Extract<McpItem, { kind: 'instructions' }> => item.kind === 'instructions');
	const tools = items.filter((item): item is Extract<McpItem, { kind: 'tool' }> => item.kind === 'tool');
	if (!instructions.length && !tools.length) return undefined;
	const parts = instructions.map(({ name, text }) => block(name, text));
	const sources = instructions.map(({ name, text }) => source(name, text));
	if (tools.length) {
		const text = mcpCatalogHeader + tools.map(({ label }) => label).join('\n');
		parts.push(block('Tool catalog', text));
		sources.push(source('Tool catalog', text));
	}
	// 字段顺序与首次交付时一致（来源在前、正文在后），回放才能与当初发送的对象逐字节相同。
	return { tag: 'mcp-context', sources, text: parts.join('\n\n') };
}

/** 一条参考块的内容指纹。只用于旧会话升级时认领内容相同的旧检查点，不作为常规回放的依据。 */
export const mcpKey = (section: PromptSection): string => digest(section.text);

/** 一条已交付的参考块和它所属的原任务。 */
export interface OwnedMcpDelivery {
	task: string;
	delivery: SavedMcpDelivery;
}

/** 检查点与交付记录共同的位置键：原任务编号加它在本轮已保存消息里的位置。 */
export const mcpAnchor = (task: string, after: number): string => `${task}:${after}`;

/** 写入会话记录的条目：只留身份与版本指纹，不保存说明正文。 */
export function mcpSaved(items: readonly McpItem[]): SavedMcpEntry[] {
	return items.map((item): SavedMcpEntry => item.kind === 'instructions'
		? { kind: 'instructions', server: item.server, connection: item.connection, fingerprint: item.fingerprint } : item);
}

/** 已交付参考块的回放结果。 */
export interface McpReplay {
	/** 每条已交付记录逐项复核后仍有效的内容，键是「原任务:位置」；整条都失效时为 null。 */
	sections: Map<string, PromptSection | null>;
	/** 仍有效的已交付版本：各服务说明的指纹、仍在目录里交付过的工具。 */
	instructions: Map<string, string>;
	tools: Set<string>;
}

/** 一个条目此刻是否仍有效：服务说明要仍在线且正文未变，目录条目要仍获授权。 */
export function mcpEntryValid(entry: SavedMcpEntry, reference: McpReference | undefined, authorized: (entry: SavedMcpEntry) => boolean): boolean {
	if (entry.kind === 'tool') return authorized(entry);
	return (reference?.instructions ?? []).some((item) => item.server === entry.server && item.connection === entry.connection
		&& digest(item.text) === entry.fingerprint);
}

/**
 * 逐条核对已交付的参考块：服务说明要仍在授权范围内且正文未变，目录条目要仍获授权。
 * 通过的条目按原来的顺序原样回放；任何一项不成立就跳过该项，不把变化后的内容放进旧位置。
 */
export function replayMcp(deliveries: readonly OwnedMcpDelivery[], reference: McpReference | undefined,
	authorized: (entry: SavedMcpEntry) => boolean): McpReplay {
	const result: McpReplay = { sections: new Map(), instructions: new Map(), tools: new Set() };
	const live = new Map((reference?.instructions ?? []).map((item) => [instructionKey({ server: item.server, connection: item.connection, fingerprint: digest(item.text) }),
		{ kind: 'instructions' as const, server: item.server, connection: item.connection, fingerprint: digest(item.text), name: item.name, text: item.text }]));
	for (const { task, delivery } of deliveries) {
		const items: McpItem[] = [];
		for (const entry of delivery.entries) {
			// 说明以当前在线的内容为准：版本一致才回放，说明改版或撤回都不再把旧文字发给模型。
			const item = entry.kind === 'instructions' ? live.get(instructionKey(entry)) : authorized(entry) ? entry : undefined;
			if (!item) continue;
			items.push(item);
			if (item.kind === 'instructions') result.instructions.set(item.server, item.fingerprint);
			else result.tools.add(toolKey(item));
		}
		result.sections.set(mcpAnchor(task, delivery.after), items.length ? mcpSection(items) ?? null : null);
	}
	return result;
}

/** 相对已交付且仍有效的内容，这次需要追加的部分：新的或有更新的服务说明、新出现的可发现工具。 */
export function mcpUpdate(replay: McpReplay, reference: McpReference): McpItem[] {
	return mcpItems(reference).filter((item) => item.kind === 'instructions'
		? replay.instructions.get(item.server) !== item.fingerprint : !replay.tools.has(toolKey(item)));
}
