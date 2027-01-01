# Scribe Ai 项目约定

- 这是 Obsidian 桌面插件。界面、任务编排、工具执行与模型通信分层。核对行为时沿真实入口追到发送、写入或恢复位置，并检查对应测试。
- 区分当前分支、发布标签和已部署帮助中心。同一清单版本可能对应不同提交，核对发布功能应查看对应标签。
- 用户文档同时维护 [简体中文](docs/guide/README.md) 和 [English](docs/guide/en/README.md)。新增页面使用相同相对路径和目录顺序，并在两个首页索引表中登记。项目介绍同步更新两份 README。
- 记忆功能统一称「记忆」，界面、命令、文档和发给模型的文字里不写「长期记忆」或「V2」。`memoryV2`、`agent-memory-v2`、`.scribe-ai/memory-v2/` 是标识符和目录名，保留不改。
- 默认值、命令、数据发送范围和迁移说明以实际代码为准。设计、离线样例、自动化回归与真实模型评测分别记录。记忆相关改动先查[实现与验收](docs/agent-memory-v2/README.md)。
- 项目使用 Node.js 22.19.0 或以上版本。根目录和帮助中心各有依赖，分别用 `npm ci` 和 `npm --prefix docs/site ci` 安装。
- 文档检查用 `npm --prefix docs/site test` 和 `node docs/site/verify-docs.mjs`。记忆提示词另用 `node docs/agent-memory-v2/prompts/check.mjs`。
- 产品回归用 `npm test`，静态检查用 `npm run lint`，源码构建用 `npm run build`。构建会生成根目录的 `main.js`。
- 构建标识不依赖 Git。新增独立交付文件或源码目录外的内嵌资源时，更新[构建输入](scripts/build-id.mjs)与[回归样例](scripts/build-id.test.mjs)。生产构建核对主程序和检索组件实际打包的本地文件。保持本机会话、缓存、临时文件和测试产物不参与计算。
- `npm run build:sync` 会写入笔记库。未指定 `SCRIBE_VAULT_PLUGIN_DIR` 时会写入桌面上的两个开发库。普通验证使用不带同步的构建；界面或行为改动验证通过后要同步，否则库里仍是旧版本。没有同步时在汇报里写明。
- 测试使用隔离目录和虚构资料。保留用户工作区已有修改，不将个人笔记、真实请求或凭据写入文档和测试样例。
