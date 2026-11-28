# 阶段 2A · 共享控件依赖验证

## 许可证与 React 兼容性

**机器验证。** 按优先级锁定下列精确候选版本，读取 npm 注册表公布的许可证及 React、React DOM 的兼容范围。项目锁定的 React 和 React DOM 均为 19.3.1。

| 候选 | 版本 | 许可证 | React 和 React DOM 声明的兼容范围 |
|---|---|---|---|
| React Aria Components | 1.22.1 | Apache-2.0 | `^16.8.0 ∨ ^17.0.0-rc.1 ∨ ^18.0.0 ∨ ^19.0.0-rc.1` |
| Base UI | 1.9.0 | MIT | `^17 ∨ ^18 ∨ ^19` |
| Radix UI | 1.8.1 | MIT | `^16.8 ∨ ^17.0 ∨ ^18.0 ∨ ^19.0 ∨ ^19.0.0-rc` |

三者均满足第 1 项。可按精确版本运行 `npm view <包名>@<版本> version license peerDependencies --json` 复核。[React Aria 发布记录](https://registry.npmjs.org/react-aria-components/1.22.1) · [Base UI 发布记录](https://registry.npmjs.org/@base-ui%2freact/1.9.0) · [Radix 发布记录](https://registry.npmjs.org/radix-ui/1.8.1)
