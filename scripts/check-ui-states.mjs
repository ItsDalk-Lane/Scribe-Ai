import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const chrome = (process.env.CHROME_PATH ? [process.env.CHROME_PATH] : [
	'google-chrome', 'chromium',
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]).find(executable => spawnSync(executable, ['--version'], { timeout: 15_000 }).status === 0);
if (!chrome) throw Error('界面状态检查需要 Chrome 或 Chromium，可用 CHROME_PATH 指定浏览器路径');

const fixture = new URL('./ui-state-fixture.html', import.meta.url);
const stylesheet = process.argv[2] ?? fileURLToPath(new URL('../styles.css', import.meta.url));
const dir = await mkdtemp(path.join(tmpdir(), 'scribe-ui-states-'));
try {
	await copyFile(fixture, path.join(dir, 'fixture.html'));
	await copyFile(stylesheet, path.join(dir, 'styles.css'));
	const result = spawnSync(process.execPath, [
		fileURLToPath(new URL('./ui-probe-browser.mjs', import.meta.url)),
		chrome, pathToFileURL(path.join(dir, 'fixture.html')).href, 'state-contracts',
	], { cwd: dir, stdio: 'inherit', timeout: 30000 });
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
} finally {
	await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
