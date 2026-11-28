#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
node --input-type=module - <<'JS'
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createReactDomPlugin } from './scripts/react-dom-plugin.mjs';

const dir = await mkdtemp(path.join(tmpdir(), 'scribe-style-'));
const files = ['styles.css'];
const cases = ['styles-default-light', 'styles-default-dark'];
if (process.env.OBS_APP_CSS) {
  await copyFile(process.env.OBS_APP_CSS, path.join(dir, 'app.css'));
  files.unshift('app.css');
}
if (process.env.OBS_THEME_CSS) {
  await copyFile(process.env.OBS_THEME_CSS, path.join(dir, 'theme.css'));
  files.splice(-1, 0, 'theme.css');
  cases.push('styles-community-light', 'styles-community-dark');
}
await copyFile('styles.css', path.join(dir, 'styles.css'));
const contents = await readFile('docs/ui/style-probe/buttons.tsx.txt', 'utf8');
await build({stdin:{contents, loader:'tsx', resolveDir:process.cwd()}, jsx:'automatic',
  outfile:path.join(dir,'probe.js'), bundle:true, plugins:[createReactDomPlugin()],
  define:{'process.env.NODE_ENV':'"production"'}});
const links = files.map(file => '<link rel="stylesheet" href="'+file+'"'+(file === 'theme.css' ? ' media="not all"' : '')+'>').join('');
const palette = process.env.OBS_APP_CSS ? '' : await readFile('docs/ui/style-probe/palette.css.txt','utf8');
const page = path.join(dir,'index.html');
await writeFile(page,'<!doctype html><style>'+palette+'</style>'+links+'<body><div id="root"></div><script src="probe.js"></script></body>');
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
console.log(dir);
const proc = spawnSync(process.execPath,[path.resolve('scripts/ui-probe-browser.mjs'),chrome,pathToFileURL(page).href,...cases],
  {cwd:dir,stdio:'inherit'});
process.exitCode = proc.status ?? 1;
JS
