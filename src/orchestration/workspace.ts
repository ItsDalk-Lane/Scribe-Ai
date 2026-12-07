import { constants, existsSync, realpath as fileRealpath } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { SCRIBE_DATA_DIRECTORY, scribeDataPaths } from './storage/paths';

const realpath = promisify(fileRealpath.native);

export interface Workspace {
	mode: 'vault' | 'directory';
	path: string;
	device?: string;
	version?: string;
}

export interface WorkspaceChoice {
	workspace: Workspace;
	relation: 'same' | 'inside' | 'contains' | 'other-vault' | 'unrelated';
	home: boolean;
}

export interface WorkspaceStatus {
	workspace: Workspace;
	locked: boolean;
	error?: string;
}

export interface WorkspaceRecord {
	workspace: Workspace;
	locked?: true;
}

export interface WorkspaceGroup {
	id: string;
	folders: string[];
	previousFolders?: string[];
	pinned?: true;
}

export const workspaceGroupPaths = (group: WorkspaceGroup) => [...group.folders, ...group.previousFolders ?? []];

export function collectWorkspaceGroups(root: string, saved: readonly WorkspaceGroup[], paths: Iterable<string>): WorkspaceGroup[] {
	const groups = [saved.find(group => group.id === root) ?? { id: root, folders: [root] }, ...saved.filter(group => group.id !== root)];
	const known = new Set(groups.flatMap(workspaceGroupPaths));
	for (const path of paths) {
		if (known.has(path)) continue;
		known.add(path);
		groups.push({ id: path, folders: [path] });
	}
	return groups;
}

export function withinWorkspace(root: string, path: string): boolean {
	const suffix = relative(root, path);
	return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
}

function hasVaultMarker(path: string, configDir: string): boolean {
	return existsSync(join(path, configDir)) || existsSync(scribeDataPaths(path).settings);
}

export function privateProjectPath(path: string): boolean {
	let current = path;
	while (dirname(current) !== current) {
		// Scribe's private directory stays reserved even when another vault's settings are unavailable.
		if (parse(current).base.toLowerCase() === SCRIBE_DATA_DIRECTORY) return true;
		current = dirname(current);
	}
	return false;
}

async function directory(path: string): Promise<string> {
	const actual = await realpath(path);
	if (!(await stat(actual)).isDirectory()) throw new Error('请选择一个已存在的目录。');
	await access(actual, constants.R_OK | (process.platform === 'win32' ? 0 : constants.X_OK));
	return actual;
}

export function vaultWorkspace(path: string): Workspace {
	return { mode: 'vault', path };
}

export function validWorkspace(value: unknown): value is Workspace {
	if (!value || typeof value !== 'object') return false;
	const { mode, path, device, version } = value as Partial<Workspace>;
	return typeof path === 'string' && path.length <= 32768 && (posix.isAbsolute(path) || win32.isAbsolute(path)) && !path.includes('\0')
		&& (mode === 'vault' || mode === 'directory')
		&& (mode === 'vault' && version === undefined || typeof version === 'string' && /^[\da-f-]{36}$/u.test(version)
			&& typeof device === 'string' && /^[\da-f]{64}$/u.test(device));
}

/** 本机密钥签名，钥匙串只保管密钥本身，确认凭据随工作区对象保存。 */
export type WorkspaceSigner = (payload: string) => string;

const versionPayload = (workspace: Workspace, nonce: string) => JSON.stringify([workspace.mode, workspace.path, workspace.device, nonce]);

export function workspaceVersion(sign: WorkspaceSigner, workspace: Workspace): string {
	const nonce = randomBytes(8).toString('hex');
	const hex = nonce + sign(versionPayload(workspace, nonce)).slice(0, 16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function hasWorkspaceSignature(workspace: Workspace, sign: WorkspaceSigner): boolean {
	const hex = workspace.version?.replace(/-/g, '') ?? '';
	if (!/^[\da-f]{32}$/u.test(hex)) return false;
	const expected = sign(versionPayload(workspace, hex.slice(0, 16))).slice(0, 16);
	return expected.length === 16 && timingSafeEqual(Buffer.from(hex.slice(16), 'hex'), Buffer.from(expected, 'hex'));
}

export async function prepareWorkspace(input: string, vaultRoot: string, configDir: string, device: string, sign: WorkspaceSigner): Promise<WorkspaceChoice> {
	if (!isAbsolute(input)) throw new Error('请选择目录的完整路径。');
	const path = await directory(input).catch(() => { throw new Error('所选位置不存在、无法访问或并非目录。'); });
	const vault = await directory(vaultRoot);
	if (path === parse(path).root) throw new Error('不能选择文件系统根目录。');
	for (const name of [configDir, SCRIBE_DATA_DIRECTORY]) {
		const location = resolve(vault, name);
		if (withinWorkspace(location, path) || withinWorkspace(await realpath(location).catch(() => location), path)) {
			throw new Error('不能选择受保护目录或其中的目录。');
		}
	}
	if (privateProjectPath(resolve(input)) || privateProjectPath(path)) throw new Error('不能选择插件私有目录。');
	const relation = path === vault ? 'same' : withinWorkspace(vault, path) ? 'inside'
		: withinWorkspace(path, vault) ? 'contains' : hasVaultMarker(path, configDir) ? 'other-vault' : 'unrelated';
	const home = path === await realpath(homedir()).catch(() => homedir());
	const selected: Workspace = { mode: relation === 'same' ? 'vault' : 'directory', path, device };
	return { workspace: { ...selected, version: workspaceVersion(sign, selected) }, relation, home };
}

export async function checkWorkspace(workspace: Workspace, device?: string): Promise<void> {
	if (workspace.mode !== 'directory') return;
	if (workspace.device !== device) throw new Error('此工作区由另一台设备选择。');
	if (await directory(workspace.path).catch(() => undefined) !== workspace.path) {
		throw new Error('原工作区目录不存在、无法访问或真实位置已变化。');
	}
}
