# 控件的 CSS 声明索引

机器验证。按原样式表的先后顺序，列出与清单类名或宿主控件元素有关的静态规则。每行链接可查看完整选择器、外层媒体或容器条件及其他声明。尺寸栏包括宽高、逻辑尺寸、内边距和字号，色彩栏保留边框和背景的复合声明。空栏表示该规则没有设置对应属性。变量取值、选择器优先级和继承仍由宿主浏览器求值。

| 样式行 | 选择器 | 尺寸与字形 | 圆角 | 颜色、边框与背景 |
|---|---|---|---|---|
| [L23](../../styles.css#L23) | `:is([class^="scribe-"], [class*=" scribe-"]):is(button, .clickable-icon, [role="button"], [role="tab"], [tabindex="0"]):not(.mod-cta, .mod-warning, .scribe-settings-tab, :disabled):hover, :is([class^="scribe-"], [class*=" scribe-"]) :is(button, .clickable-icon, [role="button"], [role="tab"], [tabindex="0"]):not(.mod-cta, .mod-warning, .scribe-settings-tab, :disabled):hover` | — | — | `background-color: var(--scribe-hover)` |
| [L28](../../styles.css#L28) | `:is([class^="scribe-"], [class*=" scribe-"]):is(button, .clickable-icon, [role="button"], [role="tab"], [tabindex="0"]):not(.mod-cta, .mod-warning, .scribe-settings-tab, :disabled):active, :is([class^="scribe-"], [class*=" scribe-"]) :is(button, .clickable-icon, [role="button"], [role="tab"], [tabindex="0"]):not(.mod-cta, .mod-warning, .scribe-settings-tab, :disabled):active` | — | — | `background-color: var(--scribe-active)` |
| [L34](../../styles.css#L34) | `:is([class^="scribe-"], [class*=" scribe-"]):is(button, [role="button"]):is(.mod-cta, .mod-warning):not(:disabled):hover, :is([class^="scribe-"], [class*=" scribe-"]) :is(button, [role="button"]):is(.mod-cta, .mod-warning):not(:disabled):hover` | — | — | `background-color: var(--scribe-accent-hover)` |
| [L39](../../styles.css#L39) | `:is([class^="scribe-"], [class*=" scribe-"]):is(button, [role="button"]):is(.mod-cta, .mod-warning):not(:disabled):active, :is([class^="scribe-"], [class*=" scribe-"]) :is(button, [role="button"]):is(.mod-cta, .mod-warning):not(:disabled):active` | — | — | `background-color: var(--scribe-accent-active)` |
| [L61](../../styles.css#L61) | `.scribe-chat-tab-strip` | `inline-size: 100%；min-inline-size: 0；padding: 0 8px 4px` | — | `background: var(--background-primary)` |
| [L74](../../styles.css#L74) | `.scribe-chat-tab-list, .scribe-chat-tab-item` | `min-inline-size: 0` | — | — |
| [L84](../../styles.css#L84) | `.scribe-chat-tab-item` | `inline-size: var(--scribe-tab-width)` | `border-radius: var(--radius-s)` | `color: var(--text-muted)` |
| [L93](../../styles.css#L93) | `.scribe-chat-tab-item[data-active]` | — | — | `background: var(--scribe-tab-surface)；color: var(--text-normal)` |
| [L100](../../styles.css#L100) | `.scribe-chat-tab-strip button` | `block-size: 28px；padding: 0 6px；font: 12px / 18px var(--font-interface)` | `border-radius: var(--radius-s)` | `border: 0；background: transparent；color: inherit` |
| [L119](../../styles.css#L119) | `button.scribe-chat-tab-select` | `min-inline-size: 0` | — | — |
| [L131](../../styles.css#L131) | `.scribe-chat-tab-select > .scribe-chat-icon` | `inline-size: 14px；block-size: 14px` | — | — |
| [L140](../../styles.css#L140) | `.scribe-chat-tab-item[data-status="attention"] .scribe-chat-tab-select > .scribe-chat-icon` | — | — | `color: var(--interactive-accent)` |
| [L144](../../styles.css#L144) | `.scribe-chat-tab-item[data-status="error"] .scribe-chat-tab-select > .scribe-chat-icon` | — | — | `color: var(--text-error)` |
| [L158](../../styles.css#L158) | `.scribe-chat-tab-strip :is(.scribe-chat-tab-action, .scribe-chat-tab-close)` | `inline-size: var(--scribe-tab-action-width)` | — | `color: var(--text-muted)` |
| [L165](../../styles.css#L165) | `.scribe-chat-tab-strip .scribe-chat-tab-close` | `inline-size: 24px；block-size: 24px` | — | `background: var(--scribe-tab-surface)` |
| [L176](../../styles.css#L176) | `.scribe-chat-tab-close .scribe-chat-icon` | `inline-size: 13px；block-size: 13px` | — | — |
| [L188](../../styles.css#L188) | `.scribe-chat-tab-strip .scribe-chat-tab-rename` | `inline-size: 100%；min-inline-size: 0；block-size: 28px；padding: 0 6px；font: 12px / 18px var(--font-interface)` | `border-radius: var(--radius-s)` | — |
| [L198](../../styles.css#L198) | `.scribe-chat-workspace` | `block-size: 100%` | — | — |
| [L205](../../styles.css#L205) | `.scribe-chat-tab-panel` | `min-block-size: 0；min-inline-size: 0` | — | — |
| [L265](../../styles.css#L265) | `.scribe-app` | `min-width: 0；height: 100%；font: var(--scribe-type-body) var(--font-interface)` | — | `background: var(--scribe-page)；color: var(--scribe-ink)` |
| [L279](../../styles.css#L279) | `.scribe-app :is(.scribe-chat-column, .scribe-chat-hero, .scribe-chat-recents, .scribe-task-input, .scribe-approval-view, .scribe-queued-messages, .scribe-task-card)` | `inline-size: min(100%, var(--scribe-chat-width))` | — | — |
| [L314](../../styles.css#L314) | `:is(.scribe-app, .scribe-history-panel) button:not(.scribe-markdown-block *), .scribe-app select, :is(.scribe-app, .scribe-history-panel) input[type="text"]` | `min-height: var(--scribe-height-control)；max-width: 100%；height: auto；padding: var(--scribe-space-row) var(--scribe-space-action)；font: var(--scribe-type-secondary) var(--font-interface)` | `border-radius: var(--scribe-radius-control)` | `border: 1px solid var(--scribe-border)；background-color: var(--scribe-raised)；color: var(--scribe-ink)` |
| [L330](../../styles.css#L330) | `.scribe-app select` | `padding-inline-end: var(--scribe-space-section)` | — | — |
| [L334](../../styles.css#L334) | `.scribe-app button:is(.mod-cta, .mod-warning)` | `min-height: var(--scribe-height-primary)` | — | — |
| [L338](../../styles.css#L338) | `.scribe-app button.mod-cta` | — | — | `border-color: transparent；background-color: var(--scribe-accent)；color: var(--text-on-accent)` |
| [L344](../../styles.css#L344) | `.scribe-app button.mod-warning` | — | — | `border-color: color-mix(in srgb, var(--scribe-warning) 35%, transparent)；background-color: color-mix(in srgb, var(--scribe-warning) 10%, var(--scribe-surface))；color: var(--scribe-ink)` |
| [L369](../../styles.css#L369) | `.scribe-app summary` | `min-height: var(--scribe-height-compact)；padding: var(--scribe-space-row) var(--scribe-space-action)；font: var(--scribe-type-secondary) var(--font-interface)` | `border-radius: var(--scribe-radius-compact)` | `color: var(--scribe-muted)` |
| [L379](../../styles.css#L379) | `.scribe-app summary:hover` | — | — | `background-color: var(--scribe-hover)；color: var(--scribe-ink)` |
| [L417](../../styles.css#L417) | `.scribe-chat-task-mark` | — | — | `color: var(--scribe-muted)` |
| [L425](../../styles.css#L425) | `.scribe-chat-task-mark .scribe-chat-icon` | `inline-size: 14px；block-size: 14px` | — | — |
| [L430](../../styles.css#L430) | `.scribe-chat-task-mark[data-status="completed"]` | — | — | `color: var(--scribe-success)` |
| [L434](../../styles.css#L434) | `.scribe-chat-task-mark[data-status="in_progress"]` | — | — | `color: var(--scribe-accent)` |
| [L439](../../styles.css#L439) | `.scribe-chat-task-mark[data-status="stopped"] .scribe-chat-icon svg` | — | — | `fill: currentColor` |
| [L443](../../styles.css#L443) | `.scribe-metric-panel[data-hide-heading]` | `padding: 8px 12px` | `border-radius: 12px` | — |
| [L448](../../styles.css#L448) | `.scribe-chat-task-list` | `padding: 0` | — | — |
| [L456](../../styles.css#L456) | `.scribe-chat-task-list > li` | `padding: 6px 4px；font: var(--font-ui-small) / 1.5 var(--font-interface)` | — | `color: var(--scribe-ink)` |
| [L470](../../styles.css#L470) | `.scribe-chat-task-list > li[data-status="completed"] > span:last-child` | — | — | `color: var(--scribe-muted)` |
| [L475](../../styles.css#L475) | `.scribe-app > .scribe-queued-messages` | `inline-size: max(0px, calc(var(--scribe-chat-width) - 2 * var(--scribe-queue-inset)))；padding-block-end: var(--scribe-queue-overlap)` | `border-radius: 14px 14px 0 0` | `border: 1px solid color-mix(in srgb, var(--scribe-border) 72%, transparent)；background: color-mix(in srgb, var(--scribe-surface) 65%, var(--scribe-page))` |
| [L491](../../styles.css#L491) | `.scribe-app button.scribe-queue-heading` | `width: 100%；height: 32px；padding: 0 10px` | `border-radius: var(--scribe-radius-card)` | `border: 0；background: transparent` |
| [L524](../../styles.css#L524) | `.scribe-queue-list` | `min-height: 0；max-height: 180px；padding: 0` | — | — |
| [L535](../../styles.css#L535) | `.scribe-queue-row` | `min-height: 34px；padding-block: 3px；padding-inline: 10px 4px；font: var(--scribe-type-secondary) var(--font-interface)` | — | — |
| [L560](../../styles.css#L560) | `.scribe-queue-image, .scribe-queue-file` | `height: 24px` | `border-radius: var(--scribe-radius-detail)` | `border: 0.5px solid var(--scribe-border)` |
| [L569](../../styles.css#L569) | `.scribe-queue-image` | `width: 24px` | — | — |
| [L574](../../styles.css#L574) | `.scribe-queue-file` | `min-width: 74px；max-width: 180px；padding-inline: 4px` | — | `background: var(--scribe-raised)；color: var(--scribe-muted)` |
| [L589](../../styles.css#L589) | `.scribe-queue-file-name, .scribe-queue-preview, .scribe-queue-status` | `min-width: 0` | — | — |
| [L615](../../styles.css#L615) | `.scribe-queue-status` | — | — | `color: var(--text-faint)` |
| [L619](../../styles.css#L619) | `.scribe-app textarea.scribe-queue-editor` | `min-width: 0；min-height: 28px；max-height: 96px；padding: 2px 4px；font: inherit` | `border-radius: var(--scribe-radius-detail)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)；color: var(--scribe-ink)` |
| [L641](../../styles.css#L641) | `.scribe-app button.scribe-compose-action.scribe-queue-action` | `width: clamp(24px, 8cqw, 28px)` | — | — |
| [L652](../../styles.css#L652) | `:is(.scribe-app, .scribe-history-panel) button.scribe-chat-icon-button` | `width: 28px；height: 28px；min-height: 28px；padding: 0` | `border-radius: var(--radius-m)` | `border: 0；background: transparent；color: var(--text-muted)` |
| [L674](../../styles.css#L674) | `.scribe-app[data-layout="conversation"]` | `padding-block-end: var(--scribe-chat-bottom-space, 0px)` | — | — |
| [L702](../../styles.css#L702) | `.scribe-chat-hero .scribe-chat-icon` | `width: 24px；height: 24px` | — | — |
| [L707](../../styles.css#L707) | `.scribe-chat-recents` | `padding: 24px 0 8px` | — | — |
| [L711](../../styles.css#L711) | `.scribe-chat-recents h2` | `font-size: var(--font-ui-small)` | — | `color: var(--scribe-muted)` |
| [L718](../../styles.css#L718) | `.scribe-history-panel` | `inline-size: min(320px, calc(100% - 16px))；max-block-size: min(400px, 42dvh)；padding: var(--scribe-space-action)；font: var(--scribe-type-secondary) var(--font-interface)` | `border-radius: var(--radius-m)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)；color: var(--scribe-ink)` |
| [L745](../../styles.css#L745) | `.scribe-history-panel button.scribe-history-archive-entry` | `width: 100%` | — | — |
| [L754](../../styles.css#L754) | `.scribe-conversation-list` | `padding: 0` | — | — |
| [L762](../../styles.css#L762) | `.scribe-conversation-list li` | `min-width: 0` | — | — |
| [L780](../../styles.css#L780) | `:is(.scribe-app, .scribe-history-panel) button.scribe-conversation-row` | `width: 100%；min-height: 36px；padding: 4px 8px` | `border-radius: var(--radius-m)` | `border: 0；background: transparent` |
| [L793](../../styles.css#L793) | `:is(.scribe-app, .scribe-history-panel) button.scribe-conversation-row[aria-current]` | — | — | `background: var(--scribe-hover)` |
| [L797](../../styles.css#L797) | `.scribe-conversation-row .scribe-chat-icon` | `width: 24px；height: 24px` | `border-radius: var(--radius-m)` | `background: var(--scribe-surface)；color: var(--scribe-muted)` |
| [L807](../../styles.css#L807) | `.scribe-conversation-row .scribe-chat-icon svg` | `width: 14px；height: 14px` | — | — |
| [L821](../../styles.css#L821) | `.scribe-conversation-row time` | `min-inline-size: calc(3 * var(--scribe-height-compact) + 2 * var(--scribe-space-row))；font-size: var(--font-ui-smaller)` | — | `color: var(--scribe-muted)` |
| [L847](../../styles.css#L847) | `:is(.scribe-app, .scribe-history-panel) button.scribe-conversation-delete:hover` | — | — | `color: var(--text-error)` |
| [L851](../../styles.css#L851) | `.scribe-conversation-editor` | `min-height: 36px；padding-inline: 4px` | — | — |
| [L861](../../styles.css#L861) | `:is(.scribe-app, .scribe-history-panel) .scribe-conversation-editor input` | `min-width: 0；min-height: 28px` | `border-radius: var(--radius-m)` | — |
| [L867](../../styles.css#L867) | `.scribe-chat-icon` | `width: 16px；height: 16px` | — | — |
| [L874](../../styles.css#L874) | `.scribe-chat-icon svg` | `width: 100%；height: 100%` | — | — |
| [L879](../../styles.css#L879) | `.scribe-task-input` | `min-width: 0` | `border-radius: calc(var(--scribe-radius-control) + 4px)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-raised)` |
| [L891](../../styles.css#L891) | `.scribe-compose-form` | `min-width: 0；padding: 8px 4px 4px` | — | — |
| [L899](../../styles.css#L899) | `.scribe-app textarea.scribe-input` | `width: 100%；min-height: 60px；max-height: 240px；padding: 0 8px；font: 14px / var(--scribe-compose-line-height, 20px) var(--font-interface)` | `border-radius: var(--radius-m)` | `border: 0；background: transparent；color: var(--text-normal)` |
| [L925](../../styles.css#L925) | `.scribe-input::placeholder` | — | — | `color: var(--text-faint)` |
| [L936](../../styles.css#L936) | `.scribe-compose-toolbar` | `min-width: 0；padding-inline: 4px` | — | — |
| [L941](../../styles.css#L941) | `.scribe-compose-submit` | `min-inline-size: 0` | — | — |
| [L946](../../styles.css#L946) | `.scribe-chat-model-picker` | `inline-size: max-content；min-inline-size: 0；max-inline-size: 240px` | — | — |
| [L953](../../styles.css#L953) | `.scribe-app button.scribe-compose-model` | `inline-size: 100%；min-width: 0；min-height: 28px；height: 28px；padding: 0 4px；font-size: var(--font-ui-small)` | `border-radius: var(--radius-m)` | `border: 0；background-color: transparent；color: var(--text-muted)` |
| [L971](../../styles.css#L971) | `.scribe-compose-model > span:first-child, .scribe-chat-model-options button > span:first-child, .scribe-chat-provider-row button > span:nth-child(2)` | `min-width: 0` | — | — |
| [L993](../../styles.css#L993) | `.scribe-compose-model .scribe-chat-icon` | `width: 12px；height: 12px` | — | — |
| [L1002](../../styles.css#L1002) | `.scribe-chat-model-panel` | `inline-size: min(19rem, var(--scribe-model-width, 80cqw))；max-block-size: min(360px, var(--scribe-model-height, 50dvh))` | `border-radius: var(--radius-m)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)` |
| [L1018](../../styles.css#L1018) | `.scribe-chat-provider-row` | `padding: 3px` | — | `border-block-end: 1px solid var(--scribe-border)` |
| [L1024](../../styles.css#L1024) | `.scribe-chat-provider-options` | `inline-size: min(210px, var(--scribe-provider-width))；max-block-size: min(295px, var(--scribe-model-height))；padding: 4px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)` |
| [L1046](../../styles.css#L1046) | `.scribe-chat-model-panel[data-provider-side="inside"] .scribe-chat-provider-options` | `inline-size: auto` | — | — |
| [L1062](../../styles.css#L1062) | `.scribe-chat-provider-icon svg` | `width: 16px；height: 16px` | — | — |
| [L1067](../../styles.css#L1067) | `.scribe-chat-model-body` | `min-height: 0` | — | — |
| [L1073](../../styles.css#L1073) | `.scribe-chat-model-search` | `padding: 6px 8px 2px；font-size: var(--font-ui-smaller)` | — | `color: var(--scribe-muted)` |
| [L1086](../../styles.css#L1086) | `.scribe-chat-model-search .scribe-chat-icon` | `width: 13px；height: 13px` | — | — |
| [L1092](../../styles.css#L1092) | `.scribe-app .scribe-chat-model-search input` | `min-width: 0；width: 100%；height: 28px；padding: 0 3px；font-size: var(--font-ui-smaller)` | — | `border: 0；background: transparent` |
| [L1103](../../styles.css#L1103) | `.scribe-chat-model-options` | `padding: 4px` | — | — |
| [L1107](../../styles.css#L1107) | `.scribe-chat-model-options p` | `padding: 6px 8px；font-size: var(--font-ui-smaller)` | — | `color: var(--scribe-muted)` |
| [L1114](../../styles.css#L1114) | `.scribe-app :is(.scribe-chat-model-options, .scribe-chat-provider-row) button` | `width: 100%；min-height: 32px；padding: 3px 8px` | `border-radius: var(--radius-s)` | `border: 0；background: transparent` |
| [L1128](../../styles.css#L1128) | `.scribe-app :is(.scribe-chat-model-options, .scribe-chat-provider-row) button > .scribe-chat-icon:last-child` | `width: 13px；height: 13px` | — | — |
| [L1134](../../styles.css#L1134) | `.scribe-chat-model-options small` | `padding-inline: 5px；font-size: var(--font-ui-smaller)` | `border-radius: 999px` | `background: var(--scribe-hover)；color: var(--scribe-muted)` |
| [L1143](../../styles.css#L1143) | `.scribe-app :is(.scribe-chat-model-options, .scribe-chat-provider-options) button[aria-current="true"]` | — | — | `color: var(--scribe-accent)` |
| [L1152](../../styles.css#L1152) | `.scribe-thinking-card-slider` | `padding: 8px 11px 12px` | — | `border-block-start: 1px solid var(--scribe-border)` |
| [L1175](../../styles.css#L1175) | `.scribe-thinking-track` | `height: 21px` | `border-radius: 999px` | `background: linear-gradient(to right, #008c61, #0588ef) left / var(--scribe-level-position) 100% no-repeat var(--background-modifier-border)` |
| [L1235](../../styles.css#L1235) | `.scribe-app button.scribe-compose-action, .scribe-app button.scribe-context-chip-remove, .scribe-app .scribe-context-popover button` | `padding: 0` | `border-radius: var(--radius-m)` | `border: 0；background-color: transparent；color: var(--text-muted)` |
| [L1249](../../styles.css#L1249) | `.scribe-app button.scribe-compose-action` | `width: 28px；min-height: 28px；height: 28px` | — | — |
| [L1256](../../styles.css#L1256) | `.scribe-app button.scribe-compose-queue-resume` | `width: auto；padding-inline: 8px；font-size: var(--font-ui-small)` | — | — |
| [L1263](../../styles.css#L1263) | `.scribe-app button:is(.scribe-compose-action, .scribe-context-chip-remove):not(.scribe-compose-primary, :disabled):hover, .scribe-app .scribe-context-popover button:not(:disabled):hover` | — | — | `background-color: var(--background-modifier-hover)；color: var(--text-normal)` |
| [L1269](../../styles.css#L1269) | `.scribe-app button.scribe-compose-primary` | — | `border-radius: 50%` | `background-color: var(--scribe-hover)；color: var(--text-on-accent)` |
| [L1277](../../styles.css#L1277) | `.scribe-app button.scribe-compose-primary:disabled` | — | — | `border: 1px solid var(--scribe-border)；color: var(--scribe-muted)` |
| [L1284](../../styles.css#L1284) | `.scribe-compose-primary[type="button"] .scribe-chat-icon` | `width: 12px；height: 12px` | — | — |
| [L1289](../../styles.css#L1289) | `.scribe-compose-primary[type="button"] svg` | — | — | `fill: currentColor` |
| [L1298](../../styles.css#L1298) | `.scribe-app button.scribe-compose-execution[data-full-access]` | — | — | `color: var(--scribe-warning)` |
| [L1302](../../styles.css#L1302) | `.scribe-context-popover` | `width: max-content；max-width: min(19rem, calc(var(--scribe-chat-width) - 20px))；max-height: min(22rem, 42dvh)；padding: 4px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)；background: var(--background-primary)` |
| [L1320](../../styles.css#L1320) | `.scribe-app .scribe-context-popover button` | `min-width: 0；min-height: 32px；padding: 4px 8px` | — | `color: var(--text-normal)` |
| [L1337](../../styles.css#L1337) | `.scribe-reference-search` | `padding-block-end: 4px` | — | — |
| [L1344](../../styles.css#L1344) | `.scribe-reference-search input` | `min-width: 0` | — | — |
| [L1349](../../styles.css#L1349) | `.scribe-reference-menu [role="listbox"]` | `min-height: 0` | — | — |
| [L1354](../../styles.css#L1354) | `.scribe-app .scribe-reference-menu button[role="option"]` | `width: 100%` | — | — |
| [L1359](../../styles.css#L1359) | `.scribe-app .scribe-reference-menu button[aria-selected="true"]` | — | — | `background-color: var(--background-modifier-hover)` |
| [L1363](../../styles.css#L1363) | `.scribe-reference-menu [role="option"] :is(span:not(.scribe-chat-icon), small)` | `min-width: 0` | — | — |
| [L1369](../../styles.css#L1369) | `.scribe-reference-menu [role="option"] small` | — | — | `color: var(--text-muted)` |
| [L1373](../../styles.css#L1373) | `.scribe-context-popover.scribe-execution-menu` | `inline-size: min(18rem, calc(var(--scribe-chat-width) - 48px))` | — | — |
| [L1378](../../styles.css#L1378) | `.scribe-app .scribe-execution-menu button` | `padding-block: 6px` | — | — |
| [L1399](../../styles.css#L1399) | `.scribe-context-chips` | `max-height: 9rem；padding: 0 4px 2px` | — | — |
| [L1410](../../styles.css#L1410) | `.scribe-context-chip` | `min-width: 0；max-width: 100%；padding-inline-start: 6px；font: var(--font-ui-smaller) / 20px var(--font-interface)` | `border-radius: var(--radius-s)` | `border: 1px solid var(--background-modifier-border)；background: var(--background-secondary)；color: var(--text-muted)` |
| [L1436](../../styles.css#L1436) | `.scribe-context-chip .scribe-chat-icon` | `width: 12px；height: 12px` | — | — |
| [L1441](../../styles.css#L1441) | `.scribe-app button.scribe-context-chip-remove` | `width: 20px；min-height: 20px；height: 20px` | — | — |
| [L1448](../../styles.css#L1448) | `.scribe-context-chip.has-thumbnail` | `padding: 0` | — | — |
| [L1454](../../styles.css#L1454) | `.scribe-app button.scribe-pasted-image-button` | `width: 64px；height: 64px；padding: 0` | `border-radius: 0` | `border: 0；background: transparent` |
| [L1468](../../styles.css#L1468) | `.scribe-pasted-image-button img` | `width: 100%；height: 100%` | — | — |
| [L1475](../../styles.css#L1475) | `.scribe-app .scribe-context-chip.has-thumbnail > .scribe-context-chip-remove` | `width: 24px；min-height: 24px；height: 24px` | — | `border: 1px solid rgb(255 255 255 / 25%)；background: rgb(0 0 0 / 70%)；color: white` |
| [L1487](../../styles.css#L1487) | `.scribe-app .scribe-context-chip.has-thumbnail > .scribe-context-chip-remove:not(:disabled):hover` | — | — | `background: rgb(0 0 0 / 90%)；color: white` |
| [L1496](../../styles.css#L1496) | `.scribe-selection-preview` | `min-width: 0` | — | — |
| [L1501](../../styles.css#L1501) | `.scribe-context-chip.is-open` | `width: 100%` | — | — |
| [L1505](../../styles.css#L1505) | `.scribe-app .scribe-selection-preview > summary` | `min-height: 20px；padding: 0 4px 0 0；font: inherit` | — | `color: inherit` |
| [L1524](../../styles.css#L1524) | `.scribe-app .scribe-selection-preview pre` | `max-height: 4rem` | — | — |
| [L1529](../../styles.css#L1529) | `.scribe-compose-form > .scribe-chat-error` | `padding-inline: 8px` | — | — |
| [L1533](../../styles.css#L1533) | `.scribe-context-path` | `min-width: 0；padding: 4px 8px 8px；font-size: var(--font-ui-small)` | — | `color: var(--text-muted)` |
| [L1544](../../styles.css#L1544) | `.scribe-context-path input` | `min-width: 0` | — | — |
| [L1548](../../styles.css#L1548) | `.scribe-app .scribe-context-path button` | — | — | `border: 1px solid var(--background-modifier-border)` |
| [L1575](../../styles.css#L1575) | `.scribe-execution-view` | `min-height: 0；min-width: 0` | — | — |
| [L1584](../../styles.css#L1584) | `.scribe-chat-scroll` | `min-height: 0` | — | — |
| [L1598](../../styles.css#L1598) | `.scribe-chat-column` | `min-width: 0；padding-block-end: var(--scribe-space-card)` | — | — |
| [L1608](../../styles.css#L1608) | `.scribe-chat-loading` | `padding: 24px 4px` | — | `color: var(--scribe-muted)` |
| [L1615](../../styles.css#L1615) | `.scribe-turn-navigator` | `block-size: max-content；max-block-size: calc(100% - 2 * var(--scribe-space-action))` | — | — |
| [L1631](../../styles.css#L1631) | `.scribe-turn-nav-items` | `inline-size: var(--scribe-turn-rail-width)；min-block-size: 0；max-block-size: min(20rem, 48dvh)；padding: 0` | — | — |
| [L1643](../../styles.css#L1643) | `.scribe-app button.scribe-turn-marker` | `inline-size: 100%；min-height: 10px；padding: 0；padding-inline-start: 2px` | `border-radius: var(--scribe-radius-detail)` | `border: 0；background: transparent` |
| [L1678](../../styles.css#L1678) | `.scribe-turn-navigator:hover .scribe-turn-nav-items > li[data-previewed] .scribe-turn-tick` | — | — | `background: var(--scribe-ink)` |
| [L1701](../../styles.css#L1701) | `.scribe-turn-marker:is(:hover, :focus-visible) .scribe-turn-tick` | — | — | `background: var(--scribe-ink)` |
| [L1706](../../styles.css#L1706) | `.scribe-turn-preview` | `inline-size: 320px` | — | — |
| [L1713](../../styles.css#L1713) | `.scribe-turn-preview > :first-child` | `max-block-size: var(--scribe-preview-max-height)` | — | — |
| [L1719](../../styles.css#L1719) | `.scribe-turn-preview::before` | `inline-size: calc(var(--scribe-turn-preview-start) - var(--scribe-turn-rail-width))` | — | — |
| [L1727](../../styles.css#L1727) | `.scribe-app button.scribe-turn-preview-action` | `inline-size: 100%；padding: var(--scribe-space-action)` | `border-radius: var(--scribe-radius-control)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)` |
| [L1753](../../styles.css#L1753) | `.scribe-turn-preview-action > span` | `font: var(--scribe-type-secondary) var(--font-interface)` | — | — |
| [L1758](../../styles.css#L1758) | `.scribe-turn-preview .scribe-turn-preview-reply` | — | — | `color: var(--scribe-muted)` |
| [L1769](../../styles.css#L1769) | `.scribe-app .scribe-turn-navigator[data-compact] button.scribe-turn-nav-toggle` | `inline-size: var(--scribe-height-control)；padding: 0` | — | `background-color: var(--scribe-page)` |
| [L1777](../../styles.css#L1777) | `.scribe-turn-navigator[data-compact] .scribe-turn-nav-items` | `inline-size: min(20rem, var(--scribe-chat-width))；padding: var(--scribe-space-row)` | `border-radius: var(--scribe-radius-compact)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)` |
| [L1791](../../styles.css#L1791) | `.scribe-app .scribe-turn-navigator[data-compact] button.scribe-turn-marker` | `min-height: var(--scribe-space-section)；padding: var(--scribe-space-row)` | — | — |
| [L1813](../../styles.css#L1813) | `.scribe-app button.scribe-chat-jump` | `width: 32px；height: 32px；padding: 0` | `border-radius: 50%` | `background: var(--scribe-page)` |
| [L1829](../../styles.css#L1829) | `.scribe-chat-run` | `min-width: 0` | — | — |
| [L1836](../../styles.css#L1836) | `.scribe-chat-message.is-user` | `min-width: 0；padding: 8px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-hover)` |
| [L1848](../../styles.css#L1848) | `.scribe-message-context` | `width: 100%；padding: 0` | — | — |
| [L1858](../../styles.css#L1858) | `.scribe-message-context li` | `min-width: 0；max-width: 100%` | — | — |
| [L1867](../../styles.css#L1867) | `.scribe-app .scribe-message-chip` | `min-height: 0；max-width: 100%；padding: 1px 6px；font: var(--scribe-type-caption) var(--font-interface)` | `border-radius: var(--radius-s)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)；color: var(--scribe-muted)` |
| [L1892](../../styles.css#L1892) | `.scribe-message-chip .scribe-chat-icon, .scribe-message-chip svg` | `width: 12px；height: 12px` | — | — |
| [L1912](../../styles.css#L1912) | `.scribe-assistant-turn` | `min-width: 0` | — | — |
| [L1919](../../styles.css#L1919) | `.scribe-chat-timeline` | `min-width: 0` | — | — |
| [L1930](../../styles.css#L1930) | `.scribe-chat-timeline > .scribe-answer-markdown` | `padding: var(--scribe-space-row)` | — | — |
| [L1934](../../styles.css#L1934) | `.scribe-chat-timeline > .scribe-answer-markdown, .scribe-turn-thinking` | `font: var(--scribe-type-body) var(--font-interface)` | — | — |
| [L1947](../../styles.css#L1947) | `.scribe-message-actions` | `min-width: 0；max-width: 100%；font: 12px / 20px var(--font-interface)` | — | `color: var(--text-muted)` |
| [L1967](../../styles.css#L1967) | `.scribe-message-actions time` | `padding-inline: 3px` | — | — |
| [L1973](../../styles.css#L1973) | `.scribe-app button.scribe-expand-message, .scribe-app button.scribe-tool-more` | `min-height: var(--scribe-space-section)；padding: 2px var(--scribe-space-row)；font: var(--scribe-type-caption) var(--font-interface)` | `border-radius: var(--radius-s)` | `border: 0；background: transparent；color: var(--scribe-muted)` |
| [L1984](../../styles.css#L1984) | `.scribe-app button:is(.scribe-message-action, .scribe-process-summary, .scribe-metric-label)` | `min-width: 0；min-height: 0；padding: 1px 8px；font: 12px / 20px var(--font-interface)` | `border-radius: var(--radius-s)` | `border: 0；background: transparent；color: var(--text-muted)` |
| [L2000](../../styles.css#L2000) | `.scribe-app button:is(.scribe-message-action, .scribe-process-summary, .scribe-metric-label):not(:disabled):is(:hover, [aria-expanded="true"])` | — | — | `background: var(--background-modifier-hover)；color: var(--text-normal)` |
| [L2005](../../styles.css#L2005) | `.scribe-app button:is(.scribe-process-summary, .scribe-metric-label) > span:last-child` | `min-width: 0` | — | — |
| [L2011](../../styles.css#L2011) | `.scribe-app button.scribe-process-summary` | `width: 100%` | — | — |
| [L2016](../../styles.css#L2016) | `.scribe-turn-process > div` | `padding-block-start: var(--scribe-timeline-row-gap)` | — | — |
| [L2020](../../styles.css#L2020) | `.scribe-app :is(.scribe-message-action, .scribe-process-summary, .scribe-metric-label) .scribe-chat-icon` | `width: 14px；height: 14px` | — | — |
| [L2025](../../styles.css#L2025) | `.scribe-metric-anchor` | `min-width: 0` | — | — |
| [L2031](../../styles.css#L2031) | `.scribe-app button.scribe-metric-label` | `max-width: 100%` | — | `color: var(--text-faint, var(--text-muted))` |
| [L2037](../../styles.css#L2037) | `.scribe-app .scribe-composer-context button.scribe-metric-label` | `block-size: var(--scribe-height-compact)；padding-block: 0；padding-inline: 5px；font-size: var(--font-ui-small)` | — | — |
| [L2044](../../styles.css#L2044) | `.scribe-app button.scribe-metric-label:not(:disabled):is(:hover, [aria-expanded="true"])` | — | — | `color: var(--text-muted)` |
| [L2063](../../styles.css#L2063) | `.scribe-metric-panel` | `padding: 12px；font: 12px / 20px var(--font-interface)` | `border-radius: var(--radius-m)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-surface)；color: var(--text-muted)` |
| [L2090](../../styles.css#L2090) | `.scribe-metric-panel header` | `padding-block-end: 6px` | — | `border-block-end: 1px solid var(--scribe-border)；color: var(--text-normal)` |
| [L2106](../../styles.css#L2106) | `.scribe-metric-panel header .scribe-chat-icon` | `width: 14px；height: 14px` | — | — |
| [L2119](../../styles.css#L2119) | `.scribe-metric-panel dd` | `min-width: 0` | — | — |
| [L2137](../../styles.css#L2137) | `.scribe-context-progress` | `width: 100%；height: 4px` | — | — |
| [L2145](../../styles.css#L2145) | `.scribe-context-progress::-webkit-progress-bar` | — | `border-radius: var(--radius-s)` | `background: var(--background-modifier-border)` |
| [L2150](../../styles.css#L2150) | `.scribe-context-progress::-webkit-progress-value` | — | `border-radius: var(--radius-s)` | `background: var(--interactive-accent)` |
| [L2155](../../styles.css#L2155) | `.scribe-timeline-activity, .scribe-timeline-notice` | `min-height: var(--scribe-timeline-row-height)；padding-inline: var(--scribe-space-row)；font: var(--scribe-type-secondary) var(--font-interface)` | — | `color: var(--scribe-muted)` |
| [L2172](../../styles.css#L2172) | `.scribe-working-separator, .scribe-working-shimmer [data-band="0"]` | — | — | `color: var(--text-faint)` |
| [L2177](../../styles.css#L2177) | `.scribe-working-shimmer` | `min-width: 0` | — | `color: color-mix(in srgb, #278dcc 65%, var(--text-normal))` |
| [L2185](../../styles.css#L2185) | `.scribe-working-shimmer [data-band="2"]` | — | — | `color: color-mix(in srgb, #ad66e8 68%, var(--text-normal))` |
| [L2190](../../styles.css#L2190) | `.scribe-working-announcement, .scribe-mcp-announcement` | `inline-size: 1px；block-size: 1px` | — | — |
| [L2200](../../styles.css#L2200) | `.scribe-timeline-activity .scribe-chat-icon` | `width: var(--scribe-timeline-small-icon)；height: var(--scribe-timeline-small-icon)` | — | — |
| [L2210](../../styles.css#L2210) | `.scribe-timeline-notice[data-tone="warning"]` | — | — | `color: var(--scribe-warning, var(--color-orange))` |
| [L2214](../../styles.css#L2214) | `.scribe-timeline-notice[data-tone="error"]` | — | — | `color: var(--scribe-error)` |
| [L2247](../../styles.css#L2247) | `.scribe-chat-zoomable` | `max-width: 100%` | — | — |
| [L2258](../../styles.css#L2258) | `.scribe-generated-video-job` | `min-width: 0` | — | — |
| [L2265](../../styles.css#L2265) | `button.scribe-generated-image-preview` | `width: fit-content；max-width: 100%；height: auto；padding: 0` | — | `background: transparent` |
| [L2276](../../styles.css#L2276) | `.scribe-generated-image-preview img` | `max-height: 65vh` | — | — |
| [L2282](../../styles.css#L2282) | `.scribe-chat-player` | `max-width: 100%` | — | — |
| [L2288](../../styles.css#L2288) | `video.scribe-chat-player` | `max-height: 65vh` | — | — |
| [L2292](../../styles.css#L2292) | `.scribe-chat-media-error` | — | — | `color: var(--text-error)` |
| [L2297](../../styles.css#L2297) | `.modal.scribe-image-preview-modal` | `width: fit-content；max-width: 94vw` | — | — |
| [L2302](../../styles.css#L2302) | `.scribe-image-preview-modal .modal-content > img` | `max-width: 100%；max-height: 82vh` | — | — |
| [L2309](../../styles.css#L2309) | `.scribe-chat-pre` | `max-height: 10rem；min-height: 1.5em；padding: 6px` | `border-radius: var(--radius-s)` | `background: var(--background-secondary)；color: var(--text-normal)` |
| [L2325](../../styles.css#L2325) | `.scribe-activity-heading` | `min-height: var(--scribe-timeline-row-height)；padding-inline: var(--scribe-space-row)；font: var(--scribe-type-secondary) var(--font-interface)` | — | `color: var(--scribe-muted)` |
| [L2338](../../styles.css#L2338) | `.scribe-activity-heading:is(:hover, :focus-within)` | — | — | `color: var(--scribe-ink)` |
| [L2342](../../styles.css#L2342) | `.scribe-app button.scribe-activity-toggle` | `width: 100%；min-height: var(--scribe-timeline-row-height)；padding: 0` | `border-radius: var(--scribe-radius-compact)` | `border: 0；background: transparent` |
| [L2366](../../styles.css#L2366) | `.scribe-activity-heading > .scribe-chat-icon` | `width: var(--scribe-timeline-icon)；height: var(--scribe-timeline-icon)` | — | — |
| [L2415](../../styles.css#L2415) | `.scribe-app a.scribe-tool-target` | `font: inherit` | `border-radius: var(--scribe-radius-detail)` | `color: var(--link-color, var(--scribe-accent))` |
| [L2441](../../styles.css#L2441) | `.scribe-tool-status` | `font: var(--scribe-type-caption)` | — | `color: var(--scribe-muted)` |
| [L2448](../../styles.css#L2448) | `.scribe-activity-heading :is(.scribe-activity-chevron, .scribe-tool-status) .scribe-chat-icon` | `width: var(--scribe-timeline-small-icon)；height: var(--scribe-timeline-small-icon)` | — | — |
| [L2453](../../styles.css#L2453) | `.scribe-tool-card[data-state="success"] .scribe-tool-status` | — | — | `color: var(--scribe-success)` |
| [L2457](../../styles.css#L2457) | `.scribe-tool-card[data-state="error"] .scribe-tool-status` | — | — | `color: var(--scribe-error)` |
| [L2461](../../styles.css#L2461) | `.scribe-tool-card[data-state="running"] .scribe-tool-status` | — | — | `color: var(--scribe-accent)` |
| [L2494](../../styles.css#L2494) | `.scribe-tool-group[data-plain="true"] > .scribe-activity-expansion > .scribe-activity-body` | `padding-inline-start: 0` | — | — |
| [L2498](../../styles.css#L2498) | `.scribe-tool-group[data-plain="true"] > .scribe-activity-expansion > .scribe-activity-body > .scribe-tool-group-rows` | `padding-block-start: 0` | — | — |
| [L2502](../../styles.css#L2502) | `.scribe-shell-preview` | `padding-inline-start: var(--scribe-space-section)；font: var(--scribe-type-caption)` | — | `color: var(--scribe-muted)` |
| [L2511](../../styles.css#L2511) | `.scribe-shell-preview [data-stream="stderr"] > span` | — | — | `color: var(--scribe-error)` |
| [L2515](../../styles.css#L2515) | `.scribe-shell-preview .scribe-chat-pre` | `max-height: 6em` | — | — |
| [L2519](../../styles.css#L2519) | `.scribe-tool-body, .scribe-tool-body section` | `min-width: 0` | — | — |
| [L2527](../../styles.css#L2527) | `.scribe-tool-body` | `padding-block-start: var(--scribe-timeline-detail-gap)` | — | — |
| [L2531](../../styles.css#L2531) | `.scribe-skill-activity .scribe-skill-caption` | `font: var(--scribe-type-caption) var(--font-interface)` | — | `color: var(--scribe-muted)` |
| [L2536](../../styles.css#L2536) | `.scribe-app .scribe-tool-body .scribe-chat-pre` | `max-height: 24rem；padding: var(--scribe-space-action)；font: var(--scribe-type-secondary) var(--font-monospace)` | `border-radius: var(--scribe-radius-compact)` | `border: 1px solid var(--scribe-border)；background: var(--background-secondary-alt, var(--scribe-surface))` |
| [L2547](../../styles.css#L2547) | `.scribe-app .scribe-tool-body .scribe-tool-command` | `max-height: var(--scribe-timeline-command-height)` | — | — |
| [L2551](../../styles.css#L2551) | `.scribe-app :is(.scribe-chat-pre, .scribe-approval-diff)` | `min-width: 0` | `border-radius: var(--scribe-radius-code)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-surface)` |
| [L2560](../../styles.css#L2560) | `.scribe-app .scribe-chat-pre` | `padding: var(--scribe-space-card)；font: var(--scribe-type-caption) var(--font-monospace)` | — | — |
| [L2569](../../styles.css#L2569) | `.scribe-job-control` | `min-inline-size: 0` | — | — |
| [L2578](../../styles.css#L2578) | `.scribe-job-trigger:focus-visible` | — | — | `color: var(--text-muted)` |
| [L2584](../../styles.css#L2584) | `.scribe-app button.scribe-job-trigger:hover` | — | — | `color: var(--text-muted)` |
| [L2589](../../styles.css#L2589) | `.scribe-job-activity` | `width: 14px；height: 14px` | — | `color: var(--text-muted)` |
| [L2600](../../styles.css#L2600) | `.scribe-job-activity > .scribe-chat-icon` | `width: 14px；height: 14px` | — | — |
| [L2630](../../styles.css#L2630) | `.scribe-job-menu` | `width: 500px；max-width: calc(100% - 16px)；max-height: min(480px, 70dvh)；font: var(--scribe-type-caption) var(--font-interface)` | `border-radius: var(--scribe-radius-card)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-surface)` |
| [L2650](../../styles.css#L2650) | `.scribe-job-menu-body` | `min-height: 0；padding: 4px` | — | — |
| [L2662](../../styles.css#L2662) | `.scribe-job-section` | `padding: 4px 0 3px；font-size: 11px` | — | `border-block-start: 0.5px solid var(--scribe-border)；color: var(--text-faint, var(--text-muted))` |
| [L2674](../../styles.css#L2674) | `.scribe-job-section:first-child` | — | — | `border-block-start: 0` |
| [L2679](../../styles.css#L2679) | `.scribe-app button.scribe-job-section-toggle, .scribe-app button.scribe-job-clear` | `min-height: 20px；padding: 2px 4px；font: 11px / 16px var(--font-interface)` | `border-radius: var(--scribe-radius-compact)` | `border: 0；background: transparent；color: var(--text-faint, var(--text-muted))` |
| [L2695](../../styles.css#L2695) | `.scribe-job-section-toggle:focus-visible, .scribe-job-clear:focus-visible` | — | — | `color: var(--text-muted)` |
| [L2700](../../styles.css#L2700) | `.scribe-job-section-chevron` | `width: 12px；height: 12px` | — | `color: var(--text-faint, var(--text-muted))` |
| [L2713](../../styles.css#L2713) | `.scribe-job-section-chevron .scribe-chat-icon` | `width: 12px；height: 12px` | — | — |
| [L2723](../../styles.css#L2723) | `.scribe-job-row-line` | — | `border-radius: var(--scribe-radius-compact)` | — |
| [L2730](../../styles.css#L2730) | `.scribe-job-row-line.is-live` | `padding: 4px 8px 4px 2px` | — | `background: color-mix(in srgb, var(--scribe-ink) 6%, transparent)` |
| [L2736](../../styles.css#L2736) | `.scribe-job-row-line.is-live:hover` | — | — | `background: color-mix(in srgb, var(--scribe-ink) 9%, transparent)` |
| [L2741](../../styles.css#L2741) | `.scribe-job-row-line > .scribe-job-row` | `min-width: 0` | — | — |
| [L2746](../../styles.css#L2746) | `.scribe-app button.scribe-job-row, .scribe-app span.scribe-job-row` | `width: 100%；min-height: 28px；padding: 4px 7px；font: 12px / 17px var(--font-interface)` | `border-radius: var(--scribe-radius-compact)` | `border: 0；background: transparent；color: var(--text-normal)` |
| [L2764](../../styles.css#L2764) | `.scribe-app button.scribe-job-row.is-live, .scribe-app span.scribe-job-row.is-live` | — | `border-radius: var(--scribe-radius-detail)` | — |
| [L2770](../../styles.css#L2770) | `.scribe-app button.scribe-job-row.is-settled, .scribe-app span.scribe-job-row.is-settled` | — | — | `color: var(--text-muted)` |
| [L2781](../../styles.css#L2781) | `.scribe-job-dot` | `width: 8px；height: 8px` | `border-radius: 50%` | `background: var(--text-muted)` |
| [L2789](../../styles.css#L2789) | `.scribe-job-dot[data-state="running"]` | — | — | `background: var(--interactive-accent)` |
| [L2794](../../styles.css#L2794) | `.scribe-job-dot[data-state="done"]` | — | — | `background: var(--text-success, #3fa65c)` |
| [L2798](../../styles.css#L2798) | `.scribe-job-dot[data-state="warning"]` | — | — | `background: var(--text-warning, #d9922e)` |
| [L2802](../../styles.css#L2802) | `.scribe-job-dot[data-state="error"]` | — | — | `background: var(--text-error)` |
| [L2832](../../styles.css#L2832) | `.scribe-job-row-line.is-live .scribe-job-kind` | — | — | `background: var(--scribe-surface)` |
| [L2857](../../styles.css#L2857) | `.scribe-job-duration` | `font-size: 11px` | — | `color: var(--text-faint, var(--text-muted))` |
| [L2865](../../styles.css#L2865) | `.scribe-job-chevron-box` | `width: 20px；height: 20px` | `border-radius: var(--scribe-radius-compact)` | `border: 0.5px solid var(--background-modifier-border)；background: var(--scribe-surface)；color: var(--text-muted)` |
| [L2879](../../styles.css#L2879) | `.scribe-job-chevron-box .scribe-chat-icon` | `width: 12px；height: 12px` | — | — |
| [L2884](../../styles.css#L2884) | `.scribe-app button.scribe-job-stop` | `width: 20px；height: 20px；min-height: 20px；padding: 0` | `border-radius: var(--scribe-radius-compact)` | `border: 0.5px solid var(--background-modifier-border)；background: var(--scribe-surface)；color: var(--text-muted)` |
| [L2903](../../styles.css#L2903) | `.scribe-job-stop .scribe-chat-icon` | `width: 10px；height: 10px` | — | — |
| [L2909](../../styles.css#L2909) | `.scribe-job-stop:hover` | — | — | `border-color: color-mix(in srgb, var(--text-error) 45%, transparent)；color: var(--text-error)` |
| [L2915](../../styles.css#L2915) | `.scribe-app button.scribe-job-stop.is-armed` | `width: auto；padding: 0 7px；font-size: 11px` | — | `border-color: color-mix(in srgb, var(--text-error) 45%, transparent)；background: color-mix(in srgb, var(--text-error) 12%, transparent)；color: var(--text-error)` |
| [L2928](../../styles.css#L2928) | `.scribe-app button.scribe-job-stop.is-failed` | `font-size: 11px` | — | `color: var(--text-error)` |
| [L2939](../../styles.css#L2939) | `.scribe-job-terminal` | — | `border-radius: var(--scribe-radius-compact)` | `border: 0.5px solid var(--background-modifier-border)；background: var(--background-primary)` |
| [L2946](../../styles.css#L2946) | `.scribe-job-terminal-command` | `padding: 8px 10px 6px；font: 11px / 18px var(--font-monospace)` | — | `border-block-end: 0.5px solid var(--background-modifier-border)；color: var(--text-faint, var(--text-muted))` |
| [L2961](../../styles.css#L2961) | `.scribe-job-terminal-command code` | `min-width: 0；font: inherit` | — | `color: var(--text-normal)` |
| [L2970](../../styles.css#L2970) | `.scribe-app button.scribe-job-copy` | `min-height: 18px；height: 18px；padding: 0；font: 11px / 18px var(--font-interface)` | — | `border: 0；background: transparent；color: var(--text-faint, var(--text-muted))` |
| [L2983](../../styles.css#L2983) | `.scribe-app button.scribe-job-copy:hover, .scribe-app button.scribe-job-copy:focus-visible` | — | — | `color: var(--text-muted)` |
| [L2988](../../styles.css#L2988) | `.scribe-job-output` | `max-height: 288px；padding: 8px 10px；font: 11px / 18px var(--font-monospace)` | — | `color: var(--text-normal)` |
| [L3012](../../styles.css#L3012) | `.scribe-approval-view` | `min-width: 0` | `border-radius: var(--scribe-radius-card)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-surface)` |
| [L3020](../../styles.css#L3020) | `.scribe-approval-warning` | `padding: 8px 12px；font: var(--scribe-type-secondary) var(--font-interface)` | — | `border-block-end: 1px solid var(--scribe-border)；color: var(--scribe-ink)` |
| [L3031](../../styles.css#L3031) | `.scribe-approval-warning .scribe-chat-icon` | — | — | `color: var(--scribe-accent)` |
| [L3060](../../styles.css#L3060) | `.scribe-approval-body :is(.scribe-approval-diff, .scribe-chat-pre)` | `max-height: none` | — | — |
| [L3064](../../styles.css#L3064) | `.scribe-approval-actions` | `padding: 8px 12px` | — | `border-block-start: 1px solid var(--scribe-border)` |
| [L3070](../../styles.css#L3070) | `.scribe-app .scribe-approval-actions button` | `min-height: 24px；padding-block: 2px` | `border-radius: var(--radius-m)` | — |
| [L3081](../../styles.css#L3081) | `.scribe-approval-diff` | `max-height: 22rem` | — | — |
| [L3105](../../styles.css#L3105) | `.scribe-approval-diff-group th:nth-child(-n+2), .scribe-approval-diff-row td:nth-child(-n+3)` | `width: 1%` | — | `color: var(--scribe-muted)` |
| [L3112](../../styles.css#L3112) | `.scribe-approval-diff-row.is-remove` | — | — | `background: color-mix(in srgb, var(--scribe-error) 12%, transparent)` |
| [L3116](../../styles.css#L3116) | `.scribe-approval-diff-row.is-add` | — | — | `background: color-mix(in srgb, var(--scribe-success) 12%, transparent)` |
| [L3162](../../styles.css#L3162) | `.scribe-settings-tab, .scribe-settings-tab:hover, .scribe-settings-tab:active, .scribe-settings-tab:focus` | `padding: 6px 8px；font-size: var(--font-ui-smaller)` | `border-radius: 0` | `border: 0；background: transparent；color: var(--text-muted)` |
| [L3177](../../styles.css#L3177) | `.scribe-settings-tab:hover` | — | — | `color: var(--text-normal)` |
| [L3181](../../styles.css#L3181) | `.scribe-settings-tab.is-active` | — | — | `color: var(--text-normal)` |
| [L3197](../../styles.css#L3197) | `.scribe-settings-group` | `padding: 0 12px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)；background: transparent` |
| [L3215](../../styles.css#L3215) | `.scribe-settings-panel .scribe-settings-group .setting-item` | `min-block-size: var(--scribe-settings-row-height)；padding: 2px 0` | `border-radius: 0` | `border: 0；background: transparent` |
| [L3246](../../styles.css#L3246) | `.scribe-settings-panel .scribe-settings-group .setting-item-control :is(button, select, input[type="text"], input[type="number"])` | `min-height: 26px；height: 26px；padding-block: 2px` | — | — |
| [L3260](../../styles.css#L3260) | `.scribe-setting-help` | — | — | `color: var(--text-muted)` |
| [L3270](../../styles.css#L3270) | `.scribe-setting-help :is(.scribe-chat-icon, svg)` | `width: 14px；height: 14px` | — | — |
| [L3276](../../styles.css#L3276) | `.scribe-setting-help:focus-visible` | — | `border-radius: 50%` | — |
| [L3282](../../styles.css#L3282) | `.scribe-settings-description` | `font-size: var(--font-ui-smaller)` | — | `color: var(--text-muted)` |
| [L3364](../../styles.css#L3364) | `.scribe-instructions-modal textarea.scribe-instructions-input` | `width: 100%；min-height: 0；padding: 4px；font-size: var(--font-ui-medium)` | — | `border: 0；background: transparent` |
| [L3432](../../styles.css#L3432) | `.scribe-provider-search` | `width: 100%` | — | — |
| [L3443](../../styles.css#L3443) | `.scribe-provider-card` | — | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)；background: transparent` |
| [L3450](../../styles.css#L3450) | `.scribe-provider-card.is-selected` | — | — | `border-color: var(--interactive-accent)` |
| [L3454](../../styles.css#L3454) | `.scribe-provider-header` | `padding: 6px 12px` | — | `background: transparent` |
| [L3475](../../styles.css#L3475) | `.scribe-provider-chevron svg` | `width: 16px；height: 16px` | — | — |
| [L3522](../../styles.css#L3522) | `.scribe-provider-content select` | `max-width: 100%` | — | — |
| [L3526](../../styles.css#L3526) | `.scribe-models-empty` | `padding: 24px；font-size: var(--font-ui-small)` | `border-radius: var(--radius-m)` | `border: 1px dashed var(--background-modifier-border)；color: var(--text-muted)` |
| [L3549](../../styles.css#L3549) | `.scribe-provider-status.is-ready` | — | — | `color: var(--color-green)` |
| [L3553](../../styles.css#L3553) | `.scribe-provider-status.is-missing` | — | — | `color: var(--text-muted)` |
| [L3575](../../styles.css#L3575) | `.scribe-icon-button` | `width: 28px；height: 28px；padding: 0` | `border-radius: var(--radius-s)` | `background: transparent；color: var(--text-muted)` |
| [L3588](../../styles.css#L3588) | `.scribe-icon-button svg` | `width: 16px；height: 16px` | — | — |
| [L3593](../../styles.css#L3593) | `.scribe-icon-button:hover` | — | — | `color: var(--text-normal)` |
| [L3597](../../styles.css#L3597) | `.scribe-danger-icon:hover` | — | — | `color: var(--text-error)` |
| [L3612](../../styles.css#L3612) | `.scribe-icon-text-icon svg` | `width: 16px；height: 16px` | — | — |
| [L3617](../../styles.css#L3617) | `.scribe-icon-text-button:focus-visible, .scribe-icon-button:focus-visible, .scribe-provider-category:focus-visible, .scribe-add-provider-card:focus-visible, .scribe-model-check-row:focus-within` | — | `border-radius: var(--radius-s)` | — |
| [L3632](../../styles.css#L3632) | `.scribe-configured-model-row` | `min-block-size: var(--scribe-settings-row-height)；padding: 2px 12px 2px 40px；font-size: var(--font-ui-small)` | — | `color: var(--text-normal)` |
| [L3643](../../styles.css#L3643) | `.scribe-configured-model-row:hover` | — | — | `background: var(--scribe-hover)` |
| [L3707](../../styles.css#L3707) | `.scribe-dialog-muted, .scribe-field-note` | `font-size: var(--font-ui-smaller)` | — | `color: var(--text-muted)` |
| [L3742](../../styles.css#L3742) | `.scribe-dialog-fields > .scribe-form-field:not(.is-stacked) > label` | `padding-top: 6px` | — | — |
| [L3748](../../styles.css#L3748) | `.scribe-dialog-fields > .scribe-form-field:not(.is-stacked) > .scribe-form-control` | `width: 260px；max-width: 62%；min-width: 0` | — | — |
| [L3766](../../styles.css#L3766) | `.scribe-secret-button` | `width: 100%` | — | — |
| [L3772](../../styles.css#L3772) | `.scribe-secret-button.is-linked` | — | — | `color: var(--text-normal)` |
| [L3776](../../styles.css#L3776) | `.scribe-secret-unlink` | `width: 28px；height: 28px；padding: 0` | — | — |
| [L3787](../../styles.css#L3787) | `.scribe-secret-dot` | `width: 6px；height: 6px` | `border-radius: 50%` | `background: var(--color-green)` |
| [L3819](../../styles.css#L3819) | `.scribe-full-input` | `width: 100%` | — | — |
| [L3825](../../styles.css#L3825) | `.scribe-form-control select` | `width: 100%` | — | — |
| [L3905](../../styles.css#L3905) | `.scribe-model-custom-remove svg` | `width: 14px；height: 14px` | — | — |
| [L3933](../../styles.css#L3933) | `.scribe-connection-status.is-error, .scribe-dialog-muted.is-error` | — | — | `color: var(--text-error)` |
| [L3946](../../styles.css#L3946) | `.scribe-modal-actions` | `padding: 0 8px` | — | — |
| [L3961](../../styles.css#L3961) | `.scribe-task-card` | `min-width: 0；max-height: 45%；padding: 8px 12px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)` |
| [L3972](../../styles.css#L3972) | `.scribe-task-card .scribe-modal-actions` | `padding: 0` | — | — |
| [L3978](../../styles.css#L3978) | `.scribe-task-card-plan` | `max-height: 25vh` | — | — |
| [L3983](../../styles.css#L3983) | `.scribe-task-card-plan textarea` | `inline-size: 100%` | — | — |
| [L3989](../../styles.css#L3989) | `.scribe-goal-status` | `min-width: 0；inline-size: var(--scribe-chat-width)` | `border-radius: var(--scribe-radius-control)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-raised)` |
| [L4000](../../styles.css#L4000) | `.scribe-goal-status-row` | `min-block-size: 34px；padding: 2px 5px` | — | — |
| [L4009](../../styles.css#L4009) | `.scribe-app .scribe-goal-status button.scribe-goal-status-toggle` | `min-width: 0；min-height: 28px；padding: 2px 5px` | `border-radius: var(--scribe-radius-compact)` | `border: 0；background: transparent` |
| [L4027](../../styles.css#L4027) | `.scribe-goal-status-icon, .scribe-goal-status-chevron` | — | — | `color: var(--scribe-muted)` |
| [L4034](../../styles.css#L4034) | `.scribe-goal-status[data-status="active"] .scribe-goal-status-icon` | — | — | `color: var(--text-accent, var(--scribe-accent))` |
| [L4038](../../styles.css#L4038) | `.scribe-goal-status[data-status="complete"] .scribe-goal-status-icon` | — | — | `color: var(--scribe-success, var(--scribe-ink))` |
| [L4046](../../styles.css#L4046) | `.scribe-goal-status-objective` | — | — | `color: var(--scribe-muted)` |
| [L4053](../../styles.css#L4053) | `.scribe-goal-status-time` | `font: var(--scribe-type-caption) var(--font-interface)` | — | `color: var(--scribe-muted)` |
| [L4065](../../styles.css#L4065) | `.scribe-app .scribe-goal-status :is(.scribe-goal-status-toggle, .scribe-chat-icon-button):hover` | — | — | `background: var(--scribe-hover)；color: var(--scribe-ink)` |
| [L4070](../../styles.css#L4070) | `.scribe-goal-status-details` | `max-block-size: min(32vh, 240px)；padding: 8px 10px；font: var(--scribe-type-secondary) var(--font-interface)` | — | `border-block-start: 1px solid var(--scribe-border)` |
| [L4092](../../styles.css#L4092) | `.scribe-app .scribe-goal-status button.scribe-chat-icon-button` | `width: 25px；height: 26px；min-height: 26px` | — | — |
| [L4099](../../styles.css#L4099) | `.scribe-resume-contents` | `max-height: 40vh` | — | — |
| [L4128](../../styles.css#L4128) | `.scribe-provider-category` | `height: 28px；padding: 0 10px` | — | `border: 0；background: transparent；color: var(--text-normal)` |
| [L4140](../../styles.css#L4140) | `.scribe-provider-category.is-active` | — | — | `background: var(--scribe-active)` |
| [L4145](../../styles.css#L4145) | `.scribe-provider-category:hover` | — | — | `background: var(--scribe-hover)` |
| [L4149](../../styles.css#L4149) | `.scribe-provider-category:active` | — | — | `background: var(--scribe-active)` |
| [L4153](../../styles.css#L4153) | `.scribe-provider-category-count` | `font-size: var(--font-ui-smaller)` | — | `color: var(--text-muted)` |
| [L4168](../../styles.css#L4168) | `.scribe-add-provider-card` | `height: 52px；padding: 0 12px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)` |
| [L4195](../../styles.css#L4195) | `.scribe-provider-icon-tile svg, .scribe-provider-icon-tile img` | `width: 18px；height: 18px` | — | — |
| [L4235](../../styles.css#L4235) | `.scribe-provider-plus svg` | `width: 16px；height: 16px` | — | — |
| [L4299](../../styles.css#L4299) | `.scribe-model-fetch-spinner` | `width: 16px；height: 16px` | `border-radius: 50%` | `border: 2px solid var(--background-modifier-border)` |
| [L4321](../../styles.css#L4321) | `.scribe-model-trigger` | `width: 100%；padding: 6px 12px；font-size: var(--font-ui-small)` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)；background: var(--interactive-normal)；color: var(--text-normal)` |
| [L4346](../../styles.css#L4346) | `.scribe-model-panel` | `width: min(440px, calc(100% - 16px))；max-height: min(400px, calc(100% - 16px))；padding: 10px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)；background: var(--background-primary)` |
| [L4372](../../styles.css#L4372) | `.scribe-model-type-tabs` | `padding: 1px` | — | — |
| [L4393](../../styles.css#L4393) | `.scribe-model-panel .scribe-model-checklist` | `min-height: 0` | — | — |
| [L4400](../../styles.css#L4400) | `.scribe-model-panel-row` | `padding: 6px 10px；font-size: var(--font-ui-small)` | — | `color: var(--text-normal)` |
| [L4409](../../styles.css#L4409) | `.scribe-model-panel-row:hover` | — | — | `background: var(--scribe-hover)` |
| [L4413](../../styles.css#L4413) | `.scribe-model-panel-summary` | `min-width: 0` | — | — |
| [L4429](../../styles.css#L4429) | `.scribe-model-panel-capabilities [data-capability]` | — | — | `color: color-mix(in srgb, var(--scribe-capability-color) 68%, var(--text-normal))` |
| [L4440](../../styles.css#L4440) | `.scribe-model-panel-capabilities svg` | `width: var(--icon-s, 16px)；height: var(--icon-s, 16px)` | — | — |
| [L4467](../../styles.css#L4467) | `.scribe-model-radio` | `width: 16px；height: 16px` | `border-radius: 50%` | `border: 1.5px solid var(--background-modifier-border)；background: var(--background-primary)` |
| [L4478](../../styles.css#L4478) | `.scribe-model-radio:checked` | — | — | `border-color: var(--interactive-accent)；background: var(--interactive-accent)` |
| [L4484](../../styles.css#L4484) | `.scribe-model-panel-remove` | — | — | `color: var(--text-muted)` |
| [L4491](../../styles.css#L4491) | `.scribe-model-panel-remove:hover` | — | — | `color: var(--text-error)` |
| [L4534](../../styles.css#L4534) | `.scribe-choice-button` | `padding: 4px 10px；font-size: var(--font-ui-smaller)` | `border-radius: var(--radius-s)` | `border: 1px solid var(--background-modifier-border)；background: transparent；color: var(--text-normal)` |
| [L4544](../../styles.css#L4544) | `.scribe-choice-button.is-selected` | — | — | `border-color: var(--interactive-accent)；background: var(--interactive-accent)；color: var(--text-on-accent)` |
| [L4556](../../styles.css#L4556) | `.scribe-input-modality svg` | `width: var(--icon-s, 16px)；height: var(--icon-s, 16px)` | — | — |
| [L4573](../../styles.css#L4573) | `.scribe-number-preset` | `min-width: 44px；min-height: 26px；padding: 0 6px；font-size: var(--font-ui-smaller)` | `border-radius: 999px` | `border: 1px solid var(--background-modifier-border)；background: transparent；color: var(--text-normal)` |
| [L4590](../../styles.css#L4590) | `.scribe-number-preset:hover` | — | — | `background: var(--background-modifier-hover)` |
| [L4594](../../styles.css#L4594) | `.scribe-custom-number` | `width: 100%；padding: 6px 10px` | — | — |
| [L4616](../../styles.css#L4616) | `.scribe-thinking-chip, .scribe-model-config-modal button.scribe-thinking-add` | `min-height: 32px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)；background: var(--background-primary)` |
| [L4628](../../styles.css#L4628) | `.scribe-thinking-chip` | `min-width: 0；max-width: 100%；padding-inline: 8px 4px；font-size: var(--font-ui-small)` | — | — |
| [L4636](../../styles.css#L4636) | `.scribe-thinking-chip > span` | `min-width: 0` | — | — |
| [L4642](../../styles.css#L4642) | `.scribe-model-config-modal .scribe-thinking-chip button, .scribe-model-config-modal button.scribe-thinking-add` | `padding: 0` | — | `color: var(--text-muted)` |
| [L4649](../../styles.css#L4649) | `.scribe-model-config-modal .scribe-thinking-chip button` | `width: 20px；height: 22px` | — | `background: transparent` |
| [L4656](../../styles.css#L4656) | `.scribe-model-config-modal button.scribe-thinking-add` | `width: 32px` | — | — |
| [L4660](../../styles.css#L4660) | `.scribe-thinking-editor` | `padding: 6px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)` |
| [L4668](../../styles.css#L4668) | `.scribe-thinking-entry input` | `min-width: 0` | — | — |
| [L4673](../../styles.css#L4673) | `.scribe-selection-actions` | `inline-size: max-content；padding: 2px` | `border-radius: var(--scribe-radius-compact)` | `border: 1px solid var(--scribe-border)；background: var(--scribe-raised)` |
| [L4689](../../styles.css#L4689) | `.scribe-app .scribe-selection-actions > button` | `min-height: var(--scribe-height-compact)；padding: 2px var(--scribe-space-action)；font: var(--scribe-type-caption) var(--font-interface)` | `border-radius: var(--radius-s)` | `border: 0；background: transparent` |
| [L4705](../../styles.css#L4705) | `.scribe-composer-capsules button:is(.scribe-metric-label, .scribe-subagent-toggle, .scribe-job-trigger)` | `min-height: 30px；max-inline-size: 100%；padding: 4px 10px 4px 8px` | `border-radius: 999px` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)；color: var(--scribe-ink)` |
| [L4728](../../styles.css#L4728) | `.scribe-agent-badge` | `width: 16px；height: 16px` | `border-radius: 5px` | `background: #4384ff` |
| [L4741](../../styles.css#L4741) | `.scribe-agent-badge::before, .scribe-agent-badge::after` | `width: 3px；height: 4px` | `border-radius: 2px` | `background: white` |
| [L4750](../../styles.css#L4750) | `.scribe-agent-mark` | `width: 9px；height: 9px` | `border-radius: 50%` | `background: #697078；color: white` |
| [L4763](../../styles.css#L4763) | `.scribe-agent-badge[data-tone="done"] .scribe-agent-mark` | — | — | `background: #17813c` |
| [L4767](../../styles.css#L4767) | `.scribe-agent-badge[data-tone="error"] .scribe-agent-mark` | — | — | `background: var(--scribe-error)` |
| [L4771](../../styles.css#L4771) | `.scribe-agent-mark .scribe-chat-icon` | `width: 7px；height: 7px` | — | — |
| [L4780](../../styles.css#L4780) | `.scribe-agent-mark:empty::after` | `width: 3px；height: 3px` | `border-radius: 1px` | `background: currentColor` |
| [L4788](../../styles.css#L4788) | `.scribe-subagent-popover` | `inline-size: min(320px, calc(100cqw - 16px))；max-block-size: min(50dvh, 24rem)；padding: 6px` | `border-radius: 12px` | `border: 1px solid var(--scribe-border)；background: var(--scribe-page)` |
| [L4822](../../styles.css#L4822) | `.scribe-subagent-list` | `padding: 0` | — | — |
| [L4832](../../styles.css#L4832) | `.scribe-app button.scribe-subagent-row` | `inline-size: 100%；min-height: var(--scribe-height-compact)；padding: 9px 10px` | `border-radius: 8px` | `border: 0；background: transparent` |
| [L4846](../../styles.css#L4846) | `.scribe-subagent-entry:is(:hover, :focus-within) .scribe-subagent-row` | — | — | `background: var(--scribe-hover)` |
| [L4868](../../styles.css#L4868) | `.scribe-subagent-entry .scribe-subagent-row-name` | `padding-inline-end: 24px` | — | — |
| [L4872](../../styles.css#L4872) | `.scribe-subagent-entry[data-can-stop] .scribe-subagent-status` | `padding-inline-end: 64px` | — | — |
| [L4876](../../styles.css#L4876) | `.scribe-app button:is(.scribe-subagent-stop, .scribe-subagent-more)` | `min-height: 24px；padding: 1px 6px；font: var(--scribe-type-caption) var(--font-interface)` | `border-radius: var(--radius-s)` | `border: 0；background: transparent` |
| [L4898](../../styles.css#L4898) | `.scribe-subagent-stop .scribe-chat-icon, .scribe-subagent-more .scribe-chat-icon` | `width: 13px；height: 13px` | — | — |
| [L4910](../../styles.css#L4910) | `.scribe-subagent-detail` | `min-height: 0；min-width: 0` | — | — |
| [L4918](../../styles.css#L4918) | `.scribe-subagent-header` | `padding: var(--scribe-space-action) var(--scribe-chat-gutter)` | — | `border-block-end: 1px solid var(--scribe-border)` |
| [L4947](../../styles.css#L4947) | `.scribe-subagent-log` | `padding-block-start: var(--scribe-space-card)` | — | — |
| [L4951](../../styles.css#L4951) | `.scribe-subagent-log .scribe-chat-message.is-user` | `max-inline-size: min(100%, max(65%, 21rem))` | — | — |
| [L4956](../../styles.css#L4956) | `.scribe-subagent-compose` | `inline-size: min(100%, var(--scribe-chat-width))；padding-block: var(--scribe-space-action)` | — | `border-block-start: 1px solid var(--scribe-border)` |
| [L4967](../../styles.css#L4967) | `.scribe-subagent-compose textarea` | `min-width: 0；max-height: 10rem` | — | — |
| [L4974](../../styles.css#L4974) | `.scribe-subagent-activity` | `padding-inline-start: var(--scribe-space-row)` | — | `border-inline-start: 1px solid var(--scribe-border)` |
| [L4981](../../styles.css#L4981) | `.scribe-app button.scribe-subagent-activity-link` | — | `border-radius: var(--scribe-radius-detail)` | — |
| [L4990](../../styles.css#L4990) | `.scribe-collab-event` | `min-width: 0；font: var(--scribe-type-caption) var(--font-interface)` | — | `color: var(--scribe-muted)` |
| [L4999](../../styles.css#L4999) | `.scribe-app button.scribe-collab-agent-name` | `min-width: 0；min-height: 24px；height: auto；padding: 0；font: inherit` | — | `color: var(--text-accent)；background: transparent；border: 0` |
| [L5025](../../styles.css#L5025) | `.scribe-composer-skill-field` | `min-width: 0` | — | — |
| [L5040](../../styles.css#L5040) | `.scribe-skill-mention-layer` | `padding: 0 8px；font: 14px / var(--scribe-compose-line-height, 20px) var(--font-interface)` | `border-radius: var(--radius-m)` | `color: transparent` |
| [L5055](../../styles.css#L5055) | `.scribe-skill-mention-chip` | `padding: .15em .23em` | `border-radius: 999px` | `background: linear-gradient( color-mix(in srgb, var(--scribe-accent) 34%, var(--scribe-raised)), color-mix(in srgb, var(--scribe-accent) 19%, var(--scribe-raised)) )` |
| [L5073](../../styles.css#L5073) | `.scribe-app .scribe-composer-skill-field[data-target] > textarea.scribe-input, .scribe-composer-skill-field[data-target] > .scribe-skill-mention-layer` | `padding-inline-start: calc(8px + var(--scribe-target-icon-width) + var(--scribe-target-icon-gap))` | — | — |
| [L5078](../../styles.css#L5078) | `.scribe-target-mention-chip` | `padding-inline-start: calc(.23em + var(--scribe-target-icon-width) + var(--scribe-target-icon-gap))` | — | — |
| [L5083](../../styles.css#L5083) | `.scribe-target-mention-icon` | — | — | `color: var(--text-normal)` |
| [L5090](../../styles.css#L5090) | `.scribe-target-mention-icon > .scribe-chat-icon` | `width: var(--scribe-target-icon-width)；height: var(--scribe-target-icon-width)` | — | — |
| [L5099](../../styles.css#L5099) | `.scribe-composer-skill-field .scribe-queue-editor` | `width: 100%` | — | — |
| [L5107](../../styles.css#L5107) | `.scribe-skill-suggestions.scribe-context-popover` | `width: 100%；max-width: 100%` | — | — |
| [L5113](../../styles.css#L5113) | `.scribe-skill-suggestions p` | — | — | `color: var(--text-muted)` |
| [L5118](../../styles.css#L5118) | `.scribe-skill-scan-notices` | `font-size: var(--font-ui-small)` | — | — |
| [L5131](../../styles.css#L5131) | `.scribe-skill-menu-header` | `padding: 4px` | — | — |
| [L5135](../../styles.css#L5135) | `.scribe-skill-menu-header input, .scribe-skill-menu-row > button:first-child` | `min-width: 0` | — | — |
| [L5141](../../styles.css#L5141) | `.scribe-app .scribe-skill-menu-row > button:first-child` | `height: auto；min-width: 0` | — | — |
| [L5151](../../styles.css#L5151) | `.scribe-skill-menu-row button[aria-selected="true"]` | — | — | `background: var(--background-modifier-hover)` |
| [L5158](../../styles.css#L5158) | `.scribe-skill-menu-row > button[role="switch"]` | `width: 28px；height: 28px；min-height: 0；padding: 0` | — | — |
| [L5159](../../styles.css#L5159) | `.scribe-skill-menu-row > button[role="switch"] .scribe-chat-icon` | `width: 16px；height: 16px` | — | — |
| [L5162](../../styles.css#L5162) | `.scribe-skill-page, .scribe-skill-dialog-body` | `min-width: 0` | — | — |
| [L5166](../../styles.css#L5166) | `.scribe-skill-library > .scribe-skill-toolbar` | `padding-block: 4px` | — | — |
| [L5173](../../styles.css#L5173) | `.scribe-skill-search` | `width: 256px；min-width: 0；max-width: 100%` | — | — |
| [L5174](../../styles.css#L5174) | `.scribe-skill-search > .scribe-chat-icon` | `width: 16px；height: 16px` | — | `color: var(--text-muted)` |
| [L5175](../../styles.css#L5175) | `.scribe-skill-search > .scribe-chat-icon svg` | `width: 16px；height: 16px` | — | — |
| [L5176](../../styles.css#L5176) | `.scribe-skill-search input[type=text]` | `width: 100%；height: 36px；padding: 4px 52px 4px 12px；font-size: 14px` | `border-radius: 8px` | `border: 1px solid var(--background-modifier-border)；background: transparent` |
| [L5177](../../styles.css#L5177) | `.scribe-skill-search .scribe-skill-search-clear` | `width: 16px；min-width: 0；height: 16px；padding: 0` | `border-radius: 50%` | `border: 0；background: transparent；color: var(--text-muted)` |
| [L5178](../../styles.css#L5178) | `.scribe-skill-page .scribe-skill-actions > button, .scribe-skill-page .scribe-skill-menu-anchor > button` | `height: 36px；padding: 8px 16px；font-size: 14px` | `border-radius: 8px` | `border: 1px solid var(--background-modifier-border)；color: var(--text-normal)；background: var(--background-primary)` |
| [L5179](../../styles.css#L5179) | `.scribe-skill-page .scribe-skill-menu-anchor > button.mod-cta` | — | — | `background: var(--text-normal)；border-color: var(--text-normal)；color: var(--background-primary)` |
| [L5181](../../styles.css#L5181) | `.scribe-skill-actions .scribe-chat-icon, .scribe-skill-actions .scribe-chat-icon svg` | `width: 16px；height: 16px` | — | — |
| [L5182](../../styles.css#L5182) | `.scribe-skill-meta, .scribe-skill-page small, .scribe-skill-dialog-body small, .scribe-skill-description` | `font-size: var(--font-ui-smaller)` | — | `color: var(--text-muted)` |
| [L5184](../../styles.css#L5184) | `.scribe-skill-card` | `min-block-size: var(--scribe-settings-row-height)；padding: 2px 0；min-width: 0` | — | `background: transparent` |
| [L5186](../../styles.css#L5186) | `.scribe-skill-card:hover` | — | — | `background: transparent` |
| [L5187](../../styles.css#L5187) | `.scribe-skill-page .scribe-skill-summary` | `min-width: 0；min-height: 26px；height: auto；padding: 0` | — | `background: none；border: 0；color: var(--text-normal)` |
| [L5188](../../styles.css#L5188) | `.scribe-skill-summary .scribe-skill-inline` | `min-width: 0` | — | — |
| [L5189](../../styles.css#L5189) | `.scribe-skill-summary strong` | `font-size: var(--font-ui-small)` | — | — |
| [L5190](../../styles.css#L5190) | `.scribe-skill-summary .scribe-skill-description` | `max-width: 540px` | — | — |
| [L5193](../../styles.css#L5193) | `.scribe-skill-card .clickable-icon` | `width: 28px；height: 28px` | — | `border: 0；background: transparent；color: var(--text-muted)` |
| [L5194](../../styles.css#L5194) | `.scribe-skill-card .clickable-icon:hover` | — | — | `background: var(--background-modifier-hover)；color: var(--text-normal)` |
| [L5195](../../styles.css#L5195) | `.scribe-skill-card .clickable-icon svg` | `width: 16px；height: 16px` | — | — |
| [L5196](../../styles.css#L5196) | `.scribe-skill-page button.scribe-skill-switch` | `width: var(--toggle-s-width,36px)；min-width: 0；height: calc(var(--toggle-s-thumb-height,12px) + var(--toggle-s-border-width,2px) * 2)；min-height: 0；padding: 0` | `border-radius: var(--toggle-radius,24px)` | `border: 0；background: var(--background-modifier-border-hover)` |
| [L5197](../../styles.css#L5197) | `.scribe-skill-page button.scribe-skill-switch[aria-checked=true]` | — | — | `background: var(--interactive-accent)` |
| [L5198](../../styles.css#L5198) | `.scribe-skill-switch span` | `width: var(--toggle-s-thumb-width,18px)；height: var(--toggle-s-thumb-height,12px)` | `border-radius: var(--toggle-thumb-radius,24px)` | `background: var(--toggle-thumb-color,white)` |
| [L5204](../../styles.css#L5204) | `.scribe-skill-badge` | `padding: 0 .4em；font-size: var(--font-ui-smaller)` | `border-radius: var(--radius-s)` | `color: var(--text-muted)；background: var(--background-modifier-hover)` |
| [L5207](../../styles.css#L5207) | `.scribe-skill-menu` | `min-width: max-content；padding: 4px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)；background: var(--background-primary)` |
| [L5208](../../styles.css#L5208) | `.scribe-skill-menu button` | `width: 100%` | — | `background: none` |
| [L5209](../../styles.css#L5209) | `.scribe-skill-menu button:is(:hover,:focus-visible)` | — | — | `background: var(--background-modifier-hover)` |
| [L5210](../../styles.css#L5210) | `.scribe-skill-empty, .scribe-skill-dialog-body button.scribe-skill-drop` | `min-height: 9rem；padding: 1.5rem` | `border-radius: var(--radius-m)` | `border: 1px dashed var(--background-modifier-border)；color: var(--text-muted)；background: transparent` |
| [L5211](../../styles.css#L5211) | `.scribe-skill-dialog-body button.scribe-skill-drop` | `width: 100%；height: auto；padding: 40px 24px；font-size: var(--font-ui-small)` | — | — |
| [L5212](../../styles.css#L5212) | `.scribe-skill-drop > .scribe-chat-icon, .scribe-skill-drop > .scribe-chat-icon svg` | `width: 32px；height: 32px` | — | — |
| [L5213](../../styles.css#L5213) | `.scribe-skill-dialog-body button.scribe-skill-drop:is(:hover,[data-dragging=true])` | — | — | `border-color: var(--interactive-accent)；background: var(--background-modifier-hover)` |
| [L5214](../../styles.css#L5214) | `.scribe-skill-dialog-body button:not(.scribe-skill-drop), .scribe-skill-detail button.mod-cta, .scribe-skill-dependency-head button, .scribe-skill-metadata form button` | `height: 36px；padding: 8px 16px；font-size: 14px` | `border-radius: 8px` | — |
| [L5216](../../styles.css#L5216) | `.scribe-skill-dialog-body .scribe-skill-inline .scribe-chat-icon svg` | `width: 16px；height: 16px` | — | — |
| [L5222](../../styles.css#L5222) | `.scribe-skill-field` | `padding: .4rem 0` | — | — |
| [L5224](../../styles.css#L5224) | `.scribe-skill-field input, .scribe-skill-field select` | `max-width: 100%` | — | — |
| [L5230](../../styles.css#L5230) | `.scribe-skill-detail` | `padding-block: 16px` | — | — |
| [L5232](../../styles.css#L5232) | `.scribe-skill-detail-head h3` | `font-size: var(--font-ui-larger)` | — | — |
| [L5233](../../styles.css#L5233) | `.scribe-skill-detail-head p` | `font-size: var(--font-ui-small)` | — | `color: var(--text-muted)` |
| [L5234](../../styles.css#L5234) | `.scribe-skill-detail-head .clickable-icon` | `width: 28px；height: 28px；padding: 4px` | — | `border: 0；color: var(--text-muted)` |
| [L5236](../../styles.css#L5236) | `.scribe-skill-detail-head > .scribe-skill-inline button.mod-cta` | — | — | `color: var(--text-normal)；background: transparent；border: 0` |
| [L5238](../../styles.css#L5238) | `.scribe-skill-detail-head > .scribe-skill-inline button.mod-cta:hover` | — | — | `background: var(--background-modifier-hover)` |
| [L5239](../../styles.css#L5239) | `.scribe-skill-detail-head .scribe-skill-icon` | `width: 20px；height: 20px` | — | — |
| [L5242](../../styles.css#L5242) | `.scribe-skill-metadata > summary` | `padding: 6px 0；font-size: var(--font-ui-small)` | — | — |
| [L5245](../../styles.css#L5245) | `.scribe-skill-metadata form :is(input, textarea)` | `width: min(260px,100%)` | — | — |
| [L5246](../../styles.css#L5246) | `.scribe-skill-metadata form` | `font-size: var(--font-ui-small)；padding-block: .5rem` | — | — |
| [L5248](../../styles.css#L5248) | `.scribe-skill-workspace aside, .scribe-skill-document` | `min-width: 0` | `border-radius: var(--radius-l)` | `background: var(--background-secondary)` |
| [L5253](../../styles.css#L5253) | `.scribe-skill-workspace [role=tree]` | `padding-inline-start: 0` | — | — |
| [L5254](../../styles.css#L5254) | `.scribe-skill-workspace aside button, .scribe-skill-workspace aside summary` | `width: 100%；height: auto；padding: 6px 8px；font-size: var(--font-ui-small)` | `border-radius: 4px` | `border: 0；color: var(--text-normal)；background: transparent` |
| [L5255](../../styles.css#L5255) | `.scribe-skill-workspace aside summary` | — | — | `color: var(--text-muted)` |
| [L5257](../../styles.css#L5257) | `.scribe-skill-workspace aside .scribe-chat-icon, .scribe-skill-workspace aside .scribe-chat-icon svg` | `width: 14px；height: 14px` | — | — |
| [L5258](../../styles.css#L5258) | `.scribe-skill-workspace aside :is(button,summary):hover` | — | — | `background: var(--background-modifier-hover)` |
| [L5259](../../styles.css#L5259) | `.scribe-skill-workspace aside button[aria-selected=true]` | — | — | `background: var(--background-modifier-hover)` |
| [L5260](../../styles.css#L5260) | `.scribe-skill-doc-head` | `min-height: 44px；padding: .55rem .7rem；font-size: var(--font-ui-small)` | — | — |
| [L5262](../../styles.css#L5262) | `.scribe-skill-segments` | — | `border-radius: 8px` | `border: 1px solid var(--background-modifier-border)` |
| [L5263](../../styles.css#L5263) | `.scribe-skill-segments button` | `padding: 6px 12px；height: auto；font-size: var(--font-ui-smaller)` | `border-radius: 0` | `border: 0；color: var(--text-muted)；background: transparent` |
| [L5264](../../styles.css#L5264) | `.scribe-skill-segments button + button` | — | — | `border-inline-start: 1px solid var(--background-modifier-border)` |
| [L5265](../../styles.css#L5265) | `.scribe-skill-segments button[aria-checked=true]` | — | — | `color: var(--text-on-accent)；background: var(--interactive-accent)` |
| [L5267](../../styles.css#L5267) | `.scribe-skill-draft` | — | `border-radius: 8px` | `background: var(--background-secondary)` |
| [L5269](../../styles.css#L5269) | `.scribe-skill-modal .scribe-skill-draft .scribe-skill-draft-editor` | `padding: 12px` | `border-radius: 0` | `border: 0；background: transparent` |
| [L5270](../../styles.css#L5270) | `.scribe-skill-document .scribe-skill-file-editor, .scribe-skill-modal .scribe-skill-draft-editor` | `width: 100%；min-height: 20rem；font-size: var(--font-ui-small)` | — | — |
| [L5271](../../styles.css#L5271) | `.scribe-skill-document .scribe-skill-file-editor` | `padding: .8rem` | — | `border: 0；background: transparent` |
| [L5275](../../styles.css#L5275) | `.scribe-skill-dependency span` | `width: .55em；height: .55em` | `border-radius: 50%` | — |
| [L5276](../../styles.css#L5276) | `.scribe-skill-dependency .is-ready` | — | — | `background: var(--text-success)` |
| [L5277](../../styles.css#L5277) | `.scribe-skill-dependency .is-missing, .scribe-settings-tab.has-skill-warning::after` | — | — | `background: var(--text-warning)` |
| [L5278](../../styles.css#L5278) | `.scribe-settings-tab.has-skill-warning::after` | `width: .42em；height: .42em` | `border-radius: 100%` | — |
| [L5281](../../styles.css#L5281) | `.scribe-skill-search` | `width: 100%` | — | — |
| [L5292](../../styles.css#L5292) | `:is(.scribe-slash-suggestions, .scribe-reference-menu).scribe-context-popover` | `width: 100%；max-width: 100%；max-height: min(30rem, 55dvh, var(--scribe-composer-popover-height, 30rem))；padding: 6px` | `border-radius: 12px` | — |
| [L5309](../../styles.css#L5309) | `.scribe-app :is(.scribe-slash-suggestions button, .scribe-reference-menu button[role="option"])` | `width: 100%；height: auto；min-height: 30px；padding: 5px 8px` | `border-radius: 8px` | — |
| [L5320](../../styles.css#L5320) | `.scribe-app .scribe-slash-suggestions button > .scribe-chat-icon:first-child` | `width: 16px；height: 16px` | — | `color: var(--text-muted)` |
| [L5327](../../styles.css#L5327) | `.scribe-app .scribe-slash-suggestions button > .scribe-chat-icon:last-child:not(:first-child)` | `width: 14px；height: 14px` | — | `color: var(--text-faint)` |
| [L5335](../../styles.css#L5335) | `.scribe-app .scribe-slash-suggestions button[aria-selected="true"]` | — | — | `background: var(--background-modifier-hover)` |
| [L5339](../../styles.css#L5339) | `.scribe-app .scribe-slash-suggestions button[aria-disabled="true"], .scribe-app .scribe-slash-suggestions button[aria-disabled="true"]:hover` | — | — | `color: var(--text-muted)` |
| [L5353](../../styles.css#L5353) | `.scribe-slash-suggestions small` | `min-width: 0；font-size: var(--font-ui-smaller)` | — | `color: var(--text-muted)` |
| [L5362](../../styles.css#L5362) | `.scribe-slash-panel` | `min-width: 0` | — | — |
| [L5369](../../styles.css#L5369) | `.scribe-slash-panel-head` | `padding: 2px 2px 6px` | — | — |
| [L5377](../../styles.css#L5377) | `.scribe-app .scribe-slash-panel-head > button` | `width: 24px；height: 24px；padding: 0` | `border-radius: 6px` | — |
| [L5396](../../styles.css#L5396) | `.scribe-slash-panel-list` | `padding-top: 4px` | — | — |
| [L5407](../../styles.css#L5407) | `.scribe-slash-mcp-row` | `padding: 6px 4px；font-size: var(--font-ui-small)` | — | — |
| [L5432](../../styles.css#L5432) | `.scribe-app .scribe-slash-suggestions :is(button.scribe-slash-mcp-row, button.scribe-slash-agent-row):disabled` | — | — | `background: transparent；color: var(--text-muted)` |
| [L5443](../../styles.css#L5443) | `.scribe-slash-panel-field` | `width: 100%` | — | — |
| [L5448](../../styles.css#L5448) | `.scribe-slash-panel-actions` | `padding: 8px 2px 2px` | — | — |
| [L5455](../../styles.css#L5455) | `.scribe-app .scribe-slash-panel-actions button` | `padding-inline: 10px` | — | — |
| [L5459](../../styles.css#L5459) | `.scribe-app .scribe-slash-panel-actions button.mod-cta` | — | — | `background: var(--interactive-accent)；color: var(--text-on-accent)` |
| [L5464](../../styles.css#L5464) | `.scribe-slash-panel-message` | `font-size: var(--font-ui-small)` | — | `color: var(--text-normal)` |
| [L5472](../../styles.css#L5472) | `.scribe-slash-panel-info` | `padding: 2px 4px` | — | — |
| [L5476](../../styles.css#L5476) | `.scribe-slash-panel-info p` | `font-size: var(--font-ui-small)` | — | — |
| [L5488](../../styles.css#L5488) | `.scribe-skill-command-list` | `min-width: 0；padding-top: 4px` | — | — |
| [L5503](../../styles.css#L5503) | `.scribe-app .scribe-slash-suggestions .scribe-skill-menu-row > button:first-child` | `width: auto；height: auto；min-width: 0；padding: 5px 8px` | — | — |
| [L5513](../../styles.css#L5513) | `.scribe-app .scribe-slash-suggestions .scribe-skill-menu-row > button[role="switch"]` | `width: 28px；height: 28px；min-height: 0；padding: 0` | — | — |
| [L5561](../../styles.css#L5561) | `.scribe-mcp-description, .scribe-mcp-loading, .scribe-mcp-field small, .scribe-mcp-tool-detail` | `font-size: var(--font-ui-smaller)` | — | `color: var(--text-muted)` |
| [L5576](../../styles.css#L5576) | `.scribe-mcp-toolbar .search-input-container input, .scribe-mcp-field :is(input, select, textarea)` | `width: 100%` | — | — |
| [L5580](../../styles.css#L5580) | `.scribe-mcp-group` | — | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)` |
| [L5586](../../styles.css#L5586) | `.scribe-mcp-group button` | `padding-inline: 10px；font-size: var(--font-ui-smaller)` | `border-radius: 0` | `border: 0；color: var(--text-muted)；background: transparent` |
| [L5598](../../styles.css#L5598) | `.scribe-mcp-group button + button` | — | — | `border-inline-start: 1px solid var(--background-modifier-border)` |
| [L5599](../../styles.css#L5599) | `.scribe-mcp-group button[aria-pressed="true"]` | — | — | `color: var(--text-normal)；background: var(--background-modifier-hover)` |
| [L5613](../../styles.css#L5613) | `.scribe-mcp-row` | — | — | `background: transparent` |
| [L5627](../../styles.css#L5627) | `.scribe-mcp-empty` | `padding: 28px 12px；font-size: var(--font-ui-small)` | — | `color: var(--text-muted)` |
| [L5634](../../styles.css#L5634) | `.scribe-mcp-row, .scribe-mcp-tool-head` | `min-width: 0；padding: 3px 8px` | — | — |
| [L5642](../../styles.css#L5642) | `.scribe-mcp-row.is-drop-target` | — | — | `background: var(--background-modifier-hover)` |
| [L5646](../../styles.css#L5646) | `.scribe-mcp-row button.scribe-mcp-row-main, .scribe-mcp-tool-head button.scribe-mcp-tool-name` | `min-width: 0；height: auto；padding: 4px 0` | — | `background: transparent` |
| [L5667](../../styles.css#L5667) | `.scribe-mcp-row .scribe-mcp-reorder` | `width: 22px；height: 24px；padding: 0` | — | — |
| [L5699](../../styles.css#L5699) | `.scribe-mcp-row button[role="switch"], .scribe-mcp-modal button[role="switch"]` | `width: 30px；height: 17px；min-width: 0；padding: 0` | `border-radius: 10px` | `border: 0；background: var(--background-modifier-border-hover)` |
| [L5712](../../styles.css#L5712) | `.scribe-mcp-row button[role="switch"]::after, .scribe-mcp-modal button[role="switch"]::after` | `width: 11px；height: 11px` | `border-radius: 50%` | `background: var(--toggle-thumb-color, white)` |
| [L5723](../../styles.css#L5723) | `.scribe-mcp-row button[role="switch"][aria-checked="true"], .scribe-mcp-modal button[role="switch"][aria-checked="true"]` | — | — | `background: var(--interactive-accent)` |
| [L5729](../../styles.css#L5729) | `.scribe-mcp-threshold input` | `width: 5.5rem` | — | — |
| [L5746](../../styles.css#L5746) | `.scribe-mcp-secret-name` | `min-width: 0` | — | — |
| [L5747](../../styles.css#L5747) | `.scribe-mcp-secret-picker, .scribe-mcp-secret-picker .scribe-secret-button` | `min-width: 0` | — | — |
| [L5748](../../styles.css#L5748) | `.scribe-mcp-secret-picker .scribe-secret-button` | `width: auto` | — | — |
| [L5751](../../styles.css#L5751) | `.scribe-mcp-advanced` | `min-width: 0；padding: 8px 10px` | `border-radius: var(--radius-m)` | `border: 1px solid var(--background-modifier-border)` |
| [L5752](../../styles.css#L5752) | `.scribe-mcp-advanced summary` | `font-size: var(--font-ui-small)` | — | — |
| [L5754](../../styles.css#L5754) | `.scribe-search-advanced` | — | — | `border: 0` |
| [L5759](../../styles.css#L5759) | `.scribe-mcp-status, .scribe-mcp-tool-switch` | `font-size: var(--font-ui-smaller)` | — | `color: var(--text-muted)` |
| [L5762](../../styles.css#L5762) | `.scribe-mcp-issue` | `font-size: var(--font-ui-small)` | — | `color: var(--text-error)` |
| [L5765](../../styles.css#L5765) | `.scribe-mcp-import textarea` | `min-height: 12rem` | — | — |
| [L5766](../../styles.css#L5766) | `.scribe-mcp-import .scribe-mcp-issue` | `max-height: 9rem` | — | — |
| [L5774](../../styles.css#L5774) | `.scribe-app button.scribe-compose-mode` | `width: auto；padding-inline: 7px；font-size: var(--font-ui-small)` | — | `border: 1px solid var(--background-modifier-border)；background-color: var(--background-secondary)` |
| [L5784](../../styles.css#L5784) | `.scribe-compose-mode-icon` | — | — | `color: var(--text-accent)` |
| [L5789](../../styles.css#L5789) | `.scribe-compose-mode-icon .scribe-chat-icon` | `width: 14px；height: 14px` | — | — |
