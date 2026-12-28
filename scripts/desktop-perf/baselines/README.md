# Desktop Performance Baselines (`scripts/desktop-perf/baselines`)

本目录维护真实 Tauri v2 桌面容器的固定样本冷/热态性能基线。回归门禁严格校验 `platform`（平台键）与 `buildProfile`（`debug` / `release`）双重匹配，**严禁跨平台或跨构建配置混比基线**。

## 平台与构建配置验证状态

| Platform Key | OS / Arch | WebView Engine | `debug` Profile | `release` Profile | 说明 |
| --- | --- | --- | --- | --- | --- |
| `linux-x86_64-xvfb` | Linux x86_64 (Xvfb) | WebKitGTK 4.1 | `verified` (`main@ee50f26c`) | `unverified` | 首批实测参考值来自 `artifacts/pFaSX8jptTA/real-container-ipc-probe.json` |
| `windows-x86_64-webview2` | Windows x86_64 | WebView2 (Edge) | `unverified` | `unverified` | 待真机采集（未验证前禁止启用门禁对比） |
| `macos-aarch64-wkwebview` | macOS arm64 | WKWebView | `unverified` | `unverified` | 待真机采集（未验证前禁止启用门禁对比） |

## 采样口径

1. **确定性固定样本（Deterministic Fixtures）**
   - 运行时在系统临时目录生成固定大小与内容哈希的样本，避免向 Git 提交大体积二进制：
     - `sample-2mib.txt`：精确 2 MiB (`2,097,152` bytes) UTF-8 纯文本。
     - `sample-fixed-pages.docx`：固定 20 页 OOXML DOCX。
     - `sample-fixed-sheets.xlsx`：固定 500 行 × 10 列 OOXML XLSX。
     - `sample-fixed-pages.pdf`：固定 20 页 PDF 1.4。
2. **冷启动至可交互（Cold Boot）**
   - 每次采样创建全新隔离的 XDG / 用户数据目录。
   - 默认重复 `n = 5` 次（最小 `n = 3`，禁用单次采样）。
   - 记录 `firstWebKitWebProcessMs`、`firstIndexHtmlMs`、`firstInteractiveMs` 及进程树峰值 `VmRSS` / `VmHWM`。
3. **大文件打开与保存（Warm Open/Save）**
   - 固定执行 `1` 次丢弃预热，随后重复 `n = 5` 次打开并修改保存固定 2 MiB 样本。
   - 记录打开耗时、保存落盘耗时与进程树峰值内存。

## 抗噪声回归判定公式（Median + MAD）

严禁使用单次采样或简单平均值。所有指标均基于样本中位数（Median）、MAD（Median Absolute Deviation）与 IQR：

```text
observedMedian > baselineMedian + Math.max(baselineMedian * relTol, absFloor, 3 * observedMad)
```

默认容差：
- **时间指标（`time`）**：`relTol = 0.20`，`absFloor = 150 ms`
- **内存指标（`memory`）**：`relTol = 0.15`，`absFloor = 32 MiB`

高噪声保护：
- 当 `observedMad > 0.25 * observedMedian` 时，报告标记 `noisyRun: true`，并自动追加 `2` 次采样重测以降低宿主机争抢引起的假阳性/假阴性。
- 超限失败时输出完整原始样本数组（`rawSamples`）与各子进程内存明细（`processMemoryBreakdown`）。

## 常用命令

```bash
# 仅生成并校验确定性测试样本清单（不启动桌面二进制）
npm run test:desktop:perf -- --mode fixtures-only

# 运行完整冷/热采集并与指定平台和构建配置基线对比
npm run test:desktop:perf -- --profile debug --platform linux-x86_64-xvfb --samples 5

# 离线校验已采集的性能报告 JSON
npm run test:desktop:perf -- --mode check-report --profile debug --platform linux-x86_64-xvfb --report /tmp/perf-report.json
```
