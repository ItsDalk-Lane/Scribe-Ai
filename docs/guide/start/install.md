[使用文档](../README.md) / 开始使用

# 安装与更新

Scribe Ai 需要 **Obsidian 桌面版 1.11.4 或更新版本**。请在想使用插件的笔记库里启用它。安装后还需要配置一个可用的文本模型，才能发送第一条消息。

## 发布包和源码版有什么区别

到「设置 → Scribe Ai → 高级」查看版本。若显示 1.2.5，还要核对安装来源。手动安装时以生成插件文件的发布标签或源码提交为准。

| 核对项 | [1.2.5 发布包](https://github.com/ItsDalk-Lane/Scribe-Ai/releases/tag/1.2.5) | 本手册对应的开发分支 |
| --- | --- | --- |
| 资料与写作 | 旧版检索与记忆 | 本地知识库、扫描 PDF 转写、长期记忆 V2 和小说工作台 |
| Agent 主对话 | 16 条斜杠命令，网页操作使用可见的网页浏览器 | 17 条，新增 `/knowledge`。浏览器默认在后台运行 |
| 独立请求记录 | 快捷操作等调用可能保存提示词、输入和回复片段 | 默认只记新请求的用量与调用信息。升级不会自动清除已有正文 |

安装发布包后若找不到开发分支的入口，重新授权或重装同一发布包都不会增加这些功能。升级前请查看[数据备份与清理](../reference/data.md)。

## 从社区插件安装

1. 在桌面版 Obsidian 打开目标笔记库。
2. 进入「设置 → 第三方插件」。如果开启了安全模式，先在该页面启用第三方插件。
3. 点击「浏览」，搜索 **Scribe Ai**，选择「安装」，再选择「启用」。
4. 打开「设置 → Scribe Ai」。左侧功能区也会出现 Scribe Ai 图标，可从那里打开 Agent 对话、评论与备注、用量和自动化。

[Obsidian 安装说明](https://obsidian.md/help/community-plugins) · [Scribe Ai 插件目录](https://community.obsidian.md/plugins/scribe-ai)

## 从 GitHub 手动安装

适用于需要安装某个指定版本的情况。下列目录使用 Obsidian 的默认配置文件夹名称。

1. 打开 GitHub Releases，在相同版本的 **Assets** 下载 `manifest.json`、`main.js` 和 `styles.css`。
2. 在笔记库内创建 `.obsidian/plugins/scribe-ai/`，把三个文件放到这一层。使用自定义配置文件夹时，将 `.obsidian` 换成你的配置文件夹名。
3. 回到「设置 → 第三方插件」，刷新已安装插件列表，启用 Scribe Ai。也可以重启 Obsidian 后启用。
4. 打开「Scribe Ai → 高级」，核对「当前插件版本」。

[GitHub Releases](https://github.com/ItsDalk-Lane/Scribe-Ai/releases)

## 更新、停用和迁移

- **社区插件安装。** 在「第三方插件」里检查更新，然后更新 Scribe Ai。
- **手动安装。** 关闭插件，用新版本的三个发布文件覆盖旧版本，再启用插件。
- **临时停用。** 关闭 Scribe Ai 的启用开关。依赖插件在 Obsidian 里持续运行的自动化会随之停止。
- **换库或换设备。** 笔记正文、插件数据与凭据的保存位置不同。需要保留历史、批注或技能时，请先看[数据存放与发送范围](../reference/data.md)。

如果列表里看不到插件，先核对桌面版版本、安装文件所在的笔记库和三个文件是否位于同一个目录。其他情况见[故障排查](../reference/troubleshooting.md)。

下一步：[连接模型](models.md) · [快速入门](quickstart.md)
