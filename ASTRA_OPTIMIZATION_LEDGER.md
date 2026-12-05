# WPS Agent Editor 云端深度优化与修复总账

**结论：这批补丁可以复核，不是全平台发布放行。** 打开一份合法的加密 PDF、在正在启动的表格粘贴一个值、从同大小同修改时间的历史文件恢复，原先都可能产生错误结果。此次修复了这些路径，并用真实文件、反序回包或真实引擎验证。作为交付门禁，前端行为回归与依赖审计已跑通；GTK 全工程编译和 Vite 生产构建没有跑通，不能宣称六平台全绿、体积达标或“没有其他问题”。

- 仓库：`Glace678/wps-agent-editor`，基线 `c666a2c84ee2a03fc40a68018329054b467d5528`，代码验收点 `e052250470d3f7a54544dde1cf41d3afd1bfa95e`。本文件与更新的索引另置于最后一笔文档提交。日期：2026-12-05。
- 交付边界：独立本地分支 `audit/astra-reliability-20261205`；未推送、未创建 PR、未修改主分支。未对线上服务执行安全测试，未使用真实用户文件、密码、API 凭据。测试中的密码是程序创建的本地测试文档自己的密码。
- 分级按潜在用户后果，不是 CVSS 分。P0：存在可定位的错误覆盖/数据损坏或恢复失败；P1：功能、竞态、协议、资源或校验错误；P2：性能、体验与本地化。一个编号代表同一成因/修复链，可含多个症状；一次测试不是一个新缺陷，依赖审计四包亦只记一组。

## 1. 量化结果

|项目|基线|修复后|口径|
|---|---:|---:|---|
|Git 跟踪文件|751|758|代码点为 757 文件；提交本总账后为 758，SOURCE-INDEX 已存在。不是声称逐行双人审完 758 件。|
|改动文件|—|88 + 2|代码/测试/CI 88 个：src 36、src-tauri 26（含 Cargo 文件）、scripts 17、浏览器用例 3、工作流 3、根配置 3；再加总账、索引。同一文件多次提交只算一次。|
|代码差量|—|+3,824 / −1,432|基线至代码验收点；不含总账/索引。|
|明确修复的风险组|—|38|P0 7，P1 28，P2 3。下文每组含触发、机制、定位和验证方法。|
|Rust 显式测试声明|180|197|逐个数 `#[test]`、`#[tokio::test]` 等显式声明；9 个模块新增 17 项。不含宏展开由 ts-rs 生成的测试；**不是**全工程运行通过数。|
|根 scripts/test-* 文件|52|55|新增缓存、PDF 生命周期、演示预处理竞态 3 个执行文件，另外更新 6 个已有脚本测试及 1 个发布契约。|
|无浏览器结构脚本|35/35|38/38|原有覆盖均保留。新缓存 9、PPTX prepare 10、PDF 生命周期 **350** 个动态断言。断言数不等于独立用例数。|
|Playwright 定义 / 参数展开|28 / 31|34 / 37|3 个现有 spec 修改；新增 6 个定义。基线 31 是用例列表不是基线全套实测。最终实跑见门禁表。|
|Web 金丝雀步骤|21 定义|21/21|每一步可包含多个脚本/E2E；不与结构测试、完整 E2E 重复相加。|
|显式改动测试文件数|—|22|9 个新 Rust 测试所在生产模块＋9 个 scripts/test-* 文件＋1 个发布契约＋3 个 E2E spec。|
|全量 / 生产依赖审计|4 / 2|0 / 0|未豁免 high/critical 数；既有两个未匹配例外保留，未增加例外。不是“任意级别全部为零”。|
|Web 初始加载 gzip，本次实测|无|无|基线/候选都未产生有效产物，不能填收益百分比。仓库历史锚点为 1,754,170 B（`8234cb9`），允许增幅 10%，不是上述两次实测值。|
|安装包体积 / 原生实机|未测|未测|无六平台安装包，未确认 <100 MiB，未测真实系统钥匙串与安装/卸载。|

## 2. 修复对账

“同文件”指该行第一项定位；定位在代码验收点。回归既有新加的行为断言，也有现成契约。仅静态覆盖或只做交叉类型检查的地方均有标明。

### [P0 · F01 历史恢复]

- **定位**：`src-tauri/src/files/history.rs:153,192,302`。
- **触发与根因**：当前文档和最近备份长度、修改时间均相同而字节不同；恢复前的强制快照曾误判为同一版本。
- **改动**：显式恢复按内容去重；从同一快照句柄限量读完、确认字节长度后才覆盖现文档。
- **验证**：src-tauri/src/files/history.rs:371,400；同大小同时间不同内容、过大备份保持原件。

### [P1 · F02 原子保存]

- **定位**：`src-tauri/src/files/atomic.rs:9,32,125`。
- **触发与根因**：临时名附加完整原名，合法长文件不可保存；多条失败路径可能遗留临时文件；Unix 权限在替换后才调整。
- **改动**：固定短前缀＋UUID；创建成功才接管清理，失败时先关闭文件；Unix 在刷新和替换前设置权限。
- **验证**：同文件 :301,335,346；实际 245 字节文件名、替换失败清理、Unix 权限。

### [P1 · F03 Windows 替换]

- **定位**：`src-tauri/src/files/atomic.rs:144,170,227,286`。
- **触发与根因**：共享锁可恢复而永久错误不可恢复；原先重试与退出路径不能同时正确处理二者，安全描述符也需在所有分支释放。
- **改动**：仅对 Win32 32/33 做有界重试；每次复查父路径；DACL 按所有权释放。
- **验证**：同文件 :318；纯逻辑白名单和上限实跑，Windows GNU 类型检查；未宣称 Win32 实机抢锁。

### [P0 · D01 PPTX 保留未知内容]

- **定位**：`src-tauri/src/documents/presentation.rs:1083,2158`。
- **触发与根因**：仅为增删排页重建整个幻灯片列表时，会丢掉原有命名空间、扩展、属性，非前缀 p/r 的有效文件也会失真。
- **改动**：按真实命名空间解析关系，按字节位置只替换目标节点，保留周边 XML。
- **验证**：同文件 :3395，非标准前缀与扩展夹具在旧代码失败、修复后通过。

### [P1 · D02 PPTX 复制备注]

- **定位**：`src-tauri/src/documents/presentation.rs:1799,1900,1968`。
- **触发与根因**：复制后沿用源 slide 的 notesSlide，或遗漏关系与指回新 slide 的链接，两个页面的备注相互影响。
- **改动**：克隆备注部件与关系，更新幻灯片回链；母版、媒体和不相关部件维持原引用。
- **验证**：同文件 :3320，比较压缩包部件和新旧两组关系，旧红新绿。

### [P1 · U01 更新健康超时]

- **定位**：`src-tauri/src/update_health.rs:796,802,828`。
- **触发与根因**：截止时刻过去但守护进程还没轮询时，迟到的声明或确认曾使事务转为健康。
- **改动**：确认、重绑和声明直接校验持久状态的期限，超限不再推进事务。
- **验证**：同文件 :4393；在截止前、正好截止、之后分别穿过入口。

### [P0 · U02 回滚被二次中断]

- **定位**：`src-tauri/src/update_health.rs:1179`。
- **触发与根因**：目标已移动而恢复又失败时，重试可能清理目前唯一可恢复的旧目标。
- **改动**：只有替换并校验成功才清理；恢复可从目标已移开的中间态继续。
- **验证**：同文件 :4217,4232；注入普通 I/O 失败后确认旧材料在、第二次可恢复。

### [P1 · U03 更新状态判别]

- **定位**：`src-tauri/src/update_health.rs:1886,1911,2055`。
- **触发与根因**：损坏 JSON、一时不可读与未来 schema 走了近似清理分支；启动失败可能抹去仍可用的恢复材料。
- **改动**：只隔离可证实损坏的原字节，保留旧包；I/O 或未知新版本不移动文件。
- **验证**：同文件 :4563,4602；分别校验隔离件、原状态与备份。

### [P1 · N01 流式协议]

- **定位**：`src-tauri/src/providers/sse_limits.rs:15,27,55`；`src-tauri/src/agents/provider.rs:507,552,592,659`。
- **触发与根因**：网络分片可落在 UTF‑8/CRLF 中部，并可在最后事件后直接 EOF；按完整事件计时会错杀持续有字节的流。
- **改动**：流量限额按字节，跨分片处理 CR、LF、CRLF 与多行，EOF 分发尾帧；连接、读头和流内空闲分别限时。
- **验证**：sse_limits.rs:129–184 的可执行测试；provider.rs:1314 新增尾 delta/用量单测（全 crate 未跑至此）。

### [P1 · N02 进程输出边界]

- **定位**：`src-tauri/src/process/mod.rs:10,45`；`src-tauri/src/process/debugger.rs:563,1096,1405`；`src-tauri/src/process/runner.rs:405`。
- **触发与根因**：一段 UTF‑8 字节分两次读会变成替换字符；调试器启动等 inspector 行时可能持续读取过长 stderr。
- **改动**：流式解码保留残余至下块/EOF；明确 Python 输出编码；按剩余预算＋一个探测字节读 inspector。
- **验证**：process/mod.rs 中 output_utf8_tests；debugger.rs:1549；抽取的真实函数测试通过。

### [P1 · N03 PTY 提前退出]

- **定位**：`src-tauri/src/process/terminal.rs:620,729`；`src/components/layout/panel/TerminalView.tsx`。
- **触发与根因**：无输出直接挂断时轮询可能不醒；退出事件早于启动应答时前端可能把会话重置为运行。
- **改动**：识别挂断/错误状态，按精确会话 ID 合并启动结果、不覆盖既有退出。
- **验证**：terminal.rs:729；tests/e2e/terminal.spec.ts:238,367,392（3 条浏览器用例）。

### [P1 · N04 调试会话串线]

- **定位**：`src/stores/debug.store.ts:116,135,215`；`src/lightweight-office/editors/CodeEditor.tsx:393–444`；`src/components/layout/panel/DebugConsoleView.tsx`。
- **触发与根因**：旧会话的异步结果、选项卡切换或启动期间点停止可能重写新会话的调试状态。
- **改动**：启动先占用新 sessionId；事件、清理和 stop 的返回值核对归属，只收敛匹配会话。
- **验证**：scripts/test-desktop-channel-contract.ts:113–173；过期事件、异步结束、已停止情况。

### [P1 · N05 聊天增量与结束]

- **定位**：`src/stores/agent.store.ts:86,138,245`；`src/components/agent/AgentSidebar.tsx:238,324`。
- **触发与根因**：把相同的相邻增量误判为重放，重复汉字会少一字；失败/取消后子调用可能永久显示 streaming。
- **改动**：追加 delta 而非按内容去重；按 runId 收敛所有相关消息，隔离其他运行与历史轨迹。
- **验证**：scripts/test-desktop-channel-contract.ts:146；相同字面增量、多个子调用和无关 run。

### [P0 · B01 跨文档 Agent 命令]

- **定位**：`src/components/agent/AgentSidebar.tsx:145,278`；`src/lightweight-office/agent/document-bridge.ts:214–288`；`src/lightweight-office/agent/useAgentBridge.ts:18`。
- **触发与根因**：运行期间用户切到另一标签，排队命令可能落在当下选中的错误文档；重挂载间请求也可能收不到回复。
- **改动**：运行即绑定文件、版本与代次，排队前后验证，过期返回冲突；回复不依赖旧渲染订阅存活。
- **验证**：scripts/test-agent-document-bridge.ts:179–223（A/B、切换、冲突、过期命令）；现有 84 IPC 名称契约。

### [P1 · B02 Word 实时读取与替换]

- **定位**：`src/components/agent/AgentSidebar.tsx:145–220`；`src/lightweight-office/agent/document-bridge.ts:529–548,571–583`。
- **触发与根因**：编辑器内内容新于磁盘；纯文本替换字符串中的 `$&` 等可能按 JS 模板解释。
- **改动**：优先实时文档状态，采用字面替换回调/引擎 text transaction，保留用户给出的字符。
- **验证**：scripts/test-agent-document-bridge.ts:5,179；对比内存正文和含 `$` 替换结果。

### [P0 · S01 未保存内容]

- **定位**：`src/lightweight-office/LightweightDocumentEditor.tsx:452–592,616–687`；`src/stores/editor.store.ts:16–64`。
- **触发与根因**：置脏有延时或写入失败时切标签、关标签、关窗，旧流程可能已卸载文档；用户取消关窗也可能提前清掉脏状态。
- **改动**：动作前同步查询对应文档，保存后复核 ID 和 dirty；仅已保存或明确放弃才继续。对话框保存期间不可重复提交。
- **验证**：scripts/test-file-session-persistence.ts:64–86；tests/e2e/web-canary.spec.ts:357,381。

### [P1 · S02 最近文件后台标签]

- **定位**：`src/components/file-manager/RecentFiles.tsx:43–47,144–193`。
- **触发与根因**：仅查看前台文件，后台标签仍占用的文件可能被最近文件菜单改名或删除。
- **改动**：把所有打开/等待恢复的标签纳入保护，确认时重新判断，避免弹窗打开后状态又变。
- **验证**：tests/e2e/web-canary.spec.ts:340；实测后台标签操作未调用文件变更命令。

### [P1 · S03 列表和订阅迟到]

- **定位**：`src/components/file-manager/FileManager.tsx:58–63,183–187`；`src/platform/subscription.ts:22–33`。
- **触发与根因**：旧文件夹异步列表或异步注册的事件可能在组件卸载后到达，刷新错误列表或遗留监听者。
- **改动**：请求世代校验，晚注册立即取消；只在活动组件处理事件。
- **验证**：scripts/test-desktop-channel-contract.ts；scripts/test-file-session-persistence.ts；后者是会话契约，未测所有文件管理 UI 排序。

### [P0 · X01 损坏表格被另存]

- **定位**：`src/lightweight-office/utils/xlsx-convert.ts:42,645,1423`；`src/lightweight-office/editors/ExcelEditor.tsx:249,277`。
- **触发与根因**：解析失败的二进制 XLSX 曾被当作 CSV，继续保存可覆盖原工作簿；稀疏文件的巨大表区亦会在视图分配。
- **改动**：仅显式 CSV 使用文本解析；不支持或解析失败不能序列化；预算累计 2,000,000 个稠密视图单元。
- **验证**：scripts/test-excel-features-roundtrip.ts:299–374；普通文本冒充工作簿、CSV 分隔、总表区上限。

### [P1 · X02 跨时区日期]

- **定位**：`src/lightweight-office/utils/xlsx-convert.ts:356,1386,1456`。
- **触发与根因**：转换用本地日期分量，夏令时不存在的本地时间或者换时区保存会移动日期/时间。
- **改动**：统一 Excel 序列与 UTC 分量，不经本地夏令时归一化；保存时保留数值日期。
- **验证**：scripts/test-excel-features-roundtrip.ts:299；在 America/Los_Angeles、Asia/Shanghai 对真实工作簿往返。

### [P1 · X03 公式、错误与链接]

- **定位**：`src/lightweight-office/utils/xlsx-convert.ts:341–399,1402,1488,2088`。
- **触发与根因**：缓存为错误的公式、字面量等号和内部超链接等曾变成错误的字符串或公式。
- **改动**：按 ExcelJS 单元格类型区分公式、缓存、错误和文本；重建内部和 HTTP(S) 超链接。
- **验证**：scripts/test-excel-features-roundtrip.ts:176,299；从真正 XLSX 字节反读单元格和关系。

### [P1 · X04 表格布局丢失]

- **定位**：`src/lightweight-office/utils/xlsx-convert.ts:799,819,2018`。
- **触发与根因**：编辑后导出丢失隐藏行/列、行高列宽或冻结窗格。
- **改动**：双向转成 Fortune 配置与真实工作表视图，保存时回写行列元数据。
- **验证**：scripts/test-excel-features-roundtrip.ts:299；解开导出工作簿验证隐藏和冻结。

### [P1 · X05 工作簿脏状态与保存]

- **定位**：`src/lightweight-office/utils/excel-dirty.ts:179,217`；`src/lightweight-office/editors/ExcelEditor.tsx:277–350,1673–1710`。
- **触发与根因**：冻结、隐藏、批注、条件格式可能不算编辑；排队保存或引用变化可能用旧数据清除新编辑的脏标记。
- **改动**：对持久字段比较、按文档代次数组串行保存，返回时重新取样；选择/滚动仍不造成假脏。
- **验证**：scripts/test-excel-dirty-fingerprint.mjs:115–131、scripts/test-excel-features-roundtrip.ts；初始化另见 X06。

### [P1 · X06 首次编辑被吞]

- **定位**：`src/lightweight-office/editors/ExcelEditor.tsx:140,1691,1727,1831`。
- **触发与根因**：Fortune 的挂载归一化需等待 500ms；期间用户真实粘贴后，旧逻辑竟把第一笔修改记录为刚打开的干净基线。
- **改动**：仅在该窗口监听引擎真实内容及行列 op；初始化/选择不标脏，用户操作即时置脏。基线定时器不再清空该标记，稳定后拆除监听。
- **验证**：tests/e2e/web-canary.spec.ts:624：控制基线回调先不执行，检查选择＝干净、实际粘贴＝脏、放行定时器后仍脏。

### [P1 · T01 记事本保存竞态]

- **定位**：`src/lightweight-office/editors/TextEditor.tsx:819,993`。
- **触发与根因**：写盘进行中继续输入，旧写入完成时文字可能仍在而标签显示已保存；另存/最近记录失败也干扰保存判定。
- **改动**：写入绑定内容修订、目标和当前文档；以写盘为准，只清除已确认写入那一版。
- **验证**：tests/e2e/web-canary.spec.ts:401；IPC 延迟回包前再输入，新版仍脏。

### [P1 · D03 演示预处理乱序]

- **定位**：`src/lightweight-office/editors/PresentationViewer.tsx:626`；`src/lightweight-office/utils/file-io.ts:84`。
- **触发与根因**：A、B 或同一路径连续两轮 prepare 反序完成，会把旧文件缓存/展示到新界面。
- **改动**：以请求代次和目标接受结果，旧请求直接废弃，不覆盖新准备结果。
- **验证**：scripts/test-presentation-prepare-race.ts:12,40；受控 Promise 的跨路径及同路径逆序完成。

### [P1 · P01 MuPDF 所有权]

- **定位**：`src/lightweight-office/pdf/worker/handles.ts:1`；`src/lightweight-office/pdf/mupdf.worker.ts:181,264,364,509,809,928`。
- **触发与根因**：读取元数据、选批注、绘制、遍历字形等有多个原生句柄；后续调用报错或提前返回时未选中对象可能未释放。
- **改动**：按逆序管理有所有权的对象；兄弟和嵌套对象分别释放；每个字形的 Font 回调直接释放，不用 O(n²) 扫描。PNG 返回的是 JS 字节，不当作 WASM 对象。
- **验证**：scripts/test-pdf-worker-lifecycle.ts:234,271；构造/读取失败、释放顺序及真 WASM 渲染。没有宣称任意长期负载零泄漏。

### [P1 · P02 普通/加密文档状态]

- **定位**：`src/lightweight-office/pdf/mupdf.worker.ts:1037–1082`。
- **触发与根因**：无加密 metadata 为字符串 None；已加密文件在 MuPDF 接受正确密码后，needsPassword() 依旧返回 true，应用仍拒绝打开。新文件打开失败也可能过早释放旧文档。
- **改动**：先问初始密码要求；正确认证后把会话授权仅绑定到该文档，之后不重新解释库的初始标志。新文档成功才交接所有权。
- **验证**：scripts/test-pdf-worker-lifecycle.ts:271 起；合法自制 AES-256 PDF：锁定/错密/正确密码/渲染；空输入换档失败后原 journal 可撤销、重做、保存、重开。

### [P0 · P03 原文尾部被误删]

- **定位**：`src/lightweight-office/pdf/mupdf.worker.ts:887,928`。
- **触发与根因**：长度超出可编辑文本上限却仍暴露整行矩形；以显示出的截断正文替换整行，会抹掉未显示尾部。
- **改动**：保留可见渲染，但不为不完整的行建立正文编辑目标；不执行部分文本对应整行清除。
- **验证**：scripts/test-pdf-worker-lifecycle.ts:271 起，真 WASM 对 4,200 字符与普通邻行；整行可提取但只邻行可编辑。tests/e2e/pdf-worker.spec.ts:522,676,942 覆盖正常替换。

### [P1 · P04 PDF 返回类型]

- **定位**：`src/lightweight-office/pdf/mupdf-client.ts:85–118`；`src/lightweight-office/pdf/mupdf-protocol.ts:219–279`。
- **触发与根因**：worker 同名回包里可能是别的文档、操作、任意 ArrayBuffer 或 PNG/空字节；仅断言类型不能阻止写入错误内容。
- **改动**：按文档/请求 ID、操作特有形状及 PDF/PNG 魔数核验；失败不交给文件写入。
- **验证**：scripts/test-pdf-worker-lifecycle.ts:85；错文档、非 PDF、非 PNG、错误操作，另有真 PNG/PDF 对照。

### [P1 · P05 PDF 超时与脏状态]

- **定位**：`src/lightweight-office/pdf/mupdf-client.ts:169,234–265`；`src/lightweight-office/editors/PdfViewer.tsx:253,384–526,918`。
- **触发与根因**：读超时后排在其后的编辑仍可能落入 worker，但主界面已移除待处理状态；重开或保存确认可能掩盖修改。
- **改动**：保留每个已发请求的归属，依次接回迟到修改；恢复后能保存同一 journal。界面只对干净文档考虑重开，写盘完成核对代次。
- **验证**：scripts/test-pdf-worker-lifecycle.ts:147；读超时＋两条写入乱序应答、恢复后可保存；tests/e2e/pdf-worker.spec.ts:344。

### [P2 · P06 PDF 资源上限]

- **定位**：`src/lightweight-office/pdf/mupdf-client.ts:289–305`；`src/lightweight-office/pdf/mupdf.worker.ts:800–811`。
- **触发与根因**：打开新文档或遍历许多页会保留旧文字层；极长页面的小缩略图被硬下限再次放大。
- **改动**：24 页 LRU，打开时失效，拒绝旧 Promise 污染；渲染采用请求尺寸与像素、单边预算的最小缩放。
- **验证**：scripts/test-pdf-worker-lifecycle.ts:198,271；页淘汰与切文档、真实 PNG 尺寸。超长页静态预算不当作整机性能测量。

### [P1 · P07 PDF 批注对齐]

- **定位**：`src/lightweight-office/pdf/mupdf.worker.ts:181–254,509`。
- **触发与根因**：右/居中对齐的批注在保存并重开时，界面记录可能退回左对齐。
- **改动**：从自有元数据读回对齐字段，未知旧值使用兼容默认值；不改第三方批注。
- **验证**：scripts/test-pdf-worker-lifecycle.ts:271；tests/e2e/pdf-worker.spec.ts:153；右对齐→保存→重开并再次取值。

### [P2 · L01 九语错误]

- **定位**：`src-tauri/src/error.rs:32,61,445`；`src/lightweight-office/pdf/pdf-messages.ts:33,63,157`；`scripts/check-i18n.ts`。
- **触发与根因**：provider-timeout、agent-collaboration-failed 未注册/映射，PDF 重要错误在多种界面语言退回英语。
- **改动**：Rust 统一码表、TS 联合和九组人类可读消息；PDF 11 个通知分语言选择，支持区域语言及后备。
- **验证**：npm run check:i18n；scripts/test-pdf-worker-lifecycle.ts:261；另有 Rust 错误码验证。

### [P1 · C01 依赖告警]

- **定位**：`package-lock.json:3858,4036,7537,7755`。
- **触发与根因**：基线触发 4 项未豁免高/危依赖（生产 2 项），发布契约真实失败。
- **改动**：只升级锁定的 cross-spawn、dompurify、vite、ws，保留引擎补丁和既有例外。
- **验证**：node scripts/check-npm-audit.mjs --mode full/production；原 4/2，修后 0/0；发布契约复跑。

### [P1 · C02 CI 顺序与历史]

- **定位**：`.github/workflows/ci.yml:16,53,92`；`.github/workflows/release.yml`；`.github/workflows/unsigned-prerelease.yml`。
- **触发与根因**：新 runner 未装 Chromium 就运行包含浏览器的金丝雀；浅检出缺少 gzip 基线提交，祖先校验会失败。
- **改动**：先安装浏览器再跑金丝雀；需要基线祖先的检出取全历史。保留基线和原检查。
- **验证**：scripts/release/test-release-contract.mjs；本地 21 个金丝雀步骤，未以本地通过代替远端矩阵。

### [P2 · C03 开发缓存]

- **定位**：`scripts/clear-vite-cache.mjs:1–61`。
- **触发与根因**：每次启动直接删除优化缓存；重复启动重做重量级引擎预构建，而补丁变更本应强制失效。
- **改动**：按排序后的补丁内容、锁文件计算指纹，原子写标记；无变化复用，--force 保留强制清除。
- **验证**：scripts/test-engine-cache.mjs；首次、命中、补丁或锁变更及强制刷新 9 条断言；无虚构秒数。

### [P1 · C04 验证器不可移植]

- **定位**：`scripts/lib/tsx-web-register.mjs:1`；`scripts/lib/load-verifier-entry.mjs:5`；`scripts/verify-collaboration-transcript.mjs`；`scripts/verify-i18n-keys.mjs`。
- **触发与根因**：受限运行环境里 tsx CLI 申请 IPC 套接字而脚本不能启动；旧工具又将系统原生 esbuild 可执行文件当 JS 交给 Node。
- **改动**：改成进程内注册 TS loader 与 esbuild 正式 API；按相同别名载入原验证入口，不跳过断言。
- **验证**：npm run test:web-canaries；协作 21 个 golden / 95 个断言，以及九语验证均执行。

## 3. 十二个审查方向与边界

|方向|追踪路径与结论|
|---|---|
|1 Rust 边界|从输入字节、所有权和文件句柄跟踪到 SSE、输出解码、备份、写入和更新状态；修 F01–F03、N01–N02、U01–U03。没有把一次检索当作所有 Rust 分支已通过。|
|2 进程/调试/PTY|从 runner/debugger/terminal 到对应 store 与面板，修输出边界、终端早退、迟到的调试事件。终端仍只给人交互，没有添加任何 Agent 工具或新进程控制接口。|
|3 文件授权、事务、历史与会话|检查命令取 grant、write_atomic、恢复前快照、最近文件与标签页会话。仍使用原 opaque grant、原始字节 IPC，没有放开裸路径。未实机覆盖 Windows junction 或 macOS 桌面。|
|4 OOXML 与转换|使用合法 PPTX 包来回比较部件与关系；文档/文件隔离测试包括现有 Word 与 WAE1。没有修改 DOCX 转换器协议，也没有把第三方 Office/LibreOffice 全格式互操作标为全过。|
|5 更新|检查超时、接管、回滚中间态、隔离损坏状态及未来 schema，错误路径不抹掉旧包。隔离状态机实测不是安装程序整链真机回滚。|
|6 Agent 和 Provider|从 HTTP 字节到最终 delta、消息/子调用、UI 状态；排序、搜索、模型和图标契约全过。没有调用 179 个实际远端模型来冒充连通性测试。|
|7 文档桥|从一次运行开始绑定目标，追踪排队、版本校验、前台切换、回复与运行结束；Word/代码等均保留写入归属，未扩大权限。|
|8 Word 与记事本|字面替换、实时正文读取、保存回包和用户继续输入；浏览器实测双页缩放、颜色控件、导航以及记事本保存。没有声称 Word 完全等同微软排版。|
|9 Excel 与演示|检查导入、归一化、真实编辑、保存以及 XLSX 再打开；PPTX 结构补丁与前端 prepare 乱序分别验证。并非 Excel 全部特性或所有演示对象已覆盖。|
|10 PDF|跟踪 worker 队列、真实 WASM 句柄、密码、可编辑正文/批注、保存、撤销与读取迟到应答。见 P01–P07；没有多小时实机内存曲线，不能声称零泄漏。|
|11 外壳、国际化、无障碍|检查切标签/关闭、最近文件、弹窗焦点和 Escape、9 语菜单与错误码；可见菜单语言切换有浏览器覆盖，而非所有像素/辅助设备逐一验收。|
|12 工程效率与交付|依赖、缓存失效、进程内 TS 验证器、浏览器安装次序和工作流检出深度；保留默认预算、阈值与全部既有测试。未对编辑器引擎做无依据大规模拆分。|

### 八个不变量核对

1. 授权边界：没有增加可跳过 opaque grant 的 Tauri 文件命令；`files/access.rs`、`files/mod.rs` 此批仅格式化已有保护，未放宽可执行文件限制。
2. 二进制与原子写：仍使用原始二进制和 WAE1；`write_atomic` 保留同目录临时写、同步、替换。Win32 和 Unix 的失败处理区别验证。
3. 凭据：未变更平台密钥存储代码，未引入明文后备。敏感数据扫描通过；未执行实机三大平台钥匙串登录。
4. PTY：没有注册到 Agent；`test:terminal-contract` 及浏览器终端用例执行。
5. CSP/包体：未放宽 CSP 或加入内嵌浏览器；构建失败，不能确认 gzip 及安装包阈值。
6. 九语：all 9 × 888 个共享键；额外 11 个 PDF 提示覆盖 9 语并检查回退；中文、阿语等结构对齐不等于已做全面 RTL 视觉测量。
7. Provider：搜索 179 个可搜索提供者、5,485 个模型、9 语；图标脚本覆盖 180 个目录项、181 个资源（含别名），两个检查口径不同。
8. 结构与 E2E：所有相关脚本接线，未跳过旧用例。浏览器测试中 IPC 由测试壳提供；真实 Fortune、SuperDoc、MuPDF 渲染与纯前端事件不是 Tauri 真机端到端。

## 4. 不从旧报告照抄的发现

下面各项均已计入第 2 节，不重复计数：

- **密码输对仍不能打开**（P02）：用当前锁定的 MuPDF 1.28.1 生成自己的加密 PDF。库返回成功后仍把它报告为“需要密码的文档”；只有把初始属性与会话已解锁区分开，实际渲染才能通过。这个用例在候选修复前把结构套件从 38/38 拉到 37/38，修复后恢复全过。
- **首次粘贴不等于初始化**（X06）：检查 Fortune 自身的普通编辑与 noHistory 初始化路径，再用真正的键盘/剪贴板事件走进表格。选择单元格不脏，挂起的稳定定时器前后真实粘贴都脏。
- **旧内容并非同一备份**（F01）：长度和修改时间都一样并不证明内容相同；这种备份在需要回滚时才暴露风险。旧代码确实失败，候选按字节判别。
- **同一路径也可能是旧会话**（D03、B01）：仅比较文件名不足，重开同一路径仍须隔离前一代延迟结果。
- **读取超时不等于后续编辑没发生**（P05）：真实 worker 队列串行运行，但主线程的多个计时器可先后超时；仍需接回所有已发编辑，否则界面与可保存 journal 脱节。
- **编译器文件不是 JS 脚本**（C04）：跨平台下载的 esbuild 入口可能是原生二进制；源级验证器在缓存好的单机上能跑，不代表新检出中调用方式可移植。
- **依赖缓存包括补丁字节**（C03）：仅看包版本判断没有意义，直接清空同样糟糕；按输入内容变动失效，专门检查锁文件和补丁两边触发。

## 5. 平台条件编译与运行时边界

范围包括此次变动里出现的 `#[cfg(...windows...)]`、`#[cfg(...macos...)]` 以及 `cfg!(...)`。表内“源码审核”不等于该平台整包编译。Windows 文件关联脚本的成功也不是安装成功。

|精确路径|本次核查|
|---|---|
|`src-tauri/src/files/atomic.rs`|同名 replace_file 的 Unix/Win32 分支签名一致；Win32 Security/Authorization 的指针所有权与句柄释放、MoveFileExW 错误分类。文档/文件隔离 crate 对 x86_64-pc-windows-gnu、aarch64-apple-darwin 均 `cargo check --tests`；Linux 真文件系统测试。|
|`src-tauri/src/documents/presentation.rs`|Windows/测试选中的 OOXML 细粒度编辑路径：XML/ZIP 类型、notes 克隆和异常回收均在上述两个 target 做类型检查；Linux 合法 PPTX 测试直接比较部件。|
|`src-tauri/src/commands/app.rs`|Windows 打开参数、macOS 菜单导入与菜单退出处理：本次只 rustfmt 调整，签名、参数及注册名不变。|
|`src-tauri/src/commands/files.rs`|Windows/macOS 的系统打开/reveal 命令选择保留；此次只是 rustfmt，未变命令契约。|
|`src-tauri/src/files/access.rs`|Windows 平台句柄、路径匹配与重新校验分支无语义修改；源码和格式检查，不声称 junction 实机验证。|
|`src-tauri/src/files/mod.rs`|Win32 可执行文件与 reparse 标志代码不变；短临时名仍匹配既有 UUID 清理形式。已有 OS 分支仅 rustfmt。|
|`src-tauri/src/lib.rs`|macOS 菜单注册与全局命令签名未动，只格式化。|
|`src-tauri/src/process/reaper.rs`|Windows 的进程组/句柄封装 API 不变，仅格式化；未在 Windows 运行 Job Object 测试。|
|`src-tauri/src/process/debugger.rs`|Windows Python launcher 的 py -3 保留，额外设定 UTF-8；共用解码器、inspector stderr 限制在隔离测试；未运行原生 Win 调试器。|
|`src-tauri/src/process/runner.rs`|Win 平台脚本分派和临时文件名不变；消费端统一 UTF-8 边界逻辑，与现有命令参数区分。|
|`src-tauri/src/process/terminal.rs`|Windows 会话启动参数保留；Unix poll 错误/HUP 的测试在 Linux 执行；Win/macOS PTY 没有进行原生实测。|
|`src-tauri/src/update_health.rs`|同名平台实现的文件/进程身份、目标载荷签名及枚举逐项核对；新增健康时限与备份逻辑在 Linux 隔离测试，不等于 Windows/macOS 安装器。|
|`src-tauri/src/updater_smoke.rs`|Windows x86/x64/arm64 和 macOS x64/arm64 的 target 选择原样，源级核对；工作流矩阵未触发。|

基线 rustfmt 已存在差异，补丁中有 12 个额外文件被规范化；不要把仅有换行、参数折行的变化算作修了新缺陷。`Cargo.lock` 移除消失的两个直接依赖声明对应的锁引用，没有借此整体升级 Rust 依赖；运行了锁文件元数据检查。

## 6. 任务书第 5 节的实际门禁

Linux x86_64；Node 24.22.3、npm 11.19.1、Rust 1.100.1。按任务书数 **21 个外层命令**，嵌套子命令不另算。安装 Rust、下载已校验的 Debian 元数据/开发头以使 GTK 3.24.49、WebKitGTK 2.52.6 等就绪后才判定原生阻塞；不是只看到主机缺包便终止。

|#|命令|结果|可核对的观察|
|---:|---|---|---|
|1|`npm run check:engine-patches`|0|三组已提交引擎补丁、安装标志与版本相符。|
|2|`node scripts/check-version.mjs`|0|2.0.0-rc.1 与 AGPL-3.0-only 在 npm、Cargo、Tauri 中一致。|
|3|`npm run check:sensitive`|0|含总账/索引共 758 份可见文件。加密 fixture 现每次生成随机测试口令，无例外规则。|
|4|`node scripts/release/test-release-contract.mjs`|0|基线因依赖审计红；锁文件更新与 CI 修复后发布契约绿。|
|5|`node scripts/check-npm-audit.mjs --mode full`|0|4 → 0 未豁免高/严重。|
|6|`node scripts/check-npm-audit.mjs --mode production`|0|2 → 0。历史两条例外在本次均未匹配。|
|7|`node scripts/release/verify-bundle-associations.mjs --platform windows --hooks src-tauri/windows/installer-hooks.nsh`|0|37 个扩展名、32 个 MIME 类型；只证明安装钩子静态契约。|
|8|`npm run check:i18n`|0|9 种语言各 888 个共享键；新错误码亦校验。|
|9|`npm run check:providers`|0|目录、排序、图标、搜索四个子命令通过；未请求实际提供者。|
|10|`npm run check:generated`|**未过**|发生在 generate:types 调 Cargo 编译 GTK 依赖，SIGKILL；不能据此宣布所有 ts-rs 绑定一致。另单独运行 generate:commands：84 个命令，与受控生成文件无差异。|
|11|`npm run check:test-scripts`|0|所有 scripts/test-* 均接线，不含“写了文件却不会在 CI 中跑”的孤立测试。|
|12|`npm run typecheck`|0|Web + Node/脚本严格类型检查都通过，包含新增浏览器定时器 fixture。|
|13|`npm run test:structural`|0|**38/38**。脚本均有断言计数；其中 PDF 生命周期及当地语言断言 350 个。|
|14|`npm run test:web-canaries`|0|**21/21**；含实际 Chromium 色盘、PDF、终端；结构、Provider、协作验证器均真正执行。|
|15|`npm run prepare:sidecar`|0|x86_64-unknown-linux-gnu 使用正确的 esbuild 0.25.12 sidecar。|
|16|`npm run build`|**137**|TypeScript 子阶段成功；Vite 6.4.6 的 transforming 阶段被终止。基线一次为 V8 heap limit/134、增堆后也为 137。串行、限制 Go 并发、内存与 Node 堆复试仍未形成 renderer。|
|17|`node scripts/release/check-bundle-inputs.mjs`|**1**|缺少上一步的 out/renderer（ENOENT），不是测出太大，也不是体积通过。|
|18|`cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check`|0|基线有多处格式差异；最终工具链恢复后重新运行退出 0。|
|19|`cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`|**101**|真实 gtk 0.18.2 编译时 rustc 收到 signal 9，未进入应用全量分析；不宣称零全工程警告。|
|20|`cargo test --manifest-path src-tauri/Cargo.toml`|**101**|同一第三方 GTK 构建阻塞，未跑到全工程单元/集成测试。独立模块下列，不拿它们替代。|
|21|`WAE_E2E_TEST_TIMEOUT_MS=120000 WAE_E2E_STEP_TIMEOUT_MS=45000 WAE_PERF_BUDGET_FACTOR=3 npm run test:e2e`|0|**37/37，2.0 分钟**，含首笔 Excel 粘贴与 Word 双页缩放；无跳过。|

**总计：21 个门禁 16 个退出 0、5 个未通过。** 不降低任何体积、时限、覆盖或告警门槛；浏览器用 `WAE_E2E_WORKERS=1`、限制 esbuild 的 Go 并发和内存，避免本机争用。早期 36 项矩阵首跑 15 过/21 红，伴有浏览器崩溃、Vite/esbuild 退出与系统内存终止计数上升；不把每一条早期红灯都归因于同一原因。串行复查同版 36/36，新增首笔表格修改用例后整套结果见第 21 项。

### 原生隔离证明，不混入全工程统计

|范围|实际执行与证据|未证明|
|---|---|---|
|文档与文件|Linux 隔离 crate 直接引入仓库的真实 Word、PPTX、WAE1、原子写、历史和会话源文件：51/51。基线同样隔离框架 44 项。另把 4 个新输入放回旧代码，幻灯片前缀/扩展、复制备注、长文件名和同时间历史都红；候选均绿。Clippy `-D warnings` 通过。|不是 Tauri 全 crate；未运行外部 Office 桌面。|
|文档/文件两平台交叉检查|同一组模块 `cargo check --tests --target x86_64-pc-windows-gnu` 与 `--target aarch64-apple-darwin` 通过。|没有链接/运行 Windows、macOS 桌面应用或做系统 ACL 真机试验。|
|更新、注册与文件基础|隔离引入真实更新状态机、原子写与错误注册等；31/31。包括损坏原件留存、未来版本/读取失败不触碰、截止与中途中断。|外层 Tauri runner 仅为隔离入口提供边界适配；不是模拟整次发布安装成功。|
|SSE、UTF-8、PTY、调试读取|隔离执行真实协议模块与从源取出的进程纯逻辑，11/11，其中 10 项来自仓库、1 项为 harness 的超时层次断言。该 harness 的 Clippy 严格模式通过。|不等于全部网络 provider、所有真实调试器的集成测试均通过。|

几组 Rust harness 存在共享原子写/错误码等覆盖，**不把 51、31、11 相加当作不同的 93 条全工程测试**。完整原生构建实际使用 `CARGO_BUILD_JOBS=1`、禁 incremental、dev/test debuginfo=0，并尝试更省内存的分配/链接设置。日志里 `gtk v0.18.2` 的 rustc 结束于 `signal: 9, SIGKILL`；独立复试时内存终止计数 20 → 21。在前端也同时遇到生产构建内存限制；没有用空 renderer、预生成文件或跳过 GTK 来制造绿色结果。

### 生成文件与索引

- TypeScript 错误码联合与仓库生成器 `scripts/generate-rust-types.mjs` 的同一 `codes::ALL` 生成逻辑逐字节一致；SHA-256 `de23822e49ee8daac3102d9fd689cf70018d36b00fcb62d6217477dfba476765`。这只是 ErrorCode 单文件证据，不是完整 `check:generated` 通过。
- `npm run generate:commands`、`npm run check:commands` 单独验证 84 个命令。没有新增 IPC 名称、授权或二进制协议版本。
- `SOURCE-INDEX.txt` 重新按 Git 跟踪路径及本次交付的字节数生成，排除索引自身；删掉历史索引中的幽灵条目，不包含 node_modules、临时包、生成的 sidecar 或凭据。

## 7. 交付使用及仍需复核

1. 在干净的上述基线应用邮件补丁，或者用离线 Git bundle 取回包含这份总账的原提交。不要对有本地未提交工作的目录强行覆盖。交付压缩包附带操作说明、导出 SHA 和少量去本机绝对路径后的门禁实际输出。
2. 在内存充足且有 GTK/WebKitGTK 的 Linux runner，首先跑表中第 10、16、17、19、20 项；用生成的 renderer 分别采集初始 gzip 与全部 renderer gzip，保留产物，再与历史锚点比。主安装包 100 MiB 红线不能用初始 JS/CSS gzip 代替。
3. 分别在 Windows、macOS、Linux 的目标架构做打包与外部文件打开、系统文件锁保存、钥匙串、终端、更新回滚。未替用户发布、上传构建或创建 PR。
4. 仍不作保证的范围：全部 OOXML 特性（如 Excel 1904 日期系统、各种链接协议/富文本）、真实供应商连通、失效硬件/断电、全部屏幕阅读器、长时间 WASM 堆曲线。MuPDF 保存后首次撤销的原生 journal 语义也值得进一步核准；本次只证明无效打开不会破坏先前的 undo/redo/保存。没有在这些区域虚列缺陷或“已验收”。

### 本地提交顺序

|提交|内容|
|---|---|
|`d765435`|原生文档与文件事务、更新恢复与流式进程|
|`8112588`|文档/运行身份、多标签未保存状态和异步后台事件|
|`f5caa52`|表格往返、记事本保存与演示文稿准备|
|`f0b04cf`|PDF 资源、迟到编辑、批注和多语提示|
|`a5a18c5`|四项审计依赖、CI、测试工具入口与缓存|
|`03a5b51`|真 AES-256 PDF 的会话解锁、无效打开、4,200 字符正文回归|
|`0045c96`|真实表格引擎首笔编辑回归与正式修复|
|`e052250`|每次生成合法加密样本的独立一次性口令；未改产品代码。|
|最后文档提交|本总账与源码索引；精确提交在交付包 MANIFEST.txt 中，以免自引用。|
