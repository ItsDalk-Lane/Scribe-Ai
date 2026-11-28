#!/bin/sh
# Pass the application checkout and the isolated candidate installation from condition 2.
set -eu
app_checkout="$(cd "$1" && pwd -P)"
packages="$(cd "$2" && pwd -P)"
probe_src="$(cd "$(dirname "$0")" && pwd -P)"
run_dir="$(mktemp -d "$packages/overlay.XXXXXXXX")"
chrome_bin="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
candidate="${3:-aria}"
case "$candidate" in aria|base) ;; *) echo "Unknown candidate: $candidate" >&2; exit 2;; esac
cp "$probe_src/$candidate.tsx.txt" "$run_dir/adapter.tsx"
cp "$probe_src/cases.tsx.txt" "$run_dir/cases.tsx"
cd "$run_dir"

python3 - "$app_checkout" <<'PY'
import json, sys
from pathlib import Path
types = Path(sys.argv[1]) / 'node_modules/@types'
options = dict(target='ES2021', module='ESNext', moduleResolution='bundler', jsx='react-jsx',
               strict=True, skipLibCheck=True, noEmit=True, types=[])
options['paths'] = {name:[str(types / name / 'index.d.ts')] for name in ('react','react-dom')}
for name in ('react/jsx-runtime','react-dom/client'):
    options['paths'][name] = [str(types / (name + '.d.ts'))]
Path('tsconfig.json').write_text(json.dumps({'compilerOptions':options,'files':['cases.tsx']}))
PY
node "$app_checkout/node_modules/typescript/bin/tsc" --project tsconfig.json
"$app_checkout/node_modules/.bin/esbuild" cases.tsx --tsconfig="$app_checkout/tsconfig.json" \
  --bundle --jsx=automatic --minify --define:process.env.NODE_ENV='"production"' --outfile=run.js
printf '<!doctype html><html><body><script src="run.js"></script></body></html>\n' > index.html
page="$(python3 -c "from pathlib import Path; print(Path('index.html').resolve().as_uri())")"
"$chrome_bin" --version
"$chrome_bin" --headless --disable-gpu --disable-background-networking --no-first-run \
  --user-data-dir="$run_dir/profile" --window-size=900,700 --virtual-time-budget=5000 \
  --dump-dom "$page" > result.html 2> chrome.log

python3 - <<'PY'
from pathlib import Path
from html import unescape
import json, re
dom = Path('result.html').read_text()
result = re.search(r'<pre[^>]* data-outcome="(pass|fail)"[^>]*>(.*?)</pre>', dom, re.DOTALL)
if not result:
    raise SystemExit('Missing browser result in ' + str(Path('result.html').resolve()))
report = json.loads(unescape(result.group(2)))
Path('result.json').write_text(json.dumps(report, indent=2) + '\n')
print(Path('result.json').resolve(), report)
if result.group(1) != 'pass':
    raise SystemExit(1)
PY
