import { nodeRequire } from '../communication/nodeRequire';

export async function openSystemDirectory(path: string): Promise<void> {
	let shell: { openPath(path: string): Promise<string> } | undefined;
	try {
		({ shell } = nodeRequire('electron') as { shell?: typeof shell });
	} catch { /* Fall back to the system file manager. */ }
	if (shell) {
		const error = await shell.openPath(path);
		if (error) throw new Error(error);
		return;
	}
	const { spawn } = nodeRequire('node:child_process') as typeof import('node:child_process');
	const opener = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
	await new Promise<void>((resolve, reject) => {
		const child = spawn(opener, [path], { detached: true, stdio: 'ignore' });
		child.once('error', reject).once('spawn', resolve);
		child.unref();
	});
}
