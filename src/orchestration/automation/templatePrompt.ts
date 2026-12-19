import { messages } from '../../interaction/locales/messages';
import type { AutomationRule } from './rules';

export const templateKeys = ['daily', 'inbox', 'weekly', 'orphan', 'tag', 'todo'] as const;

// Keep the original vault names from localized presets. Changing a folder name
// while translating the instruction would change the scope the user approved.
const targets = {
	daily: ['Daily Review', '每日回顾', '每日回顧'],
	inbox: ['Inbox', '收件箱', '收件匣'],
	todo: ['To-do', '待办', '待辦'],
} as const;

export function automationPrompt(rule: AutomationRule): string {
	for (const key of templateKeys) {
		if (rule.kind !== (key === 'inbox' || key === 'tag' ? 'idle' : 'scheduled')) continue;
		const prompts = messages[`automation-template-${key}-prompt`];
		const titles = messages[`automation-template-${key}`];
		// Older rules have no template id. Only a complete, unedited title and
		// body in the same language identify the shipped preset.
		const index = prompts.findIndex((text, i) => text === rule.prompt && titles[i] === rule.title);
		if (index < 0) continue;
		const outputLanguage = ['English', 'Simplified Chinese', 'Traditional Chinese'][index];
		const target = key === 'daily' || key === 'inbox' || key === 'todo' ? targets[key] : undefined;
		const instruction = target ? prompts[0].replace(target[0], () => JSON.stringify(target[index])) : prompts[0];
		return `${instruction}\nWrite user-facing content in ${outputLanguage} unless the user requests another language.`;
	}
	return rule.prompt;
}
