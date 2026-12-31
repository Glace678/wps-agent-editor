# Desktop Performance Baselines (`scripts/desktop-perf/baselines`)

本目录维护真实 Tauri v2 桌面容器的固定样本冷/热态性能基线。回归门禁严格校验 `platform`（平台键）与 `buildProfile`（`debug` / `release`）双重匹配，**严禁跨平台或跨构建配置混比基线，严禁静默跳过缺失或未验证指标，严禁伪造未实测基线**。

## 平台与构建配置验证状态

| Platform Key | OS / Arch | WebView Engine | `debug` Profile | `release` Profile | 说明 |
| --- | --- | --- | --- | --- | --- |
| `linux-x86_64-xvfb` | Linux x86_64 (Xvfb) | WebKitGTK 4.1 | `verified` (3/7 实测，4/7 标为 `unverified`) | `unverified` | CI 工作流 `.github/workflows/desktop-perf.yml` 负责在 Linux/xvfb + WebDriver 环境实测采样并上传完整报告 |
| `windows-x86_64-webview2` | Windows x86_64 | WebView2 (Edge) | `unverified` | `unverified` | 待真机采集（未验证前禁止启用门禁对比） |
| `macos-aarch64-wkwebview` | macOS arm64 | WKWebView | `unverified` | `unverified` | 待真机采集（未验证前禁止启用门禁对比） |

## 采样口径

1. **确定性固定样本（Deterministic Fixtures）**
   - 运行时在隔离临时目录生成固定大小与内容哈希的样本，避免向 Git 提交大体积二进制：
     - `sample-2mib.txt`：精确 2 MiB (`2,097,152` bytes) UTF-8 纯文本。
     - `sample-fixed-pages.docx`：固定 20 页 OOXML DOCX。
     - `sample-fixed-sheets.xlsx`：固定 500 行 × 10 列 OOXML XLSX。
     - `sample-fixed-pages.pdf`：固定 20 页 PDF 1.4。
2. **渲染服务与无头托管**
   - `debug` 模式复用 `scripts/serve-prod-renderer.mjs` 监听 `127.0.0.1:24321`（强制校验生产 CSP 头与 `Content-Type`）。
   - `release` 模式直接测量内置打包前端资源，不启动外部静态服务。
   - Linux 无头模式统一通过 `dbus-run-session` + `xvfb-run` + `NO_AT_BRIDGE=1` + `WEBKIT_DISABLE_COMPOSITING_MODE=1` 启动，使用 `detached: true` + `process.kill(-pid)` 完整回收进程组，并持续消费 `stdout`/`stderr`。
3. **冷启动至可交互（Cold Boot）**
   - 每次采样创建全新隔离的 XDG / HOME 目录并独立冷启容器（默认 `n = 5`，最小 `n = 3`）。
   - 通过真实 WebView DOM 根节点挂载与首次真实 Rust IPC 握手（`files_get_home`）记录 `firstInteractiveMs` 与 `firstIndexHtmlMs`，按 `office-agentic` 子树采集主进程 + WebKit 子进程峰值 `VmRSS` / `VmHWM`。
4. **大文件热打开与保存（Warm Open/Save）**
   - 在**同一常驻容器会话**内完成 `1` 次丢弃预热 + `n = 5` 次真实打开与保存采样，覆盖 `txt`、`docx`、`xlsx`。
   - 全部读写经由真实 Rust IPC（`files_open` -> `documents_read_file` / `documents_prepare_word` / `documents_prepare_spreadsheet` -> `documents_save_text` / `documents_save_binary`），每次保存校验目标文件实际落盘且 SHA-256 哈希变化。

## 抗噪声回归判定公式（Median + Trimmed Mean + MAD）

严禁使用单次采样或固定定时器。所有指标均输出 `median`、`trimmedMean`、`mad`、`iqr` 与原始样本数组 `rawSamples`，回归判定采用：

```text
observedMedian > baselineMedian + Math.max(baselineMedian * relTol, absFloor, 3 * observedMad)
```

默认容差：
- **时间指标（`time`）**：`relTol = 0.20`，`absFloor = 150 ms`
- **内存指标（`memory`）**：`relTol = 0.15`，`absFloor = 32 MiB`

缺失/未验证基线项保护：
- 当报告中存在实测样本但基线缺失或标为 `unverified` 时，门禁**不会静默跳过**，而是显式记录在 `missingBaselineMetrics` 与 `warnings` 中；启用 `--strict-baseline` 时直接判定失败。

## 常用命令

```bash
# 运行统计、反伪测量与进程组回收单测
npm run test:desktop:perf:stats

# 仅生成并校验确定性测试样本清单（不启动桌面二进制）
npm run test:desktop:perf -- --mode fixtures-only

# 运行真实容器冷/热采样并输出完整 JSON 报告
npm run test:desktop:perf -- --profile release --platform linux-x86_64-xvfb --samples 5 --report /tmp/perf-report.json --allow-unverified-baseline

# 离线校验已采集的性能报告 JSON
npm run test:desktop:perf -- --mode check-report --profile debug --platform linux-x86_64-xvfb --report /tmp/perf-report.json
```
