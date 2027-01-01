# Scribe Ai

[English](README.md) · **简体中文**

在 Obsidian 里和笔记对话、整理资料，并使用你配置的模型执行 AI 任务。

[在 Obsidian 中安装](https://community.obsidian.md/plugins/scribe-ai) · [开发分支手册](https://itsdalk-lane.github.io/Scribe-Ai/) · [快速上手](#快速上手) · [功能实操](#功能实操) · [看操作演示](#先看计划再批准执行)

> **适用范围**　本页介绍当前开发分支。源码清单和[正式发布包](https://github.com/ItsDalk-Lane/Scribe-Ai/releases/tag/1.2.5)都显示 1.2.5。只有当前源码包含下文的知识库、扫描件转写、记忆、小说工作台和后台浏览器。安装前先看[版本对照](docs/guide/start/install.md)。

![在 Obsidian 的普通对话中，引用《读书会纪要》并整理出三条待办](docs/readme/zh-CN/regular-chat.png)

打开笔记，点击标题栏的对话气泡。当前笔记会自动附到普通对话里，可以直接提问或从笔记中整理待办。

## 快速上手

1. 打开「设置 → 第三方插件」，安装并启用 **Scribe Ai**。需要桌面版 Obsidian 1.11.4 或更新版本。
2. 打开「设置 → Scribe Ai → 模型」，连接一个服务商并添加文本模型。
3. 打开一篇 Markdown 笔记，点击标题栏的对话气泡，试着问「把这篇笔记整理成三条待办」。

## 功能实操

[下载 Obsidian 测试库录屏（前 57 秒演示下表功能）](docs/readme/zh-CN/note-workflows.mp4?raw=true)

| 开始时间 | 功能 | 在 Obsidian 中的入口与操作 |
| --- | --- | --- |
| 00:00 | 编辑审批拟稿 | 左侧 Scribe Ai 图标 →「打开 Agent 对话」。选「请求批准」，让 Agent 修改笔记。在审批卡点「编辑拟稿」，核对更新后的差异，再点「保存确认稿」。 |
| 00:30 | 保存笔记时自动更新摘要 | 左侧 Scribe Ai 图标 →「自动化」→「添加」→「生命周期钩子」。选择「文件修改」和「更新摘要」，选好监听文件夹并启用规则。保存笔记后，在「摘要」属性和规则的「运行记录」中查看结果。 |

## 先看计划，再批准执行

从左侧功能区的 Scribe Ai 图标打开「Agent 对话」。添加参考资料，从斜杠菜单选择「计划模式」，描述你想要的结果。看完计划后点击「按此执行」。在「请求批准」模式下，核对文件操作后再允许。

![Agent 根据两篇笔记拟定计划，申请创建文件，获准后打开生成的执行清单](docs/readme/zh-CN/agent-plan.gif)

[查看斜杠菜单中的计划模式截图](docs/readme/zh-CN/slash-menu.png)

执行中，模型会在每批工具结束后收到有变化的清单项。重开任务或上下文压缩时，插件重新提供当前清单。

对同一对话里已解析的 PDF 或文档，可以追问「哪份合同先到期？」。文件版本和解析连接相同、已有报告给出了唯一日期和出处时，插件直接复用证据；更新过的文件会重新解析。

核对多篇笔记时，直接问负责人、截止日期等属性或指定小节，并要求附原文、路径和行号。结构查询会同时给出正文中提到同名属性的位置，供助手判断有无冲突。证据齐全即可交付，缺项或节选截断可按行补读。聊天压缩后，追问旧版某一行时，若能唯一定位到当时读过的文件版本，助手会直接收到那一行及换版核对结果。有多种可能出处时，仍可按出处编号核对。

[下载中文版完整实录（1 分 07 秒，MP4）](docs/readme/zh-CN/agent-plan.mp4?raw=true)

## 给笔记加批注，让 AI 一起读

选中文字，点「评论」写修改建议，或点「备注」补充背景。批注附在原文上，笔记正文保持原样。开启「随引用的笔记发送批注」后，把笔记附到对话里，就可以请 AI 梳理要改的地方。

![给活动草稿添加评论和备注，悬停查看批注，再让 AI 根据评论指出缺少的报名截止日期](docs/readme/zh-CN/annotations.gif)

[查看选区工具条中的备注入口截图](docs/readme/zh-CN/annotation-editor.png)

所选模型可能收到指令、相关笔记、附件和自动审批的待执行操作。启用相应功能后，搜索服务会收到查询，远程 MCP 服务会收到工具参数，文档、媒体或语音服务会收到处理所需的文件和指令。云服务可能按用量收费。

**选区快捷操作会展开笔记链接。** 即使只选中一个双链，指定模型也可能收到目标笔记全文和其中再链接的一层笔记。发送前请检查[选区与链接](docs/guide/workflows/editor.md)。

## 开发分支的资料与写作功能

| 想做什么 | 操作与边界 |
| --- | --- |
| [检索本地知识库](docs/guide/workflows/projects.md) | 新库默认关闭。在「服务 → 本地知识库」选择文档范围、提炼与嵌入模型，核对本机预扫描后授权。在普通对话或 Agent 主对话输入 `/knowledge 问题` 或 `/knowledge deep 问题`。在工具卡核对原文和位置。 |
| [转写扫描版 PDF](docs/guide/workflows/projects.md) | 无文字层时从文件详情选择「转写为文字笔记」。核对费用和接收方后再开始。页面图片将逐页送往视觉模型，生成的笔记需人工校对。 |
| [保存记忆](docs/guide/workflows/memory-v2.md) | 从「个性化」进入记忆中心，在「设置 → 记忆 · 整个库」启用记忆并确认。新库默认关闭，启用后从空白双库开始。自动学习和整理共用一个模型。连接确认支持时，比较个人偏好优先关闭额外推理。处理短任务时，插件可根据证据复杂度降低推理强度。部分官方接口只返回型号时，点击「获取模型」可通过公开目录查找官网推理说明，从明确列出型号、可用档位和默认档的表格补齐信息，并在本机缓存结果。 |
| [核对主题页](docs/guide/workflows/memory-v2.md) | 在「主题与档案」核对依据、分段查阅和预览结构变更。默认使用通用结构。已索引资料可逐行本地比对。单批模型核对、保留资料和本机向量分别授权。升级前成对备份记忆数据库。 |
| [查找其他会话原话](docs/guide/workflows/memory-v2.md) | 开启记忆后，再开启「聊天原话」检索和聊天模型摘录权限。归档和深度模型摘录需另选。新任务中按名称提问，在「本轮发送」核对实际发送记录。 |
| [创作小说](docs/guide/workflows/novel.md) | 在命令面板选择「打开小说工作台」。手写无需模型，AI 候选须采纳才写入。建书前核对知识库范围。导出正文之外还需备份书目录和 `.scribe-ai/novels/`。 |
| [浏览网页和连接 MCP](docs/guide/workflows/integrations.md) | 默认在后台打开网页，可能共享网页浏览器的登录状态。需要查看操作时，在「通用 → 智能体浏览器模式」选择可见分栏并启用「网页浏览器」。 |

### 内置模型下载与 WebAssembly

插件已打包 Transformers.js 的 JavaScript 代码。

1. 在「高级 → 内置模型」点击「下载」，Scribe 会通过 HTTPS 下载约 **38.72 MB** 的文件。可中途取消，安装完成后同一按钮变为「卸载」。
2. 下载请求不包含笔记、聊天内容、检索词或模型 API 密钥。Scribe 使用预先记录的文件大小和 SHA-256 数字指纹校验每个文件。
3. 校验通过的文件缓存在当前笔记库的 `.scribe-ai/retrieval/models/` 目录，此后内置模型可离线运行。卸载会移除模型和下载的推理组件，保留原文及索引。文件缺失或损坏时，可重新下载。

| 下载来源 | 文件与用途 |
| --- | --- |
| [Hugging Face](https://huggingface.co/Xenova/bge-small-zh-v1.5)（`huggingface.co` 及其文件分发域名，包括 `*.hf.co`） | 量化版 BGE-small-zh-v1.5 模型、分词器和配置文件，用于将文字转换成向量，约 24.45 MB。 |
| [jsDelivr](https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.0-dev.20260914-8d85527a0/dist/)（`cdn.jsdelivr.net`） | [微软 ONNX Runtime Web](https://github.com/microsoft/onnxruntime) 的 WebAssembly（WASM）可执行模块，在独立后台线程中使用本机 CPU 运行模型，约 14.26 MB。 |

### 本地存储与发送范围

- 内置模型在本机处理文字。知识库使用外部服务时，原文片段、派生文本和问题可能发往相应的模型。即使建库完全在本机完成，检索到的原文仍可能随对话发给聊天模型。
- 当前源码默认只为新的快捷操作、行内补全等独立请求保留用量和调用信息。1.2.5 发布包可能保留提示词、输入与回复片段。升级后旧正文仍在，可到「高级 → 数据目录」清理。知识库独立调用只记元数据。
- 备份笔记库时要包含隐藏数据目录。记忆、知识库、聊天和模型缓存分别在 `.scribe-ai/memory-v2/`、`.scribe-ai/knowledge/`、`.scribe-ai/conversations/` 和 `.scribe-ai/retrieval/`。请按原文的敏感程度管理向量和历史。详见[数据存放与发送范围](docs/guide/reference/data.md)和[用量](docs/guide/reference/usage.md)。

## 桌面权限与同步

Scribe 通过本地文件系统读写工作区文件、保存历史记录和核对路径。命令和本地 MCP 服务器可以使用当前账户的权限启动进程。授权前请核对工作区、执行模式和服务器配置。本地工具通过环境变量定位程序和配置。Google Cloud 身份验证也可能读取网卡信息，判断是否处于 Google 的云计算环境。

插件主文件超过 Obsidian Sync 标准套餐的 5 MB 单文件限制。使用该套餐时，请在每台电脑上分别安装插件。

## 从源码构建

使用 Node.js 22.19.0 或更高版本，在项目目录依次运行 `npm ci` 和 `npm run build`。构建产物 `main.js`、`manifest.json` 和 `styles.css` 留在项目目录，构建过程不会安装到笔记库。

两种构建都会用检查程序中已审核的 SHA-256 摘要核对界面基线。默认构建还会检查本地可见的 Git 历史。`npm run build:release` 和更新基线都需要完整历史。如需收紧规则上限，运行 `npm run check:ui -- --update-baseline`，复核 JSON 变更后，将输出的摘要填入 `scripts/ui-style-baseline.mjs` 中的 `reviewedBaseline`，再运行 `npm run check:ui`。更新基线不会自动修改检查程序中的摘要。

如需本地安装，将 `SCRIBE_VAULT_PLUGIN_DIR` 指向测试库的插件目录，再运行 `npm run build:sync`。未指定目录时，同步命令会写入桌面上的两个开发用笔记库。

扩展开发 · [轻应用示例](docs/efficiency-runtime.md) · [内置工具的设计取舍](docs/builtin-tool-architecture.md)

[上下文回放](docs/context-delivery.md) · [记忆验收](docs/agent-memory-v2/README.md) · [知识库与转写](docs/knowledge-batching-and-scanned-transcription.md) · [维护帮助中心](docs/site/README.md)

[更新记录](https://github.com/ItsDalk-Lane/Scribe-Ai/releases) · [AGPL-3.0 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
