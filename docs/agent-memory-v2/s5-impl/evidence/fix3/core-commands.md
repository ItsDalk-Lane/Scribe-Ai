# S5-FIX3 后台处理分工运行清单

记录按测试入口分组。工作树内使用 Node v24.16.0 和 zsh。每次先在副本根目录设置独立临时目录，使用已安装依赖。日志将绝对工作目录、系统临时目录、主目录与本机用户名替换为占位符。当前代码重跑对应命令将执行最新装置，不能据此还原早先版本。初测期间的装置变化、历史证据局限和失败解释见[逐组证据](core-evidence.md)。

```zsh
export TMPDIR="$(mktemp -d "$PWD/.s5-core-replay-XXXXXXXX")"
export npm_config_offline=true
```

## 命令与退出码

表内计数依次为总数、通过、失败、取消和跳过。非测试型命令只列退出码。相同入口多次执行的每份结果均单列。

| 日志 | 退出码 | 计数 | 入口 |
|---|---:|---|---|
| [core-source-red](core-source-red.log) | [1](core-source-red.exit) | 16 / 0 / 16 / 0 / 0 | 1 |
| [core-process-red](core-process-red.log) | [1](core-process-red.exit) | 10 / 1 / 9 / 0 / 0 | 2 |
| [core-process-red2](core-process-red2.log) | [1](core-process-red2.exit) | 10 / 2 / 8 / 0 / 0 | 2 |
| [core-admission-red](core-admission-red.log) | [1](core-admission-red.exit) | 16 / 8 / 8 / 0 / 0 | 3 |
| [core-maintenance-red](core-maintenance-red.log) | [1](core-maintenance-red.exit) | 29 / 9 / 20 / 0 / 0 | 4 |
| [core-wire-red](core-wire-red.log) | [1](core-wire-red.exit) | 4 / 3 / 1 / 0 / 0 | 5 |
| [core-types-pre](core-types-pre.log) | [0](core-types-pre.exit) | — | 6 |
| [core-red](core-red.log) | [1](core-red.exit) | 59 / 14 / 45 / 0 / 0 | 7 |
| [core-source-check](core-source-check.log) | [1](core-source-check.exit) | 36 / 30 / 6 / 0 / 0 | 8 |
| [core-check1](core-check1.log) | [0](core-check1.exit) | 70 / 70 / 0 / 0 / 0 | 9 |
| [core-check2](core-check2.log) | [1](core-check2.exit) | 59 / 50 / 9 / 0 / 0 | 10 |
| [core-types-mid](core-types-mid.log) | [0](core-types-mid.exit) | — | 6 |
| [core-check3](core-check3.log) | [1](core-check3.exit) | 198 / 196 / 2 / 0 / 0 | 11 |
| [core-before-supplement](core-before-supplement.log) | [1](core-before-supplement.exit) | 32 / 30 / 2 / 0 / 0 | 12 |
| [core-supplement](core-supplement.log) | [0](core-supplement.exit) | 32 / 32 / 0 / 0 / 0 | 12 |
| [core-extra-red](core-extra-red.log) | [1](core-extra-red.exit) | 7 / 1 / 6 / 0 / 0 | 13 |
| [core-extra-check](core-extra-check.log) | [0](core-extra-check.exit) | 7 / 7 / 0 / 0 / 0 | 13 |
| [core-check4](core-check4.log) | [0](core-check4.exit) | 205 / 205 / 0 / 0 / 0 | 14 |
| [core-lint1](core-lint1.log) | [1](core-lint1.exit) | — | 15 |
| [core-types-check](core-types-check.log) | [0](core-types-check.exit) | — | 6 |
| [core-lint2](core-lint2.log) | [0](core-lint2.exit) | — | 15 |
| [core-previous](core-previous.log) | [1](core-previous.exit) | 259 / 257 / 2 / 0 / 0 | 16 |
| [core-communication](core-communication.log) | [0](core-communication.exit) | 255 / 255 / 0 / 0 / 0 | 17 |
| [core-usage](core-usage.log) | [0](core-usage.exit) | 163 / 161 / 0 / 0 / 2 | 18 |
| [core-foundation](core-foundation.log) | [0](core-foundation.exit) | 28 / 28 / 0 / 0 / 0 | 19 |
| [core-timing](core-timing.log) | [0](core-timing.exit) | 14 / 14 / 0 / 0 / 0 | 20 |
| [core-boundary-red](core-boundary-red.log) | [1](core-boundary-red.exit) | 8 / 5 / 3 / 0 / 0 | 21 |
| [core-boundary-green](core-boundary-green.log) | [0](core-boundary-green.exit) | 8 / 8 / 0 / 0 / 0 | 21 |
| [core-conflict-red](core-conflict-red.log) | [1](core-conflict-red.exit) | 5 / 4 / 1 / 0 / 0 | 22 |
| [core-conflict-green](core-conflict-green.log) | [0](core-conflict-green.exit) | 5 / 5 / 0 / 0 / 0 | 22 |
| [core-tool-red](core-tool-red.log) | [1](core-tool-red.exit) | 6 / 5 / 1 / 0 / 0 | 22 |
| [core-tool-green](core-tool-green.log) | [0](core-tool-green.exit) | 6 / 6 / 0 / 0 / 0 | 22 |
| [core-previous-repeat](core-previous-repeat.log) | [1](core-previous-repeat.exit) | 259 / 258 / 1 / 0 / 0 | 16 |
| [core-previous-debounce](core-previous-debounce.log) | [1](core-previous-debounce.exit) | 259 / 258 / 1 / 0 / 0 | 16 |
| [core-previous-groups](core-previous-groups.log) | [0](core-previous-groups.exit) | 259 / 259 / 0 / 0 / 0 | 23 |
| [core-green](core-green.log) | [0](core-green.exit) | 59 / 59 / 0 / 0 / 0 | 7 |
| [core-extras](core-extras.log) | [0](core-extras.exit) | 13 / 13 / 0 / 0 / 0 | 24 |
| [core-regression](core-regression.log) | [0](core-regression.exit) | 211 / 211 / 0 / 0 / 0 | 25 |
| [core-types-final](core-types-final.log) | [0](core-types-final.exit) | — | 6 |
| [core-prompts](core-prompts.log) | [0](core-prompts.exit) | — | 26 |
| [core-lint-final](core-lint-final.log) | [0](core-lint-final.exit) | — | 27 |
| [core-wire-journal](core-wire-journal.log) | [1](core-wire-journal.exit) | 4 / 2 / 2 / 0 / 0 | 5 |
| [core-wire-journal2](core-wire-journal2.log) | [0](core-wire-journal2.exit) | 4 / 4 / 0 / 0 / 0 | 5 |
| [core-wire-panel](core-wire-panel.log) | [0](core-wire-panel.exit) | 4 / 4 / 0 / 0 / 0 | 5 |
| [core-lint-ui](core-lint-ui.log) | [1](core-lint-ui.exit) | — | 27 |
| [core-types-ui](core-types-ui.log) | [2](core-types-ui.exit) | — | 6 |
| [core-final-green](core-final-green.log) | [0](core-final-green.exit) | 59 / 59 / 0 / 0 / 0 | 7 |
| [core-final-types](core-final-types.log) | [0](core-final-types.exit) | — | 6 |
| [core-final-lint](core-final-lint.log) | [0](core-final-lint.exit) | — | 27 |
| [core-final-regression](core-final-regression.log) | [0](core-final-regression.exit) | 211 / 211 / 0 / 0 / 0 | 25 |
| [core-compare](core-compare.log) | [0](core-compare.exit) | — | 28 |
| [core-sanitize-initial](core-sanitize-initial.log) | [0](core-sanitize-initial.exit) | — | 29 |
| [core-sanitize](core-sanitize.log) | [0](core-sanitize.exit) | — | 29 |

## 原命令

### 1

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3CoreSource.test.ts
```

### 2

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3CoreProcess.test.ts
```

### 3

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3CoreAdmission.test.ts
```

### 4

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3Core{Admission,Maintenance}.test.ts
```

### 5

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3CoreWiring.test.ts
```

### 6

```zsh
node_modules/.bin/tsc --noEmit --skipLibCheck --incremental false
```

### 7

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3Core*.test.ts
```

### 8

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3Core{Source,Admission,Wiring}.test.ts
```

### 9

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Fix3CoreSource,Fix3CoreProcess,Fix3CoreAdmission,Fix2Quota,Fix2Concurrency,Fix3Events,Background}.test.ts
```

### 10

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Fix3CoreMaintenance,Fix2Wiki,Fix2Quota,Fix2History,Fix2Index,Fix2Auth,Fix2Reconcile,Fix2Sources,Fix2Admission,Fix2Contract}.test.ts
```

### 11

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Background*,Fix1Auth,Fix1Background,Fix1Recovery,Fix1Consolidate,Fix1Wiring,Fix2Admission,Fix2Auth,Fix2Concurrency,Fix2Contract,Fix2Events,Fix2Fallback,Fix2History,Fix2Index,Fix2Quota,Fix2Reconcile,Fix2Sources,Fix2Wiki,Fix2Wiring,Fix3Core*,Fix3Events}.test.ts
```

### 12

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Fix1Recovery,Fix2Reconcile,Fix3CoreAdmission}.test.ts
```

### 13

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3Safety.test.ts
```

### 14

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Background*,Fix1Auth,Fix1Background,Fix1Recovery,Fix1Consolidate,Fix1Wiring,Fix2Admission,Fix2Auth,Fix2Concurrency,Fix2Contract,Fix2Events,Fix2Fallback,Fix2History,Fix2Index,Fix2Quota,Fix2Reconcile,Fix2Sources,Fix2Wiki,Fix2Wiring,Fix3Core*,Fix3Safety,Fix3Events}.test.ts
```

### 15

```zsh
node_modules/.bin/eslint src/orchestration/memoryV2/{backgroundOps,backgroundIndex,backgroundProgress,backgroundContract,backgroundEvidence,service,dependencies,grants,grantsOps,recordWrite,recordRead,sourcesOps,invalidation,types}.ts src/orchestration/memoryV2/tests/s5{Fix3Core*,Fix3Safety.test,Fix1Recovery.test,Fix2Reconcile.test}.ts src/types.ts src/communication/providers.ts
```

### 16

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s[234]*.test.ts
```

### 17

```zsh
node scripts/test-bundle.mjs communication
```

### 18

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/interaction/tests/memoryV2Capture.test.ts src/orchestration/tests/usageStats.test.ts src/orchestration/tests/usageLedger.test.ts src/orchestration/tests/sessionController.test.ts src/interaction/tests/usageChart.test.ts src/interaction/tests/usagePopover.test.ts src/interaction/tests/usageSettings.test.tsx
```

### 19

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/{grants,productWiring,scope,sessionEntries,sources,store}.test.ts
```

### 20

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s3{Fix1,Fix2,Latency}.test.ts
```

### 21

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3{Boundary,CoreWiring}.test.ts
```

### 22

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3Boundary.test.ts
```

### 23

```zsh
print -rl -- src/orchestration/memoryV2/tests/s[234]*.test.ts | xargs -n 3 node scripts/memory-v2-s3/run-tests.mjs
```

### 24

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix3{Safety,Boundary}.test.ts
```

### 25

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Background*,Fix1Auth,Fix1Background,Fix1Recovery,Fix1Consolidate,Fix1Wiring,Fix2Admission,Fix2Auth,Fix2Concurrency,Fix2Contract,Fix2Events,Fix2Fallback,Fix2History,Fix2Index,Fix2Quota,Fix2Reconcile,Fix2Sources,Fix2Wiki,Fix2Wiring,Fix3Core*,Fix3Boundary,Fix3Safety,Fix3Events}.test.ts
```

### 26

```zsh
node docs/agent-memory-v2/prompts/check.mjs
```

### 27

```zsh
node_modules/.bin/eslint src/orchestration/memoryV2/{backgroundOps,backgroundIndex,backgroundProgress,backgroundContract,backgroundEvidence,service,dependencies,grants,grantsOps,recordWrite,recordRead,sourcesOps,invalidation,types}.ts src/orchestration/memoryV2/tests/s5{Fix3Core*,Fix3Boundary.test,Fix3Safety.test,Fix1Recovery.test,Fix2Reconcile.test}.ts src/types.ts src/communication/providers.ts
```

### 28

```zsh
python3 - <<'PY'
from collections import Counter
from pathlib import Path
import re
root=Path('docs/agent-memory-v2/s5-impl/evidence/fix3')
def names(key):
    raw=(root/('core-'+key+'.log')).read_text().split('✖ failing tests:')[0]
    names=Counter(re.findall(r'^.[ ](.+?) \([0-9.]+ms\)$',raw,re.M))
    number=sum(map(int,re.findall(r'^ℹ tests (\d+)$',raw,re.M)))
    assert names.total()==number,(key,number,names.total())
    return names
for a,b in [('red','final-green'),('extra-red','extra-check'),('boundary-red','boundary-green'),('tool-red','tool-green'),('previous','previous-groups'),('previous-repeat','previous-groups'),('previous-debounce','previous-groups'),('regression','final-regression')]:
    x,y=names(a),names(b)
    print(a,b,x.total(),y.total(),'removed', (x-y).total(),'added',(y-x).total())
    assert x==y
core=names('final-green')+names('extras')
assert core.total()==72 and not core-names('final-regression')
print('72 assigned tests included in 211-test selection')
PY
```

### 29

```zsh
node scripts/memory-v2-s5/check-evidence.mjs
```
