# 阶段 2A · 共享控件依赖验证

## 当前交付与验收进度

**阶段 2A 的六项机器条件与五项实机验收均已通过。** 按钮和单行输入框使用浏览器原生控件，下拉、浮层和菜单使用 Base UI 1.9.0。2026-11-29 在 Scribe 测试库完成窗口往返、原生弹窗、主题、悬停与真实中文输入法检查，各项均经独立子代理审查。输入法选中路径首次缺少可编辑候选，补充展厅样例后经原生窗口复测与独立复审通过。2026-11-29 用户确认采用该固定版本，进入阶段 2B。[逐项实机记录](phase-2A-host.md)

**机器验证。** 以下比较以阶段 1 结束提交 `d49460c` 为起点，初版展厅的提交为 `82c6328`，输入法补测样例的受审提交为 `d27ad43`。按文件复核可运行 `git diff --name-status d49460c d27ad43`。

| 改动位置 | 交付内容 |
|---|---|
| `package.json`、`package-lock.json`、`THIRD_PARTY_NOTICES.md` | 固定一项运行时依赖，锁文件新增 8 个包条目，补入许可证声明。开发依赖增加 0 项。 |
| `src/ui/`、`src/ui/host/`、`styles.css` | 按钮、单行输入、单选下拉、浮层和菜单，所属窗口的挂载、定位与 Esc 处理，以及对应的样式与测试。 |
| `dev/GalleryContent.tsx`、`dev/gallery.tsx`、`src/main.ts` | 展示五种控件，接入开发命令、视图及原生弹窗。 |
| `esbuild.config.mjs`、`scripts/ui-gallery-build.test.mjs` | 编译时移除展厅，检查发布包是否残留开发代码。 |
| `docs/ui/` 下的验证夹具、`scripts/ui-probe-browser.mjs`、`scripts/ui-probe-styles.mjs` | 复算三个候选的包体积，核对浏览器中的样式、焦点、定位和弹层生命周期。各节提供夹具入口。 |
| `docs/ui-decisions.md`、`docs/ui-audit.md` 和本阶段两份报告 | 记录选库依据、逐位置迁移进度、机器检查和实机验收。[决策](../ui-decisions.md) · [迁移进度](../ui-audit.md#10-迁移对照表) |

| 检查或指标 | 结果 |
|---|---|
| `npm test` | 脚本测试 59 个通过，应用测试 583 个通过、6 个既有跳过；合计 642 个通过，0 个失败。 |
| `npm run lint`、`npm run check:ui` | ESLint 0 错误、8 个已有警告。样式规则 S1 至 S8 依次为 28、569、250、0、5、0、0、1；控件规则 C1 至 C4 为 195、95、6、17。12 项与上阶段逐项相同。285 个冻结文件与 1,923 条内联文案的核对通过。 |
| `npm run build:release` | 元数据、TypeScript 类型和发布产物检查通过。发布 JS 为 5,843,863 字节，较阶段 1 增加 500 字节，来自许可证声明。源码映射随开发包交付。初版开发 JS 为 43,970,102 字节，增加验收用可编辑候选后为 44,490,846 字节。 |
| `wc -l -c styles.css` | 5,950 行增至 6,171 行，151,406 字节增至 158,345 字节，分别增加 221 行和 6,939 字节。 |
| 设计变量与文案 | 全局设计变量新增 0 个。旧控件的强调悬停色改用独立名称，共享按钮使用 5 个局部样式变量，输入框使用 1 个局部边框变量。生产界面文案和可访问名称变动 0 项。新增命令名称、说明和样例文字仅随开发展厅提供。 |

**实机记录。** Obsidian 1.15.1 的五项检查逐项列出操作、观察和独立审查结果。第 5 项分别从“组合输入与回车提交”和“组合输入与候选选择”检查回车；两组都包含组合结束后的普通回车对照。[宿主实机记录](phase-2A-host.md)

**仍需留意的边界。** Lmersive 深色下，强调按钮的浅棕底与白字在实拍中对比较弱。设计块引用的 31 个宿主变量在 1.15.1 的样式表中均有声明，最低支持版本 1.11.4 的完整清单仍待核实。两份独立库同时展开菜单后先卸载其中一份，可能影响另一份对保焦外击的处理，详见条件 6。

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

从包含本报告及附录的重构工作树运行。夹具取自当前工作树，待测应用从上述历史提交归档到临时目录，并按其原始锁文件安装依赖。候选及其间接依赖安装到另一个临时目录，后文条件 5、6 的命令沿用这三个目录变量。历史应用锁的 SHA-256 为 `9fd36af4d3e3f775c79019ae713064b3ed9f85f5b0d20d90602e942f65ff9a14`。原测量的候选锁指纹为 `9e5f131711d6b91411cd389d13f1888e6629056323d507ba8cea41dacdf8f85e`。复算通过附录清单直接安装 92 个精确版本，因此生成的候选锁会列出更多直接依赖。[版本清单](../ui/size-probe/packages.txt)

```sh
set -eu
fixture_checkout="$(git rev-parse --show-toplevel)"
baseline_commit=d2614abd22c66f66a6ef423a56b3dbe09f908991
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/scribe-ui-size.XXXXXXXX")"
app_checkout="$work_dir/app"
probe_dir="$(mktemp -d "$work_dir/probe.XXXXXXXX")"
mkdir "$app_checkout"
git -C "$fixture_checkout" archive --format=tar --output="$work_dir/app.tar" "$baseline_commit"
tar -xf "$work_dir/app.tar" -C "$app_checkout"
(cd "$app_checkout" && npm ci --prefer-offline --no-audit --no-fund)
cp -R "$fixture_checkout/docs/ui/size-probe/." "$probe_dir/"
(
  cd "$probe_dir"
  printf '{"private":true}\n' > package.json
  xargs npm install --prefer-offline --ignore-scripts --no-audit --no-fund --save-exact < packages.txt
)
python3 "$probe_dir/measure.py" "$app_checkout"
```

从历史归档、全新安装的应用依赖和候选依赖运行上述命令，92 个候选依赖条目的包名、版本和完整性校验值均与原锁一致。四组 `main.js` 逐字节复现，各模块计入产物的字节数也与原始测量一致。

输出位于 `$probe_dir/measurements/`。`sizes.json` 汇总四组结果，`metafiles.sha256` 记录当次构建明细的哈希。`empty/`、`aria/`、`base/`、`radix/` 各含完整的 `metafile.json` 和 `main.js`，可用 `wc -c` 和 `shasum -a 256` 对照上表。

## React DOM 补丁与发布断言

**机器验证。** 实际安装的 React DOM 19.3.1 生产客户端源码的 SHA-256 为 `a319b413b7a19ee34422d9a12a8e7afd003c07846716d278ba1a0898e8cb6251`，与冻结补丁要求一致。体积测量的四次生产构建均执行原始发布断言。单独读回产物与 esbuild 明细，四组各只有一个生产 React DOM 客户端，都含现有禁止脚本加载的拒绝路径。现有发布检查针对动态创建脚本及动态编译的两项表达式，在四个 JavaScript 产物中均未命中。优先候选 React Aria Components 通过条件 3。[冻结的 React DOM 补丁](../../scripts/react-dom-plugin.mjs) · [生产构建断言](../../esbuild.config.mjs)

## 弹层容器归属

**机器验证（类型检查）。** React Aria Components 1.22.1 公开声明 `UNSTABLE_portalContainer?: Element`。体积测量的 React Aria 示例将视图元素传给下拉、普通弹层、菜单及子菜单，TypeScript 检查通过。上游已将该属性标为弃用，建议使用配套 React Aria 的容器提供者。[已通过类型检查的示例](../ui/size-probe/fixtures/aria.tsx.txt) · [固定版本的类型声明](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/types/src/Popover.d.ts)

**读代码推断。** 发布实现只在已有弹层组且触发来源为 `SubmenuTrigger` 时尝试继承容器。这种子菜单优先使用显式传入的元素，省略时才取外层弹层为该组创建的内部节点。普通弹层、`DialogTrigger` 和 `MenuTrigger` 打开的弹层即使嵌在另一层里，也各自走独立挂载分支。该分支把显式容器传给底层。缺少显式容器时，底层会查找上游容器提供者，浏览器中没有该提供者时默认挂到 `document.body`。[固定版本的弹层分支](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/private/Popover.mjs) · [菜单触发来源](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/private/Menu.mjs) · [对话触发来源](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/private/Dialog.mjs) · [React Aria 3.53.1 的挂载实现](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/overlays/Overlay.mjs)

**实现决定。** 阶段 2A 条件 4 的接口要求满足。插件可从每个视图或宿主弹窗的根元素取得 `ownerDocument`，在该文档创建容器，并通过对应的 React 子树传递。任意层级的独立弹层都从自己的子树取得容器并显式传入，容器就绪后才挂载。组内子菜单若采用继承，须等该组的内部节点就绪。此方案只需一个直接运行时组件库。

**待实机验证。** 在 Obsidian 主窗口、弹出窗口及宿主 Modal 分别打开弹层，核对内容实际挂入的文档和容器，再检查跨窗移动后的定位及关闭时的回焦。

## 弹层用法覆盖

**机器验证。** React Aria Components 1.22.1 的公开 Popover 属性能分别接收真实触发元素 `triggerRef`、返回视口坐标矩形的 `getTargetRect`、碰撞边界 `boundaryElement` 和挂载容器。触发元素可以是现有按钮、字段或正文容器。坐标用该元素所属窗口的 `DOMRect` 表示。正文选区使用真实正文元素作触发，只从其所属文档的选区读取首个可见行的矩形，按滚动区域水平可见部分取中点。库按矩形计算位置、检测碰撞并决定是否翻转。没有插入额外锚点，也没有将 Range 或模拟对象当作元素传入。[Popover 类型](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/types/src/Popover.d.ts) · [矩形回调传递](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/overlays/usePopover.mjs) · [库的定位实现](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/overlays/useOverlayPosition.mjs)

在离线无头 Chrome 158.0.8127.37 中运行固定版本的候选，使用真实 DOM、布局、文本选区和键盘事件。TypeScript 严格模式编译通过。以下六组断言均通过。[测试源码](../ui/overlay-probe/cases.tsx.txt) · [运行脚本](../ui/overlay-probe/run.sh)

| 用例 | 观察结果 |
|---|---|
| 按钮锚定 | 面板在按钮上方，两者间距 4 像素。节点位于传入的专属容器内。打开非模态面板时，原文本编辑器保留焦点。 |
| 视口坐标与局部边界 | 同一个真实按钮提供所属文档。回调返回视图上沿下方 1 像素处的零尺寸点。尽管整个窗口上方还有空间，库按显式传入的视图边界向下翻转，面板水平中心与该点重合。 |
| 正文的首个可见选区行 | 首行已滚出视口。工具条在下一条可见文字行的上方，按该行水平可见部分居中。再滚动一行并重新启用库的定位更新后，工具条移到新行，原工具条节点、选区 Range 对象和所选文字均保留。 |
| 弹窗内容区居中 | 使用作为宿主内容区替身的局部容器。关闭库的锚点定位更新，沿用现有 50% 居中布局，面板中心与内容区中心重合。打开时原编辑器保留焦点。 |
| 悬停与固定 | 指针进入打开预览，焦点仍在编辑器。点击固定后将焦点交给面板内操作，指针移开后面板继续显示。 |
| 一般嵌套与子菜单 | 独立菜单在外层弹层内打开，两层均显式挂到同一专属容器。聚焦菜单项按右箭头后，子菜单挂到父菜单的组内节点。 |

**读代码推断。** 阶段 0 盘点中的入口按下表归属。插件继续决定何时开关、内容切换及特定业务动作后的回焦目标。[阶段 0 弹层逐项清单](../ui/overlay-inventory.md)

| 现有入口 | 条件 5 的对应方式 |
|---|---|
| 标题栏历史、归档及行内重命名；执行模式；模型与服务商选择；技能设置添加菜单 | 历史换页与行内重命名共用标题按钮打开的面板。执行模式和技能设置菜单锚定到各自按钮。模型按钮打开父面板，父面板始终包含模型搜索与结果。服务商按钮打开的子层只列服务商选项。选中服务商后，清空查询、将焦点转到父面板的模型搜索框，并收起子层。父子弹层各取所属容器。[模型父面板](../../src/interaction/components/ChatModelPicker.tsx#L148) · [服务商选择与回焦](../../src/interaction/components/ChatModelPicker.tsx#L164) |
| 整聊用量、运行活动、单轮用量、上下文和任务清单；后台任务；子助手胶囊；轮次导航 | 保留各入口允许的激活方式。整聊用量、运行活动及已有悬停入口可切换预览和固定态。单轮用量、上下文和任务清单只由按钮展开。后台任务保留宽度与触摸判断，轮次导航保留宽屏标记预览和紧凑列表；子助手行内菜单仍交宿主。 |
| 主聊、侧聊及排队编辑的资料、技能、斜杠候选和二级面板 | 输入光标触发查询，几何锚点仍是整个字段。非模态受控弹层在输入时保留编辑器焦点；候选按下时继续保留插入点，进入管理、手填或交互步骤才按原逻辑转焦。斜杠二级步骤在同一外壳换内容，保留返回、结算和自定义内容释放。 |
| 正文选区工具条 | 两个端点均在正文内时取首个可见行。选区折叠或离开正文时，焦点仍在工具条内就保留已捕获的引文，否则收起。指针按下时阻止默认操作以保住选区，键盘请求可将焦点转到首项。激活“引用”或“侧聊”后，先清除文档选区并收起工具条，再把已捕获的引文交给对应动作。滚动和选区变化需重新测量。[引文保留条件](../../src/interaction/components/TranscriptSelection.tsx#L35) · [按下与激活动作](../../src/interaction/components/TranscriptSelection.tsx#L124) |
| 服务商 Modal 内模型目录、单模型思考等级 | 模型目录保留宿主内容区居中布局并挂入该弹窗自己的容器。思考等级在原表单内展开，沿用原生布局。 |
| 宿主菜单、弹窗与专用控件 | 聊天标签右键坐标、溢出按钮，MCP 添加／筛选／重排和子助手管理继续使用 Obsidian Menu。历史／执行模式的确认、设置与模型配置、指令和记忆的多层确认、技能导入与审阅、目标／续做／图片预览继续用宿主 Modal。文件选择、密钥选择、原生下拉、纯文字提示与通知沿用宿主。打开宿主子层时，父层仍按原状态协调 Esc、外击、恢复焦点和订阅释放。 |

**已测边界。** 库默认用当前全局文档的 body 判断可用空间。试验中，将专属挂载容器放在一个距视口顶端 60 像素、同时作为碰撞边界的定位祖先内，库曾在上方空间足够时提前向下翻转。将挂载容器作为同一所属文档下的独立节点，仍显式传入原视图边界，按钮和坐标的翻转断言通过。另一个限制是更新矩形回调本身不会触发重新定位。选区夹具保留真实触发元素，在滚动后通过公开的 `shouldUpdatePosition` 开关请求重新测量，保住了选区和已挂载的工具条。[定位更新及默认边界](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/overlays/useOverlayPosition.mjs)

条件 5 的可表达性通过。以上为单文档浏览器试验。真实 Obsidian Modal 的层叠、宿主快捷键和回焦，拖入其他窗口后的几何位置，以及中文输入法组合、触摸交互和业务计时仍须在展厅或对应业务界面验证。节点和全局样式副作用留给条件 6。

在运行过条件 2 命令的同一 shell 中执行 `sh "$fixture_checkout/docs/ui/overlay-probe/run.sh" "$app_checkout" "$probe_dir"`，脚本会在新建的独立浏览器配置目录运行，并打印断言结果文件的位置；可用 `CHROME_BIN` 指定本机 Chromium 可执行文件。

## React Aria 对宿主节点的影响

**机器验证。** React Aria Components 1.22.1 的非模态配置能解除滚动锁和宿主节点的交互限制。用于下拉、菜单和标签页的按压行为在生产模式中仍会向所属文档的 head 写入一条样式；控件卸载后，该样式继续匹配同一文档中其他库实例的控件。**首选候选不满足本项目 §2.1 的样式隔离与 CSS 特性约束。**

### 打开、关闭与卸载

使用项目的 React、React DOM 19.3.1 与原 React DOM 补丁，在无头 Chrome 158.0.8127.37 运行 16 组本地用例。每组从新文档开始，观察挂载前、挂载但未展开、打开、关闭及卸载五个时点。另记录选择第二个下拉选项、切换标签、用右箭头开子菜单、用 Esc 只关子层的结果。以宿主同级按钮的 `inert`、`aria-hidden`、计算后的样式以及实际指针命中元素核对交互影响。[控件与公开配置](../ui/side-effect-probe/controls.tsx.txt) · [浏览器探针](../ui/side-effect-probe/page.html)

| 控件及操作 | 默认配置 | 能关闭的影响 | 卸载后 |
|---|---|---|---|
| Select 打开并选择第二项、DialogTrigger 打开的 Popover、Menu | 闭合时就有按压样式。打开后 html 的内联 `overflow` 变成 `hidden`，同级宿主按钮被置为 `inert`，原点击位置不能命中它。body 的样式、宿主按钮的 `aria-hidden` 属性及三者的 `pointer-events` 均未变。 | 给有交互内容的每个 Popover 设置 `isNonModal`，滚动保持原状，同级按钮不被置为 `inert` 且可被命中。 | 默认单层关闭时滚动、同级按钮和指针命中即恢复，原来没有 style 属性的 html 留下空的 style 属性。两种配置都保留 head 中的按压样式。 |
| 菜单中打开、关闭子菜单 | 只关子层后，父菜单仍持有滚动锁，宿主按钮仍为 `inert`。 | 父、子两层都显式配置 `isNonModal` 后，子菜单打开和关闭均未改变宿主滚动或按钮命中。 | 关闭父菜单恢复交互，卸载后按压样式保留。 |
| Tabs 挂载、切换、卸载 | 无弹层，也无滚动锁、同级可访问性或指针命中变化。挂载标签项时即写入按压样式。 | Tabs 不使用弹层配置。 | 按压样式保留。 |
| 替换子组件 | 用官方 `Button.render` 渲染原生 button 并透传属性和 ref，非模态下拉仍能选择第二项，仍写入按压样式。 | 仅用已有原生按钮作为真实锚点，渲染只有文字的独立非模态 Popover，整个周期都没有写入样式。这个组合没有下拉选项、菜单项或可切换的标签。 | 文字弹层无样式残留，替换按钮的下拉仍有残留。 |

**机器验证。** 新样式的完整规则如下，文档内固定 ID 为 `react-aria-pressable-style`。普通宿主按钮的 `touch-action` 始终为 `auto`；插件外带同一按压属性的对照按钮由 `auto` 变为 `manipulation`（该 Chromium 对下列三个值的序列化结果）。独立加载第二份库并渲染其真实按钮后，两份库共用同一个样式节点，第二份库的按钮也计算出 `manipulation`。先后卸载两份真实控件，样式仍在。16 组测试均观察了 style 元素的增删及文档的 `adoptedStyleSheets`。

```css
@layer {
  [data-react-aria-pressable] {
    touch-action: pan-x pan-y pinch-zoom;
  }
}
```

### 另一窗口与独立库实例

- **机器验证。** 在新建的第二个浏览器窗口挂载由主窗口库实例渲染的菜单。按压样式只进入触发元素所属的第二个文档。默认打开菜单却锁住主窗口 html 的滚动，菜单所在窗口的同级按钮因弹层遮罩失去指针命中。关闭后恢复。配置 `isNonModal` 后，两窗滚动、同级按钮及指针命中均保持原状。这里使用两个浏览器窗口，Obsidian 视图跨窗迁移仍待宿主验证。
- **机器验证。** 同一文档中两份独立库先后打开默认菜单。如果先卸载先打开的一份，另一份尚打开时滚动锁就解除；再卸载后一份，html 反而恢复为 `overflow:hidden`。两份均配置非模态后，整个顺序都没有滚动锁和宿主按钮交互限制。两者仍共享并留下上述按压样式。
- **读代码推断。** 当前版本按模块记录滚动锁计数，并在默认模式下从全局 document 的根节点设置滚动样式、从 body 遍历外部可访问性节点。滚动锁与外部隐藏均受 `isNonModal` 控制。在支持 inert 的同文档 Chromium 上实测使用 inert；其他环境的源码另有 `aria-hidden` 分支。移动 WebKit 的特定默认滚动锁分支还会临时写入 `@layer { * { overscroll-behavior: contain } }` 并在解除时删除，非模态配置避开该分支。本轮未运行移动 WebKit。[浮层的模态开关](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/overlays/usePopover.mjs) · [滚动锁实现](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/overlays/usePreventScroll.mjs) · [外部可访问性节点](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/overlays/ariaHideOutside.mjs)

### 样式来源与选库决定

**机器验证与读代码推断。** 标准下拉从挂载、打开、点击第二项、关闭到卸载，DOM 的样式变更记录只有上述按压样式。固定版本的 Select、React Aria 的发布实现中均未查到调用 View Transitions 或写入 `::view-transition` 样式。阶段 2A 的空探针与 React Aria 完整发布包分别已有 5 处 `::view-transition` 字面量，来自项目原有 React DOM。下拉的选中指示器另支持可选的共享元素动画，本次夹具没有使用该指示器。[下拉实现](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/private/Select.mjs) · [共享元素动画](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/private/SharedElementTransition.mjs)

**读代码推断。** 按压行为的发布实现只在没有 DOM 引用、测试模式、目标文档不可用或已有同 ID 节点时跳过写入。公开的按压属性没有关闭该样式的选项，CSP nonce 只负责授权写入。即使不导入库的按钮，标签和列表选项也通过各自的实际元素引用进入同一按压实现；按需打包无法删除正在执行的路径。更换 DOM 元素时公开渲染接口要求透传 ref 和属性。改用原生锚点可以覆盖独立 Popover，无法同时提供所需的 Select、Menu、Tabs 行为。另引入一套交互库将超出单一直接运行时依赖的约束。[按压实现](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/interactions/usePress.mjs) · [公开按压属性](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/types/src/interactions/usePress.d.ts) · [选项的按压路径](https://cdn.jsdelivr.net/npm/react-aria@3.53.1/dist/private/selection/useSelectableItem.mjs) · [自定义渲染约定](https://cdn.jsdelivr.net/npm/react-aria-components@1.22.1/dist/types/src/utils.d.ts)

**决定。** §6.1 条件 6 要求记录副作用并关闭可配置的部分；文档级 style 节点本身不是这一条的淘汰标准。此处实际写入的选择器缺少插件前缀，实测能改变插件外同库控件，违反 §2.1 第 5 项。它还在每次正常使用这组控件时引入起点源码与根样式表都未使用的 `@layer`，且没有可用的公开关闭配置，与 §2.1 第 12 项冲突。本轮保留记录，按候选优先级继续验证下一库。

复算沿用条件 2 的依赖临时目录，运行 `sh "$fixture_checkout/docs/ui/side-effect-probe/run.sh" "$app_checkout" "$probe_dir"`。脚本使用独立 Chrome 配置和新建的空白第二窗口，不连接已有浏览器或 Obsidian。输出目录中每组 HTML 保留实际最终 DOM，`results.json` 包含各时点的完整样式和宿主状态。[运行脚本](../ui/side-effect-probe/run.sh)

## 第二候选 Base UI 1.9.0

**机器验证。** 条件 1 至 3 已在三组相同应用构建中覆盖，Base UI 的许可证、React 范围、四类控件体积和生产补丁结果见前表。

**机器验证（发布类型与源码核对，条件 4）。** 下拉、弹层及菜单的 Portal 都公开接受 `container`，可传 HTMLElement、ShadowRoot、对应的 React 引用或 null。三个部件将参数传给同一个挂载实现。显式传入 DOM 元素时，React 先在它下面创建浮层容器，再将内容渲染到该容器。传入 null 时实现先等待。省略参数或传入尚无节点的引用时会尝试父弹层容器，再回退到全局文档的 body。插件可以为每个视图和宿主弹窗分别提供已就绪的元素，跨文档时换成新元素；在未就绪期间显式传 null。类型检查已在真实应用探针中通过。实际拖动视图后的定位、焦点与宿主 Esc 留待展厅检查。[公开 Select API](https://base-ui.com/react/components/select) · [固定版本的挂载实现](https://unpkg.com/@base-ui/react@1.9.0/floating-ui-react/components/FloatingPortal.mjs)

### 条件 5 · 元素、坐标与选区定位

**机器验证。** 同一组无头 Chrome 158.0.8127.37 断言分别运行了两个候选。Base UI 1.9.0 通过六组用例。坐标和选区使用公开的虚拟锚点接口，提供一个读取矩形的方法和一个真实上下文元素。坐标取自触发按钮所属文档的窗口，正文选区取自正文栏所属文档，滚动祖先和文档上下文均由对应的真实元素提供。弹层定位器接受该对象，按指定面板边界调用库的翻转、位移与更新逻辑。默认碰撞边界是会裁剪内容的祖先，本次显式指定插件面板。[公开定位属性](https://unpkg.com/@base-ui/react@1.9.0/popover/positioner/PopoverPositioner.d.ts) · [锚点与碰撞选项](https://unpkg.com/@base-ui/react@1.9.0/internals/useAnchorPositioning.d.ts) · [定位实现](https://unpkg.com/@base-ui/react@1.9.0/internals/useAnchorPositioning.mjs) · [虚拟锚点类型](https://unpkg.com/@floating-ui/dom@1.8.0/dist/floating-ui.dom.d.ts)

| 用例 | Base UI 的可观察结果 |
|---|---|
| 元素与指针坐标 | 用实际按钮作锚点时，弹层下沿距按钮上沿 4 px，焦点仍在编辑器。改用距面板上边缘 1 px 的指针坐标后，即使浏览器视口上方仍有空间，弹层也翻到坐标下方，并保持水平居中。 |
| 正文选区与滚动 | 确认选区两端均在正文栏内，读取首个可见选区行与正文栏水平相交的部分。滚动一行后，向同一定位器提交新的虚拟锚点，工具条随新可见行移动。前后为同一个工具条 DOM 节点和原 Range，选中文字相同。应用只读取锚定矩形和通知变化，库决定浮层的位置。 |
| 悬停预览与固定 | 非模态弹层显式关闭打开和关闭时的自动焦点转移。悬停时编辑器保持焦点，点击固定后应用将焦点移入操作按钮，指针离开触发点后预览仍打开。 |
| 所属内容区内居中 | 浮层挂在内容区内的局部容器，用静态网格把目录面板放在该区域的几何中心，打开时焦点仍在编辑器。 |
| 普通嵌套与子菜单 | 外层弹窗、独立内层菜单及其子菜单分别指定所属容器。右箭头打开子层后，子菜单与触发项的可访问性属性彼此对应，三层都在预期挂载容器中。 |

**读代码推断。** 阶段 0 的各项用法与原有焦点、关闭职责沿用前面的[弹层用法覆盖](#弹层用法覆盖)。输入建议继续由编辑器处理按键，保留搜索、选区和焦点的规则由调用入口负责。宿主菜单、宿主 Modal 与原位表单沿用原分工。上述几何断言覆盖同一文档内独立挂载容器和指定碰撞边界；Obsidian 弹出窗口中的实际定位、中文输入、宿主 Esc 与回焦仍须在展厅验证。

复算使用条件 2 的固定依赖目录，运行 `sh "$fixture_checkout/docs/ui/overlay-probe/run.sh" "$app_checkout" "$probe_dir" base`。省略最后一个参数即可复算 React Aria。两者复用相同的六组断言、页面几何与浏览器启动流程，仅按库替换控件和定位更新接口。[公共断言](../ui/overlay-probe/cases.tsx.txt) · [Base UI 用法](../ui/overlay-probe/base.tsx.txt) · [运行脚本](../ui/overlay-probe/run.sh)

### 条件 6 · 宿主滚动、焦点、样式与卸载

**机器验证。** 在无头 Chrome 158.0.8127.37 用 23 组用例比较默认配置与公开开关。每组使用新文档，从挂载前一直观察到卸载，记录 html、body、宿主按钮、指针命中、head 样式和文档采用的样式表。下拉实际选了第二项，标签页实际切换；子菜单用右箭头打开，Esc 只关子层。[候选控件与配置](../ui/side-effect-probe/base.tsx.txt) · [浏览器操作](../ui/side-effect-probe/page.html) · [结果断言](../ui/side-effect-probe/check_base.py)

| 控件 | 默认与对照 | 采用的配置及实际结果 |
|---|---|---|
| Select | 默认打开后 body 锁滚动，透明遮罩拦住外部指针，head 增加一条隐藏滚动条的样式。单设 `modal={false}` 后按钮可命中，滚动仍锁。再设 `alignItemWithTrigger={false}` 后滚动恢复，样式仍写入。单独禁用样式元素也不解除默认滚动锁。 | 根设置非模态、定位器关闭选中项与触发器对齐、所属 React 子树配置 `CSPProvider disableStyleElements`。三个选项同时使用后，打开、选择、关闭和卸载均未改变宿主滚动、指针命中或样式表。 |
| Popover | 默认已是非模态。另用带关闭按钮的面板显式启用模态作对照，打开时 body 锁滚动，外部按钮被设为 `aria-hidden="true"` 且无法命中；关闭后恢复。 | 明示非模态；需保留编辑器焦点的面板还显式关闭初始聚焦和自动回焦。弹层打开后原可编辑正文仍有焦点，原 Range 对象与文字保持一致。浏览器鼠标实际点中已在宿主内、被临时标记的原生复选框，勾选状态正常改变。 |
| Menu 与子菜单 | 默认顶层菜单锁滚动并创建遮罩，宿主按钮本身的计算指针样式仍为 `auto`，原位置已不能命中它。只关闭子层后，父层仍维持相同状态。 | 顶层菜单设为非模态，子菜单沿用父菜单的模态设置。父子同时打开时宿主滚动和指针命中均正常。已验证右箭头开子菜单、Esc 只关子菜单，以及保焦外击一次关闭整个菜单树。 |
| Tabs | 挂载、切换与卸载均未产生滚动锁、外部标记、焦点保护节点或样式。 | 使用库的标签页行为。 |

**机器验证。** 默认下拉写入的完整规则为 `.base-ui-disable-scrollbar{scrollbar-width:none}.base-ui-disable-scrollbar::-webkit-scrollbar{display:none}`，关闭、卸载后仍留在所属文档的 head；插件外的同类名对照节点计算出的滚动条宽度由 `auto` 变为 `none`。在首次渲染前对插件子树配置公开的样式开关后，整个周期没有插入这条规则，对照节点始终为 `auto`。Select 关闭后可保留隐藏的选项集合；已核对定位器带 `hidden`、面板没有布局矩形，生命周期按可见性和最终卸载分别断言。[样式提供器](https://unpkg.com/@base-ui/react@1.9.0/csp-provider/CSPProvider.d.ts) · [滚动条规则](https://unpkg.com/@base-ui/react@1.9.0/utils/styles.mjs)

**机器验证与读代码推断。** 非模态浮层打开时仍在外部节点写入私有属性 `data-base-ui-inert`。单份库的弹层全部关闭后标记清除。它用于区分打开时已经存在的元素和后来插入的元素；在所测宿主按钮上，浏览器原生 `inert` 始终为假，非模态下 `aria-hidden` 始终缺省，按钮可命中。非模态 Select、Popover、Menu 打开时分别观察到 4、6、6 个隐藏焦点保护元素，全部位于该控件挂载点或所属 portal 内，关闭后清理。父子菜单同时打开时有 10 个，Esc 后恢复为 6 个。公开 API 可控制聚焦与回焦，没有单独移除标记或焦点保护元素的选项。[外部标记与清理](https://unpkg.com/@base-ui/react@1.9.0/floating-ui-react/utils/markOthers.mjs) · [焦点管理](https://unpkg.com/@base-ui/react@1.9.0/floating-ui-react/components/FloatingFocusManager.mjs) · [外击判定](https://unpkg.com/@base-ui/react@1.9.0/floating-ui-react/hooks/useDismiss.mjs)

**机器验证。** 将同一份库的下拉或菜单挂到第二个浏览器窗口。默认配置的滚动锁、外部标记、遮罩以及下拉的滚动条规则只影响目标文档。该窗口默认开启滚动锁时还观察到 html 的 `scrollbar-gutter: stable`。关闭控件后滚动恢复，曾修改过的 html 或 body 可保留空 style 属性。采用上述配置后，两窗 html、body 的原始内联样式和计算后的滚动、指针样式全程保持，未写入新样式表。

| 并列菜单的运行方式 | 先卸载第一个菜单，再用真实鼠标点外部按钮 |
|---|---|
| 本插件的一份模块、同一 React 根或两个 React 根 | 第二个菜单仍持有外部标记。按钮按下时主动保留原焦点，第二个菜单也能收到外击关闭请求并实际关闭；最后一层卸载后标记清除。 |
| 同一文档内两份独立加载的模块、两个 React 根 | 两份各自计数。第一份先卸载时已清掉宿主按钮的标记，第二份仍打开。此时点击会保留焦点的外部按钮，第二份既没有收到关闭请求，也没有关闭；同一按钮允许焦点移走时，第二份因失焦正常关闭。非模态下原生外部交互和滚动仍可用。 |

**读代码推断。** 外击判断会跳过打开后才出现、其所在顶层分支已不含标记的节点。两份独立的库没有共享标记计数，公开弹层配置也不能调整另一份库的计数或外击算法。此限制对应同文档、两份独立模块同时打开、先卸载第一份、外击保留焦点且目标分支失去标记这一组合。本插件多个 React 根共享一份发布模块；第三方插件若也装载另一份 Base UI，仍须保留上述兼容性记录。[计数与关闭判定](https://unpkg.com/@base-ui/react@1.9.0/floating-ui-react/hooks/useDismiss.mjs)

**读代码推断。** 配置后不进入依赖的滚动锁分支，其中另有 `scrollbar-gutter` 和 `100dvh` 的处理；对照组实测了前者。浮层定位会尝试辨认宿主顶层元素，查询 `:popover-open` 和 `:modal` 时捕获不支持的选择器异常，兼容路径仍能定位。焦点保护元素使用普通内联定位和 `clip-path: inset(50%)` 裁切；Chrome 从 55 起已支持无前缀的 `clip-path`。所测配置没有引入全局滚动条规则、`@layer`、`@scope`、原生嵌套或 CSS 锚点定位，原 JS 构建目标沿用不变。[滚动锁实现](https://unpkg.com/@base-ui/utils@0.5.0/useScrollLock.mjs) · [定位的兼容分支](https://unpkg.com/@floating-ui/utils@0.2.12/dist/floating-ui.utils.dom.mjs) · [焦点保护样式](https://unpkg.com/@base-ui/utils@0.5.0/visuallyHidden.mjs) · [浏览器兼容数据](https://raw.githubusercontent.com/mdn/browser-compat-data/main/css/properties/clip-path.json)

**决定。** Base UI 1.9.0 在上述子树配置下满足六项机器条件和 §2.1 的样式隔离要求，选作阶段 2A 最小样例的唯一新增运行时依赖。第三方独立副本的外击限制记录为兼容性风险。后续真实 Obsidian 的跨窗口、Modal、主题、提示和中文输入法结果见[实机记录](phase-2A-host.md)。

复算运行 `sh "$fixture_checkout/docs/ui/side-effect-probe/run.sh" "$app_checkout" "$probe_dir" base`。夹具使用独立浏览器配置，通过进程私有管道等待实际绘制帧、派发真实鼠标事件，再将各时点状态写入输出目录的 `results.json`。省略最后一个参数复算前一候选的 16 组对照。[复算入口](../ui/side-effect-probe/run.sh)

## 最小样例接入

**机器验证。** 项目清单精确固定 `@base-ui/react@1.9.0`，新增 1 个直接运行时依赖、8 个锁文件包条目，所有原有包的版本与完整性校验值保持一致。两个已有类型依赖的安装分类因新的可选 peer 变为 devOptional。React 和 React DOM 仍为 19.3.1。临时横向测量环境中的 Babel 辅助包为 8.1.4，正式接入复用项目已有的 7.29.14，二者都满足库的兼容声明。横向测量的数值仍对应其锁定探针。许可证声明已补入原有构建横幅。

**机器验证。** 用正式依赖树重跑 23 组 Base UI 副作用夹具，完整结果与横向测量环境逐字节相同。生产构建通过，目前新增的 500 字节来自许可证横幅，产物为 5,843,863 字节。

## 最小样例 · 按 React 根管理浮层容器

**机器验证。** 提供者接受视图或 Modal 的 React 挂载元素，为它添加 `scribe-ui`，并在其所属文档的 body 下创建同样带作用域类的容器。子树得到明确的容器元素，订阅尚未就绪或挂载元素缺失时得到 null。共用一个挂载元素的订阅者复用容器，视图与弹窗的不同挂载元素各有自己的容器。最后一个订阅者退出时移除容器和本次添加的根作用域类，宿主原有的同名类保留。提供者还为该 React 子树禁用 Base UI 的样式元素。[实现](../../src/ui/host/PortalProvider.tsx) · [回归测试](../../src/ui/host/PortalProvider.test.tsx)

**机器验证。** 项目声明的最低 Obsidian 版本 1.11.4 与当前锁定 SDK 均提供宿主元素的窗口迁移回调，注册调用返回解除订阅函数。每次收到通知都重新读取挂载元素的 `ownerDocument`，在所属文档真正变更时移除旧容器、重建并通知子树。测试使用真实 React 入口和两个模拟文档，覆盖主窗到弹出窗再往返、相同文档重复通知、两处独立 React 根、同根共用、过期回调与重复卸载。生产模式和开发 StrictMode 均通过。[最低版本类型声明](https://unpkg.com/obsidian@1.11.4/obsidian.d.ts)

**机器验证。** 另在隔离的无头 Chrome 主窗和第二个浏览器窗口中，挂载开发模式的提供者及真实 Base UI 下拉，将同一个挂载元素连续跨窗移动三次，并转发迁移通知。四次观察均只有当前窗口的容器持有选项列表，原容器已脱离文档，两窗 head 均没有库注入的样式。卸载后两窗均无测试容器、选项列表或遗留的迁移订阅。类型检查、局部 ESLint 和 `npm run check:ui` 通过，遗留基线无变化。Obsidian 实际拖动视图、原生 Modal 的层级和回焦留待展厅验收。

## 最小样例 · Esc 与宿主快捷键

**读代码推断。** Obsidian 1.11.4 已公开快捷键作用域、父级继承、登记和注销处理器、压入和弹出作用域；Modal 有自己的作用域，视图可以提供作用域，缺省时使用应用作用域。项目现有聊天视图没有自建宿主快捷键栈。读取本机 Obsidian 1.15.1 的发布实现可见，宿主先在窗口的事件捕获阶段选取当前作用域处理按键，普通组件的键盘监听稍后才有机会处理。栈的压入位置由当时的焦点窗口决定。原生 Modal 处理 Esc 时可取消浏览器默认行为并关闭自身，而原始事件仍可能到达文档上的库监听器。[最低版本 API](https://unpkg.com/obsidian@1.11.4/obsidian.d.ts) · [Base UI 的按键分发](https://unpkg.com/@base-ui/react@1.9.0/floating-ui-react/hooks/useDismiss.mjs)

**实现。** 视图或 Modal 在浮层容器提供者上传入 `keyboard={{ keymap: app.keymap, parentScope: modal.scope }}`，视图对应的父级为 `view.scope ?? app.scope`。共享控件调用 `useOverlayEscape(open)`，把返回的 `actionsRef` 传给 Base UI 对应的 Root，并在应用 `onOpenChange` 前检查 `acceptChange(detail)`。焦点在所属视图、弹窗或其 portal 内时，宿主子作用域在窗口捕获阶段取消普通 Esc 的默认行为，停止它继续传播，再调用当前最上层实例公开的关闭动作。这样聊天和排队编辑器均不会收到这一按键，库仍负责焦点恢复。每次浮层从闭合转为打开时记录一次顺序，窗口迁移时沿用这次打开的顺序。

焦点离开本窗口或进入独立宿主视图后释放作用域，回到本视图时恢复。关闭、卸载或跨文档重绑都会回收之前的作用域。其他快捷键继续交给父级。组合输入保留默认行为，兼容只报告键码 229 的事件。上层原生 Modal 处理过的 Esc 仍可能冒泡到库的文档监听器；共享控件会取消这种额外的关闭请求并允许原事件传播。[宿主协调](../../src/ui/host/overlayEscape.ts) · [接入方式](../../src/ui/host/useOverlayEscape.ts)

**机器验证。** 作用域回归覆盖不同窗口、嵌套、焦点切换、DOM 已迁移而 React 尚未重绑、IME 及重复卸载。另以逆序重新订阅两个持续打开的浮层，验证子作用域的订阅顺序不影响应关闭的实例。生产和开发 StrictMode 的测试构建、类型、局部 ESLint 和界面检查通过。[回归测试](../../src/ui/host/overlayEscape.test.ts)

**机器验证。** 运行 `sh docs/ui/escape-probe/run.sh` 可在独立无头 Chrome 重放七组场景。浏览器使用真实 React、Base UI 1.9.0，宿主作用域由窗口捕获监听模拟。[场景与断言](../ui/escape-probe/cases.tsx.txt) · [复算脚本](../ui/escape-probe/run.sh)

| 场景 | 实际结果 |
|---|---|
| 主聊天、侧聊 | 分别从两个正式入口读取其键盘处理函数，接到编辑器的真实 React 祖先上。输入框持焦并悬停打开预览后，第一次 Esc 只关预览且保留编辑器焦点，停止任务计数为零；第二次 Esc 才触发停止。组合输入标记和键码 229 的对照都保留浏览器默认行为。 |
| 排队编辑 | 挂载正式排队消息组件和它的文本编辑器，实际打开编辑、键入未保存草稿。第一次 Esc 只关预览，原编辑节点、焦点和草稿都保留；第二次才取消编辑、恢复原消息并回焦到编辑按钮。场景使用无附件的普通消息，文件服务及技能目录不参与。 |
| 同根并列及普通嵌套弹层 | 编辑器保焦时，Esc 只关闭最后打开的同级层或最内层。另按与组件排列相反的顺序打开两层，保持展开状态移入第二个文档，先关后来打开的一层，再迁回原窗口关闭剩余一层。 |
| 下拉、菜单及子菜单 | 下拉关闭后回焦到触发按钮。子菜单的第一次 Esc 只关子层并回焦到父菜单项，第二次关闭父菜单并回焦到原触发按钮。宿主主动调用库的公开动作，实际回调原因是 `imperative-action`。 |
| 独立宿主视图、后打开的原生 Modal | 独立视图的快捷键正常执行。模拟原生 Modal 在窗口捕获阶段关闭自身并归还焦点后，即使同一事件随后到达库的文档监听器，底层预览仍保持打开。 |

**宿主验证范围。** 展厅实际记录了窗口迁移、普通浮层回焦、Modal 内的一次 Esc 和系统拼音组合时的回车。[逐项观察](phase-2A-host.md)

## 最小样例 · 按钮

共享按钮直接使用原生 button，保留 ref、类名、原生属性与事件。默认按钮类型为 button，表单调用方可显式指定 submit 或 reset。提供四种外观及 24、30 像素两档。原语样式区用五个仅限按钮的局部变量把背景、悬停、按下、边框和文字映射到既有设计变量；ghost 的边框与空闲背景透明。键盘焦点环与悬停、按下可同时生效。[实现](../../src/ui/Button.tsx) · [结构回归](../../src/ui/Button.test.tsx)

旧按钮沿用原来的悬停调色。共享按钮从设计变量读取宿主的强调悬停色，普通、危险和透明按钮也分别使用已有的状态色。主聊天和历史面板的通用按钮规则只给旧按钮设置最小高度。新旧按钮可以出现在同一容器内。新按钮的颜色过渡为 100 毫秒，系统开启减少动态效果时为零。

**机器验证。** 独立无头 Chrome 158 加载 Obsidian 1.15.1 的完整宿主样式表、可选社区主题和完整插件样式表。普通容器与主聊天容器中各挂载四种变体、两种尺寸、启用和禁用的新按钮，另放两个旧按钮作对照。默认主题和 Lmersive 各测明暗两种外观。每种外观覆盖 576 个控件与状态组合，四组均通过。检查包括实际高度 24/30 像素、圆角 6 像素、背景、文字、边框、焦点环、透明度与过渡时长。同级旧普通按钮及强调按钮在主聊天中分别保持 32/36 像素和旧状态色。每种外观另用一次真实 Tab 键聚焦后移动指针，确认焦点环和悬停色同时显示。将同一夹具换回此次审查发现问题的样式表，默认浅色下可复现错误并返回失败。[浏览器断言](../ui/style-probe/buttons.tsx.txt) · [状态驱动](../../scripts/ui-probe-styles.mjs)

运行 `sh docs/ui/style-probe/run.sh` 可用内置明暗测试色盘复算。指定两份本地样式可复算四种主题组合。脚本输出临时目录，其中各 JSON 保留逐项计算值与差异。[复算入口](../ui/style-probe/run.sh)

```sh
OBS_APP_CSS=/path/to/obsidian/app.css OBS_THEME_CSS=/path/to/Lmersive/theme.css sh docs/ui/style-probe/run.sh
```

本次宿主与社区样式表的 SHA-256 分别为 `1bca212a6bd589fbfbbb8db28b6274524e79de8d20a455e3b25ad69b358e4895` 和 `d2c8916415717d5adec024e7a52d730e90616809a159ecf60d4b5d5a5003ea14`。静态核对发现，设计块引用的 31 个宿主变量在 1.15.1 样式表中均有声明。浏览器计算值只核对了上述控件和状态。最低支持版本 1.11.4 的变量清单仍待验证。真实展厅中的主题观感见[四组实拍](phase-2A-themes.webp)。

**机器验证。** 按钮修复时执行仓库默认构建，现有同步脚本向 Scribe 和 houde 两个配置目标写入 main.js、manifest.json、styles.css。此次桌面验收指定 Scribe，后续验证构建通过 SCRIBE_VAULT_PLUGIN_DIR 显式指定它。

## 最小样例 · 单行输入框

单行输入框直接渲染一个原生 input。调用方持有的 ref 指向输入节点，浏览器负责选区、输入法、搜索确认、数字步进和表单约束。两档高度为 24/30 像素。原生数字型 `size` 属性仍以字符数表示宽度，选择高度的同时也可用 `htmlSize` 指定字符宽度。错误变体、显式 `aria-invalid="true"` 和浏览器原生校验失败都显示危险色边框。错误变体默认声明无障碍错误状态，调用方提供的显式值优先。宿主对原生搜索装饰和数字微调箭头的显示方式继续生效。[实现](../../src/ui/Input.tsx) · [原生属性回归](../../src/ui/Input.test.tsx)

**机器验证。** 沿用按钮的整表复算命令、宿主与社区样式表。默认与 Lmersive 的明暗四组中，每组检查 1,504 个输入框及对照控件的状态组合。普通容器、主聊天及原生设置行内均验证了文本、搜索、数字三种输入类型，两档高度，以及普通、错误、原生校验失败、禁用和禁用且错误等状态。三处的未迁移兄弟继续分别使用宿主外观、原聊天 32 像素高度和原设置行 26 像素高度。键盘聚焦后移入指针时保留焦点环、边框与底色。开启减少动态效果时，悬停状态下的过渡也为零。[浏览器样例及断言](../ui/style-probe/inputs.tsx.txt)

四组另用浏览器输入通道运行操作测试。受控搜索框可保留选区、按 Enter 确认并按 Escape 清空。数字框按上下方向键以步长 2 增减，范围、步长和必填校验生效，表单重置恢复初始值。中文合成与提交通过浏览器输入通道驱动，React 收到组合、输入和变更事件。组合期间单独派发带组合标记的 Enter，输入框和父表单均收到事件且默认行为保留。实际系统中文输入法候选窗中的确认键行为，仍由 Obsidian 展厅验收。

## 最小样例 · 单选下拉

单选项使用现有的字符串键和可见文字，包括用空字符串表示继承或服务默认值的场景。调用方把可见文字作为选项内容传入。触发器在列表首次挂载前即可显示所选文字。有效空字符串显示对应选项的文字，未选择或受控值清为 null 时显示调用方的占位文字。它复用共享按钮，ref 指向真实按钮，保留尺寸、类名、原生属性与事件。外部 label 可以关联触发器，列表通过已有文字或触发器获得名称。表单键、默认值、受控值和选择变更由 Base UI 处理。[实现](../../src/ui/Select.tsx) · [首次渲染回归](../../src/ui/Select.test.tsx)

列表使用所属子树的容器，非模态打开，关闭选中项与按钮的对齐。位置、方向键导航、选中以及关闭后的焦点恢复由库处理。选项收到输入法组合事件时交还给输入法，宿主 Esc 由已验证的作用域协调。触发按钮内的过长文字省略显示，列表内保留并换行。弹层显式指定文字、行高、背景、边框、阴影及层级，在所属窗口内，视图或 Modal 根限定两轴，祖先面板只在其实际裁剪的方向上收紧边界。组件把可见矩形交给 Base UI，由库决定方向、落点和实际可用宽高。列表读取定位器返回的像素尺寸。打开期间，祖先属性改变、滚动或尺寸变化会触发重新测量。[边界测量](../../src/ui/host/usePopupBoundary.ts)

**机器验证。** 用上面的整表命令加载相同的宿主 1.15.1 与 Lmersive 样式，默认与社区主题各测明暗两组。每组核对 48 个触发器状态样本，另运行 25 步交互检查，覆盖 320 × 320 视口及包含窄面板的 900 像素宽视口。验证了真实 Tab 焦点、鼠标与键盘选择、禁用项拒绝选择、Home/End 导航、选中与取消后的回焦，以及容器迟到期间保持收起、就绪后在所属容器展开。在 900 像素宽的窗口内，320 像素宽的滚动面板打开后缩到 210 像素，列表始终位于面板内。按钮移近下边缘时列表向上翻转。只裁剪一轴的行或列仍保留另一轴的空间。高 70 像素的面板内，30 像素触发器分别靠上、靠下时，剩余 40 像素均可完整显示一行选项文字。窗口从 900 缩到 750 像素、媒体查询让原先可溢出的祖先开始裁剪时，已打开的列表随之收窄。在带外层裁剪的模拟 Modal 内缩窄内容根，列表也随两层边界收紧。空键与非空键通过原生表单取值核对，禁用字段排除在表单数据之外。组合输入标记与兼容键码 229 均在收起按钮和已高亮选项上验证，Enter 默认行为保留，选中值维持原值。类型、文案快照与遗留统计均通过现有检查。[浏览器回归](../ui/style-probe/select.tsx.txt) · [复算入口](../ui/style-probe/run.sh)

**宿主实测。** 独立窗口中的单选下拉及真实中文输入法的可选候选分别记录在第 1、5 项。[实机记录](phase-2A-host.md)

## 最小样例 · 浮层

点击触发器可以直接复用共享按钮，也可以交给已有 React 元素渲染，保留该元素的 ref 和事件。调用方可用 React 的回调 ref 接收已有 DOM 元素，把当前元素或空值作为锚点传入，并独立控制打开状态。坐标和选区可通过一个真实上下文元素和读取矩形的函数提供。库根据所属视图的可见边界定位、翻转和管理焦点。浮层使用所属子树的 portal、非模态模式和既有 Esc 作用域。调用方可以传入外部可见文字的标识，带触发器时也可沿用触发器命名。悬停预览可通过库的打开与关闭焦点选项保留编辑器焦点。[实现](../../src/ui/Popover.tsx) · [首次渲染回归](../../src/ui/Popover.test.tsx)

**机器验证。** 同一套完整宿主与社区样式表在四种主题组合中各检查 16 个触发器状态，并逐步操作实际浮层。点击打开后，焦点进入首个操作。嵌套浮层收到第一次 Esc 后回焦到内层触发器，第二次 Esc 关闭外层并回焦到原按钮。普通外击关闭后焦点留在外部按钮，调用方也可取消一次外击请求。鼠标悬停时编辑器保留焦点及文字选区，组合输入中的 Esc 保留默认行为，普通 Esc 关闭预览。以已有元素定位、以坐标在面板边缘翻转，以及以所选文字的矩形定位均通过。选区定位前后为同一 Range。

保持打开请求时，外部锚点迟到后浮层在该元素处展开，替换元素后对齐新位置，移除元素后表面与键盘作用域随之释放，再次挂载也能恢复。在宽 300、高 135 像素的滚动区域中，内层触发器位于父浮层的可滚动表面。子浮层越过父浮层边缘后，操作文字完整可见，尺寸和位置仍服从原滚动区域的边界。[浏览器场景](../ui/style-probe/popover.tsx.txt) · [复算入口](../ui/style-probe/run.sh)

浮层共享下拉表面的字体、行高、配色、边框、阴影与层级。定位器约束可用空间，调用方设给表面的尺寸与原生事件保留。浏览器分别核对了宽 180 像素的自定义表面和超过视图宽高的表面。打开期间，外部按钮保持可交互，宿主滚动及 head 中的样式元素数量保持原值。卸载后表面引用、定位器和键盘作用域均已释放。

**宿主实测。** 跨窗定位、Modal 内浮层层级与系统输入法组合分别见第 1、2、5 项。[实机记录](phase-2A-host.md)

## 最小样例 · 菜单

阶段 0 识别出的技能添加菜单含三项动作。共享菜单允许调用方传入已有按钮、菜单项和子菜单，保留元素引用、原生事件、类名和可见标签的关联。Base UI 负责菜单角色、方向键导航、激活和回焦。父子菜单共用所属视图的非模态容器和裁剪边界，各自注册 Esc 作用域。输入法组合期间，确认候选文字的按键保留默认行为。六处由 Obsidian 创建的原生菜单继续沿用宿主实现。[菜单实现](../../src/ui/Menu.tsx) · [阶段 0 映射](../ui/migration-matrix.md)

**机器验证。** 服务端首次渲染保留一个有可见名称的触发按钮，所属容器就绪后才展开。浏览器对默认主题和 Lmersive 的明暗模式各核对 16 个触发器状态和 53 步交互。上下键移动，高亮后可向右进入子菜单、向左返回。Esc 先收当前层并回焦到相应触发器。Enter 和空格各激活一次动作，禁用项对键盘和指针都不执行，组合输入的 Enter 也不误选。外击后焦点留在外部按钮。[首次渲染回归](../../src/ui/Menu.test.tsx) · [交互与样式夹具](../ui/style-probe/menu.tsx.txt) · [复算入口](../ui/style-probe/run.sh)

父层在操作进行中改为禁用时，同一次 React 更新会移除菜单表面及其子孙，释放对应的键盘作用域。直接传给菜单的禁用状态和传给触发按钮的原生禁用属性都会生效。浏览器在三层展开、最深处的菜单项持焦时禁用整树，随后向旧位置点击并按 Enter，动作计数保持原值。重新启用后，受控菜单服从调用方当下的展开状态，非受控菜单等待用户再次打开。仍被单独禁用的分支和动作保持禁用。用键盘逐层进入后，默认逐层 Esc 回焦；调用方从代码同时打开多层时，也可以通过焦点引用为每层指定返回位置。

高亮项同时被指针悬停或按住时，菜单与单选列表分别核对了实际背景色；禁用项保持透明。旁边尚未迁移的可聚焦元素仍显示原有悬停和按下反馈。

子菜单允许越过可滚动的父菜单表面。测试先给它 340 像素宽的局部面板，再把视图外侧的裁剪容器收窄到 240 像素。两次定位都核对了实际边界和子项文字。真实 Obsidian 主窗、弹出窗、原生 Modal 及系统输入法候选窗由展厅验收。

## 开发用组件展厅

**机器验证。** 开发构建在命令面板注册“打开界面组件展厅”。重复执行命令会显示已打开的视图。视图顶端的“在原生弹窗中打开”会在 Obsidian 的 Modal 中挂载同一套控件。两个入口分别使用自己的内容根和键盘作用域。视图移动时沿用已验证的所属文档迁移逻辑。关闭视图时一并关闭从这里打开的弹窗；卸载插件时移除展厅视图。[开发入口](../../dev/gallery.tsx) · [展厅内容](../../dev/GalleryContent.tsx)

按钮表覆盖四种变体，各有 24、30 像素的可用与禁用状态。图标按钮通过一个可访问名称使用宿主提示。输入框有普通、错误、禁用及长文本样例；回车提交显示次数和最近内容。下拉、菜单和浮层提供禁用或嵌套样例，“窄栏模式”可将检查区域限制到 220 像素。操作次数和最近操作可以区分高亮、打开及真正激活。

外击和 Esc 分开验收。先打开普通浮层，点击“弹层外焦点测试区”，实际焦点应在这个可聚焦的外部目标。再用“测试外击回焦”打开浮层，点击说明下方的空行。该样例显式指定返回按钮，浮层应关闭，界面的“当前测试焦点”显示“外击回焦按钮”。在普通浮层和 Modal 内另按 Esc，观察各自的返回目标与剩余层级。

离线 Chromium 夹具从开发命令注册入口启动视图，在两个文档之间往返搬移打开着的浮层，打开原生弹窗的测试替身、依次关闭两层并卸载插件。两种外击均使用浏览器指针事件并核对实际焦点。还核对了输入法组合标志、兼容键码 229、普通回车和提交计数。真实 Obsidian 中的观测另见宿主实机记录。[离线复算](../ui/gallery-probe/run.sh) · [结构回归](../../src/ui/Gallery.test.tsx)

**开发与发布复算。** 运行 `npm run dev`，等首次构建完成后，在另一个终端把当前目录的 `main.js`、`manifest.json` 和 `styles.css` 复制到单独的测试包目录，然后停止开发监听。初版开发包包含内联源码映射，主文件 43,970,102 字节，SHA-256 为 `4d0360c3d43d8287ce60e352453173ce052d67fc3582752325a78dba94d32e36`。补测开发包主文件为 44,490,846 字节，SHA-256 为 `8d82396b8a48888855835a51450f83ce17301bd0dcc33db94a1502be09ff94de`。两版的样式、插件清单及发布 JS 逐字节相同。

**第 5 项的展厅补充。** 原下拉、菜单获取焦点时会结束输入框的拼音组合。补充样例使用 Base UI 可编辑候选、共享输入框及既有组合键处理，在输入焦点和候选高亮共存时观察库发出的真实选中回调。可运行 `sh docs/ui/gallery-probe/run.sh gallery-ime` 定向复算。组合标记与兼容键码 229 两种回车均保留候选，普通回车选中一次。临时移除共享按键保护可令组合标记分支误选，回归检查实际报错。新增的说明、候选和计数仅在开发展厅中可见。

停止开发监听后运行 `npm run build:release`。发布分支在编译期移除展厅导入；产物检查同时核对命令和视图标识，以及开发目录实际写进发布输出的字节数。发布 JavaScript 与加入展厅前逐字节一致，均为 5,843,863 字节，SHA-256 为 `99ddbf0f5e6df4e9f6327e076b01cb34a50266a4ccecbacfa85d434622a53a1c`。自动测试分别模拟残留一个命令标识和残留无标识的开发模块，两种发布均在写出产物前失败。生产文案和遗留统计继续通过原检查。[构建与断言](../../esbuild.config.mjs) · [反例测试](../../scripts/ui-gallery-build.test.mjs)

**手动验收清单。** 以下是路线图 §6.1 的五项原文，逐项执行结果见[实机记录](phase-2A-host.md)。

1. 弹出窗口：弹层出现在触发它的那个窗口里，位置正确，点击外部能关闭，关闭后焦点回到触发元素；把视图在主窗口和弹出窗口之间来回拖动后仍然正常。
2. `Modal` 里：弹层显示在弹窗之上，Esc 只关弹层、不关弹窗。
3. 默认主题和至少一个常用社区主题，明暗各看一遍：样例控件没有被宿主或主题的全局样式改写（多出来的阴影、内边距、高度、边框）。
4. 图标按钮悬停时只出现一个提示；列表、菜单这类容器悬停时不出现提示。
5. 中文输入法组合输入期间按回车，不会触发提交或选中。
