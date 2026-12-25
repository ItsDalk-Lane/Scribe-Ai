# Scribe Ai 使用文档

Scribe Ai 把模型接到桌面版 Obsidian。你可以从一篇笔记开始提问，也可以让 Agent 搜索资料、拟定计划、按权限执行修改，并在对话里核对结果。Agent 是能在一轮对话中调用工具、根据返回结果继续完成任务的助手。

本手册对应**当前开发分支**。源码清单仍标为 **1.2.5**，与同号发布包的功能不同。请先核对[安装来源和版本差异](start/install.md)。界面语言跟随 Obsidian，手册语言可在页首切换。

## 开始使用

| 你想做什么 | 阅读 |
| --- | --- |
| 安装、启用、更新或手动安装插件 | [安装与更新](start/install.md) |
| 第一次打开笔记对话，完成一项 Agent 任务 | [快速入门](start/quickstart.md) |
| 连接服务商、配置本地模型、测试连接 | [模型与服务商](start/models.md) |

## 操作指南

| 主题 | 这里能查到什么 |
| --- | --- |
| [对话与历史](workflows/chats.md) | 普通对话、Agent 对话、侧聊、排队消息、对话历史、导出 |
| [引用资料与分析附件](workflows/attachments.md) | 引用笔记或选区、路径和行号、图片、PDF、Office 文件和视频 |
| [工作区](workflows/projects.md) | 本机目录工作区、写作指令与本地知识库 |
| [小说工作台](workflows/novel.md) | 建书、管理章节与设定、核对 AI 候选、导出和备份 |
| [长期记忆 V2](workflows/memory-v2.md) | 范围与常驻、聊天原话、深度回忆、模型授权、导入旧版记忆 |
| [旧版长期记忆](workflows/memory.md) | 归档说明，用于识别旧文件和历史设置 |
| [Agent 任务、计划与目标](workflows/agent.md) | 查看差异、批准计划、跟踪清单、持续目标与验收 |
| [编辑器、快捷操作与批注](workflows/editor.md) | 选中文字处理、自动补全、评论、备注和批注定位 |
| [技能与子 Agent](workflows/skills.md) | 安装和调用技能、查看子任务、定义角色、监看后台助手 |
| [联网搜索、浏览器与 MCP](workflows/integrations.md) | 配置搜索、查看公开网页、连接外部工具 |
| [生成图片、视频与语音](workflows/media.md) | 配置媒体模型、查看生成结果、保存媒体文件 |
| [自动化](workflows/automation.md) | 定时、闲时和生命周期钩子，查看运行记录与笔记摘要 |
| [实战示例](workflows/recipes.md) | 附练习材料、可直接使用的提示词、预期结果和检查方法 |

## 参考与排障

| 主题 | 这里能查到什么 |
| --- | --- |
| [执行权限与审批](reference/permissions.md) | 三种执行模式、审批卡、命令权限、敏感文件与备份 |
| [数据存放与发送范围](reference/data.md) | 数据目录、凭据、外部接收方、日志与迁移 |
| [用量和模型调用轨迹](reference/usage.md) | Token 统计、缓存命中、按会话和按调用回查 |
| [设置与命令索引](reference/commands.md) | 八个设置页、十七个斜杠命令和宿主入口 |
| [故障排查](reference/troubleshooting.md) | 模型不可用、结果引用不对、审批卡住、任务未触发等问题 |

## 按任务阅读

- **把会议纪要变成待办。** 从笔记打开普通对话，先要求引用原文整理待办。需要创建任务笔记时，把纪要交给 Agent，先看计划再核对修改。见[快速入门](start/quickstart.md)和[计划与目标](workflows/agent.md)。
- **从几份资料核对日期。** 在同一对话加入文件，要求逐份列出原文和出处，再追问差异。见[引用资料与分析附件](workflows/attachments.md)。
- **固定整理一个项目。** 在新建的 Agent 对话里选择工作目录，后续可按工作区找回历史对话。反复运行的工作可以单独建自动化。见[工作区](workflows/projects.md)和[自动化](workflows/automation.md)。

[项目主页](../../README.zh-CN.md) · [版本发布记录](https://github.com/ItsDalk-Lane/Scribe-Ai/releases)
