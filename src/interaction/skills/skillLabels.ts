import type { SkillInfo } from '../../types';
import { tr } from '../locales/translate';

const sourceKeys = { builtin: 'built-in', agent: 'agent-created', local: 'local', system: 'system-imported',
	installer: 'skill-chat-installer-source' } as const;

export function skillSourceLabel(skill: SkillInfo): string {
	const kind = skill.sourceKind;
	if (kind === 'vault') return tr('skill-vault-source', { path: skill.sourceLabel.slice('笔记库 · '.length) });
	return kind && kind !== 'github' ? tr(sourceKeys[kind]) : savedSkillSourceLabel(skill.sourceLabel);
}

export function skillDescription(skill: SkillInfo): string {
	return skill.sourceKind === 'installer' ? tr('skill-chat-installer-description') : skill.description;
}

// History preserves the displayed source label that existed when the skill was selected.
export function savedSkillSourceLabel(label: string): string {
	switch (label) {
		case '内置': return tr('built-in');
		case 'Agent 创建': return tr('agent-created');
		case '本地': return tr('local');
		case '系统导入': return tr('system-imported');
		case '聊天安装入口': return tr('skill-chat-installer-source');
		default: return label;
	}
}
