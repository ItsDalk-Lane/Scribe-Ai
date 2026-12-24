import { checkOutbound } from './toolErrors';
import { listCuratedSkills } from '../skills/library/github';
import type { ToolContext, ToolDefinition } from '../types';
import { defineTool, objectSchema, omitUnsetOptions, textOutput } from './defineTool';
import { nonEmptyText } from './support/toolInput';
import { registerModule } from './toolRegistry';

const text = { type: 'string' } as const;
const offset = { type: 'integer', minimum: 0 } as const;

function skillFieldError(field: string): string {
	return field === 'offset' ? 'Invalid page number.' : `${field} must be nonempty text.`;
}

function page(value: number | undefined): number {
	const resolved = value ?? 0;
	if (!Number.isSafeInteger(resolved)) throw new Error('Invalid page number.');
	return resolved;
}

function skillAccess(name: string) {
	return {
		name,
		beforeValidate(ctx: ToolContext) {
			if (!ctx.skillRun?.canUse(name)) throw new Error('Skill operation disabled for this task.');
		},
		adaptLegacyInput(input: Readonly<Record<string, unknown>>, fields: readonly string[]) {
			const args = omitUnsetOptions(input, fields);
			// 旧调用用 null 取首页。按 ID 列文件时仍禁止同时指定页码。
			if (args.offset === null && (name === 'read_skill' || (name === 'list_skills' && args.id === undefined))) delete args.offset;
			return args;
		},
		reportUnknownFields: true,
		fieldError: skillFieldError,
	} as const;
}

function skillApproval(ctx: ToolContext, target: string) {
	return !ctx.permissions.executionMode ? { approval: { title: 'Review skill', target } } : undefined;
}

const listSkills = defineTool({
	...skillAccess('list_skills'),
	description: 'List available skills with names, sources, purposes and IDs. Page with offset to find omitted skills. To list companion files, supply a returned id and omit offset.',
	isReadOnly: true,
	effects: ['directory-read', 'file-read'],
	inputSchema: objectSchema({ offset, id: text }, []),
	...textOutput,
	prepare(input, ctx) {
		const skills = ctx.skillRun!;
		if (input.id === undefined) {
			const start = page(input.offset);
			return { independent: true, run: () => skills.list(start) };
		}
		if (input.offset !== undefined) throw new Error('Omit offset when listing skill files.');
		const id = nonEmptyText(input.id, 'id');
		return { independent: true, run: () => skills.files(id) };
	},
});

const readSkill = defineTool({
	...skillAccess('read_skill'),
	description: 'Read a skill or relative companion file. Resume at returned offset.',
	isReadOnly: true,
	effects: ['file-read', 'directory-read'],
	// 目录缓存整体替换、调用方展开成新对象，技能库读写走串行队列。
	concurrentSafe: true,
	inputSchema: objectSchema({
		id: { type: 'string', description: 'Skill name or list_skills ID.' },
		source: { type: 'string', description: 'Disambiguate names with source or ID.' },
		file: text,
		offset,
	}, ['id']),
	...textOutput,
	prepare(input, ctx) {
		const skills = ctx.skillRun!;
		const id = nonEmptyText(input.id, 'id');
		const file = input.file === undefined ? 'SKILL.md' : nonEmptyText(input.file, 'file');
		const start = page(input.offset);
		const source = input.source === undefined ? undefined : nonEmptyText(input.source, 'source');
		return { independent: true, run: () => skills.read(id, file, start, source) };
	},
});

const proposeSkill = defineTool({
	...skillAccess('propose_skill'),
	description: 'Submit a complete SKILL.md draft for the user to review, edit and save.',
	isReadOnly: false,
	effects: ['file-write', 'user-interaction'],
	inputSchema: objectSchema({ content: text }, ['content']),
	...textOutput,
	resultError: 'state',
	prepare(input, ctx) {
		const skills = ctx.skillRun!;
		const content = nonEmptyText(input.content, 'content');
		return {
			independent: true,
			...skillApproval(ctx, 'Let the user inspect, edit and save the complete SKILL.md draft.'),
			run: () => skills.propose(content, ctx.checkAccess),
		};
	},
});

const installSkill = defineTool({
	...skillAccess('install_skill'),
	description: 'Preview a skill by curated name, public GitHub directory URL, or mcode-stack/ronny, mcode-stack/jiachen, mcode-stack/req-tpm or mcode-stack/youfang. Install after the user selects a destination and confirms.',
	isReadOnly: false,
	effects: ['network', 'file-write', 'user-interaction'],
	inputSchema: objectSchema({ source: text }, ['source']),
	...textOutput,
	resultError: 'state',
	prepare(input, ctx) {
		const skills = ctx.skillRun!;
		const source = nonEmptyText(input.source, 'source');
		return {
			independent: true,
			...skillApproval(ctx, 'Preview a package from the official curated list, a public GitHub skill directory or mcode-stack/ronny, mcode-stack/jiachen, mcode-stack/req-tpm or mcode-stack/youfang. Install after the user selects a destination and confirms.'),
			run: () => skills.install(source, () => checkOutbound(ctx), ctx.checkAccess),
		};
	},
});

const listCurated = defineTool({
	...skillAccess('list_curated_skills'),
	description: 'List installable skill names from OpenAI’s public curated GitHub directory.',
	isReadOnly: true,
	effects: ['network'],
	inputSchema: objectSchema({}, []),
	outputSchema: { type: 'array', items: text },
	prepare(_input, ctx) {
		return { independent: true, run: () => listCuratedSkills(ctx.signal, () => checkOutbound(ctx)) };
	},
	render: names => names.join('\n'),
});

const definitions: ToolDefinition[] = [listSkills, readSkill, proposeSkill, installSkill, listCurated];

export const skillToolNames = new Set(definitions.map((tool) => tool.name));
export const readOnlySkillTools = ['list_skills', 'read_skill'];

export function isSkillListing(name?: string) {
	return name === 'list_skills' || name === 'list_skill_files';
}

export function isSkillReadResult(name?: string) {
	return name === 'read_skill' || isSkillListing(name);
}

/** 历史里不再回放的技能回执占位说明：回执进入历史、以及同一任务里这份回执对当前接收方失效时，都用同一句。 */
export const omittedSkillContent = '(History) Previous skill content was omitted; re-read it under this turn’s permissions if needed.';

export const skillTools = registerModule('standard', () => definitions.map(tool => ({ ...tool })), { exemption: 'skill-confirmation' });
