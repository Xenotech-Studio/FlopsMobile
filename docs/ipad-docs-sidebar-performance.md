# iPad 文档侧栏动画排查（2026-10-29）

基线：`ac8d53b`。设备：`DocsResizeProbe`，iPad Pro 11-inch (M4)，iOS 27.0 模拟器，Debug / Hermes / Fabric。使用独立本地测试服务（19018）和 Metro（8117），加载有长正文的 `Gesture verification` 文档；未使用真实用户数据。横屏窗口 1210pt，关闭全局侧栏后，文档可用宽度在 910–1210pt 间变化，始终高于 720pt 阅读上限。

## 定位与修复

确认有两条不必要的更新路径：

1. `DeferredWidthView` 的宽屏分支把每次 `onLayout` 宽度送入 `setWidth`。虽然内层正文已有 720pt 上限，外层仍发生“原生布局 → JS 状态提交 → 原生布局”的逐帧往返。
2. `treeOpen` 变化重新执行 `DocsScreen`，其内联 `onSelectChild` 每次产生新函数；未 memo 的 `DocPreviewScreen` 随之重渲染正文块。这是采集到的最大单次 React 工作，而不是目录树首次挂载。

修复：宽屏用 `left: 0 / right: 0` 原生伸展，只记录测量值，不提交宽度状态；`DocPreviewScreen` 使用默认浅比较的 `React.memo`，调用方复用已有稳定的 `onTreeSelect`。文档 id、主题、方向等正常变化仍会更新。

窄屏继续使用原有数值宽度、左侧定位、裁剪和 120ms quiet timer。宽屏伸展样式额外保留 `minWidth: 720`，保证首次越过阈值的原生布局不会在 JS 收到 `onLayout` 前先让正文重排；随后切换到数值 720，再于静止后提交真实窄宽。没有修改侧栏手势构造、命中区、级联路由或动画参数，也没有把 PDF / 表格等全宽视图强制限到 720pt。

其他候选：目录树原本就保持挂载，内层宽度固定；手势 `onUpdate` 使用 UI 线程 shared value；`BlurHeaderBackground` 实际是普通渐变。此次没有重写目录树或玻璃组件。

## 量化结果与测量限制

临时探针记录 viewport / setWidth 标记、正文和树的 React Profiler `actualDuration`、Reanimated UI 帧间隔；静止后批量写日志，避免逐帧网络输出。探针已从交付源码移除，保留在 `/tmp/docs-wide-perf/`。

实际 XCTest 操作：每轮 8 次点击、6 次拖动。

| 指标 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 14 次操作的宽度 setState 总数 | 545 | 0 |
| 正文单次 React 提交最大耗时 | 7.391ms | 0.027ms |
| 正文 React 提交累计耗时 | 98.102ms | 2.030ms |
| UI 帧间隔最大值 | 52.628ms | 58.814ms |

**不能把这组最大帧间隔当作修复效果。** 65 秒原生 `sample` 显示主线程约 3401 个毫秒采样在 `XCTPerformOnMainRunLoop → XCTElementSnapshotRequest → accessibilitySnapshot` 路径中；测试工具在手势结束附近同步遍历无障碍树。原生采样文件为 `native-sample.txt`。

为排除该干扰，让 XCTest 完全退出，再通过临时入口每 1.5 秒调用一次相同的 `toggleTree` 处理函数，连续 12 次开关（各 6 次），不请求无障碍快照：

| 指标 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 宽度 setState 总数 | 171 | 0 |
| 正文单次提交最大耗时 | 15.339ms | 0.021ms |
| 各次操作最贵正文提交的中位数 | 11.947ms | 0.017ms |
| 正文提交累计耗时 | 143.612ms | 0.758ms |
| UI 帧间隔最大值 | 16.667ms | 16.667ms |

结论：已消除可量化的宽屏 JS 提交和正文重渲染开销；此次模拟器脱离 XCTest 后，修改前后均未复现用户报告的单帧停顿，因此不能声称已经证明真机掉帧消失。帧回调也不等于 GPU 呈现帧统计。需要用户原 iPad / 原文档确认体感；图片、visual、PDF 混合文档没有独立性能采样。

## 验证与证据

本机证据目录：`/tmp/docs-wide-perf/`。

- `metrics-before.jsonl` / `metrics-after-react.jsonl`：真实点击、拖动日志。
- `metrics-before-isolated.jsonl` / `metrics-after-isolated.jsonl`：脱离 XCTest 的处理函数对照；`summary-*.json` 为逐操作汇总。
- `wide-before-corrected.log` / `wide-after.log`：前后操作测试均通过。
- `UITests/`、`toggle.cjs`、`widthProbe.ts`、`instrumentation-before.patch` 和 `*.instrumented.tsx` / `*.after-instrumented.tsx`：采样工具及临时源文件。
- `before-wide.png`、`after-wide-1.png`、`after-wide-2.png`：`simctl` 截图；后两张分别为收起、展开后的正文布局。

交付前检查：

- 最终无性能探针的 XCTest 两项通过（`ui-final.log`）：竖屏三轮跨阈值拖动、目录优先于全局侧栏的打开级联、恢复窄屏布局；横屏八次点击和六次拖动。`portrait-narrow.png` / `portrait-wide.png` / `portrait-cascade.png` / `portrait-final.png` 为 XCTest 截图，`final-wide.png` 为最终 simctl 截图。
- 指定 generic iOS Debug `xcodebuild` 通过（`build-device.log`）。
- Jest 基线和修改后均为 **395 passed / 4 failed / 2 skipped**；同样两个失败 suite（`conversationReferences` 四个既有失败，`App` 既有加载失败）。`DeferredWidthView` 六项测试通过，增加了宽屏零提交和原生阈值保护断言。
- tsc 仍为原有 18 个诊断；eslint 全量仍为 121 errors / 454 warnings。去除进程号和修改引起的行号偏移后，无新增诊断。
- 主仓后端检查：pytest 在收集阶段因环境缺少 transport key 配置等出现现有环境错误，server golden 同样被缺失配置阻塞；steward golden 通过。没有修改后端或绕过数据库隔离。
