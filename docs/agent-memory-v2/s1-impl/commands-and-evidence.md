# S1-IMPL 可复现命令与实测证据

## 环境

- 工作目录：隔离 worktree 根目录（以下命令与路径均以工作区根为基准）
- 系统：macOS 27.2.1（Darwin 27.2.0，arm64）
- 工具：Node.js `v24.16.0`，npm `11.13.0`，git `2.53.0`，zsh
- 起始 HEAD：`477d4614296fce14277167c4dc35f7225f4d7a5a`（detached HEAD）
- 隔离位置：`docs/agent-memory-v2/s1-impl/.work/`（临时副本、TMPDIR、脚手架均在本次新增目录内；结束后已清理临时副本）
- 原有文件保护：执行前后 `5684` 个原有文件 SHA-256 清单全文摘要一致（`ae0d4d76…`）；公开清单已把 `107` 条既有私有会话目录条目汇成计数与聚合摘要（`7b7e474d…`），其余 `5577` 条逐条保留（两份脱敏清单文件摘要一致为 `8a006163…`，详见 `evidence/workspace-manifest-summary.json`）；原 `main.js`、`styles.css` 哈希一致；虚构夹具 `18` 个文件读取前后聚合 `93dba77a…` 一致。

## 隔离副本说明

`npm run build` 会直接覆盖仓库根的 `main.js`，会影响原有未跟踪产物，因此在工作区内部创建了隔离副本 `docs/agent-memory-v2/s1-impl/.work/repo-copy/`：复制 `src`、`scripts`、`dev`、`.github`、`docs/ui`、`docs/brand`、样式与发布所需根文件，`node_modules` 以指向原目录的只读符号链接复用；`src` 与 `scripts` 和原工作区逐文件一致（`evidence/isolated-copy-check.txt`）。测试与构建命令都在该副本中执行，并把 `TMPDIR` 指向副本内部的 `.work-tmp/<命令>/`，避免任何相对路径写入原工作区。首次运行基线命令 1 时副本缺少 `docs/brand/scribe-ribbon.png` 导致打包失败，补入 `docs/brand` 后重新运行，下列结果均为补齐后的实测结果。

## 命令与结果

| 类别 | 确切命令 | 执行目录 | 退出码 | 结果 | 证据位置（相对 `docs/agent-memory-v2/s1-impl/`） |
|---|---|---|---|---:|---|
| 夹具构建 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-build.ts` | 工作区根目录 | 0 | 生成虚构旧会话/旧库夹具，自检通过 | `evidence/fixture-build.log`、`fixtures/legacy-vault-readonly/` |
| 夹具验证 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-verify.ts` | 工作区根目录 | 0 | 空库可加载且 0 文件新增；旧库只读副本 18 个文件读取前后哈希一致；旧会话（含无编号扁平旧格式）可加载；旧主题 1 条有效 + 1 条跳过 | `evidence/fixture-verify.log`、`evidence/fixtures-evidence.json` |
| 旧实现基线 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/baseline.ts` | 工作区根目录 | 0 | 两工作区隔离与四类入口基线均产出脱敏 JSON（详见主报告） | `evidence/old-implementation-baseline.log`、`evidence/old-implementation-baseline.json` |
| 附录 B 基线命令 4 | `node docs/agent-memory-v2/prompts/check.mjs` | 工作区根目录 | 0 | 通过：版本 2.0.0，12 环节，19 段正文，59 个行为样例，28 个拒绝样例；未调用模型，未测试产品运行时 | `evidence/check-prompts.log`、`evidence/check-prompts.exit` |
| 附录 B 基线命令 1 | `node scripts/test-bundle.mjs agent orchestration/memory/tests/ longTermMemory.test contextDelivery.test toolWindow.test interaction/tests/memory` | 隔离副本 `repo-copy/` | 1 | 实际运行整个 `agent` 套件（额外过滤参数被当前脚本忽略）：`tests 2091 / pass 2083 / fail 0 / cancelled 1 / skipped 7`；取消项为 `subagentSkills.test.ts` 的“分派时 MCP 范围随任务交给可调用的子 Agent”10 秒超时 | `evidence/regression-1-agent-memory.log`、`evidence/regression-1-agent-memory.exit` |
| 附录 B 基线命令 2 | `node scripts/test-bundle.mjs communication contextComposition.test requestSnapshot.test` | 隔离副本 `repo-copy/` | 0 | 实际运行整个 `communication` 套件：`tests 255 / pass 255 / fail 0 / cancelled 0 / skipped 0` | `evidence/regression-2-communication.log`、`evidence/regression-2-communication.exit` |
| 附录 B 基线命令 3 | `node scripts/test-bundle.mjs agent pairedRestartCache` | 隔离副本 `repo-copy/` | 1 | 同样因当前脚本只认首个参数为套件名而运行整个 `agent` 套件：2091 项、2083 通过、0 失败、1 取消（同上超时） | `evidence/regression-3-paired-restart.log`、`evidence/regression-3-paired-restart.exit` |
| 重启对照补充 | `node scripts/test-bundle.mjs paired-restart` | 隔离副本 `repo-copy/` | 0 | 专有 `paired-restart` 套件：`tests 41 / pass 41 / fail 0 / cancelled 0 / skipped 0`（含 40 组重启对照） | `evidence/targeted-paired-restart.log`、`evidence/targeted-paired-restart.exit` |
| 检查 `test:agent` | `npm run test:agent` | 隔离副本 `repo-copy/` | 1 | 与基线命令 1 相同的整套 `agent`：`tests 2091 / pass 2083 / fail 0 / cancelled 1 / skipped 7`，超时用例同上 | `evidence/npm-run-test-agent.log`、`evidence/npm-run-test-agent.exit` |
| 检查 `test:communication` | `npm run test:communication` | 隔离副本 `repo-copy/` | 0 | `tests 255 / pass 255 / fail 0 / cancelled 0 / skipped 0` | `evidence/npm-run-test-communication.log`、`evidence/npm-run-test-communication.exit` |
| 检查 `check:ui` | `npm run check:ui` | 工作区根目录 | 0 | 通过；打印既有遗留计数与样式基线差异（未更新基线文件） | `evidence/npm-run-check-ui.log`、`evidence/npm-run-check-ui.exit` |
| 检查 `lint` | `npm run lint` | 工作区根目录 | 1 | 失败：`output/scribe-conversation-dedup-2026-12-20/codec.mjs` 等 4 个 `no-control-regex`/`no-unused-vars` 错误，另有 `src/interaction/novel/vault/index.ts` 1 个告警；因 `&&` 未执行后续 `check:ui`（已单独执行） | `evidence/npm-run-lint.log`、`evidence/npm-run-lint.exit` |
| 检查 `npm test` | `npm test` | 隔离副本 `repo-copy/` | 1 | 脚本测试 `78` 项全通过；bundle 全部 `2346` 项：`pass 2338 / fail 0 / cancelled 1 / skipped 7`，退出码 1 由同一个 10 秒超时取消项造成 | `evidence/npm-test.log`、`evidence/npm-test.exit` |
| 检查 `build` | `npm run build` | 隔离副本 `repo-copy/` | 0 | 发布元数据检查、UI 源构建检查、`tsc -noEmit -skipLibCheck`、生产打包均通过；副本生成 `main.js`（10,521,039 字节），原工作区 `main.js` 未被覆盖 | `evidence/npm-run-build.log`、`evidence/npm-run-build.exit` |
| 失败诊断 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs src/orchestration/tests/subagentSkills.test.ts` | 工作区根目录 | 0 | 单独运行该文件 `10/10` 通过；目标用例耗时 `754ms`，说明全量套件下为并发超时/环境抖动，非该用例必然失败 | `evidence/diagnostic-subagentSkills-single.log` |

## 命令判读与限制

- 四条回归基线中，规格原文记录的 `218 / 11 / 41` 项与当前脚本实际行为不一致：当前 `test-bundle.mjs` 不再按额外位置参数筛选测试文件，只有 `paired-restart` 专有套件可得到与规格一致的 `41` 项。差异已记录，未修改脚本。
- `npm test` 里 `node --test scripts/*.test.mjs` 的 78 项与 bundle 的 2346 项分别统计；退出码 1 只来自全量 `agent` 并发运行中超时的 `subagentSkills` 用例。单独运行该文件 10 项全部通过，但本批不修改旧测试或放宽超时，按实记录为已知基线失败。
- 所有测试都在隔离副本中运行，且 `TMPDIR` 位于工作区隔离目录；测试结束没有遗留后台进程，原工作区文件哈希不变。副本内 `.work-tmp/` 有少量测试未清理的临时目录，随临时副本一并删除。
- 上表“夹具构建”“夹具验证”是 S1-IMPL 在目标静态夹具为空时的首次生成记录：当时验证脚本默认把公开基线证据写到 `evidence/fixtures-evidence.json`。S1-FIX2 起默认证据位置改为 `.work/fixture-verify-evidence.json`；首次生成需显式把第三个位置参数指向 `evidence/fixtures-evidence.json`，静态夹具已存在后的复验见 `fixtures/README.md`（只写 `.work/`，不覆盖静态夹具与已有证据）。
- 本批没有调用真实模型、真实网络、宿主 Obsidian 或真实用户资料；`prompts/check.mjs` 仅做离线结构校验；`check:ui` 只做源码/CSS 静态与基线核对，不是真实宿主截图。
- 上一节命令日志中的本机绝对路径已替换为 `<WORKTREE>` 占位（`evidence/` 下日志，已脱敏）；不含密钥、真实用户笔记或聊天原文。

## S1-FIX1 修复复核（2026-12-23）

- 环境：同一隔离 worktree 根目录；macOS 27.2.1（Darwin 27.2.0，arm64），Node.js `v24.16.0`，npm `11.13.0`，git `2.53.0`，zsh。仅修改第一阶段脚本、夹具、证据与说明；未修改生产代码、未访问真实用户会话或原始资料、未执行 Git 写操作。
- 脱敏汇总：两份公开清单中的 `107` 条既有私有会话目录条目仅保留计数、汇总摘要（`7b7e474d…`）与前后一致结论，不再保留路径、目录标识或逐文件摘要；其余 `5577` 条普通工作区条目逐条保留。原始整单摘要 `ae0d4d76…` 保留在 `evidence/workspace-manifest-summary.json`，脱敏后两份清单一致且文件摘要为 `8a006163…`；逐条算法、虚构夹具聚合 `93dba77a…` 与 `18` 个夹具文件摘要均记录在汇总文件及 `evidence/fixtures-evidence.json`。

| 项目 | 确切命令 | 执行目录 | 退出码 | 结果 | 证据位置（相对 `docs/agent-memory-v2/s1-impl/`） |
|---|---|---|---:|---|---|
| 夹具隔离重建 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-build.ts --force "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/legacy-vault-readonly"` | 工作区根目录 | 0 | 在已有静态夹具时重建到独立 `.work/fixture-rebuild/` 目录，不覆盖 `fixtures/legacy-vault-readonly/` 与既有证据 | `evidence/s1-fix1-fixture-build.log`、`evidence/s1-fix1-fixture-build.exit` |
| 重建夹具验证 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-verify.ts "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/legacy-vault-readonly" "docs/agent-memory-v2/s1-impl/.work" "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild-evidence.json"` | 工作区根目录 | 0 | 空库 `0` 文件新增；旧会话与旧库只读副本 `18` 个文件读前读后聚合均为 `d5039e1b…`、`unchanged=true`、`readonlyEnforced=true`；Alpha 常驻为 `fixture-dec-alpha` + `fixture-pref-global`，经验召回 `fixture-exp-alpha`；证据写隔离目录，不覆盖 `evidence/fixtures-evidence.json` | `evidence/s1-fix1-fixture-verify.log`、`evidence/s1-fix1-fixture-verify.exit` |
| 重复重建验证（可重复性） | 与上两行相同的重建与验证命令再执行一次 | 工作区根目录 | 0 / 0 | 再次重建与验证通过；同一重建副本读前读后聚合 `fdaa5c80…` 一致。旧会话存储含当前时间戳/随机内部标识，故每次重建的文件摘要不同，但每次复制读取前后保持一致 | `evidence/s1-fix1-fixture-build-repeat.log`、`evidence/s1-fix1-fixture-build-repeat.exit`、`evidence/s1-fix1-fixture-verify-repeat.log`、`evidence/s1-fix1-fixture-verify-repeat.exit` |
| 工作区与静态夹具保护 | 复跑前后用本地 Node.js 快照对比（排除 `node_modules`、`.git`、`.scribe-ai` 与隔离 `.work`） | 工作区根目录 | 0 | 复跑前后 `5640` 个既有工作区文件摘要一致、无新增非隔离文件；静态夹具 `18` 个文件聚合仍为 `93dba77a…` 且与 `evidence/fixtures-evidence.json` 一致 | `evidence/s1-fix1-workspace-check.log` |
| 脱敏、清单与说明自检 | `node scripts/memory-v2-s1/check-s1-fix1.mjs` | 工作区根目录 | 0 | 通过：公开清单无会话路径/个人路径模式、前后一致；`5577` 条普通工作区条目逐条与当前工作区匹配；静态夹具 `18` 文件摘要一致；清单 `47` 数据行（含 `7` 组 6.3 接入回归样例），各数据行结论均为未测/未通过；第 27 行规则已按主规格第 115～116 行修正；A4 五项与 A1～A5 关键事实修正、报告/夹具说明标记齐全；`s1-impl` 与第一阶段脚本内无个人路径或用户名模式 | `evidence/s1-fix1-selfcheck.log`、`evidence/s1-fix1-selfcheck.exit` |

- 脱敏证据位置：`evidence/workspace-manifest-summary.json`、`evidence/workspace-before.sha256`、`evidence/workspace-after.sha256`、`evidence/s1-fix1-selfcheck.log`；上述文件与日志均不含真实会话路径、目录标识、逐文件摘要或个人绝对路径。
- 清理：本次临时隔离目录 `docs/agent-memory-v2/s1-impl/.work/` 已在验证后删除；原有静态夹具、既有证据与其余工作区文件均保留。

## S1-FIX2 修复复核（2026-12-23）

- 环境：同一隔离 worktree 根目录；macOS 27.2.1（Darwin 27.2.0，arm64），Node.js `v24.16.0`，npm `11.13.0`，git `2.53.0`，zsh。仅修改第一阶段脚本、证据与说明；未修改生产代码、未访问真实用户会话或原始资料、未执行 Git 写操作。
- 修复 1（脱敏自检）：`scripts/memory-v2-s1/check-s1-fix1.mjs` 已移除源码中拆分存放的真实用户名与工作区编号常量，改为运行时读取当前环境身份、主目录与工作区路径，通用检测用户主目录路径、工作区路径与编号，并在还原相邻字符串拼接后复查；错误信息不打印命中值。自检扫描自检脚本自身及全部第一阶段新增材料，并内置拆分字符串检测自测。
- 修复 2（复验证据隔离）：`scripts/memory-v2-s1/fixture-verify.ts` 默认证据位置改为 `docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json`；`fixtures/README.md` 的普通复验命令显式把证据写到 `.work/`，并区分首次生成（公开基线证据 `evidence/fixtures-evidence.json` 仅首次生成或明确刷新时显式写入）与后续复验（普通复验与重建复验都只写 `.work/`，不覆盖静态夹具与已有证据）。

| 项目 | 确切命令 | 执行目录 | 退出码 | 结果 | 证据位置（相对 `docs/agent-memory-v2/s1-impl/`） |
|---|---|---|---:|---|---|
| 脱敏自检 | `node scripts/memory-v2-s1/check-s1-fix1.mjs` | 工作区根目录 | 0 | 通过：全部新增材料（含自检脚本自身）无运行时用户名、主目录路径、工作区路径或编号；拆分拼接检测自测通过；公开清单 `5577` 条普通条目逐条匹配，静态夹具 `18` 文件聚合 `93dba77a…` 一致 | `evidence/s1-fix2-selfcheck.log`、`evidence/s1-fix2-selfcheck.exit` |
| 普通复验 #1 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-verify.ts "docs/agent-memory-v2/s1-impl/fixtures/legacy-vault-readonly" "docs/agent-memory-v2/s1-impl/.work" "docs/agent-memory-v2/s1-impl/.work/fixture-verify-evidence.json"` | 工作区根目录 | 0 | 空库 `0` 文件新增；静态夹具只读副本 `18` 文件读前读后聚合 `93dba77a…` 一致；证据只写 `.work/fixture-verify-evidence.json` | `evidence/s1-fix2-fixture-verify.log`、`evidence/s1-fix2-fixture-verify.exit` |
| 普通复验 #2（重复） | 与上一行相同命令 | 工作区根目录 | 0 | 重复运行结果一致，证据仍只写 `.work/` | `evidence/s1-fix2-fixture-verify-repeat.log`、`evidence/s1-fix2-fixture-verify-repeat.exit` |
| 普通复验后保护核验 | `node scripts/memory-v2-s1/check-s1-fix2.mjs verify "docs/agent-memory-v2/s1-impl/.work/s1-fix2-protected-before.json"` | 工作区根目录 | 0 | 对比复验前快照：静态夹具 `35` 个条目（`18` 文件与目录）与 `46` 个既有证据文件共 `64` 个文件的内容哈希、修改时间、权限均未变化 | `evidence/s1-fix2-protection-after-verify.log` |
| 重建复验 #1 | `TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-build.ts --force "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/legacy-vault-readonly"`；`TMPDIR="$PWD/docs/agent-memory-v2/s1-impl/.work" node scripts/memory-v2-s1/bundle-runner.cjs scripts/memory-v2-s1/fixture-verify.ts "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild/legacy-vault-readonly" "docs/agent-memory-v2/s1-impl/.work" "docs/agent-memory-v2/s1-impl/.work/fixture-rebuild-evidence.json"` | 工作区根目录 | 0 / 0 | 重建到隔离目录成功；验证通过，空库 `0` 文件新增，重建副本 `18` 文件读前读后聚合 `f51ac7a9…` 一致，证据写 `.work/fixture-rebuild-evidence.json` | `evidence/s1-fix2-fixture-build.log`、`evidence/s1-fix2-fixture-build.exit`、`evidence/s1-fix2-fixture-verify-rebuild.log`、`evidence/s1-fix2-fixture-verify-rebuild.exit` |
| 重建复验 #2（重复） | 与上一行相同两条命令 | 工作区根目录 | 0 / 0 | 再次重建并验证通过，读前读后聚合 `370b0976…` 一致（重建副本含运行时时间戳，每次摘要不同但读前读后一致） | `evidence/s1-fix2-fixture-build-repeat.log`、`evidence/s1-fix2-fixture-build-repeat.exit`、`evidence/s1-fix2-fixture-verify-rebuild-repeat.log`、`evidence/s1-fix2-fixture-verify-rebuild-repeat.exit` |
| 重建复验后保护核验 | 与普通复验后保护核验相同命令 | 工作区根目录 | 0 | 静态夹具与 `46` 个既有证据文件的内容哈希、修改时间、权限仍全部一致 | `evidence/s1-fix2-protection-after-rebuild.log` |

- 保护快照说明：快照在本次新增 S1-FIX2 证据文件之前保存，覆盖静态夹具目录树与当时已有的 `46` 个证据文件；`scripts/memory-v2-s1/check-s1-fix2.mjs snapshot <路径>` 可生成同样格式的快照，`verify` 用于比对。静态夹具与既有证据均未被覆盖。
- 脱敏证据位置：上述 `evidence/s1-fix2-*.log` / `.exit`，以及已有的 `evidence/workspace-manifest-summary.json`、`evidence/workspace-before.sha256`、`evidence/workspace-after.sha256`；新增日志与说明不含真实会话路径、目录标识、逐文件摘要、用户名或个人绝对路径。
- 清理：本次临时隔离目录 `docs/agent-memory-v2/s1-impl/.work/` 已在验证后删除；原有静态夹具、既有证据与其余工作区文件均保留。