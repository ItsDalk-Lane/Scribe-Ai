import { safeResourcePath } from '../skills/library/vaultAdapter';

export function isVisibleVaultRelativePath(path: unknown): path is string {
	return typeof path === 'string' && safeResourcePath(path) && !path.split('/').some(part => part.startsWith('.'));
}

export function isInVaultFolder(folder: string, path: string) {
	return path === folder || path.startsWith(folder + '/');
}
