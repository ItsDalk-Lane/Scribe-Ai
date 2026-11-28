# 样式统计与消息正文基线

本页记录阶段 0.4 的实现快照。数据来自重构前的根目录 [styles.css](../../styles.css) 和生产 [src](../../src)；人工提供的 [设计变量](../scribe-tokens.css) 单独用于核对名称。行号指向此基线。

## 计数口径与结果

**机器验证**　解析样式表中 3,570 条声明，包含嵌套规则、条件规则、动画帧、同一行的多条声明。选择器、注释、字符串与 URL 不计为颜色或变量引用。属性按完整名称计数，每条声明一次；颜色和变量按值中实际出现的位置逐个计数，同一行可能命中多次。

| 指标 | 次数 | 取值范围 |
| --- | --- | --- |
| 固定色值 | 28 次、22 种写法 | 14 个十六进制、6 个 RGB 函数、8 个命名色（white 6、black 2）。覆盖回退色、遮罩、渐变、阴影以及 color-mix 中的字面量。 |
| 透明与继承颜色 | 89 / 4 | transparent 89 次；把透明色纳入固定颜色时合计 117 次。currentColor 4 次，取元素当前文字色。HSL/HSLA 0 次。 |
| 圆角 border-radius | 134 | 48 条全为数值；86 条用变量，其中 3 条还含固定数值。另有 4 条逻辑方向单角属性。 |
| 字号 font-size | 90 | 12 条全为数值；78 条用变量，其中 1 条含固定回退及偏移。另外 51 条 font 简写里，12 条显式写数字字号。 |
| 层级 z-index | 16 | 16 条全为整数，分布见下表。 |
| 声明提升 !important | 0 | 忽略注释与大小写，在声明值内计数。 |

下表按字面值列出全部固定色出现处。同一位置可以包含不同颜色。

| 值 | 次数 | 声明 |
| --- | --- | --- |
| `#008c61` | 1 | [L1182](../../styles.css#L1182) |
| `#0588ef` | 1 | [L1182](../../styles.css#L1182) |
| `rgb(255 255 255 / 25%)` | 1 | [L1482](../../styles.css#L1482) |
| `rgb(0 0 0 / 70%)` | 1 | [L1483](../../styles.css#L1483) |
| `white` | 6 | [L1484](../../styles.css#L1484)、[L1489](../../styles.css#L1489)、[L4746](../../styles.css#L4746)、[L4760](../../styles.css#L4760)、[L5198](../../styles.css#L5198)、[L5719](../../styles.css#L5719) |
| `rgb(0 0 0 / 90%)` | 1 | [L1488](../../styles.css#L1488) |
| `black` | 2 | [L1909](../../styles.css#L1909)、[L2060](../../styles.css#L2060) |
| `#278dcc` | 1 | [L2180](../../styles.css#L2180) |
| `#ad66e8` | 1 | [L2186](../../styles.css#L2186) |
| `#3fa65c` | 1 | [L2795](../../styles.css#L2795) |
| `#d9922e` | 1 | [L2799](../../styles.css#L2799) |
| `#00b96b` | 1 | [L4434](../../styles.css#L4434) |
| `#13c2c2` | 1 | [L4435](../../styles.css#L4435) |
| `#722ed1` | 1 | [L4436](../../styles.css#L4436) |
| `#6372bd` | 1 | [L4437](../../styles.css#L4437) |
| `#f18737` | 1 | [L4438](../../styles.css#L4438) |
| `#4384ff` | 1 | [L4738](../../styles.css#L4738) |
| `#697078` | 1 | [L4758](../../styles.css#L4758) |
| `#17813c` | 1 | [L4764](../../styles.css#L4764) |
| `rgb(255 255 255 / 18%)` | 1 | [L5066](../../styles.css#L5066) |
| `rgb(0 0 0 / 22%)` | 1 | [L5066](../../styles.css#L5066) |
| `rgb(0 0 0 / 34%)` | 1 | [L5066](../../styles.css#L5066) |

圆角、字号与层级按完整取值汇总。带变量的圆角与字号中另有尺寸常数，列在相应数值行之后。

| 属性 | 固定或混合取值 | 次数 | 声明 |
| --- | --- | --- | --- |
| `border-radius` | `12px` | 3 | [L445](../../styles.css#L445)、[L4801](../../styles.css#L4801)、[L5299](../../styles.css#L5299) |
| `border-radius` | `14px 14px 0 0` | 1 | [L483](../../styles.css#L483) |
| `border-radius` | `calc(var(--scribe-radius-control) + 4px)` | 1 | [L886](../../styles.css#L886) |
| `border-radius` | `999px` | 5 | [L1137](../../styles.css#L1137)、[L1181](../../styles.css#L1181)、[L4582](../../styles.css#L4582)、[L4713](../../styles.css#L4713)、[L5059](../../styles.css#L5059) |
| `border-radius` | `50%` | 16 | [L1210](../../styles.css#L1210)、[L1229](../../styles.css#L1229)、[L1272](../../styles.css#L1272)、[L1824](../../styles.css#L1824)、[L2057](../../styles.css#L2057)、[L2608](../../styles.css#L2608)、[L2785](../../styles.css#L2785)、[L3277](../../styles.css#L3277)、[L3792](../../styles.css#L3792)、[L4305](../../styles.css#L4305)、[L4472](../../styles.css#L4472)、[L4757](../../styles.css#L4757)、[L5177](../../styles.css#L5177)、[L5275](../../styles.css#L5275)、[L5679](../../styles.css#L5679)、[L5718](../../styles.css#L5718) |
| `border-radius` | `0` | 7 | [L1459](../../styles.css#L1459)、[L3169](../../styles.css#L3169)、[L3225](../../styles.css#L3225)、[L3312](../../styles.css#L3312)、[L5263](../../styles.css#L5263)、[L5269](../../styles.css#L5269)、[L5588](../../styles.css#L5588) |
| `border-radius` | `2px` | 2 | [L1666](../../styles.css#L1666)、[L4745](../../styles.css#L4745) |
| `border-radius` | `5px` | 1 | [L4737](../../styles.css#L4737) |
| `border-radius` | `1px` | 1 | [L4783](../../styles.css#L4783) |
| `border-radius` | `8px` | 7 | [L4841](../../styles.css#L4841)、[L5176](../../styles.css#L5176)、[L5178](../../styles.css#L5178)、[L5214](../../styles.css#L5214)、[L5262](../../styles.css#L5262)、[L5267](../../styles.css#L5267)、[L5317](../../styles.css#L5317) |
| `border-radius` | `var(--toggle-radius,24px)` | 1 | [L5196](../../styles.css#L5196) |
| `border-radius` | `var(--toggle-thumb-radius,24px)` | 1 | [L5198](../../styles.css#L5198) |
| `border-radius` | `3px` | 1 | [L5205](../../styles.css#L5205) |
| `border-radius` | `4px` | 1 | [L5254](../../styles.css#L5254) |
| `border-radius` | `100%` | 1 | [L5278](../../styles.css#L5278) |
| `border-radius` | `6px` | 1 | [L5382](../../styles.css#L5382) |
| `border-radius` | `10px` | 1 | [L5707](../../styles.css#L5707) |
| `font-size` | `10px` | 3 | [L606](../../styles.css#L606)、[L2828](../../styles.css#L2828)、[L2851](../../styles.css#L2851) |
| `font-size` | `30px` | 1 | [L696](../../styles.css#L696) |
| `font-size` | `calc(var(--font-text-size, 16px) - 2px)` | 1 | [L1902](../../styles.css#L1902) |
| `font-size` | `11px` | 5 | [L2670](../../styles.css#L2670)、[L2860](../../styles.css#L2860)、[L2921](../../styles.css#L2921)、[L2930](../../styles.css#L2930)、[L3004](../../styles.css#L3004) |
| `font-size` | `14px` | 3 | [L5176](../../styles.css#L5176)、[L5178](../../styles.css#L5178)、[L5214](../../styles.css#L5214) |
| `font` | `12px / 18px var(--font-interface)` | 2 | [L111](../../styles.css#L111)、[L195](../../styles.css#L195) |
| `font` | `14px / var(--scribe-compose-line-height, 20px) var(--font-interface)` | 2 | [L912](../../styles.css#L912)、[L5050](../../styles.css#L5050) |
| `font` | `12px / 20px var(--font-interface)` | 3 | [L1954](../../styles.css#L1954)、[L1995](../../styles.css#L1995)、[L2075](../../styles.css#L2075) |
| `font` | `11px / 16px var(--font-interface)` | 1 | [L2690](../../styles.css#L2690) |
| `font` | `12px / 17px var(--font-interface)` | 1 | [L2759](../../styles.css#L2759) |
| `font` | `11px / 18px var(--font-monospace)` | 2 | [L2953](../../styles.css#L2953)、[L2995](../../styles.css#L2995) |
| `font` | `11px / 18px var(--font-interface)` | 1 | [L2978](../../styles.css#L2978) |
| `z-index` | `6` | 5 | [L720](../../styles.css#L720)、[L2632](../../styles.css#L2632)、[L4790](../../styles.css#L4790)、[L5108](../../styles.css#L5108)、[L5293](../../styles.css#L5293) |
| `z-index` | `1` | 3 | [L773](../../styles.css#L773)、[L1026](../../styles.css#L1026)、[L1815](../../styles.css#L1815) |
| `z-index` | `3` | 2 | [L1004](../../styles.css#L1004)、[L1374](../../styles.css#L1374) |
| `z-index` | `2` | 2 | [L1304](../../styles.css#L1304)、[L1622](../../styles.css#L1622) |
| `z-index` | `5` | 1 | [L2065](../../styles.css#L2065) |
| `z-index` | `20` | 1 | [L4351](../../styles.css#L4351) |
| `z-index` | `4` | 1 | [L4675](../../styles.css#L4675) |
| `z-index` | `10` | 1 | [L5207](../../styles.css#L5207) |

逻辑单角分别为起始/结束两方向组合，四项各 1 条，均用宿主圆角变量。[L5596](../../styles.css#L5596)、[L5597](../../styles.css#L5597)

## 生产 TypeScript / TSX 内联样式

**机器验证**　按写入语句或 JSX 属性计，9 个文件共 23 处。JSX 的 style 属性 3 处、直接设置 element.style 属性 15 处、style.setProperty 调用 5 处。生产代码中 setCssStyles、setCssProps、cssText 和写入 style 属性字符串的调用均为 0。排除测试替身、内置技能的示例字符串、只读 getComputedStyle、国际化格式选项和 SVG 几何/绘制属性。

| 界面 | 类型及次数 | 作用 | 生产源码 |
| --- | --- | --- | --- |
| 设置 | DOM 1 | 截断选项变动时显示/隐藏长度设置行（display）。 | [L225](../../src/interaction/ServiceSettings.ts#L225) |
| 服务商图标 | DOM 1 | 品牌图标有指定颜色时将品牌数据写入 SVG 的 color。 | [L18](../../src/interaction/paintProviderIcon.ts#L18) |
| 轮次导航 | 变量 1、DOM 1 | 按视图边界写预览最大高度和沿纵向的起点。 | [L80](../../src/interaction/components/JumpNavigator.tsx#L80)、[L84](../../src/interaction/components/JumpNavigator.tsx#L84) |
| 选区操作条 | DOM 2、JSX 1 | 根据选区放置 left、top，以正文可用宽度限制 maxWidth。 | [L115](../../src/interaction/components/TranscriptSelection.tsx#L115)、[L116](../../src/interaction/components/TranscriptSelection.tsx#L116)、[L125](../../src/interaction/components/TranscriptSelection.tsx#L125) |
| 后台命令面板 | DOM 5 | 实测菜单及锚点后写 width、left、maxHeight、top、bottom，上下翻转时清除另一方向。 | [L420](../../src/interaction/components/BackgroundShellJobs.tsx#L420)、[L421](../../src/interaction/components/BackgroundShellJobs.tsx#L421)、[L426](../../src/interaction/components/BackgroundShellJobs.tsx#L426)、[L427](../../src/interaction/components/BackgroundShellJobs.tsx#L427)、[L428](../../src/interaction/components/BackgroundShellJobs.tsx#L428) |
| 用量弹层和上下文圆环 | DOM 5、JSX 1 | 写 left、width、top、bottom 与 maxHeight；把上下文使用率写入进度变量。 | [L70](../../src/interaction/components/MetricPopover.tsx#L70)、[L71](../../src/interaction/components/MetricPopover.tsx#L71)、[L83](../../src/interaction/components/MetricPopover.tsx#L83)、[L84](../../src/interaction/components/MetricPopover.tsx#L84)、[L85](../../src/interaction/components/MetricPopover.tsx#L85)、[L153](../../src/interaction/components/MetricPopover.tsx#L153) |
| 模型菜单 | 变量 3 | 实测窗口、触发器和文字方向后写模型菜单宽高、服务商列的可用宽度。 | [L86](../../src/interaction/components/ChatModelPicker.tsx#L86)、[L87](../../src/interaction/components/ChatModelPicker.tsx#L87)、[L92](../../src/interaction/components/ChatModelPicker.tsx#L92) |
| 输入区弹层 | 变量 1 | 根据视图及触发器边界写弹层可用高度。 | [L19](../../src/interaction/components/useComposerPopoverPosition.ts#L19) |
| 思考强度 | JSX 1 | 选项序号换算成 0–1 的轨道位置；只有一项时取 0.5。 | [L45](../../src/interaction/components/ThinkingSlider.tsx#L45) |

## 变量来源、作用域与读取

**机器验证**　CSS 声明 73 个不同自定义属性（带 -- 的名称），其中 66 个为插件前缀、7 个向宿主写入。var() 共读取 127 个名称、1,004 次，含嵌套回退。其中 55 个为宿主或主题名称，72 个为插件前缀；后者含以下 7 个运行时变量。动画锚点标识符 --scribe-subagent-toggle 出现在 anchor-name 等属性的值中，不计为变量。

| 运行时写入名 | JSX / DOM 写入 | 样式读取 |
| --- | --- | --- |
| `--scribe-composer-popover-height` | [L19](../../src/interaction/components/useComposerPopoverPosition.ts#L19) | [L5297](../../styles.css#L5297) |
| `--scribe-context-progress` | [L153](../../src/interaction/components/MetricPopover.tsx#L153) | [L2058](../../styles.css#L2058) |
| `--scribe-level-progress` | [L45](../../src/interaction/components/ThinkingSlider.tsx#L45) | [L1178](../../styles.css#L1178) |
| `--scribe-model-height` | [L87](../../src/interaction/components/ChatModelPicker.tsx#L87) | [L1011](../../styles.css#L1011)、[L1031](../../styles.css#L1031) |
| `--scribe-model-width` | [L86](../../src/interaction/components/ChatModelPicker.tsx#L86) | [L1010](../../styles.css#L1010) |
| `--scribe-preview-max-height` | [L80](../../src/interaction/components/JumpNavigator.tsx#L80) | [L1714](../../styles.css#L1714) |
| `--scribe-provider-width` | [L92](../../src/interaction/components/ChatModelPicker.tsx#L92) | [L1030](../../styles.css#L1030) |

**读代码推断**　人工变量表与现有 CSS 定义、读取重合的六个名称为 `--scribe-accent`, `--scribe-accent-hover`, `--scribe-border`, `--scribe-success`, `--scribe-surface`, `--scribe-warning`。人工表在 body 定义，现有组件、控件状态及其后代可以在更近的元素上重新赋值。核对同名项时要观察普通、悬停、按下、警告和禁用控件的最终计算值。[L9](../../styles.css#L9)、[L215](../../styles.css#L215)、[L285](../../styles.css#L285)、[L343](../../styles.css#L343)、[L352](../../styles.css#L352)

### 样式表定义的插件变量

每行列出这一名称的全部声明与取值。每个定位都在对应选择器或条件规则内；读取次数仅指根样式表中的 var()。

| 变量 | 定义值与位置 | 读取次数 |
| --- | --- | --- |
| `--scribe-accent` | `var(--interactive-accent)` [L258](../../styles.css#L258) | 17 |
| `--scribe-accent-active` | `color-mix(in srgb, var(--interactive-accent) 64%, var(--text-normal))` [L13](../../styles.css#L13)<br>`color-mix(in srgb, var(--scribe-accent-hover) 86%, var(--scribe-ink))` [L290](../../styles.css#L290)<br>`var(--scribe-accent-hover)` [L346](../../styles.css#L346)<br>`var(--scribe-accent)` [L356](../../styles.css#L356) | 1 |
| `--scribe-accent-hover` | `color-mix(in srgb, var(--interactive-accent) 82%, var(--text-normal))` [L12](../../styles.css#L12)<br>`var(--interactive-accent-hover, var(--scribe-accent))` [L289](../../styles.css#L289)<br>`color-mix(in srgb, var(--scribe-warning) 20%, var(--scribe-surface))` [L345](../../styles.css#L345)<br>`var(--scribe-accent)` [L355](../../styles.css#L355) | 5 |
| `--scribe-action-reveal` | `80ms ease` [L251](../../styles.css#L251) | 0 |
| `--scribe-active` | `color-mix(in srgb, var(--text-normal) 18%, transparent)` [L11](../../styles.css#L11)<br>`color-mix(in srgb, var(--text-normal) 18%, var(--scribe-tab-surface))` [L167](../../styles.css#L167)<br>`color-mix(in srgb, var(--scribe-ink) 16%, transparent)` [L288](../../styles.css#L288)<br>`var(--scribe-raised)` [L354](../../styles.css#L354)<br>`transparent` [L647](../../styles.css#L647)<br>`var(--scribe-hover)` [L1271](../../styles.css#L1271)<br>`transparent` [L1586](../../styles.css#L1586)<br>`transparent` [L1645](../../styles.css#L1645)<br>`var(--scribe-page)` [L1729](../../styles.css#L1729)<br>`inherit` [L1793](../../styles.css#L1793)<br>`transparent` [L2344](../../styles.css#L2344)<br>`var(--scribe-surface)` [L2553](../../styles.css#L2553)<br>`color-mix(in srgb, var(--scribe-ink) 12%, transparent)` [L2647](../../styles.css#L2647)<br>`color-mix(in srgb, var(--text-error) 18%, transparent)` [L2925](../../styles.css#L2925)<br>`transparent` [L3037](../../styles.css#L3037) | 4 |
| `--scribe-border` | `var(--background-modifier-border)` [L255](../../styles.css#L255) | 33 |
| `--scribe-capability-color` | `#00b96b` [L4434](../../styles.css#L4434)<br>`#13c2c2` [L4435](../../styles.css#L4435)<br>`#722ed1` [L4436](../../styles.css#L4436)<br>`#6372bd` [L4437](../../styles.css#L4437)<br>`#f18737` [L4438](../../styles.css#L4438) | 1 |
| `--scribe-chat-bottom-space` | `calc(var(--size-4-7, 28px) / 2)` [L671](../../styles.css#L671) | 1 |
| `--scribe-chat-gutter` | `clamp(var(--scribe-space-action), 4cqw, var(--scribe-space-section))` [L236](../../styles.css#L236) | 3 |
| `--scribe-chat-spin` | `none` [L390](../../styles.css#L390) | 3 |
| `--scribe-chat-width` | `min(56rem, calc(100cqw - 2 * var(--scribe-chat-gutter)))` [L237](../../styles.css#L237) | 9 |
| `--scribe-compose-line-height` | `24px` [L5031](../../styles.css#L5031) | 3 |
| `--scribe-control-motion` | `0s` [L386](../../styles.css#L386) | 5 |
| `--scribe-error` | `var(--text-error)` [L260](../../styles.css#L260) | 6 |
| `--scribe-height-compact` | `28px` [L229](../../styles.css#L229) | 5 |
| `--scribe-height-control` | `32px` [L230](../../styles.css#L230) | 2 |
| `--scribe-height-primary` | `36px` [L231](../../styles.css#L231) | 1 |
| `--scribe-hover` | `color-mix(in srgb, var(--text-normal) 10%, transparent)` [L10](../../styles.css#L10)<br>`color-mix(in srgb, var(--text-normal) 10%, var(--scribe-tab-surface))` [L166](../../styles.css#L166)<br>`var(--background-modifier-hover, color-mix(in srgb, var(--scribe-ink) 10%, transparent))` [L287](../../styles.css#L287)<br>`var(--scribe-raised)` [L353](../../styles.css#L353)<br>`transparent` [L646](../../styles.css#L646)<br>`var(--scribe-accent)` [L1270](../../styles.css#L1270)<br>`var(--scribe-raised)` [L1278](../../styles.css#L1278)<br>`transparent` [L1585](../../styles.css#L1585)<br>`transparent` [L1644](../../styles.css#L1644)<br>`var(--scribe-page)` [L1728](../../styles.css#L1728)<br>`inherit` [L1792](../../styles.css#L1792)<br>`transparent` [L2343](../../styles.css#L2343)<br>`var(--scribe-surface)` [L2552](../../styles.css#L2552)<br>`color-mix(in srgb, var(--scribe-ink) 7%, transparent)` [L2646](../../styles.css#L2646)<br>`var(--background-modifier-hover, color-mix(in srgb, var(--scribe-ink) 7%, transparent))` [L2692](../../styles.css#L2692)<br>`transparent` [L2767](../../styles.css#L2767)<br>`transparent` [L2778](../../styles.css#L2778)<br>`transparent` [L2900](../../styles.css#L2900)<br>`color-mix(in srgb, var(--text-error) 12%, transparent)` [L2924](../../styles.css#L2924)<br>`transparent` [L2980](../../styles.css#L2980)<br>`transparent` [L3036](../../styles.css#L3036) | 15 |
| `--scribe-ink` | `var(--text-normal)` [L256](../../styles.css#L256) | 27 |
| `--scribe-job-pulse` | `none` [L391](../../styles.css#L391) | 2 |
| `--scribe-level-position` | `calc(var(--scribe-thinking-thumb-radius) + (100% - var(--scribe-thinking-thumb-size)) * var(--scribe-level-progress))` [L1178](../../styles.css#L1178) | 2 |
| `--scribe-motion` | `100ms ease` [L250](../../styles.css#L250)<br>`0s` [L387](../../styles.css#L387) | 4 |
| `--scribe-muted` | `var(--text-muted)` [L257](../../styles.css#L257) | 35 |
| `--scribe-page` | `var(--background-primary)` [L252](../../styles.css#L252) | 16 |
| `--scribe-queue-inset` | `min(16px, 2.5cqw)` [L476](../../styles.css#L476) | 1 |
| `--scribe-queue-overlap` | `8px` [L477](../../styles.css#L477) | 2 |
| `--scribe-radius-card` | `var(--radius-m)` [L228](../../styles.css#L228) | 3 |
| `--scribe-radius-code` | `var(--radius-m)` [L227](../../styles.css#L227) | 1 |
| `--scribe-radius-compact` | `8px` [L225](../../styles.css#L225) | 12 |
| `--scribe-radius-control` | `12px` [L226](../../styles.css#L226) | 4 |
| `--scribe-radius-detail` | `4px` [L224](../../styles.css#L224) | 8 |
| `--scribe-rail-inset` | `var(--scribe-chat-gutter)` [L1763](../../styles.css#L1763) | 1 |
| `--scribe-raised` | `var(--background-primary-alt, var(--background-secondary))` [L254](../../styles.css#L254) | 11 |
| `--scribe-settings-row-height` | `34px` [L3191](../../styles.css#L3191) | 4 |
| `--scribe-shadow` | `var(--shadow-s)` [L262](../../styles.css#L262) | 8 |
| `--scribe-space-action` | `8px` [L233](../../styles.css#L233) | 27 |
| `--scribe-space-card` | `12px` [L234](../../styles.css#L234) | 6 |
| `--scribe-space-row` | `4px` [L232](../../styles.css#L232) | 16 |
| `--scribe-space-section` | `24px` [L235](../../styles.css#L235) | 8 |
| `--scribe-success` | `var(--text-success)` [L261](../../styles.css#L261) | 4 |
| `--scribe-surface` | `var(--background-secondary)` [L253](../../styles.css#L253) | 15 |
| `--scribe-tab-action-width` | `28px` [L63](../../styles.css#L63) | 1 |
| `--scribe-tab-surface` | `var(--background-primary)` [L85](../../styles.css#L85)<br>`color-mix(in srgb, var(--interactive-accent) 10%, var(--background-primary))` [L94](../../styles.css#L94) | 4 |
| `--scribe-tab-width` | `144px` [L62](../../styles.css#L62) | 2 |
| `--scribe-target-icon-gap` | `4px` [L5037](../../styles.css#L5037) | 3 |
| `--scribe-target-icon-width` | `12px` [L5036](../../styles.css#L5036) | 6 |
| `--scribe-thinking-thumb-radius` | `calc(var(--scribe-thinking-thumb-size) / 2)` [L1177](../../styles.css#L1177) | 2 |
| `--scribe-thinking-thumb-size` | `23px` [L1176](../../styles.css#L1176) | 4 |
| `--scribe-timeline-chevron-motion` | `120ms ease` [L246](../../styles.css#L246)<br>`0s` [L389](../../styles.css#L389) | 2 |
| `--scribe-timeline-command-height` | `256px` [L244](../../styles.css#L244) | 1 |
| `--scribe-timeline-detail-gap` | `6px` [L241](../../styles.css#L241) | 5 |
| `--scribe-timeline-icon` | `16px` [L242](../../styles.css#L242) | 3 |
| `--scribe-timeline-motion` | `140ms ease` [L245](../../styles.css#L245)<br>`0s` [L388](../../styles.css#L388) | 2 |
| `--scribe-timeline-row-gap` | `2px` [L239](../../styles.css#L239) | 6 |
| `--scribe-timeline-row-height` | `26px` [L238](../../styles.css#L238) | 3 |
| `--scribe-timeline-small-icon` | `14px` [L243](../../styles.css#L243) | 4 |
| `--scribe-timeline-turn-gap` | `16px` [L240](../../styles.css#L240) | 1 |
| `--scribe-turn-marker-width` | `calc(var(--scribe-timeline-icon) + var(--scribe-space-row))` [L1616](../../styles.css#L1616) | 2 |
| `--scribe-turn-preview-start` | `calc(var(--scribe-turn-marker-width) + var(--scribe-space-section))` [L1620](../../styles.css#L1620) | 2 |
| `--scribe-turn-rail-width` | `max(var(--scribe-turn-marker-width), calc(8px + var(--scribe-turn-tick-range)))` [L1619](../../styles.css#L1619) | 2 |
| `--scribe-turn-tick-range` | `clamp(0px, calc((100cqw - var(--scribe-chat-width)) / 2 - 12px), 20px)` [L1618](../../styles.css#L1618) | 2 |
| `--scribe-turn-tick-scale` | `1` [L1675](../../styles.css#L1675)<br>`.6` [L1684](../../styles.css#L1684)<br>`.4` [L1688](../../styles.css#L1688)<br>`.2` [L1692](../../styles.css#L1692) | 1 |
| `--scribe-type-body` | `calc(var(--font-text-size, 16px) - 2px) / 1.6` [L247](../../styles.css#L247) | 4 |
| `--scribe-type-caption` | `12px / 18px` [L249](../../styles.css#L249) | 17 |
| `--scribe-type-secondary` | `13px / 20px` [L248](../../styles.css#L248) | 11 |
| `--scribe-warning` | `var(--text-warning)` [L259](../../styles.css#L259) | 5 |

### 宿主名称

下表是实际被读取的全部非插件前缀名，列出出现次数与首个位置。是否由最低支持版默认主题提供，留给阶段 1 的默认主题导出逐名核对。源码分别使用 --text-warn 和 --text-warning。

| 名称 | 次数 | 首处 | 名称 | 次数 | 首处 |
| --- | --- | --- | --- | --- | --- |
| `--background-modifier-border` | 53 | [L255](../../styles.css#L255) | `--background-modifier-border-focus` | 1 | [L2357](../../styles.css#L2357) |
| `--background-modifier-border-hover` | 3 | [L5196](../../styles.css#L5196) | `--background-modifier-hover` | 17 | [L287](../../styles.css#L287) |
| `--background-primary` | 13 | [L71](../../styles.css#L71) | `--background-primary-alt` | 1 | [L254](../../styles.css#L254) |
| `--background-secondary` | 9 | [L253](../../styles.css#L253) | `--background-secondary-alt` | 1 | [L2542](../../styles.css#L2542) |
| `--color-green` | 3 | [L3550](../../styles.css#L3550) | `--color-orange` | 1 | [L2211](../../styles.css#L2211) |
| `--font-interface` | 38 | [L111](../../styles.css#L111) | `--font-medium` | 6 | [L2375](../../styles.css#L2375) |
| `--font-monospace` | 12 | [L1572](../../styles.css#L1572) | `--font-normal` | 2 | [L2391](../../styles.css#L2391) |
| `--font-semibold` | 5 | [L3212](../../styles.css#L3212) | `--font-text` | 1 | [L3373](../../styles.css#L3373) |
| `--font-text-size` | 2 | [L247](../../styles.css#L247) | `--font-ui-larger` | 1 | [L5232](../../styles.css#L5232) |
| `--font-ui-medium` | 4 | [L3374](../../styles.css#L3374) | `--font-ui-small` | 41 | [L462](../../styles.css#L462) |
| `--font-ui-smaller` | 33 | [L825](../../styles.css#L825) | `--icon-s` | 4 | [L4441](../../styles.css#L4441) |
| `--interactive-accent` | 27 | [L12](../../styles.css#L12) | `--interactive-accent-hover` | 1 | [L289](../../styles.css#L289) |
| `--interactive-normal` | 1 | [L4330](../../styles.css#L4330) | `--line-height-normal` | 2 | [L3429](../../styles.css#L3429) |
| `--link-color` | 1 | [L2417](../../styles.css#L2417) | `--radius-l` | 1 | [L5248](../../styles.css#L5248) |
| `--radius-m` | 41 | [L227](../../styles.css#L227) | `--radius-s` | 20 | [L89](../../styles.css#L89) |
| `--scrollbar-width` | 1 | [L5735](../../styles.css#L5735) | `--shadow-l` | 2 | [L4363](../../styles.css#L4363) |
| `--shadow-m` | 1 | [L4803](../../styles.css#L4803) | `--shadow-s` | 7 | [L262](../../styles.css#L262) |
| `--size-4-2` | 3 | [L5165](../../styles.css#L5165) | `--size-4-3` | 1 | [L5169](../../styles.css#L5169) |
| `--size-4-4` | 2 | [L5162](../../styles.css#L5162) | `--size-4-7` | 1 | [L671](../../styles.css#L671) |
| `--text-accent` | 3 | [L4035](../../styles.css#L4035) | `--text-error` | 22 | [L145](../../styles.css#L145) |
| `--text-faint` | 16 | [L616](../../styles.css#L616) | `--text-muted` | 83 | [L90](../../styles.css#L90) |
| `--text-normal` | 49 | [L10](../../styles.css#L10) | `--text-on-accent` | 7 | [L341](../../styles.css#L341) |
| `--text-success` | 5 | [L261](../../styles.css#L261) | `--text-warn` | 1 | [L3802](../../styles.css#L3802) |
| `--text-warning` | 5 | [L259](../../styles.css#L259) | `--titlebar-height` | 1 | [L3303](../../styles.css#L3303) |
| `--toggle-radius` | 1 | [L5196](../../styles.css#L5196) | `--toggle-s-border-width` | 3 | [L5196](../../styles.css#L5196) |
| `--toggle-s-thumb-height` | 2 | [L5196](../../styles.css#L5196) | `--toggle-s-thumb-width` | 2 | [L5198](../../styles.css#L5198) |
| `--toggle-s-width` | 3 | [L5196](../../styles.css#L5196) | `--toggle-thumb-color` | 2 | [L5198](../../styles.css#L5198) |
| `--toggle-thumb-radius` | 1 | [L5198](../../styles.css#L5198) |  |  |  |

宿主名称的局部覆写另有以下 7 种。宿主自身样式可消费这些值。

| 覆盖名 | 值和声明 | 局部用途 |
| --- | --- | --- |
| `--header-height` | `28px` [L58](../../styles.css#L58) | 主聊天宿主标题高度 |
| `--no-tooltip` | `initial` [L306](../../styles.css#L306)<br>`true` [L310](../../styles.css#L310) | 容器及子控件的悬停提示 |
| `--setting-items-background` | `transparent` [L3139](../../styles.css#L3139) | 原生设置分组的背景、边框或内边距 |
| `--setting-items-border-width` | `0px` [L3140](../../styles.css#L3140) | 原生设置分组的背景、边框或内边距 |
| `--setting-items-divider-width` | `0px` [L3141](../../styles.css#L3141) | 原生设置分组的背景、边框或内边距 |
| `--setting-items-padding-x` | `0px` [L3142](../../styles.css#L3142) | 原生设置分组的背景、边框或内边距 |
| `--setting-items-padding-y` | `0px` [L3143](../../styles.css#L3143) | 原生设置分组的背景、边框或内边距 |

## 动画、主题与宿主兼容

| 关键帧 | 效果 | 动画使用处 | 减少动态效果 |
| --- | --- | --- | --- |
| `scribe-chat-tab-spin` [L148](../../styles.css#L148) | 运行中的标签图标旋转一周 | [L137](../../styles.css#L137) | [L152](../../styles.css#L152) 单独关闭 |
| `scribe-chat-spin` [L2466](../../styles.css#L2466) | 旋转一周；用于任务、时间线、工具状态、获取模型 | [L436](../../styles.css#L436)、[L2203](../../styles.css#L2203)、[L2463](../../styles.css#L2463)、[L4306](../../styles.css#L4306) | [L384](../../styles.css#L384) 在聊天/恢复窗口令动画名为 none；[L4309](../../styles.css#L4309) 直接关闭模型获取旋转 |
| `scribe-job-pulse` [L2625](../../styles.css#L2625) | 后台任务在周期中点将不透明度降至 .55、缩放至 .82，再恢复 | [L2610](../../styles.css#L2610)、[L2791](../../styles.css#L2791) | [L384](../../styles.css#L384) 在聊天/恢复窗口令动画名为 none |

**读代码推断**　样式表没有 .theme-light、.theme-dark、特定社区主题类或版本号条件选择器。明暗色由主题变量和颜色混合求得；以下规则需要在原本适用的环境比较。

| 条件 | 实现及位置 |
| --- | --- |
| 社区主题悬停过淡 | 文件开头注释点名 Lmersive。带插件类的范围从文字色派生悬停/按压色，以 color-mix 混合；动作栏及设置按钮进一步定义对比状态。聊天根还优先采用宿主 hover 变量和本地回退。[L1](../../styles.css#L1)、[L9](../../styles.css#L9)、[L23](../../styles.css#L23)、[L285](../../styles.css#L285)、[L3565](../../styles.css#L3565) |
| 渲染器版本 | 原注释将 color-mix 依赖标为 Chromium 111+，并以 Obsidian 1.15 说明。项目 [清单](../../manifest.json#L5) 的最低版本是 1.11.4。仅此注释不能证明最低版本或独立窗口的表现。[L7](../../styles.css#L7) |
| 宿主 DOM 和原生提示 | 工作区按三种已注册视图的数据标记去除内边距，主聊天另调标题高度；ARIA 容器限制宿主 tooltip；原生设置分组展开宿主插槽；密钥选择器本体由外层触发按钮代理。[L51](../../styles.css#L51)、[L57](../../styles.css#L57)、[L294](../../styles.css#L294)、[L3138](../../styles.css#L3138)、[L3147](../../styles.css#L3147)、[L3153](../../styles.css#L3153)、[L3157](../../styles.css#L3157)、[L3761](../../styles.css#L3761) |
| 输入能力、减少动画及宽度 | 按是否支持悬停、减少动画、视口或容器宽度调整。实际条件块均可定位：[L152](../../styles.css#L152)、[L181](../../styles.css#L181)、[L384](../../styles.css#L384)、[L830](../../styles.css#L830)、[L1672](../../styles.css#L1672)、[L1673](../../styles.css#L1673)、[L2583](../../styles.css#L2583)、[L2735](../../styles.css#L2735)、[L2908](../../styles.css#L2908)、[L4087](../../styles.css#L4087)、[L4270](../../styles.css#L4270)、[L4309](../../styles.css#L4309)、[L4904](../../styles.css#L4904)、[L5202](../../styles.css#L5202)、[L5280](../../styles.css#L5280)、[L5283](../../styles.css#L5283)、[L5287](../../styles.css#L5287)、[L5768](../../styles.css#L5768)、[L5804](../../styles.css#L5804) |
| 渲染器特性 | 子助手浮层有绝对定位默认值，支持原生 anchor 时才使用锚点。WebKit 专有规则控制折行截断、折叠标记、进度条、跨行装饰。[L4788](../../styles.css#L4788)、[L4806](../../styles.css#L4806)、[L1745](../../styles.css#L1745)、[L1755](../../styles.css#L1755)、[L1810](../../styles.css#L1810)、[L1882](../../styles.css#L1882)、[L2145](../../styles.css#L2145)、[L2150](../../styles.css#L2150)、[L5060](../../styles.css#L5060)、[L5235](../../styles.css#L5235)、[L5243](../../styles.css#L5243)、[L5256](../../styles.css#L5256)、[L5756](../../styles.css#L5756) |

**待人工确认**　以上检查只覆盖源码条件；最低支持版、社区主题、亮暗主题、减少动态效果、触屏及独立窗口中的实际渲染需在宿主核对。

## 聊天 Markdown 的现有边界

**读代码推断**　React 为消息分块建立容器，Obsidian MarkdownRenderer 将宿主正文写入带 markdown-rendered 的节点。渲染后插件处理失效双链、可打开的笔记引用，并按入口决定是否增强媒体。普通回复、时间线文本及子助手报告使用媒体增强，用户原文、思考内容、计划预览、斜杠命令的进展小结和压缩摘要沿用关闭增强的入口。远程媒体点击后才打开预览或播放器。[L29](../../src/interaction/components/ChatMarkdown.tsx#L29)、[L41](../../src/interaction/components/ChatMarkdown.tsx#L41)、[L72](../../src/interaction/components/ChatMarkdown.tsx#L72)、[L89](../../src/interaction/components/ChatMarkdown.tsx#L89)、[L107](../../src/interaction/components/ChatMarkdown.tsx#L107)、[L112](../../src/interaction/components/ChatMarkdown.tsx#L112)；[L6](../../src/interaction/components/AnswerContent.tsx#L6)；[L132](../../src/interaction/components/ChatTurn.tsx#L132)、[L267](../../src/interaction/components/ChatTurn.tsx#L267)、[L270](../../src/interaction/components/ChatTurn.tsx#L270)、[L294](../../src/interaction/components/ChatTurn.tsx#L294)、[L333](../../src/interaction/components/ChatTurn.tsx#L333)、[L351](../../src/interaction/components/ChatTurn.tsx#L351)；[L33](../../src/interaction/components/ChatPlanCard.tsx#L33)；[L25](../../src/interaction/slashActions.tsx#L25)、[L1115](../../src/interaction/App.tsx#L1115)；[L110](../../src/interaction/renderChatMedia.ts#L110)

消息、思考、计划外层与正文增强涉及的已有规则如下。列出声明原值，分开标注正文、相邻排列、继承字体和交互状态。

| 范围 / 状态 | 选择器 | 已有声明 |
| --- | --- | --- |
| 轮次外框 [L1829](../../styles.css#L1829) | `.scribe-chat-run` | `display: flex`<br>`flex-direction: column`<br>`gap: var(--scribe-space-action)`<br>`min-width: 0` |
| 用户消息卡片 [L1836](../../styles.css#L1836) | `.scribe-chat-message.is-user` | `display: flex`<br>`flex-direction: column`<br>`align-items: flex-start`<br>`gap: 8px`<br>`min-width: 0`<br>`padding: 8px`<br>`border: 1px solid var(--scribe-border)`<br>`border-radius: var(--radius-m)`<br>`background: var(--scribe-hover)` |
| 用户原文继承字号、行高 [L1898](../../styles.css#L1898) | `.scribe-user-prompt` | `display: flow-root`<br>`width: 100%`<br>`min-width: 0`<br>`font-size: calc(var(--font-text-size, 16px) - 2px)`<br>`line-height: 1.6` |
| 可折叠原文处于收起状态 [L1906](../../styles.css#L1906) | `.scribe-user-prompt[data-clamped="true"]` | `max-block-size: 12lh`<br>`overflow: clip`<br>`mask-image: linear-gradient(to bottom, black 85%, transparent)` |
| 助手回复容器 [L1912](../../styles.css#L1912) | `.scribe-assistant-turn` | `display: flex`<br>`flex-direction: column`<br>`gap: var(--scribe-space-action)`<br>`min-width: 0` |
| 时间线 [L1919](../../styles.css#L1919) | `.scribe-chat-timeline` | `display: grid`<br>`gap: var(--scribe-timeline-row-gap)`<br>`min-width: 0` |
| 正文块与相邻时间线项 [L1925](../../styles.css#L1925) | `.scribe-chat-timeline > .scribe-answer-markdown + *, .scribe-chat-timeline > * + .scribe-answer-markdown` | `margin-block-start: calc(var(--scribe-space-action) - var(--scribe-timeline-row-gap))` |
| 时间线直接子回复 [L1930](../../styles.css#L1930) | `.scribe-chat-timeline > .scribe-answer-markdown` | `padding: var(--scribe-space-row)` |
| 直接子回复或思考容器继承字体 [L1934](../../styles.css#L1934) | `.scribe-chat-timeline > .scribe-answer-markdown, .scribe-turn-thinking` | `font: var(--scribe-type-body) var(--font-interface)` |
| 思考容器间距 [L1939](../../styles.css#L1939) | `.scribe-turn-thinking` | `padding-block: var(--scribe-timeline-detail-gap)` |
| 思考中的正文颜色 [L1943](../../styles.css#L1943) | `.scribe-turn-thinking .scribe-answer-markdown` | `color: var(--scribe-muted)` |
| 轮次过程展开内容 [L2016](../../styles.css#L2016) | `.scribe-turn-process > div` | `padding-block-start: var(--scribe-timeline-row-gap)` |
| 消息分块外层 [L2224](../../styles.css#L2224) | `.scribe-answer-markdown` | `display: flex`<br>`flex-direction: column`<br>`gap: var(--scribe-space-card)`<br>`min-width: 0`<br>`white-space: normal`<br>`overflow-wrap: anywhere` |
| 宿主渲染节点 [L2234](../../styles.css#L2234) | `.scribe-markdown-block` | `display: flow-root`<br>`min-width: 0` |
| 每块内首个子元素 [L2239](../../styles.css#L2239) | `.scribe-answer-markdown .scribe-markdown-block > :first-child` | `margin-block-start: 0` |
| 每块内最后子元素 [L2243](../../styles.css#L2243) | `.scribe-answer-markdown .scribe-markdown-block > :last-child` | `margin-block-end: 0` |
| 支持点击放大的正文图片 [L2247](../../styles.css#L2247) | `.scribe-chat-zoomable` | `max-width: 100%`<br>`cursor: zoom-in` |
| 音频和视频播放器 [L2282](../../styles.css#L2282) | `.scribe-chat-player` | `display: block`<br>`max-width: 100%`<br>`margin-block: 0.25em` |
| 视频额外高度限制 [L2288](../../styles.css#L2288) | `video.scribe-chat-player` | `max-height: 65vh` |
| 媒体加载错误 [L2292](../../styles.css#L2292) | `.scribe-chat-media-error` | `color: var(--text-error)`<br>`margin-inline-start: 0.4em` |
| 计划卡片 [L3961](../../styles.css#L3961) | `.scribe-task-card` | `flex: none`<br>`min-width: 0`<br>`max-height: 45%`<br>`overflow: auto`<br>`overflow-wrap: anywhere`<br>`padding: 8px 12px`<br>`border: 1px solid var(--background-modifier-border)`<br>`border-radius: var(--radius-m)` |
| 计划预览区域 [L3978](../../styles.css#L3978) | `.scribe-task-card-plan` | `max-height: 25vh`<br>`overflow: auto` |
| 子助手记录内的用户卡片 [L4951](../../styles.css#L4951) | `.scribe-subagent-log .scribe-chat-message.is-user` | `align-self: flex-end`<br>`max-inline-size: min(100%, max(65%, 21rem))` |

**读代码推断**　正文中的角色、链接与原生表单元素还会命中通用选择器。迁移时逐条保留现有边界。

| 实际范围 | 状态与样式 | 依据 |
| --- | --- | --- |
| 带插件类的节点及其后代 | 按钮、可点击图标、role=button/tab、tabindex=0 的过渡、普通和 CTA/警告悬停或按压、键盘焦点；增强图片也可能取得 role=button 与 tabindex=0。 | [L9](../../styles.css#L9)、[L17](../../styles.css#L17)、[L23](../../styles.css#L23)、[L28](../../styles.css#L28)、[L34](../../styles.css#L34)、[L39](../../styles.css#L39)、[L45](../../styles.css#L45)、[L152](../../src/interaction/renderChatMedia.ts#L152) |
| ARIA 容器及标题控件 | 通用 tooltip 规则明确排除 Markdown 节点内部；该规则会分别给匹配容器及直接子项设置宿主提示变量。 | [L294](../../styles.css#L294) |
| 聊天/历史的按钮、聊天下拉与文字输入 | 通用控件外观只在 button 分支排除正文内部。聊天下拉及聊天/历史 text 输入仍有该组尺寸、边框和字体；CTA/警告与禁用按钮另有规则。 | [L314](../../styles.css#L314)、[L330](../../styles.css#L330)、[L334](../../styles.css#L334)、[L338](../../styles.css#L338)、[L344](../../styles.css#L344)、[L352](../../styles.css#L352) |
| 正文内链接、表单控件以及 summary | 聊天根的过渡和 focus-visible 范围涵盖表单和折叠摘要；链接和可聚焦元素有轮廓。summary 的常态与 hover 设有自己的间距、字号、圆角和背景。 | [L360](../../styles.css#L360)、[L364](../../styles.css#L364)、[L369](../../styles.css#L369)、[L379](../../styles.css#L379) |
| 普通段落、标题、引用、表格、代码、列表及双链 | 按消息正文类查找，没有给这些标签逐种设置字形或色彩的规则。首末子项的 margin 及父级继承仍可生效。增强媒体链接有行为标记 scribe-chat-media-link，CSS 无同名规则；裸远程链接可取得宿主 external-link。 | [L2239](../../styles.css#L2239)、[L2243](../../styles.css#L2243)、[L73](../../src/interaction/renderChatMedia.ts#L73)、[L110](../../src/interaction/renderChatMedia.ts#L110) |
| 加载成功、点击、加载失败 | 本地图片替换链接后可缩放；媒体失败恢复链接并显示错误文本。音频/视频使用原生 controls，视频额外限高。 | [L2247](../../styles.css#L2247)、[L2282](../../styles.css#L2282)、[L2288](../../styles.css#L2288)、[L2292](../../styles.css#L2292)、[L29](../../src/interaction/renderChatMedia.ts#L29)、[L43](../../src/interaction/renderChatMedia.ts#L43)、[L110](../../src/interaction/renderChatMedia.ts#L110)、[L141](../../src/interaction/renderChatMedia.ts#L141)、[L152](../../src/interaction/renderChatMedia.ts#L152) |
| 其他渲染范围 | 聊天生成媒体卡及图片预览弹窗有各自尺寸规则；技能预览另有一条 markdown-rendered 限宽和断行。纯文本输出用 pre-wrap。它们由各自容器限定。 | [L2218](../../styles.css#L2218)、[L2252](../../styles.css#L2252)、[L2265](../../styles.css#L2265)、[L2276](../../styles.css#L2276)、[L2297](../../styles.css#L2297)、[L2302](../../styles.css#L2302)、[L5272](../../styles.css#L5272)、[L43](../../src/interaction/skills/skillDetails.tsx#L43) |

**待人工确认**　保留宿主渲染的首末间距、思考区文字对比度、收起原文的遮罩、嵌入的互动控件和媒体错误回退；需在真实聊天中对照实际主题、键盘状态和动态插入的图片。
