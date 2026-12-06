# Scribe Ai

[English](README.md) · **简体中文**

在 Obsidian 里和笔记对话、整理资料，并使用你配置的模型执行 AI 任务。

[在 Obsidian 中安装](https://community.obsidian.md/plugins/scribe-ai) · [快速上手](#快速上手) · [看操作演示](#先看计划再批准执行)

![在 Obsidian 的普通对话中，引用《读书会纪要》并整理出三条待办](docs/readme/zh-CN/regular-chat.png)

打开笔记，点击标题栏的对话气泡。当前笔记会自动附到普通对话里，可以直接提问或从笔记中整理待办。

## 快速上手

1. 打开「设置 → 第三方插件」，安装并启用 **Scribe Ai**。需要桌面版 Obsidian 1.11.4 或更新版本。
2. 打开「设置 → Scribe Ai → 模型」，连接一个服务商并添加文本模型。
3. 打开一篇 Markdown 笔记，点击标题栏的对话气泡，试着问「把这篇笔记整理成三条待办」。

## 先看计划，再批准执行

从左侧功能区的 Scribe Ai 图标打开「Agent 对话」。添加参考资料，从斜杠菜单选择「计划模式」，描述你想要的结果。看完计划后点击「按此执行」。在「请求批准」模式下，核对文件操作后再允许。

![Agent 根据两篇笔记拟定计划，申请创建文件，获准后打开生成的执行清单](docs/readme/zh-CN/agent-plan.gif)

[下载中文版完整实录（1 分 07 秒，MP4）](docs/readme/zh-CN/agent-plan.mp4?raw=true)

## 给笔记加批注，让 AI 一起读

选中文字，点「评论」写修改建议，或点「备注」补充背景。批注附在原文上，笔记正文保持原样。开启「随引用的笔记发送批注」后，把笔记附到对话里，就可以请 AI 梳理要改的地方。

![给活动草稿添加评论和备注，悬停查看批注，再让 AI 根据评论指出缺少的报名截止日期](docs/readme/zh-CN/annotations.gif)

所选模型可能收到指令、相关笔记、附件和自动审批的待执行操作。启用相应功能后，搜索服务会收到查询，远程 MCP 服务会收到工具参数，文档、媒体或语音服务会收到处理所需的文件和指令。云服务可能按用量收费。

[更新记录](https://github.com/ItsDalk-Lane/Scribe-Ai/releases) · [AGPL-3.0 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
