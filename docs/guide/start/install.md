[使用文档](../README.md) / 开始使用

# 安装与更新

Scribe Ai 需要 **Obsidian 桌面版 1.11.4 或更新版本**。请在想使用插件的笔记库里启用它。安装后还需要配置一个可用的文本模型，才能发送第一条消息。

## 从社区插件安装

1. 在桌面版 Obsidian 打开目标笔记库。
2. 进入「设置 → 第三方插件」。如果开启了安全模式，先在该页面启用第三方插件。
3. 点击「浏览」，搜索 **Scribe Ai**，选择「安装」，再选择「启用」。
4. 打开「设置 → Scribe Ai」。左侧功能区也会出现 Scribe Ai 图标，可从那里打开 Agent 对话、评论与备注和用量。支持自动化的预览版也会在这里显示相应入口。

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
