# 提示与工具策略的单项对照

[第四批双模型验收](next/README.md)包括五项独立补丁、修复后的再次对照、按完整任务记录的匿名证据和[复跑方法](next/method.md)。复算已有指标无需模型。只有显式执行本机实测命令才会向本机模型派发虚构任务。

## 第三批离线对照

下表的测试从当前产品源码构建基准，再为每项候选单独构建临时测试包。每组都使用虚构资料。候选没有接入插件，不需要在开发库里切换设置。测试只在本地执行，默认不导出请求，也不会调用模型。

在安装了项目依赖的根目录运行。每一行都可单独复验。

| 比较项 | 命令 | 核对依据 |
| --- | --- | --- |
| 常驻提示与场景说明 | `node scripts/runtime-eval/prompt/run.test.mjs` | [样例与分段口径](prompt/README.md) |
| M1 标签检索 | `node scripts/runtime-eval/retrieval/compare.test.mjs M1` | [候选](retrieval/M1.patch) · [检索样例](retrieval/README.md) |
| M2 计算路线 | `node scripts/runtime-eval/retrieval/compare.test.mjs M2` | [候选](retrieval/M2.patch) · [计算样例](retrieval/README.md) |
| M3 交付补查 | `node scripts/runtime-eval/recommendations/run.test.mjs M3` | [逐项改动](recommendations/run.test.mjs) · [文件与回执判据](recommendations/README.md) |
| M4 浏览器与专用工具 | `node scripts/runtime-eval/recommendations/run.test.mjs M4` | [逐项改动](recommendations/run.test.mjs) · [执行与授权判据](recommendations/README.md) |

每组 12 对问题，正常、限制、歧义和失败各 3 对。a、b 表示同一要求的两种措辞，基准和候选分别运行。首轮统计每项任务的第一份请求，整项统计所有往返。检索和计算按请求内容序列化后的 UTF-8 字节计算，其他三组按产品预算计算。只能在同一行内比较。固定模型回复能复现程序的取舍，真实模型能否自行选择正确步骤需要另外验证。

## 复核输入

可将 `SCRIBE_EVAL_EXPORT` 指向隔离目录中的新文件。每次运行会追加逐行 JSON，请为每组使用独立新文件。按策略、版本、题号和步骤对应请求。检索与计算各有追问、重开两项额外记录，统计首次任务时排除这两项。各组的补充权限检查也单独统计。相同请求只归一化运行时随机生成的会话编号，保留正文、顺序、工具参数和权限差异。

导出文件含虚构材料及环境摘要，仅供本机核对。不要把导出内容写进项目或发往外部服务。正式策略、实验配置、结果和缺测范围见[第三批验收](../../docs/agent-runtime-refactor-plan.md#batch-three)。
