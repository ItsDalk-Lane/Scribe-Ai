# S1 隔离测试夹具说明

本目录只包含完全虚构的测试材料，不含任何真实用户笔记、聊天、账号、路径或凭据。

## 目录

- `legacy-vault-readonly/`：旧记忆库与旧会话快照，模拟切换前只读旧库。
  - `.scribe-ai/conversations/legacy-conv-alpha/`、`legacy-conv-exp/`：按当前“每对话一个目录”布局生成的虚构旧会话。
  - `.scribe-ai/conversations/legacy-conv-flat.jsonl`：无 `session` 头、无消息编号的虚构扁平旧格式记录。
  - `.scribe-ai/long-term-memory/state.json`：与上面 Markdown 条目一致的旧日志状态。
  - `.scribe-ai/long-term-memory/consolidation.json`、`retrospective.json`：空旧整理/复盘状态。
  - `.scribe-ai/memory/fixture-scope/blue-note.txt`：旧主题文件（1 条有效）；`ignore-me.txt` 为故意无效项（用于核对跳过计数）。
  - `Scribe 记忆/偏好/fixture-pref-global.md`：虚构全局偏好。
  - `Scribe 记忆/工作区/ws-3ade68a66c2934541115c533027b4702/`：虚构逻辑工作区 `/虚构库/工作区/Alpha` 的决定与经验条目。
  - `Scribe 记忆/工作区/ws-5b735859a05e7da7576bf56440845cf7/`：虚构逻辑工作区 `/虚构库/工作区/Beta` 的决定条目。
  - 其中 `fixture-dec-alpha` 与 `fixture-exp-alpha` 的来源指向同夹具内的虚构会话，用于覆盖来源版本核对；逻辑工作区路径只用于计算稳定范围哈希，不依赖真实目录存在，因此夹具可整体复制到任意只读目录后加载。

## 复跑方法

在工作区根目录运行（临时产物和复验证据只写本次隔离目录 `.work/`，不覆盖静态夹具与已有证据）：

```sh
TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-verify.ts "docs/agent-memory-v2/s1-impl/fixtures/legacy-vault-readonly" "docs/agent-memory-v2/s1-impl/.work" "docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json"
```

验证脚本会把本夹具复制到 `docs/agent-memory-v2/s1-impl/.work/legacy-readonly-<pid>/`，把目录设为只读、文件设为只读后，通过实际旧会话读取链路与旧记忆服务读取，比较读取前后全部文件哈希是否一致，并额外验证空库不会落盘。本次复验证据写入 `docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json`，不改写 `fixtures/legacy-vault-readonly/` 与已有 `evidence/fixtures-evidence.json`。

### 首次生成与后续复验

- **首次生成**：静态夹具和基线证据不存在时，先用 `fixture-build.ts` 生成 `fixtures/legacy-vault-readonly/`，再用验证命令显式把证据写到 `evidence/fixtures-evidence.json`（第三个位置参数为 `docs/agent-memory-v2/s1-impl/evidence/fixtures-evidence.json`）。该文件是首次生成留存的公开基线证据，后续复验不再改写它。
- **后续复验**：静态夹具已存在后，普通复验和重建复验都把证据写到 `.work/` 下（验证脚本的默认证据位置也已改为 `docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json`）。只有首次生成或明确要刷新公开基线证据时，才显式传入 `evidence/fixtures-evidence.json`。

### 重建并复验（不覆盖静态夹具）

在已有静态夹具时，用下面的完整命令把虚构夹具重新生成到独立临时目录，再用同一验证入口检查空库、旧会话与只读副本。`--force` 是独立开关，只作用于显式指定的重建目录；原始静态夹具 `legacy-vault-readonly/` 和 `evidence/fixtures-evidence.json` 均不被覆盖。

```sh
# 1. 重建到隔离目录（可重复执行，不触碰 fixtures/legacy-vault-readonly/）
TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-build.ts --force "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/legacy-vault-readonly"
# 2. 用重建目录验证空库、旧会话与只读副本（证据写入隔离目录，不覆盖静态证据）
TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-verify.ts "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/legacy-vault-readonly" "docs/agent-memory-v2/s1-impl/.work" "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild-evidence.json"
```

验证结束后，可按需清理 `docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/` 与 `docs/agent-memory-v2/s1-impl/.work/fixture-rebuild-evidence.json`。若确需原位重建静态夹具，可把第一个位置参数换成 `docs/agent-memory-v2/s1-impl/fixtures/legacy-vault-readonly` 并加 `--force`；这会覆盖静态夹具，仅在确认不影响既有证据时使用。