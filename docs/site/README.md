# Scribe Ai 帮助中心网站

中文正文来自 [简体中文手册](../guide/README.md)，英文正文来自 [English guide](../guide/en/README.md)。两种语言使用相同的文件路径结构。各自首页的索引表决定侧边导航和上下篇顺序。修改 Markdown 后，重新构建即可更新 HTML、语言切换和全文搜索索引。

需要 Node.js 22.19 或更新版本。本地预览另外使用 Python 3 的静态文件服务。在仓库根目录执行：

```sh
npm --prefix docs/site ci
npm --prefix docs/site run preview
```

打开 [本地帮助中心](http://127.0.0.1:4317/)。服务仅监听本机回环地址。搜索在浏览器中使用随网站生成的索引。

只构建时运行 `npm --prefix docs/site run build`。生成的网站位于 `docs/site/dist/`。用 `npm --prefix docs/site test` 构建并验证 Pages 子路径、双向语言链接、截图和全文搜索。

GitHub Actions 在主分支的文档、网站代码或演示资源有更新时构建并发布到 GitHub Pages。
