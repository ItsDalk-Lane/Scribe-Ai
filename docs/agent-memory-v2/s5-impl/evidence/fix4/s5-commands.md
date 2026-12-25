# S5-FIX4 后台运行清单

记录按测试入口分组。工作树内使用 Node v24.16.0 和 zsh。在副本根目录设置独立临时目录，使用已安装依赖。所有日志对应同一独立工作树中不同时点，首轮和逐项改动的先后关系见逐组证据。日志将绝对工作目录、系统临时目录、主目录与本机用户名替换为占位符。当前代码重跑对应命令将执行最新装置，不能据此还原早先版本。初测期间的装置变化、历史证据局限和失败解释见[逐组证据](s5-evidence.md)。

```zsh
export TMPDIR="$(mktemp -d "$PWD/.s5-fix4-replay-XXXXXXXX")"
export npm_config_offline=true
```

## 命令与退出码

表内计数依次为总数、通过、失败、取消和跳过。非测试型命令只列退出码。相同入口多次执行的每份结果均单列。

| 日志 | 退出码 | 计数 | 入口 |
|---|---:|---|---|
| [s5-red-initial](s5-red-initial.log) | [1](s5-red-initial.exit) | 54 / 17 / 37 / 0 / 0 | 1 |
| [s5-red](s5-red.log) | [1](s5-red.exit) | 63 / 20 / 43 / 0 / 0 | 1 |
| [s5-recovery-1](s5-recovery-1.log) | [0](s5-recovery-1.exit) | 11 / 11 / 0 / 0 / 0 | 2 |
| [s5-maintenance-1](s5-maintenance-1.log) | [1](s5-maintenance-1.exit) | 19 / 6 / 13 / 0 / 0 | 3 |
| [s5-maintenance-2](s5-maintenance-2.log) | [1](s5-maintenance-2.exit) | 19 / 13 / 6 / 0 / 0 | 3 |
| [s5-admission-1](s5-admission-1.log) | [1](s5-admission-1.exit) | 33 / 17 / 16 / 0 / 0 | 4 |
| [s5-admission-2](s5-admission-2.log) | [1](s5-admission-2.exit) | 60 / 59 / 1 / 0 / 0 | 5 |
| [s5-types-1](s5-types-1.log) | [0](s5-types-1.exit) | — | 6 |
| [s5-static-1](s5-static-1.log) | [1](s5-static-1.exit) | — | 7 |
| [s5-memory-1](s5-memory-1.log) | [1](s5-memory-1.exit) | 608 / 603 / 5 / 0 / 0 | 8 |
| [s5-boundaries-before](s5-boundaries-before.log) | [1](s5-boundaries-before.exit) | 9 / 6 / 3 / 0 / 0 | 9 |
| [s5-previous-1](s5-previous-1.log) | [0](s5-previous-1.exit) | 49 / 49 / 0 / 0 / 0 | 10 |
| [s5-static-2](s5-static-2.log) | [0](s5-static-2.exit) | — | 11 |
| [s5-proof-before](s5-proof-before.log) | [1](s5-proof-before.exit) | 13 / 5 / 8 / 0 / 0 | 12 |
| [s5-proof-fixture](s5-proof-fixture.log) | [1](s5-proof-fixture.exit) | 13 / 9 / 4 / 0 / 0 | 12 |
| [s5-proof-red](s5-proof-red.log) | [1](s5-proof-red.exit) | 16 / 9 / 7 / 0 / 0 | 12 |
| [s5-proof-after](s5-proof-after.log) | [0](s5-proof-after.exit) | 16 / 16 / 0 / 0 / 0 | 12 |
| [s5-memory-2](s5-memory-2.log) | [0](s5-memory-2.exit) | 633 / 633 / 0 / 0 / 0 | 8 |
| [s5-before-build](s5-before-build.log) | [0](s5-before-build.exit) | — | 13 |
| [s5-types-2](s5-types-2.log) | [0](s5-types-2.exit) | — | 6 |
| [s5-static-3](s5-static-3.log) | [0](s5-static-3.exit) | — | 14 |
| [s5-prompts](s5-prompts.log) | [0](s5-prompts.exit) | — | 15 |
| [s5-evidence-before](s5-evidence-before.log) | [1](s5-evidence-before.exit) | 7 / 6 / 1 / 0 / 0 | 16 |
| [s5-evidence-after](s5-evidence-after.log) | [0](s5-evidence-after.exit) | 7 / 7 / 0 / 0 / 0 | 16 |
| [s5-green](s5-green.log) | [0](s5-green.exit) | 95 / 95 / 0 / 0 / 0 | 1 |
| [s5-all-three](s5-all-three.log) | [0](s5-all-three.exit) | 3112 / 3105 / 0 / 0 / 7 | 17 |
| [s5-memory-final](s5-memory-final.log) | [0](s5-memory-final.exit) | 640 / 640 / 0 / 0 / 0 | 8 |
| [s5-fix3](s5-fix3.log) | [0](s5-fix3.exit) | 88 / 88 / 0 / 0 / 0 | 18 |
| [s5-compat](s5-compat.log) | [0](s5-compat.exit) | 192 / 192 / 0 / 0 / 0 | 19 |
| [s5-types-final](s5-types-final.log) | [0](s5-types-final.exit) | — | 6 |
| [s5-static-final](s5-static-final.log) | [0](s5-static-final.exit) | — | 14 |
| [s5-compare](s5-compare.log) | [0](s5-compare.exit) | — | 20 |
| [s5-lint-all](s5-lint-all.log) | [1](s5-lint-all.exit) | — | 21 |
| [s5-build-isolated](s5-build-isolated.log) | [0](s5-build-isolated.exit) | — | 22 |
| [s5-build-full](s5-build-full.log) | [0](s5-build-full.exit) | — | 23 |
| [s5-lint-compare](s5-lint-compare.log) | [0](s5-lint-compare.exit) | — | 24 |
| [s5-after-build](s5-after-build.log) | [0](s5-after-build.exit) | — | 13 |
| [s5-protected](s5-protected.log) | [0](s5-protected.exit) | — | 25 |
| [s5-sanitize](s5-sanitize.log) | [0](s5-sanitize.exit) | — | 26 |

## 原命令

### 1

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4*.test.ts
```

### 2

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4Recovery.test.ts
```

### 3

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4{Wiring,Maintenance}.test.ts
```

### 4

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4Admission.test.ts
```

### 5

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4{Admission,Maintenance,Recovery}.test.ts
```

### 6

```zsh
node_modules/.bin/tsc --noEmit --skipLibCheck --incremental false
```

### 7

```zsh
node_modules/.bin/eslint src/orchestration/memoryV2/{backgroundOps,backgroundProgress,backgroundEvidence,backgroundGrounding,sourcesOps}.ts src/orchestration/memoryV2/tests/s5Fix4*.ts
```

### 8

```zsh
sed -e "s|from '\\.\\./|from './scripts/|g" -e "s|'--test', \\.\\.\\.bundles|'--test', '--test-concurrency=3', ...bundles|" scripts/memory-v2-s3/run-tests.mjs | node --input-type=module - src/orchestration/memoryV2/tests/*.test.ts
```

### 9

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4Boundaries.test.ts
```

### 10

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Fix1Recovery,Fix2Quota,Fix3Boundary,Fix3CoreAdmission,Fix4Boundaries}.test.ts
```

### 11

```zsh
node_modules/.bin/eslint src/orchestration/memoryV2/{backgroundOps,backgroundProgress,backgroundEvidence,backgroundGrounding,sourcesOps,recordWrite}.ts src/orchestration/memoryV2/tests/s5Fix4*.ts
```

### 12

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4Proof.test.ts
```

### 13

```zsh
shasum -a 256 main.js styles.css docs/agent-memory-v2/{README.md,acceptance.csv,记忆系统提示词设计与实现规范.md,memory-center.html,prompts/{cases.json,check.mjs,contracts.json,tsconfig.json}}
```

### 14

```zsh
JITI_FS_CACHE=false node_modules/.bin/eslint src/orchestration/memoryV2/{backgroundOps,backgroundProgress,backgroundEvidence,backgroundGrounding,sourcesOps,recordWrite}.ts src/orchestration/memoryV2/tests/s5Fix4*.ts
```

### 15

```zsh
node docs/agent-memory-v2/prompts/check.mjs
```

### 16

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix4Evidence.test.ts
```

### 17

```zsh
node --test scripts/*.test.mjs && sed -e "s|from '\\./|from './scripts/|g" -e "s|'--test', \\.\\.\\.bundles|'--test', '--test-concurrency=3', ...bundles|" scripts/test-bundle.mjs | node --input-type=module - all
```

### 18

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3*.test.ts
```

### 19

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memory/tests/*.test.ts src/runtime/tests/s4MemoryProtocol.test.ts src/interaction/tests/memoryV2Preview.test.tsx src/orchestration/memoryV2/tests/s5Fix1Legacy.test.ts src/orchestration/memoryV2/tests/s5LegacyImport.test.ts
```

### 20

```zsh
python3 - <<'PY'
from collections import Counter
from pathlib import Path
import re, json
root = Path('docs/agent-memory-v2/s5-impl/evidence')
def names(file):
    raw = (root/(file+'.log')).read_text().split('✖ failing tests:')[0]
    items = Counter(re.findall(r'^\s*[✔✖﹣] (.+?) \([\d.]+ms\)', raw, re.M))
    total = sum(map(int,re.findall(r'^ℹ tests (\d+)$',raw,re.M)))
    assert items.total()==total and total>0, (file,items.total(),total)
    print(file,total)
    return items
def this(short):
    return names('fix4/s5-'+short)
initial,red,green = map(this,['red-initial','red','green'])
more = this('boundaries-before') + this('proof-red') + this('evidence-before')
assert initial.total()==54 and initial <= red and red.total()==63
assert this('proof-before') == this('proof-fixture') <= this('proof-red')
assert red + more == green and green.total()==95
print('FIX4',dict(sorted(Counter(k.split()[0] for k in green.elements()).items())))
baseline = names('fix3/all-memory-three')
assert baseline.total()==545
assert this('memory-1') == baseline+red
assert this('memory-2') == baseline+red+this('boundaries-before')+this('proof-red')
current = this('memory-final')
assert current == baseline+green
all_old = names('fix3/all-three-check')
assert all_old.total()==3017
combined = this('all-three')
assert all_old+green==combined
assert current <= combined and this('compat') <= combined and this('fix3') <= current
for key in ['red','green','memory-final','all-three']:
    log = (root/('fix4/s5-'+key+'.log')).read_text()
    records = [json.loads(r) for r in re.findall(r'^ℹ (\{"mode":"(?:continuous|staggered|default-staggered)".*\})$',log,re.M)]
    assert len(records)==3
    for r in records:
        expected=7 if key=='red' and r['mode']!='continuous' else 5
        bg = [item for item in r['ledger'] if item[0].startswith('memory-')]
        counts = [len(r['bytes']),len(bg),r['counts']['day'],r['counts']['month']]
        assert counts==[expected]*4 and r['uniqueBodies']==5 and r['records']==2
        print(key,r['mode'],counts,r['stages'])
print('Names and multiplicities verified. Archived vs final: removed 0, added',green.total())
PY
```

### 21

```zsh
JITI_FS_CACHE=false npm_config_cache="$TMPDIR/npm-cache" npm run lint
```

### 22

```zsh
node scripts/memory-v2-s5/build-isolated.mjs
```

### 23

```zsh
export npm_config_cache="$TMPDIR/npm-cache"
python3 -c 'from pathlib import Path
import tempfile,shutil,subprocess,os
r=Path.cwd()
with tempfile.TemporaryDirectory(dir=os.environ["TMPDIR"]) as folder:
 d=Path(folder)
 for name in ("src","scripts","dev"):
  shutil.copytree(r/name,d/name,symlinks=True)
 for name in ("manifest.json","versions.json","package.json","package-lock.json","tsconfig.json","esbuild.config.mjs","THIRD_PARTY_NOTICES.md","README.md","LICENSE","styles.css","docs/ui/obsidian-vars.txt","docs/brand/scribe-ribbon.png"):
  (d/name).parent.mkdir(parents=True,exist_ok=True)
  shutil.copyfile(r/name,d/name)
 (d/"node_modules").symlink_to(r/"node_modules",target_is_directory=True)
 out=subprocess.run(["npm","run","build"],cwd=d)
 if out.returncode:raise SystemExit(out.returncode)
 print("isolated npm run build bytes", (d/"main.js").stat().st_size)'
```

### 24

```zsh
python3 - <<'PY'
from pathlib import Path
import re
e = Path('docs/agent-memory-v2/s5-impl/evidence')
def locations(log):
    found = []
    for line in (e/log).read_text().splitlines():
        if line.lower().startswith('<repo>/'):
            path = line[7:]
        elif re.match(r'^\s*\d+:\d+\s+(?:warning|error)\s',line):
            found.append((path,line.strip()))
    return sorted(found)
previous = locations('fix3/all-lint2.log')
current = locations('fix4/s5-lint-all.log')
assert len(previous) == 11 and current == previous
print('Same 11 findings by file, line, column, message and rule as FIX3. No new findings.')
PY
```

### 25

```zsh
cmp docs/agent-memory-v2/s5-impl/evidence/fix4/s5-{before,after}-build.log && echo 'unchanged 10'
```

### 26

```zsh
node scripts/memory-v2-s5/check-evidence.mjs
```
