#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
subject="${1:-gallery}"
case "$subject" in gallery|gallery-ime|gallery-2b|gallery-native-slot) ;; *) exit 2 ;; esac
node --input-type=module - "$subject" <<'JS'
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createReactDomPlugin } from './scripts/react-dom-plugin.mjs';

const subject=process.argv[2];
const dir=await mkdtemp(path.join(tmpdir(),'scribe-gallery-probe-'));
const host=path.join(dir,'host.ts'), page=path.join(dir,'index.html');
await copyFile('docs/ui/escape-probe/host.ts.txt',path.join(dir,'scope.ts'));
await copyFile('docs/ui/gallery-probe/host.ts.txt',host);
await copyFile('styles.css',path.join(dir,'styles.css'));
await build({stdin:{contents:await readFile('docs/ui/gallery-probe/cases.ts.txt','utf8'),loader:'ts',resolveDir:process.cwd()},
	outfile:path.join(dir,'probe.js'),bundle:true,jsx:'automatic',alias:{obsidian:host},plugins:[createReactDomPlugin()],
	define:{'process.env.NODE_ENV':'"production"'}});
await writeFile(page,'<!doctype html><link rel="stylesheet" href="styles.css"><body><script src="probe.js"></script></body>');
const chrome=process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const result=spawnSync(process.execPath,[path.resolve('scripts/ui-probe-browser.mjs'),chrome,pathToFileURL(page).href,subject],{cwd:dir,stdio:'inherit'});
if(result.status!==0) throw Error('Browser failed');
const html=await readFile(path.join(dir,subject+'.html'),'utf8');
const record=/<pre\b[^>]* data-outcome="(pass|fail)"[^>]*>(.*?)<\/pre>/su.exec(html);
console.log(dir,record?.[2]);if(record?.[1]!=='pass') process.exitCode=1;
JS
