# 阶段 2A · 共享控件依赖验证

## 许可证与 React 兼容性

**机器验证。** 按优先级锁定下列精确候选版本，读取 npm 注册表公布的许可证及 React、React DOM 的兼容范围。项目锁定的 React 和 React DOM 均为 19.3.1。

| 候选 | 版本 | 许可证 | React 和 React DOM 声明的兼容范围 |
|---|---|---|---|
| React Aria Components | 1.22.1 | Apache-2.0 | `^16.8.0 ∨ ^17.0.0-rc.1 ∨ ^18.0.0 ∨ ^19.0.0-rc.1` |
| Base UI | 1.9.0 | MIT | `^17 ∨ ^18 ∨ ^19` |
| Radix UI | 1.8.1 | MIT | `^16.8 ∨ ^17.0 ∨ ^18.0 ∨ ^19.0 ∨ ^19.0.0-rc` |

三者均满足第 1 项。可按精确版本运行 `npm view <包名>@<版本> version license peerDependencies --json` 复核。[React Aria 发布记录](https://registry.npmjs.org/react-aria-components/1.22.1) · [Base UI 发布记录](https://registry.npmjs.org/@base-ui%2freact/1.9.0) · [Radix 发布记录](https://registry.npmjs.org/radix-ui/1.8.1)

## 四类控件的发布包体积

**机器验证。** 在相同的主聊天视图中加入一个可选择选项的下拉框、带触发按钮的弹层、包含子菜单的菜单和两个可切换的标签页。四组都从项目原有的插件入口打包。下表单位为字节，取 esbuild 压缩后的完整 JavaScript 文件大小。增量包含控件依赖、示例 JSX 和接入聊天视图的代码。

| 候选 | 发布 JS 总字节 | 相对空探针增加 | 候选依赖实际写入 JS 的字节¹ | `main.js` SHA-256 |
|---|---:|---:|---:|---|
| 空探针（原应用） | 5,843,363 | 0 | 0 | `69449c0f6fb6007c0223fac5fb25c47117220ad2af612755f44c5ea3ba6fc776` |
| React Aria Components 1.22.1 | 6,057,245 | 213,882 | 211,361 | `75c93237262f37d5120651b5cc7a0827554c07f8e099368201f89e78f7647771` |
| Base UI 1.9.0 | 6,090,383 | 247,020 | 243,514 | `6771c0e2dc64235117e7c70d9a4456f14a8f0f20900fca25fe3145c0a4ed9161` |
| Radix UI 1.8.1 | 5,997,021 | 153,658 | 151,332 | `b09fbb940fef8e6fde95920fda29fb2387aa4ae99a28f92741b49238eda315fd` |

¹ 从各次 esbuild 构建的模块明细（metafile）读取 `outputs["main.js"].inputs`，合计 `size-probe/node_modules/` 下各模块的 `bytesInOutput`。整包增量另含接入代码、打包器生成的内容和重新压缩的影响。三个候选都只输出一个 `main.js`，输入明细均无 CSS 文件。沿用 esbuild 原有的 CSS 加载方式，未增加 css-loader、空加载器或忽略样式的规则。插件单独交付的根样式表保持 151,406 字节。库打开弹层时的 DOM 和样式写入另在条件 6 检查。

各示例均使用传入的所属视图容器挂载弹层。esbuild 按实际引用的组件裁剪依赖。以下部件可与对应的 JSX 对照。

| 候选 | 下拉 | 弹层 | 菜单及子菜单 | 标签页 |
|---|---|---|---|---|
| [React Aria 示例](../ui/size-probe/fixtures/aria.tsx.txt) | Select、Button、SelectValue、Popover、ListBox、ListBoxItem | DialogTrigger、Button、Popover、Dialog | MenuTrigger、Button、Popover、Menu、MenuItem、SubmenuTrigger | Tabs、TabList、Tab、TabPanel |
| [Base UI 示例](../ui/size-probe/fixtures/base.tsx.txt) | Root、Trigger、Value、Portal、Positioner、Popup、List、Item、ItemText | Root、Trigger、Portal、Positioner、Popup | Root、Trigger、Portal、Positioner、Popup、Item、SubmenuRoot、SubmenuTrigger | Root、List、Tab、Panel |
| [Radix 示例](../ui/size-probe/fixtures/radix.tsx.txt) | Root、Trigger、Value、Portal、Content、Viewport、Item、ItemText | Root、Trigger、Portal、Content | DropdownMenu 的 Root、Trigger、Portal、Content、Item、Sub、SubTrigger、SubContent | Root、List、Trigger、Content |

**机器验证。** 应用源与依赖基于提交 `d2614abd22c66f66a6ef423a56b3dbe09f908991`。采用 Node 24.16.0、npm 11.13.0、esbuild 0.25.5。每次先复制项目，保留相同的发布入口、选项、四个生产插件和产物检查。仅在临时副本的检查通过后保存构建明细及产物。空探针直接构建原应用，其大小和 SHA-256 与阶段 1 发布构建一致。其余三组在已有的主聊 React 根中并排渲染原聊天与测量用控件。三个示例均通过 TypeScript 检查。四份模块明细中，React、React DOM 和 scheduler 均只来自应用原有的一份依赖，三个模块组实际写入字节分别为 8,595、210,928、3,780。重复构建并在另一临时目录按精确版本重新安装依赖后，四份 JS 的 SHA-256 逐一相同。[测量脚本](../ui/size-probe/measure.py)

### 复算

在本阶段应用工作树中运行以下命令。项目依赖按该提交的锁文件安装。测量所需的候选及其间接依赖安装到新建的临时目录。原测量的候选依赖锁 SHA-256 为 `9e5f131711d6b91411cd389d13f1888e6629056323d507ba8cea41dacdf8f85e`，项目锁为 `9fd36af4d3e3f775c79019ae713064b3ed9f85f5b0d20d90602e942f65ff9a14`。附录列出重建候选依赖树用到的 92 个确切版本。[版本清单](../ui/size-probe/packages.txt)

```sh
app_checkout="$PWD"
probe_dir="$(mktemp -d "${TMPDIR:-/tmp}/scribe-ui-size.XXXXXXXX")"
cp -R docs/ui/size-probe/. "$probe_dir/"
(
  cd "$probe_dir" &&
  printf '{"private":true}\n' > package.json &&
  xargs npm install --ignore-scripts --no-audit --no-fund --save-exact < packages.txt
) &&
python3 "$probe_dir/measure.py" "$app_checkout"
```

输出目录 `$probe_dir/measurements/` 包含汇总 `sizes.json` 和本次构建明细的哈希清单 `metafiles.sha256`。其中 `empty/`、`aria/`、`base/`、`radix/` 各含完整的 `metafile.json` 和 `main.js`，可用 `wc -c` 和 `shasum -a 256` 对照上表。本次暂存的同名原始文件位于 `/tmp/scribe-ui-2a.2hIsdY/measurements/`。

## React DOM 补丁与发布断言

**机器验证。** 实际安装的 React DOM 19.3.1 生产客户端源码的 SHA-256 为 `a319b413b7a19ee34422d9a12a8e7afd003c07846716d278ba1a0898e8cb6251`，与冻结补丁要求一致。体积测量的四次生产构建均执行原始发布断言。单独读回产物与 esbuild 明细，四组各只有一个生产 React DOM 客户端，都含现有禁止脚本加载的拒绝路径。现有发布检查针对动态创建脚本及动态编译的两项表达式，在四个 JavaScript 产物中均未命中。优先候选 React Aria Components 通过条件 3。[冻结的 React DOM 补丁](../../scripts/react-dom-plugin.mjs) · [生产构建断言](../../esbuild.config.mjs)
