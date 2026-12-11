import { posix } from 'node:path';
import type { TaskRequest } from '../../types';

type SavedContext = Pick<Partial<TaskRequest>, 'refs' | 'skillScope' | 'skillNotePaths'> & { project?: unknown };

/** 旧版把文件夹默认资料混入了引用列表。读取旧记录时，不把这些默认项当作用户主动添加的资料。 */
export function removeLegacyProjectDefaults(context: SavedContext, project = context.project) {
	delete context.project;
	if (!project || typeof project !== 'object' || !('references' in project) || !Array.isArray(project.references)) return;
	const defaults = new Set(project.references.filter((p): p is string => typeof p === 'string'));
	if (context.refs) context.refs = context.refs.filter(ref => ref.lines || !defaults.has(ref.path));
	const refs = context.refs ?? [];
	if (context.skillNotePaths) {
		const kept = new Set(refs.map(ref => ref.path));
		context.skillNotePaths = context.skillNotePaths.filter(path => !defaults.has(path) || kept.has(path));
	}
	if (context.skillScope) {
		const folders = new Set([...defaults].map(path => posix.dirname(path)));
		if ('folder' in project && typeof project.folder === 'string') folders.add(project.folder);
		const kept = new Set(refs.map(ref => ref.kind === 'folder' ? ref.path : posix.dirname(ref.path)));
		context.skillScope = context.skillScope.filter(path => !folders.has(path) || kept.has(path));
	}
}
