# S5-FIX5 经历和实证运行清单

记录按测试入口分组。工作树内使用 Node v24.16.0 和 zsh。在副本根目录设置独立临时目录，使用已安装依赖。所有日志对应同一独立工作树中不同时点，首轮和逐项改动的先后关系见逐组证据。日志将绝对工作目录、系统临时目录、主目录与本机用户名替换为占位符。当前代码重跑对应命令将执行最新装置，不能据此还原早先版本。初测期间的装置变化、历史证据局限和失败解释见[逐组证据](proof-evidence.md)。

```zsh
export TMPDIR="$(mktemp -d "$PWD/.s5-fix5-proof-replay-XXXXXXXX")"
export npm_config_offline=true
```

## 命令与退出码

表内计数依次为总数、通过、失败、取消和跳过。非测试型命令只列退出码。相同入口多次执行的每份结果均单列。

| 日志 | 退出码 | 计数 | 入口 |
|---|---:|---|---|
| [proof-c-before](proof-c-before.log) | [1](proof-c-before.exit) | 28 / 5 / 23 / 0 / 0 | 1 |
| [proof-e-before](proof-e-before.log) | [1](proof-e-before.exit) | 57 / 17 / 40 / 0 / 0 | 2 |
| [proof-before](proof-before.log) | [1](proof-before.exit) | 85 / 26 / 59 / 0 / 0 | 3 |
| [proof-c-first](proof-c-first.log) | [0](proof-c-first.exit) | 28 / 28 / 0 / 0 / 0 | 1 |
| [proof-e-first](proof-e-first.log) | [0](proof-e-first.exit) | 57 / 57 / 0 / 0 / 0 | 2 |
| [proof-previous-first](proof-previous-first.log) | [1](proof-previous-first.exit) | 169 / 128 / 41 / 0 / 0 | 4 |
| [proof-static-first](proof-static-first.log) | [1](proof-static-first.exit) | — | 5 |
| [proof-previous-second](proof-previous-second.log) | [1](proof-previous-second.exit) | 169 / 167 / 2 / 0 / 0 | 4 |
| [proof-static-second](proof-static-second.log) | [0](proof-static-second.exit) | — | 5 |
| [proof-edges-before](proof-edges-before.log) | [1](proof-edges-before.exit) | 21 / 11 / 10 / 0 / 0 | 6 |
| [proof-edges-second](proof-edges-second.log) | [0](proof-edges-second.exit) | 21 / 21 / 0 / 0 / 0 | 6 |
| [proof-combined-first](proof-combined-first.log) | [0](proof-combined-first.exit) | 275 / 275 / 0 / 0 / 0 | 7 |
| [proof-contexts-before](proof-contexts-before.log) | [1](proof-contexts-before.exit) | 15 / 9 / 6 / 0 / 0 | 8 |
| [proof-contexts-second](proof-contexts-second.log) | [0](proof-contexts-second.exit) | 15 / 15 / 0 / 0 / 0 | 8 |
| [proof-static-third](proof-static-third.log) | [0](proof-static-third.exit) | — | 5 |
| [proof-combined-second](proof-combined-second.log) | [0](proof-combined-second.exit) | 290 / 290 / 0 / 0 / 0 | 7 |
| [proof-dream-before](proof-dream-before.log) | [1](proof-dream-before.exit) | 28 / 27 / 1 / 0 / 0 | 9 |
| [proof-scope-before](proof-scope-before.log) | [1](proof-scope-before.exit) | 19 / 16 / 3 / 0 / 0 | 8 |
| [proof-scope-after](proof-scope-after.log) | [0](proof-scope-after.exit) | 19 / 19 / 0 / 0 / 0 | 8 |
| [proof-dream-after](proof-dream-after.log) | [0](proof-dream-after.exit) | 28 / 28 / 0 / 0 / 0 | 9 |
| [proof-green-check](proof-green-check.log) | [0](proof-green-check.exit) | 131 / 131 / 0 / 0 / 0 | 3 |
| [proof-static-check](proof-static-check.log) | [0](proof-static-check.exit) | — | 5 |
| [proof-green](proof-green.log) | [0](proof-green.exit) | 131 / 131 / 0 / 0 / 0 | 3 |
| [proof-static](proof-static.log) | [0](proof-static.exit) | — | 5 |
| [proof-previous-final](proof-previous-final.log) | [0](proof-previous-final.exit) | 169 / 169 / 0 / 0 / 0 | 4 |
| [proof-combined](proof-combined.log) | [0](proof-combined.exit) | 300 / 300 / 0 / 0 / 0 | 7 |
| [proof-prompts](proof-prompts.log) | [0](proof-prompts.exit) | — | 10 |
| [proof-compare](proof-compare.log) | [0](proof-compare.exit) | — | 11 |
| [proof-sanitize](proof-sanitize.log) | [0](proof-sanitize.exit) | — | 12 |

## 原命令

### 1

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix5Ground*.test.ts
```

### 2

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix5Proof*.test.ts
```

### 3

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix5{Ground,Proof}*.test.ts
```

### 4

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5{Background,BackgroundWiring,Fix1Background,Fix1Consolidate,Fix2Admission,Fix2Dream,Fix3CoreAdmission,Fix3CoreSource,Fix4Admission,Fix4Boundaries,Fix4Evidence,Fix4Proof,Fix4Maintenance}.test.ts
```

### 5

```zsh
JITI_FS_CACHE=false node_modules/.bin/eslint src/orchestration/memoryV2/background{Evidence,Grounding,ReceiptProof,Statements}.ts src/orchestration/memoryV2/tests/s5Fix5{Ground,Proof}*.ts
```

### 6

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix5GroundEdges.test.ts
```

### 7

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix5{Ground,Proof}*.test.ts src/orchestration/memoryV2/tests/s5{Background,BackgroundWiring,Fix1Background,Fix1Consolidate,Fix2Admission,Fix2Dream,Fix3CoreAdmission,Fix3CoreSource,Fix4Admission,Fix4Boundaries,Fix4Evidence,Fix4Proof,Fix4Maintenance}.test.ts
```

### 8

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix5ProofContexts.test.ts
```

### 9

```zsh
node scripts/memory-v2-s3/run-tests.mjs src/orchestration/memoryV2/tests/s5Fix5ProofDream.test.ts
```

### 10

```zsh
node docs/agent-memory-v2/prompts/check.mjs
```

### 11

```zsh
python3 - <<'PY'
from pathlib import Path
from collections import Counter
import json,re
e=Path("docs/agent-memory-v2/s5-impl/evidence/fix5")
def output(key):
    return (e/("proof-"+key+".log")).read_text().split("✖ failing tests:")[0]
def inventory(key):
    data=output(key)
    items=Counter(re.findall(r'^\s*[✔✖﹣] (.+?) \([\d.]+ms\)',data,re.M))
    total=int(re.search(r'^ℹ tests (\d+)$',data,re.M)[1])
    assert items.total()==total>0, (key,items.total(),total)
    failed=Counter(row.split()[1] for row in data.splitlines() if row.startswith('✖ '))
    print(key,total,dict(failed) if failed else 'all passing')
    return items
first=inventory('before')
assert first.total()==85 and first==inventory('c-before')+inventory('e-before')==inventory('c-first')+inventory('e-first')
edges=inventory('edges-before')
assert edges.total()==21 and edges==inventory('edges-second')
contexts=inventory('contexts-before')
assert contexts.total()==15 and contexts==inventory('contexts-second')
scope=inventory('scope-before')
assert contexts<=scope and scope.total()==19 and scope==inventory('scope-after')
dream=inventory('dream-before')
assert dream==inventory('dream-after') and dream.total()==28 and (dream-first).total()==6
green=inventory('green')
assert first+edges+scope+(dream-first)==green==inventory('green-check')
by_group=Counter(n.split()[0] for n in green.elements())
print('final by group',dict(by_group))
assert by_group==Counter({'S5-FIX5-C':45,'S5-FIX5-E':86})
old=inventory('previous-final')
assert old==inventory('previous-first')==inventory('previous-second') and old.total()==169
assert old+first+edges==inventory('combined-first')
assert old+first+edges+contexts==inventory('combined-second')
assert old+green==inventory('combined')
def outcome(key,label):
    line=next(x for x in output(key).splitlines() if label+" (" in x)
    data=output(key).split(line+'\n',1)[1].splitlines()[0]
    assert data.startswith('ℹ {')
    return json.loads(data[2:])
for label in ['异会话召回 '+s for s in ['未完成','未提交','下周再做','预期周五','对团队的要求']]+['业务未完成 '+s+' '+k for s in ['未完成','尚需完成'] for k in ['event','method']]:
    a,b=outcome('before',label),outcome('green',label)
    assert a['active']==a['recall']==1 and b['active']==b['recall']==0
    print(label, 'active / recall', (a['active'],a['recall']), '->', (b['active'],b['recall']))
for label in ['历史完整引文','历史短引文','日期未知','明说今天']:
    data=[outcome(k,'异会话召回 '+label)['date'] for k in ['c-before','before','green']]
    print(label,'initial / after handoff / final',data)
    assert data[0]=='2026-06-03' and data[1] is None
    assert data[2]==({'日期未知':None,'明说今天':'2026-06-03'}.get(label,'2024-01-02'))
print('No names removed or multiplicities lost. Independent cases = 131 + 169 = 300.')
PY
```

### 12

```zsh
node scripts/memory-v2-s5/check-evidence.mjs
```
