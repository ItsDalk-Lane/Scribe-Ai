# 知识库提炼与扫描件转写

[中文操作指南](guide/workflows/projects.md) · [English instructions](guide/en/workflows/projects.md)

当前实现将建库提炼与扫描件转写分开。前者处理索引范围内可读取的文字，后者需要用户对每份 PDF 单独确认。转写调用计入文档解析，生成的笔记若符合建库条件，还会发生提炼和嵌入调用。

## 同一文档内的自适应打包

[配置](../src/orchestration/knowledge/config.ts)默认自动打包。关闭后按单块请求。切换只改变请求组合，不改变原文切分、内容指纹、定位和已提炼结果的复用条件。

1. [提炼服务](../src/orchestration/knowledge/service.ts)在同一文档内按内容指纹去重，跳过可复用的结果。每个待处理块保留身份标识、标题路径和正文。
2. [打包算法](../src/orchestration/knowledge/batching.ts)依次尝试加入下一块，每包最多 32 块。输入按系统提示和实际批量提示估算。输出预留为各块预估之和加 64 Token，再取模型输出上限以内的值。另留上下文窗口的 15% 并向上取整。模型未提供有效限制时，窗口和输出上限分别按 8,192、4,096 Token 计算。
3. 合计超出窗口或达到块数上限时先结束当前包。只剩一块时走单块处理。多块请求按内容标识匹配结果，存储仍保留原来各块的定位。
4. 整包响应结构无法解析时退回逐块处理。只有部分条目无效时保留成功项，只补失败项。请求本身失败可在次数限制内重试，耗尽后记录失败。暂停、额度耗尽、撤权或原文件变化按各自状态停止或重新排队，不能靠拆包绕过限制。

[本机预扫描](../src/orchestration/knowledge/estimator.ts)使用同一打包算法比较预计请求数。提炼和嵌入分开估算。嵌入估算仅计同一文件的去重原文，实际还可能包含知识点、标题、实体和关系。重试、失败补发、已有结果复用和费率缺失都会影响估算。建库与检索共享知识库限额，前台检索优先。

## 无文字层 PDF 的转写流程

| 阶段 | 实际行为与核对点 |
| --- | --- |
| 入口 | 没有可提取文字的扫描 PDF 记录为解析失败。用户在管理页打开文件详情，选择「转写为文字笔记」和支持图片的模型。 |
| [预扫描与确认](../src/interaction/KnowledgeTranscribe.tsx) | 本机读取原件、计算指纹、检查页数与首张页面的渲染支持，读取同指纹的进度。预览列出接收方、剩余工作量的估算和拟用路径。「开始转写」即本次确认。 |
| [本地渲染](../src/orchestration/knowledge/transcribe/render.ts) | 开始后以默认 2 倍比例渲染 JPEG，默认最多 200 页、每页 4 MiB。先完成渲染，再逐页发出未完成的请求。 |
| [模型请求与续跑](../src/orchestration/knowledge/transcribe/service.ts) | 每次发送一页图片，要求逐字转写，不提供工具。单页最多尝试 3 次，默认输出上限 4,000 Token。预估每个剩余页输入 1,500 Token，输出按 1,500 与输出上限的较小值。实际费用以服务商为准。 |
| 保存与变更 | 有效回复返回后和最终写入前核对 PDF。发现不一致就停止，已发送的请求无法撤回。完成页文字按文件指纹保存在 `.scribe-ai/knowledge/transcribe/`，可供续跑。成功写入后尝试移除进度。 |
| [输出笔记](../src/orchestration/knowledge/transcribe/note.ts) | 默认在 PDF 旁生成 `原名（转写）.md`，遇到同名文件追加序号。属性记录来源路径、指纹、模型、时间、页数和 `verified: false`。按页分节，重要内容应与原件逐页核对。 |
| 检索 | 知识库运行、启用 Markdown 且路径未被排除时，输出笔记按普通文档参加增量索引。命中指向笔记中的文字。原 PDF 的文字层没有改变。 |

原 PDF 后续改动不会自动更新已经写出的笔记。早期方案里的过期提醒、人工核验徽标和关联转写提示不属于当前流程。校对稿请另行保留。

## 回归依据

[容量与分包](../src/orchestration/knowledge/tests/batching.test.ts) · [提炼与失败处理](../src/orchestration/knowledge/tests/batchingService.test.ts) · [转写与恢复](../src/orchestration/knowledge/tests/transcribe.test.ts) · [界面确认](../src/interaction/tests/knowledgeTranscribeUi.test.tsx)
