import type { CommandRule, CommandScope, ToolApproval } from '../../types';

/** 旧规则缺少可信执行范围，不能猜测或自动升级。 */
export function validCommandScope(value: unknown): value is CommandScope {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const scope = value as Partial<CommandScope>;
	return (scope.shell === 'Bash' || scope.shell === 'PowerShell')
		&& typeof scope.binary === 'string' && scope.binary.length > 0
		&& (scope.sandbox === 'unrestricted' || (scope.sandbox === 'vault-write' && scope.shell === 'Bash'))
		&& typeof scope.directoryId === 'string' && scope.directoryId.length > 0
		&& typeof scope.background === 'boolean'
		&& typeof scope.timeout === 'number' && Number.isSafeInteger(scope.timeout) && scope.timeout > 0;
}

export function commandRule(approval: ToolApproval) {
	const scope = approval.commandScope;
	if (!validCommandScope(scope) || approval.kind !== (scope.sandbox === 'vault-write' ? 'vault-shell' : 'shell')
		|| scope.background !== Boolean(approval.background) || !approval.after?.trim()) return;
	return { cwd: approval.target, command: approval.after, scope,
		...(approval.workspace !== undefined && { workspace: approval.workspace }) };
}

/** 列表去重、授权查找和撤销必须采用完全相同的边界。 */
export function matchesCommand(entry: CommandRule, cwd: string, command: string, workspace?: string, scope?: CommandScope) {
	if (entry.cwd !== cwd || entry.command !== command || entry.workspace !== workspace) return false;
	const saved = entry.scope;
	if (!scope || !saved) return scope === saved;
	return saved.shell === scope.shell && saved.binary === scope.binary && saved.sandbox === scope.sandbox
		&& saved.directoryId === scope.directoryId && saved.background === scope.background && saved.timeout === scope.timeout;
}
