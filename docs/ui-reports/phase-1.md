# 阶段 1 · 设计变量与防回退检查

## 设计文件与交付样式

**机器验证。** 从独立工作树的人工输入副本迁入 7,456 个字节，SHA-256 为 `fb6f696c54b4caee8e166d09ff24ad7b9effb6f8dfde22aa76ca9a530e6c022b`。设计文件在主工作区的实际路径为 `docs/scribe-tokens.css`。遗留 CSS 的 143,851 个字节完整保留。新变量块在文件首部，空的原语区在末尾，现为 5,950 行、151,406 字节。构建仍只交付根样式表。[设计变量](../../styles.css#L1) · [原语样式区](../../styles.css#L5949)

## 设计变量逐项核对

**机器验证。** 设计块定义 56 个不同的插件变量，引用 31 个不同的宿主变量。未提供 `docs/ui/obsidian-vars.txt`。下表逐个标为未验证；“既有样式也读取”只说明分支起点的样式已经使用该名称。

| 宿主变量 | 既有样式也读取 | 最低支持版本默认主题 |
|---|---|---|
| `--background-modifier-active-hover` | 否 | 未验证，待人工提供清单 |
| `--background-modifier-border` | 是 | 未验证，待人工提供清单 |
| `--background-modifier-border-focus` | 是 | 未验证，待人工提供清单 |
| `--background-modifier-border-hover` | 是 | 未验证，待人工提供清单 |
| `--background-modifier-form-field` | 否 | 未验证，待人工提供清单 |
| `--background-modifier-hover` | 是 | 未验证，待人工提供清单 |
| `--background-primary` | 是 | 未验证，待人工提供清单 |
| `--background-secondary` | 是 | 未验证，待人工提供清单 |
| `--color-green` | 是 | 未验证，待人工提供清单 |
| `--color-orange` | 是 | 未验证，待人工提供清单 |
| `--cursor` | 否 | 未验证，待人工提供清单 |
| `--font-interface` | 是 | 未验证，待人工提供清单 |
| `--font-monospace` | 是 | 未验证，待人工提供清单 |
| `--font-ui-medium` | 是 | 未验证，待人工提供清单 |
| `--font-ui-small` | 是 | 未验证，待人工提供清单 |
| `--font-ui-smaller` | 是 | 未验证，待人工提供清单 |
| `--interactive-accent` | 是 | 未验证，待人工提供清单 |
| `--interactive-accent-hover` | 是 | 未验证，待人工提供清单 |
| `--interactive-hover` | 否 | 未验证，待人工提供清单 |
| `--interactive-normal` | 是 | 未验证，待人工提供清单 |
| `--layer-menu` | 否 | 未验证，待人工提供清单 |
| `--layer-tooltip` | 否 | 未验证，待人工提供清单 |
| `--shadow-l` | 是 | 未验证，待人工提供清单 |
| `--shadow-s` | 是 | 未验证，待人工提供清单 |
| `--text-error` | 是 | 未验证，待人工提供清单 |
| `--text-faint` | 是 | 未验证，待人工提供清单 |
| `--text-muted` | 是 | 未验证，待人工提供清单 |
| `--text-normal` | 是 | 未验证，待人工提供清单 |
| `--text-on-accent` | 是 | 未验证，待人工提供清单 |
| `--text-success` | 是 | 未验证，待人工提供清单 |
| `--text-warning` | 是 | 未验证，待人工提供清单 |

**读代码推断。** 与遗留 CSS 同名且已被读取的变量为 `--scribe-accent`、`--scribe-accent-hover`、`--scribe-border`、`--scribe-success`、`--scribe-surface`、`--scribe-warning`。应从实际控件所在的祖先、状态及弹层容器核对级联。

**待人工确认。** 主聊、侧聊、设置页和弹窗在明暗主题与社区主题下的像素表现，以及跨窗后继承的主题变量。源码比对证明旧规则字节一致，宿主中的视觉结果须另行验证。
