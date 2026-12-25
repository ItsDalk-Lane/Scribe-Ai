# Scribe Ai 帮助中心 · Help center

[简体中文手册](../guide/README.md) · [English guide](../guide/en/README.md)

## 版本与内容

帮助中心跟随开发分支。每页标明适用范围并链接到同语言的安装对照。发布标签对应的功能以该标签源码为准。发布包与开发分支即使清单版本相同，功能也可能不同。发布新版本时，请核对两份项目介绍、手册首页和安装对照中的发布标签与差异。

中英文页面使用相同相对路径。两个首页的索引表决定侧栏和前后篇顺序。正文、命令、截图、数据边界和版本说明需同步更新。旧版记忆说明可搜索，现行页面优先显示。

## Versions and content

The site tracks the development branch. Each page links to a local-language comparison with the release. Check the tagged source for release behavior even when the manifest versions match. At release time, review the release tag and differences in both project READMEs, guide indexes and installation guides.

Use matching relative paths in both languages. The two home tables control navigation and page order. Keep instructions, commands, screenshots, data boundaries and version notes aligned. Legacy memory documentation stays searchable after current results.

## 本地验证 · Local verification

在仓库根目录使用 Node.js 22.19.0 或更新版本。预览还需 Python 3。

Run from the repository root with Node.js 22.19.0 or later. Preview also requires Python 3.

```sh
npm ci
npm --prefix docs/site ci
npm --prefix docs/site test
node docs/site/verify-docs.mjs
npm --prefix docs/site run preview
```

[本地预览 · Local preview](http://127.0.0.1:4317/)

站点测试重新生成 `docs/site/dist/`，检查子路径、锚点、双向语言切换、截图和搜索。产品对照测试还需根目录依赖。搜索索引随站点生成，在浏览器内查询。主分支的手册、网站或相关演示资源更新会触发 GitHub Pages 工作流。仅构建可运行 `npm --prefix docs/site run build`。

Site tests rebuild `docs/site/dist/` and check subpaths, anchors, language switching, screenshots and search. Product checks also need the root dependencies. The browser searches the generated index locally. Changes to the guides, site or related demo assets on main trigger the GitHub Pages workflow. To build only, run `npm --prefix docs/site run build`.
