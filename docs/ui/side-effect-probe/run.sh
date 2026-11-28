#!/bin/sh
set -eu
app_checkout="$(cd "$1" && pwd -P)"
packages="$(cd "$2" && pwd -P)"
probe_src="$(cd "$(dirname "$0")" && pwd -P)"
run_dir="$(mktemp -d "$packages/effects.XXXXXXXX")"
chrome_bin="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
candidate="${3:-aria}"
case "$candidate" in
  aria) fixture=controls; extra='renderSelect-nonModal bare-nonModal button-nonModal';;
  base) fixture=base; extra='select-modalOnly select-alignedOff select-stylesOff popover-modal interaction-nonModal shared-nonModal sameRoot-nonModal subOutside-nonModal select-cross select-crossNonModal';;
  *) echo "Unknown candidate: $candidate" >&2; exit 2;;
esac
cp "$probe_src/$fixture.tsx.txt" "$run_dir/controls.tsx"
cp "$probe_src/page.html" "$run_dir/index.html"
cd "$run_dir"
node --input-type=module - "$app_checkout" <<'JS'
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const app = process.argv[2];
const require = createRequire(path.join(app,'package.json'));
const {createReactDomPlugin} = await import(pathToFileURL(path.join(app,'scripts/react-dom-plugin.mjs')));
await require('esbuild').build({entryPoints:['controls.tsx'],tsconfig:path.join(app,'tsconfig.json'),
  alias:{react:path.join(app,'node_modules/react'),'react-dom':path.join(app,'node_modules/react-dom')},
  plugins:[createReactDomPlugin()],target:'es2021',bundle:true,jsx:'automatic',globalName:'SideEffectsTest',
  minify:true,define:{'process.env.NODE_ENV':'"production"'},outfile:'controls.js'});
JS
page="$(python3 -c "from pathlib import Path; print(Path('index.html').resolve().as_uri())")"
"$chrome_bin" --version
node "$probe_src/../../../scripts/ui-probe-browser.mjs" "$chrome_bin" "$page" select-default select-nonModal popover-default popover-nonModal \
  menu-default menu-nonModal sub-default sub-nonModal tabs-default menu-cross menu-crossNonModal overlap-default overlap-nonModal $extra
python3 -B - "$candidate" "$probe_src" <<'PY'
from pathlib import Path
from html import unescape
import json, re, sys
results = {}
for p in sorted(Path('.').glob('*-*.html')):
    match = re.search(r'<pre[^>]* data-outcome="(pass|fail)"[^>]*>(.*?)</pre>',p.read_text(),re.DOTALL)
    results[p.stem] = json.loads(unescape(match.group(2))) if match else {'error':'missing browser result'}
Path('results.json').write_text(json.dumps(results,indent=2)+'\n')
print(Path('results.json').resolve())
for case,data in results.items():
    print(case, data.get('error','pass'))
if any('error' in data for data in results.values()):
    raise SystemExit(1)
if sys.argv[1] == 'base':
    sys.path.insert(0,sys.argv[2])
    from check_base import check
    check(results)
    sys.exit(0)
for case in ('select','popover','menu','sub'):
    for mode in ('default','nonModal'):
        stages=results[case+'-'+mode]['stages']
        for step in ('open','subOpen','subClosed','selected'):
            if step not in stages:
                continue
            local,remote=stages[step]
            modal=mode=='default'
            assert (local['html'][1]=='hidden') == modal and local['host'][1] == modal
            assert local['hostHit'] != modal and remote == stages['before'][1]
        for step in ('closed','unmounted'):
            assert stages[step][0]['html'][1] != 'hidden' and stages[step][0]['hostHit']
for name,data in results.items():
    doc=1 if name.startswith('menu-cross') else 0
    mounted=data['stages']['mounted'][doc]
    final=data['stages']['unmounted'][doc]
    assert mounted['styles'] == final['styles']
    assert len(mounted['styles']) == int(name != 'bare-nonModal')
    assert not data['mutations'] or all(x[1:3] == ['added','react-aria-pressable-style'] for x in data['mutations'])
    if mounted['styles']:
        assert '@layer' in mounted['styles'][0][1] and '[data-react-aria-pressable]' in mounted['styles'][0][1]
assert results['menu-cross']['stages']['open'][0]['html'][1]=='hidden'
assert results['menu-crossNonModal']['stages']['open'][0]['html'][1]!='hidden'
assert results['overlap-default']['stages']['unmounted'][0]['html'][1]=='hidden'
assert results['overlap-nonModal']['stages']['unmounted'][0]['html'][1]!='hidden'
PY
