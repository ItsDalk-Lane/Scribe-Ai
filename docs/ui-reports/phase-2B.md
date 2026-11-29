# 阶段 2B · 共享界面原语

2026-11-29 用户确认采用 Base UI 1.9.0。按钮、单行输入框、单选下拉、浮层、菜单沿用阶段 2A 的验收结果。设置页保留 Obsidian 原生设置行。分段单选、离散滑块、原生复选框纳入本阶段。[采用决定](../ui-decisions.md) · [阶段 2A 实机记录](phase-2A-host.md)

## 逐项验收

| 项目 | 验证内容及独立审查结果 |
| --- | --- |
| Node 交互测试 | 独立审查通过。受控输入、键盘、点击、焦点与卸载均在现有生产版 React 测试入口中生效。 |

## Node 交互测试环境

**安装验证。** 在阶段 2A 收尾提交的独立临时副本中运行 `npm ci`，再用 `npm install --save-dev --save-exact @testing-library/react@16.3.3 happy-dom@21.0.4` 安装候选。Testing Library 的 React 和 React DOM 对等依赖均接受 19.3.1。npm 解析出一份原有的 React 和 React DOM，并自动安装对等依赖 `@testing-library/dom@10.4.2`。与起点锁文件逐条比较，新增 19 个仅开发期使用的包条目，原有条目全部相同。用最终锁文件再次执行 `npm ci` 成功。实测环境为 Node 24.16.0、npm 11.13.0。

**使用方式。** 项目原测试打包器编入生产版 React，直接使用 Testing Library 的默认渲染入口会收到 `React.act is not a function`。交互测试沿用已有的 React 根和同步渲染机制，按可访问角色和名称查找元素，再通过 Testing Library 的公开事件接口操作控件。每次派发事件时临时使用 React 的同步刷新接口，结束后恢复原配置。测试文件先导入共享测试辅助模块，再导入控件；这样 React 加载时就能从 Happy DOM 的文档判断是否支持原生输入事件。每个测试有自己的挂载节点，测试结束时卸载并移除该节点，当前测试文件结束后关闭模拟窗口并恢复环境。[共享测试辅助模块](../../src/ui/tests/renderInDom.ts) · [首次交互回归](../../src/ui/tests/renderInDom.test.tsx)

**复算。** 运行 `npm test`。该用例由已有的 TypeScript 测试收集规则自动执行，覆盖点击更新、真实焦点、编辑受控输入、忽略无关按键、回车更新，以及卸载时的副作用清理。样式、几何定位和系统输入法继续使用对应的浏览器或宿主验收。
