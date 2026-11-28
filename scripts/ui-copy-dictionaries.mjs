import { execFileSync } from 'node:child_process';

// These five files hold the separately maintained translations, including slash command names.
const dictionaries = [
	'src/interaction/uiText.ts',
	'src/interaction/subagentUiText.ts',
	'src/interaction/subagentSettingsText.ts',
	'src/interaction/slashCommandText.ts',
	'src/interaction/slashCommandMeta.ts',
];

export function checkDictionaries(root, base) {
	if (!/^[0-9a-f]{40}$/u.test(base)) throw new Error('文案检查缺少完整的分支起点提交');
	const diff = (...options) => execFileSync('git', ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z',
		...options, base, '--', ...dictionaries], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
	const changed = new Set([...diff(), ...diff('--cached')]);
	return [...changed].sort().map(file => '集中语言文件已变更 ' + file);
}
