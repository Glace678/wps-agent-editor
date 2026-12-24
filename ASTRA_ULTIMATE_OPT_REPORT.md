# WPS Agent Editor v2：工程修复与验收记录

<!-- fixed-product-progress:start -->
## 当前增量 C24（2026-12-24 10:55 UTC，非最终验收）

固定产品 [C22 62c561834fc8](https://github.com/Glace678/wps-agent-editor/commit/62c561834fc86316832c62ff73fd9173b24f4ae5) 未变。以下是此时能从原始记录复核的数量；历史产品成绩不作补数。

- Windows：原任务命令 14/21 已退出 0；固定候选的专项流式聊天複测通过 12/12，12 份独立零错误记录。原生主验 0/16、补充 0/7，生产附件 UI 0/3（合成 IPC）；同机新旧内存试次 0/6。
- 同一 [CI #48](https://github.com/Glace678/wps-agent-editor/actions/runs/51561751911)：Ubuntu verify success；截至 2026-12-24T10:38:55.292Z，工件 API 6/6，日志与 API 文件名、大小及 SHA-256 完整匹配 6/6。均为未签名 PR 包，不是实体六机启动或正式发布。

<!-- fixed-product-progress:end -->

## 2026-12-24 10:27 UTC：C23 增量核对（不是最终验收）

当前产品 [C22 62c561834fc8](https://github.com/Glace678/wps-agent-editor/commit/62c561834fc86316832c62ff73fd9173b24f4ae5) 修复的是读取历史消息后回到底部与下一次流式输出的时序冲突。旧代码 [#47](https://github.com/Glace678/wps-agent-editor/actions/runs/51556733094) 实测离底 780 px，被不接受重试的门禁正确拦下。

- 当前产品的 [CI #48](https://github.com/Glace678/wps-agent-editor/actions/runs/51561751911)：Ubuntu verify success；工件 API 当前有 1/6 个未签名测试包，收集/上传日志和 API 的大小、SHA-256 已匹配 2/6。只记录这个时间点的结果。
- Windows TypeScript 进程退出码 0。Windows Edge 同一浏览器事件内回到末尾并接收 token 的 12 次独立回归尚未全部有回执。 同一固定提交的原 21 条 Windows 命令，此时已拿到退出 0 的回执 0/21；原生窗口、附件、内存和最终整体验收另有独立门禁，不据此提前通过。
- 历史 [C19 / #45](https://github.com/Glace678/wps-agent-editor/actions/runs/51548154595) 已核对同一 run 的六个包，macOS ARM64 在无 runner 的初次撤销后只重跑该作业。它既不是当前 C22 的构建，也不是六平台实机启动。分支未合并，未发布。

**C8 工程检查点，非最终放行。** 复核基线为 main 的 9479c46；只在 feat/astra-v2-ultimate-opt 持续工作。原任务书列 29 个编号；09、21 各含两个独立根因，以下列全 31 行。历史同名台账的通过项不是本轮的实测；文中列明版本、测试覆盖和未验证项。

**历史状态（C17）**：[Draft PR #3](https://github.com/Glace678/wps-agent-editor/pull/3) 已打开，未合并、未签名、未发行。前两次 Ubuntu verify 均在打包前报告同一 Git 祖先证明失败；旧章节中「未建 PR」是当时状态，而非当前状态。C12 的 Windows 21/21、Edge 51/51、真实 Tauri 交互和 C16 内存 A/B 见后文，不能替代当前六平台构建。

**历史状态（C18）**：C17 的严格诊断在 [CI #43](https://github.com/Glace678/wps-agent-editor/actions/runs/51542781185) 证明运行器检出实际上是 shallow，即使 checkout 配置写了全历史。C18 已按固定测试提交补取缺失历史；六平台包是否通过，等待新 run 的独立结果。仍仅为草稿 PR，不改 main，不发布。

**历史 hosted 状态（C19）**：[CI #44](https://github.com/Glace678/wps-agent-editor/actions/runs/51544324202) 已跑通 Ubuntu verify，但 2 条 Chromium 用例依赖重试，且 macOS ARM 与 Intel 的 renderer 打包都因 Node 构建堆不足失败。C19 收紧实测、修复受影响构建预算，等新一轮 CI；此前不能宣布六平台已过。

## Sprint 1：按原编号核对

|原号|模块（相对 src 或 src-tauri/src）|根因|本分支处置|回归/范围|
|---|---|---|---|---|
|01|files/atomic.rs|提前退出遗留安全描述符|由 Drop 统一释放，restore 不再拥有唯一释放点|Windows 原生库测试；未量化长时内核堆|
|02|process/runner.rs|候选路径与准许根的 Win32 前缀不一致|比较前规范化两端|Windows 原生路径测试|
|03|process/terminal.rs|磁盘中的非法进程组不应传给系统|仅接纳明确且大于 1 的可信组号|orphan_marker_accepts_only_specific_positive_groups；不发送危险信号|
|04|process/terminal.rs|已停止 PTY 的退出状态无人收回|终止后交回异步回收路径，不阻塞主线程|原生进程套件；Unix 和 Windows 语义区分|
|05|commands/files.rs|重命名新文件名未经过打开策略|改名前校验目的名，被拒时保留原文件|rename_policy_preserves_original_while_rejecting_a_blocked_name|
|06|files/operations.rs|打开目录后无人等待工具子进程|复用命名回收器等待已启动的进程|原生编译和子进程测试，不等同于每种桌面文件管理器实操|
|07|window_guard.rs|空窗口集合会永久置位 quit|无窗口即返回，不启动退出协商|empty_window_set_does_not_arm_quit|
|08|state.rs|隔离主文件后再次启动遗漏完好备份|主文件不存在也尝试恢复有效备份|missing_primary_recovers_the_remaining_backup|
|09a|agents/store.rs|保存和删除对空格处理不一致|删除使用规范化 ID 查找并落盘|AgentStore 单测／持久化路径|
|09b|documents/converter.rs|脚本内插的字体/文件版本路径不稳|以安全参数传入版本查询，保留 Unicode 原值|Windows converter 原生测试；非真实 Office 安装穷举|
|10|editors/ExcelEditor.tsx|重载的清理使当前保存回调失效|保存能力与同一文档代次重注册|Excel 保存／reload 套件及后续浏览器门禁|
|11|editors/WordEditor.tsx|前一文件的初始化与视口计时回调越界|清理初始化计时器及视口快照任务|Word 切页、视口与缩放套件|
|12|components/WordViewStatusBar.tsx|同一个动画帧漏掉最后的拖动值|每帧读取最新待应用缩放值|Word 缩放浏览器回归|
|13|components/ExcelCircularColorPicker.tsx|工具栏返回 RGB 时仅解析十六进制|颜色选择器复用颜色解析入口|test-editor-state-regressions：RGB 三通道|
|14|utils/xlsx-convert.ts|只有样式、批注或富文本的格子被当空|使用持久化单元判断并往返保存|ExcelJS 真实工作簿反读|
|15|utils/excel-color.ts|八位色和透明零 Alpha 被误判|按支持的分量与透明度解析|test-editor-state-regressions：8 位、透明、非法输入|
|16|utils/excel-dirty.ts|同时存在新矩阵与旧 celldata 时选错或读到 null|以活动矩阵为准，忽略稀疏空洞|dirty-fingerprint 与真实工作簿|
|17|pdf/mupdf-client.ts|一次超时重置队列时遗漏其他待定写操作|所有受影响的在途 mutation 记录为结果待定|latePdfWrites：受控顺序、反序回包|
|18|pdf/pdf-image-header.ts|RST／填充和高位尺寸解析错误|按段边界读 JPEG；PNG 读无符号尺寸|imageHeadersAndLayout 合成图像头|
|19|pdf/pdf-text-paragraphs.ts|居中及右对齐文本被当作首行左缩进|对齐和布局分开推断|段落几何回归与 PDF 浏览器用例|
|20|editors/text-editor/FindBar.tsx|匹配计数绝对定位脱离输入容器|计数与输入共用 relative 容器|记事本组件／布局回归|
|21a|editors/notepad-tables.ts|运行时表索引泄入保存文件|输出时只删内部元数据，保留作者属性及段落|tableInsertion：实时 DOM 序列化后再读|
|21b|editors/text-editor/table.ts|跨行跨列在插入边界重复计数|按占用网格及段组边界计算插入行|tableInsertion：thead／tbody、colSpan、rowSpan|
|22|editors/CodeEditor.tsx|连续光标与卸载留下迟到定时器|保留 timer，在再次移动及卸载时撤销|编辑状态和生命周期契约|
|23|stores/agent.store.ts|同 run 的多流键、兜底与清理混淆|按运行的多流标识完成及清理；不碰其它 run|scopedStreams：双流、并行 run、取消|
|24|platform/app-error.ts|Error 被一般对象分支提前处理|保留 Error 的 cause，同时识别结构化代码|test-editor-state-regressions：tagged、plain Error|
|25|agent/document-bridge.ts|失败误吞用户编辑，换档残留修订及定时任务|只认可成功回声，换档重置，并校验坐标|documentSwitches 和 agent-document-bridge|
|26|components/agent/AgentSidebar.tsx|纯附件历史丢失及快速重复运行|保留附件元数据；运行中和空任务提前返回|attachment_only_history_survives_restart_without_grant_or_contents|
|27|components/agent/AgentMessageList.tsx|缺少文本时工具标签判断会抛异常|将缺省正文归一化后渲染；附件可独立存在|历史／流式回归，C8 再检内容与 DOM 身份|
|28|App.tsx、file-manager/FileManager.tsx|盘符根被截断；取消防抖滞留搜索态|共用跨平台父路径；清理只影响当前搜索代次|parentDirectory：盘符、UNC、POSIX；文件列表测试|
|29|layout/panel/TerminalView.tsx|新会话的 ref 与迟到 RAF 状态脱节|同步发布会话列表，已关闭会话不再刷 UI|Terminal 浏览器生命周期用例；命令仅在合成测试中运行|

## Sprint 2：9 个历史提交、38 组对账

历史基线为 audit/astra-reliability-20261205 的 343821f。以下“故障及处理”取自当时的对账文件，作为来源可追溯标识；列出的验证为测试定位，不表示今天运行了每种操作系统。现分支是逐文件融合，不是把旧树覆盖到新的 main。

历史顺序：

- 157c05f 修复原生文档、文件事务、更新恢复与流式进程生命周期
- 9bea038 绑定文档与运行身份，保护多标签未保存内容和后台事件
- dec67e8 守住表格往返保真及记事本、演示文稿的异步边界
- 0646346 修复 PDF 资源生命周期、迟到编辑、批注往返和语言提示
- d54b477 更新四项审计依赖，修复跨平台 CI、工具入口与引擎缓存
- da34a09 以真实加密 PDF 验证解锁状态与原有编辑保留
- 7d45cf9 保留表格初始化期间首笔编辑的未保存状态
- 522efb1 每次生成独立的 PDF 回归样本口令
- 343821f 记录 38 组修复、21 道门禁与跨平台验证边界

|历史编号|主题|历史定位（行号非本轮）|融合目标|历史回归定位和限制|
|---|---|---|---|---|
|F01 P0|历史恢复|`src-tauri/src/files/history.rs:153,192,302`。|显式恢复按内容去重；从同一快照句柄限量读完、确认字节长度后才覆盖现文档。|src-tauri/src/files/history.rs:371,400；同大小同时间不同内容、过大备份保持原件。|
|F02 P1|原子保存|`src-tauri/src/files/atomic.rs:9,32,125`。|固定短前缀＋UUID；创建成功才接管清理，失败时先关闭文件；Unix 在刷新和替换前设置权限。|同文件 :301,335,346；实际 245 字节文件名、替换失败清理、Unix 权限。|
|F03 P1|Windows 替换|`src-tauri/src/files/atomic.rs:144,170,227,286`。|仅对 Win32 32/33 做有界重试；每次复查父路径；DACL 按所有权释放。|同文件 :318；纯逻辑白名单和上限实跑，Windows GNU 类型检查；未宣称 Win32 实机抢锁。|
|D01 P0|PPTX 保留未知内容|`src-tauri/src/documents/presentation.rs:1083,2158`。|按真实命名空间解析关系，按字节位置只替换目标节点，保留周边 XML。|同文件 :3395，非标准前缀与扩展夹具在旧代码失败、修复后通过。|
|D02 P1|PPTX 复制备注|`src-tauri/src/documents/presentation.rs:1799,1900,1968`。|克隆备注部件与关系，更新幻灯片回链；母版、媒体和不相关部件维持原引用。|同文件 :3320，比较压缩包部件和新旧两组关系，旧红新绿。|
|U01 P1|更新健康超时|`src-tauri/src/update_health.rs:796,802,828`。|确认、重绑和声明直接校验持久状态的期限，超限不再推进事务。|同文件 :4393；在截止前、正好截止、之后分别穿过入口。|
|U02 P0|回滚被二次中断|`src-tauri/src/update_health.rs:1179`。|只有替换并校验成功才清理；恢复可从目标已移开的中间态继续。|同文件 :4217,4232；注入普通 I/O 失败后确认旧材料在、第二次可恢复。|
|U03 P1|更新状态判别|`src-tauri/src/update_health.rs:1886,1911,2055`。|只隔离可证实损坏的原字节，保留旧包；I/O 或未知新版本不移动文件。|同文件 :4563,4602；分别校验隔离件、原状态与备份。|
|N01 P1|流式协议|`src-tauri/src/providers/sse_limits.rs:15,27,55`；`src-tauri/src/agents/provider.rs:507,552,592,659`。|流量限额按字节，跨分片处理 CR、LF、CRLF 与多行，EOF 分发尾帧；连接、读头和流内空闲分别限时。|sse_limits.rs:129–184 的可执行测试；provider.rs:1314 新增尾 delta/用量单测（全 crate 未跑至此）。|
|N02 P1|进程输出边界|`src-tauri/src/process/mod.rs:10,45`；`src-tauri/src/process/debugger.rs:563,1096,1405`；`src-tauri/src/process/runner.rs:405`。|流式解码保留残余至下块/EOF；明确 Python 输出编码；按剩余预算＋一个探测字节读 inspector。|process/mod.rs 中 output_utf8_tests；debugger.rs:1549；抽取的真实函数测试通过。|
|N03 P1|PTY 提前退出|`src-tauri/src/process/terminal.rs:620,729`；`src/components/layout/panel/TerminalView.tsx`。|识别挂断/错误状态，按精确会话 ID 合并启动结果、不覆盖既有退出。|terminal.rs:729；tests/e2e/terminal.spec.ts:238,367,392（3 条浏览器用例）。|
|N04 P1|调试会话串线|`src/stores/debug.store.ts:116,135,215`；`src/lightweight-office/editors/CodeEditor.tsx:393–444`；`src/components/layout/panel/DebugConsoleView.tsx`。|启动先占用新 sessionId；事件、清理和 stop 的返回值核对归属，只收敛匹配会话。|scripts/test-desktop-channel-contract.ts:113–173；过期事件、异步结束、已停止情况。|
|N05 P1|聊天增量与结束|`src/stores/agent.store.ts:86,138,245`；`src/components/agent/AgentSidebar.tsx:238,324`。|追加 delta 而非按内容去重；按 runId 收敛所有相关消息，隔离其他运行与历史轨迹。|scripts/test-desktop-channel-contract.ts:146；相同字面增量、多个子调用和无关 run。|
|B01 P0|跨文档 Agent 命令|`src/components/agent/AgentSidebar.tsx:145,278`；`src/lightweight-office/agent/document-bridge.ts:214–288`；`src/lightweight-office/agent/useAgentBridge.ts:18`。|运行即绑定文件、版本与代次，排队前后验证，过期返回冲突；回复不依赖旧渲染订阅存活。|scripts/test-agent-document-bridge.ts:179–223（A/B、切换、冲突、过期命令）；现有 84 IPC 名称契约。|
|B02 P1|Word 实时读取与替换|`src/components/agent/AgentSidebar.tsx:145–220`；`src/lightweight-office/agent/document-bridge.ts:529–548,571–583`。|优先实时文档状态，采用字面替换回调/引擎 text transaction，保留用户给出的字符。|scripts/test-agent-document-bridge.ts:5,179；对比内存正文和含 `$` 替换结果。|
|S01 P0|未保存内容|`src/lightweight-office/LightweightDocumentEditor.tsx:452–592,616–687`；`src/stores/editor.store.ts:16–64`。|动作前同步查询对应文档，保存后复核 ID 和 dirty；仅已保存或明确放弃才继续。对话框保存期间不可重复提交。|scripts/test-file-session-persistence.ts:64–86；tests/e2e/web-canary.spec.ts:357,381。|
|S02 P1|最近文件后台标签|`src/components/file-manager/RecentFiles.tsx:43–47,144–193`。|把所有打开/等待恢复的标签纳入保护，确认时重新判断，避免弹窗打开后状态又变。|tests/e2e/web-canary.spec.ts:340；实测后台标签操作未调用文件变更命令。|
|S03 P1|列表和订阅迟到|`src/components/file-manager/FileManager.tsx:58–63,183–187`；`src/platform/subscription.ts:22–33`。|请求世代校验，晚注册立即取消；只在活动组件处理事件。|scripts/test-desktop-channel-contract.ts；scripts/test-file-session-persistence.ts；后者是会话契约，未测所有文件管理 UI 排序。|
|X01 P0|损坏表格被另存|`src/lightweight-office/utils/xlsx-convert.ts:42,645,1423`；`src/lightweight-office/editors/ExcelEditor.tsx:249,277`。|仅显式 CSV 使用文本解析；不支持或解析失败不能序列化；预算累计 2,000,000 个稠密视图单元。|scripts/test-excel-features-roundtrip.ts:299–374；普通文本冒充工作簿、CSV 分隔、总表区上限。|
|X02 P1|跨时区日期|`src/lightweight-office/utils/xlsx-convert.ts:356,1386,1456`。|统一 Excel 序列与 UTC 分量，不经本地夏令时归一化；保存时保留数值日期。|scripts/test-excel-features-roundtrip.ts:299；在 America/Los_Angeles、Asia/Shanghai 对真实工作簿往返。|
|X03 P1|公式、错误与链接|`src/lightweight-office/utils/xlsx-convert.ts:341–399,1402,1488,2088`。|按 ExcelJS 单元格类型区分公式、缓存、错误和文本；重建内部和 HTTP(S) 超链接。|scripts/test-excel-features-roundtrip.ts:176,299；从真正 XLSX 字节反读单元格和关系。|
|X04 P1|表格布局丢失|`src/lightweight-office/utils/xlsx-convert.ts:799,819,2018`。|双向转成 Fortune 配置与真实工作表视图，保存时回写行列元数据。|scripts/test-excel-features-roundtrip.ts:299；解开导出工作簿验证隐藏和冻结。|
|X05 P1|工作簿脏状态与保存|`src/lightweight-office/utils/excel-dirty.ts:179,217`；`src/lightweight-office/editors/ExcelEditor.tsx:277–350,1673–1710`。|对持久字段比较、按文档代次数组串行保存，返回时重新取样；选择/滚动仍不造成假脏。|scripts/test-excel-dirty-fingerprint.mjs:115–131、scripts/test-excel-features-roundtrip.ts；初始化另见 X06。|
|X06 P1|首次编辑被吞|`src/lightweight-office/editors/ExcelEditor.tsx:140,1691,1727,1831`。|仅在该窗口监听引擎真实内容及行列 op；初始化/选择不标脏，用户操作即时置脏。基线定时器不再清空该标记，稳定后拆除监听。|tests/e2e/web-canary.spec.ts:624：控制基线回调先不执行，检查选择＝干净、实际粘贴＝脏、放行定时器后仍脏。|
|T01 P1|记事本保存竞态|`src/lightweight-office/editors/TextEditor.tsx:819,993`。|写入绑定内容修订、目标和当前文档；以写盘为准，只清除已确认写入那一版。|tests/e2e/web-canary.spec.ts:401；IPC 延迟回包前再输入，新版仍脏。|
|D03 P1|演示预处理乱序|`src/lightweight-office/editors/PresentationViewer.tsx:626`；`src/lightweight-office/utils/file-io.ts:84`。|以请求代次和目标接受结果，旧请求直接废弃，不覆盖新准备结果。|scripts/test-presentation-prepare-race.ts:12,40；受控 Promise 的跨路径及同路径逆序完成。|
|P01 P1|MuPDF 所有权|`src/lightweight-office/pdf/worker/handles.ts:1`；`src/lightweight-office/pdf/mupdf.worker.ts:181,264,364,509,809,928`。|按逆序管理有所有权的对象；兄弟和嵌套对象分别释放；每个字形的 Font 回调直接释放，不用 O(n²) 扫描。PNG 返回的是 JS 字节，不当作 WASM 对象。|scripts/test-pdf-worker-lifecycle.ts:234,271；构造/读取失败、释放顺序及真 WASM 渲染。没有宣称任意长期负载零泄漏。|
|P02 P1|普通/加密文档状态|`src/lightweight-office/pdf/mupdf.worker.ts:1037–1082`。|先问初始密码要求；正确认证后把会话授权仅绑定到该文档，之后不重新解释库的初始标志。新文档成功才交接所有权。|scripts/test-pdf-worker-lifecycle.ts:271 起；合法自制 AES-256 PDF：锁定/错密/正确密码/渲染；空输入换档失败后原 journal 可撤销、重做、保存、重开。|
|P03 P0|原文尾部被误删|`src/lightweight-office/pdf/mupdf.worker.ts:887,928`。|保留可见渲染，但不为不完整的行建立正文编辑目标；不执行部分文本对应整行清除。|scripts/test-pdf-worker-lifecycle.ts:271 起，真 WASM 对 4,200 字符与普通邻行；整行可提取但只邻行可编辑。tests/e2e/pdf-worker.spec.ts:522,676,942 覆盖正常替换。|
|P04 P1|PDF 返回类型|`src/lightweight-office/pdf/mupdf-client.ts:85–118`；`src/lightweight-office/pdf/mupdf-protocol.ts:219–279`。|按文档/请求 ID、操作特有形状及 PDF/PNG 魔数核验；失败不交给文件写入。|scripts/test-pdf-worker-lifecycle.ts:85；错文档、非 PDF、非 PNG、错误操作，另有真 PNG/PDF 对照。|
|P05 P1|PDF 超时与脏状态|`src/lightweight-office/pdf/mupdf-client.ts:169,234–265`；`src/lightweight-office/editors/PdfViewer.tsx:253,384–526,918`。|保留每个已发请求的归属，依次接回迟到修改；恢复后能保存同一 journal。界面只对干净文档考虑重开，写盘完成核对代次。|scripts/test-pdf-worker-lifecycle.ts:147；读超时＋两条写入乱序应答、恢复后可保存；tests/e2e/pdf-worker.spec.ts:344。|
|P06 P2|PDF 资源上限|`src/lightweight-office/pdf/mupdf-client.ts:289–305`；`src/lightweight-office/pdf/mupdf.worker.ts:800–811`。|24 页 LRU，打开时失效，拒绝旧 Promise 污染；渲染采用请求尺寸与像素、单边预算的最小缩放。|scripts/test-pdf-worker-lifecycle.ts:198,271；页淘汰与切文档、真实 PNG 尺寸。超长页静态预算不当作整机性能测量。|
|P07 P1|PDF 批注对齐|`src/lightweight-office/pdf/mupdf.worker.ts:181–254,509`。|从自有元数据读回对齐字段，未知旧值使用兼容默认值；不改第三方批注。|scripts/test-pdf-worker-lifecycle.ts:271；tests/e2e/pdf-worker.spec.ts:153；右对齐→保存→重开并再次取值。|
|L01 P2|九语错误|`src-tauri/src/error.rs:32,61,445`；`src/lightweight-office/pdf/pdf-messages.ts:33,63,157`；`scripts/check-i18n.ts`。|Rust 统一码表、TS 联合和九组人类可读消息；PDF 11 个通知分语言选择，支持区域语言及后备。|npm run check:i18n；scripts/test-pdf-worker-lifecycle.ts:261；另有 Rust 错误码验证。|
|C01 P1|依赖告警|`package-lock.json:3858,4036,7537,7755`。|只升级锁定的 cross-spawn、dompurify、vite、ws，保留引擎补丁和既有例外。|node scripts/check-npm-audit.mjs --mode full/production；原 4/2，修后 0/0；发布契约复跑。|
|C02 P1|CI 顺序与历史|`.github/workflows/ci.yml:16,53,92`；`.github/workflows/release.yml`；`.github/workflows/unsigned-prerelease.yml`。|先安装浏览器再跑金丝雀；需要基线祖先的检出取全历史。保留基线和原检查。|scripts/release/test-release-contract.mjs；本地 21 个金丝雀步骤，未以本地通过代替远端矩阵。|
|C03 P2|开发缓存|`scripts/clear-vite-cache.mjs:1–61`。|按排序后的补丁内容、锁文件计算指纹，原子写标记；无变化复用，--force 保留强制清除。|scripts/test-engine-cache.mjs；首次、命中、补丁或锁变更及强制刷新 9 条断言；无虚构秒数。|
|C04 P1|验证器不可移植|`scripts/lib/tsx-web-register.mjs:1`；`scripts/lib/load-verifier-entry.mjs:5`；`scripts/verify-collaboration-transcript.mjs`；`scripts/verify-i18n-keys.mjs`。|改成进程内注册 TS loader 与 esbuild 正式 API；按相同别名载入原验证入口，不跳过断言。|npm run test:web-canaries；协作 21 个 golden / 95 个断言，以及九语验证均执行。|

C2 50bd4a1 合并源码／门禁。按文件分类复核审计范围 90 个文件，17 个重叠文件按主线的新实现手工融合。C2 Linux Rust 250/250；多项后续新增回归见下一节。WPS 9 语言键对齐、Excel ClearType／工具栏、Word 晃动和 PDF 原位编辑继续保留主线引擎补丁，不以旧审计分支的历史包体或执行记录冒充本分支。

### 文件层的三方核对

以 c666a2c8 为共同祖先，比对 audit 收尾、main、C1、C2 的 Git blob；同一文件只算一次。只比对 Git 树元数据，不检查任何个人配置内容。恢复后的复算与历史文字中的“手工处理”是不同口径：31 个路径在 main 相对共同祖先也改变。区别“源文件内容完全相同”和“在新实现中保留同样行为”。

|C2 文件状态|个数|
|---|---:|
|C2 与历史补丁 blob 一致|53|
|C2 按较新接口融合|24|
|主线与历史本已相同|4|
|保留较新主线内容|6|
|沿用已在 C1 整合的版本|3|
|总计|90|

|历史组|本轮具体文件决定（按历史定位映射）|
|---|---|
|F01|① src-tauri/src/files/history.rs：C2 与历史补丁 blob 一致|
|F02|① src-tauri/src/files/atomic.rs：C2 与历史补丁 blob 一致|
|F03|① src-tauri/src/files/atomic.rs：C2 与历史补丁 blob 一致|
|D01|① src-tauri/src/documents/presentation.rs：C2 与历史补丁 blob 一致|
|D02|① src-tauri/src/documents/presentation.rs：C2 与历史补丁 blob 一致|
|U01|① src-tauri/src/update_health.rs：C2 按较新接口融合|
|U02|① src-tauri/src/update_health.rs：C2 按较新接口融合|
|U03|① src-tauri/src/update_health.rs：C2 按较新接口融合|
|N01|① src-tauri/src/agents/provider.rs：C2 与历史补丁 blob 一致；① src-tauri/src/providers/sse_limits.rs：C2 与历史补丁 blob 一致|
|N02|① src-tauri/src/process/debugger.rs：C2 与历史补丁 blob 一致；① src-tauri/src/process/mod.rs：C2 与历史补丁 blob 一致；① src-tauri/src/process/runner.rs：沿用已在 C1 整合的版本|
|N03|① src-tauri/src/process/terminal.rs：C2 按较新接口融合；① src/components/layout/panel/TerminalView.tsx：C2 按较新接口融合|
|N04|① src/components/layout/panel/DebugConsoleView.tsx：C2 与历史补丁 blob 一致；① src/lightweight-office/editors/CodeEditor.tsx：C2 按较新接口融合；① src/stores/debug.store.ts：C2 与历史补丁 blob 一致|
|N05|① src/components/agent/AgentSidebar.tsx：C2 按较新接口融合；① src/stores/agent.store.ts：C2 按较新接口融合|
|B01|① src/components/agent/AgentSidebar.tsx：C2 按较新接口融合；① src/lightweight-office/agent/document-bridge.ts：C2 按较新接口融合；① src/lightweight-office/agent/useAgentBridge.ts：C2 与历史补丁 blob 一致|
|B02|① src/components/agent/AgentSidebar.tsx：C2 按较新接口融合；① src/lightweight-office/agent/document-bridge.ts：C2 按较新接口融合|
|S01|① src/lightweight-office/LightweightDocumentEditor.tsx：C2 与历史补丁 blob 一致；① src/stores/editor.store.ts：C2 与历史补丁 blob 一致|
|S02|① src/components/file-manager/RecentFiles.tsx：C2 与历史补丁 blob 一致|
|S03|① src/components/file-manager/FileManager.tsx：C2 按较新接口融合；① src/platform/subscription.ts：C2 与历史补丁 blob 一致|
|X01|① src/lightweight-office/editors/ExcelEditor.tsx：C2 按较新接口融合；① src/lightweight-office/utils/xlsx-convert.ts：C2 按较新接口融合|
|X02|① src/lightweight-office/utils/xlsx-convert.ts：C2 按较新接口融合|
|X03|① src/lightweight-office/utils/xlsx-convert.ts：C2 按较新接口融合|
|X04|① src/lightweight-office/utils/xlsx-convert.ts：C2 按较新接口融合|
|X05|① src/lightweight-office/editors/ExcelEditor.tsx：C2 按较新接口融合；① src/lightweight-office/utils/excel-dirty.ts：C2 按较新接口融合|
|X06|① src/lightweight-office/editors/ExcelEditor.tsx：C2 按较新接口融合|
|T01|① src/lightweight-office/editors/TextEditor.tsx：C2 与历史补丁 blob 一致|
|D03|① src/lightweight-office/editors/PresentationViewer.tsx：C2 与历史补丁 blob 一致；① src/lightweight-office/utils/file-io.ts：C2 与历史补丁 blob 一致|
|P01|① src/lightweight-office/pdf/mupdf.worker.ts：C2 按较新接口融合；① src/lightweight-office/pdf/worker/handles.ts：C2 与历史补丁 blob 一致|
|P02|① src/lightweight-office/pdf/mupdf.worker.ts：C2 按较新接口融合|
|P03|① src/lightweight-office/pdf/mupdf.worker.ts：C2 按较新接口融合|
|P04|① src/lightweight-office/pdf/mupdf-client.ts：C2 按较新接口融合；① src/lightweight-office/pdf/mupdf-protocol.ts：C2 按较新接口融合|
|P05|① src/lightweight-office/editors/PdfViewer.tsx：C2 按较新接口融合；① src/lightweight-office/pdf/mupdf-client.ts：C2 按较新接口融合|
|P06|① src/lightweight-office/pdf/mupdf-client.ts：C2 按较新接口融合；① src/lightweight-office/pdf/mupdf.worker.ts：C2 按较新接口融合|
|P07|① src/lightweight-office/pdf/mupdf.worker.ts：C2 按较新接口融合|
|L01|① scripts/check-i18n.ts：C2 与历史补丁 blob 一致；① src-tauri/src/error.rs：C2 与历史补丁 blob 一致；① src/lightweight-office/pdf/pdf-messages.ts：C2 与历史补丁 blob 一致|
|C01|① package-lock.json：保留较新主线内容|
|C02|① .github/workflows/ci.yml：C2 按较新接口融合；① .github/workflows/release.yml：C2 与历史补丁 blob 一致；① .github/workflows/unsigned-prerelease.yml：C2 与历史补丁 blob 一致|
|C03|① scripts/clear-vite-cache.mjs：C2 按较新接口融合|
|C04|① scripts/lib/load-verifier-entry.mjs：C2 与历史补丁 blob 一致；① scripts/lib/tsx-web-register.mjs：C2 与历史补丁 blob 一致；① scripts/verify-collaboration-transcript.mjs：C2 与历史补丁 blob 一致；① scripts/verify-i18n-keys.mjs：C2 与历史补丁 blob 一致|

## Sprint 3：跨模块发现

|问题|修复／回归|
|---|---|
|XLSX 图片锚点往返|C3 feca180：按工作表/图片锚点还原几何；ExcelJS 真 ZIP 往返／结构套件。|
|Word/PPTX 稀疏 ID、未知 OOXML 部件|C4 fd46960：独立分配未占用的图形 ID，保存未知关系、媒体和扩展；原生 fixture 比较未编辑部件与修订部件。|
|Windows 路径版本资源／换行|C6 暴露两个 Windows 专属失败；C7 修正，GNU Windows 原生库 257/257。Windows common-controls manifest 对单测产物而非仅发行程序生效。|
|Excel 溢出菜单重排中关闭／Agent 侧栏夹具缺当前配置|C5 全套 Edge 45/47，C7 两项定向复跑 2/2；后者是夹具缺失，不冒充产品 Bug。|
|流式输出无谓刷新整段历史|C8：缓存稳定消息行并保留对改历史、Agent 名称及当前流的响应。Windows JSDOM 挂载 160 条已完成消息，连续 8 次尾部变更：3840→0 旧内容读取，活动 DOM 身份不变。此数不是物理内存或浏览器帧率。|
|跨平台发布契约的换行|Windows CRLF 使 workflow checkout 的 fetch-depth 被截断。按逻辑行处理，新增 LF/CRLF 正反两组样例，缺 history 仍拒绝。|

## Sprint 4：模块边界和量化

|实际入口|main 物理行|C7|当前树|
|---|---|---|---|
|src/lightweight-office/editors/TextEditor.tsx|3097|2703|2520|
|src/lightweight-office/editors/PdfViewer.tsx|2545|2261|2234|
|src/lightweight-office/utils/xlsx-convert.ts|2002|202|202|
|src/lightweight-office/editors/PresentationViewer.tsx|1828|1582|1492|
|src/lightweight-office/editors/ExcelEditor.tsx|1805|483|483|
|src/lightweight-office/pdf/mupdf.worker.ts|1453|243|243|
|src/lightweight-office/editors/CodeEditor.tsx|1135|921|921|
|src/lightweight-office/LightweightDocumentEditor.tsx|984|799|799|
|src-tauri/src/update_health.rs|4533|1394|965|
|src-tauri/src/documents/presentation.rs|3548|1036|796|
|src-tauri/src/documents/converter.rs|2002|799|799|
|src-tauri/src/documents/word.rs|1971|728|728|
|src-tauri/src/agents/runtime.rs|1723|1280|421|
|src-tauri/src/agents/provider.rs|1591|315|315|
|src-tauri/src/process/debugger.rs|1570|393|393|
|src-tauri/src/agents/conversations.rs|1085|618|618|

Web 初始加载 gzip：同环境 main 358,163 B，C2 360,330 B，C3 348,993 B（比 main 少 9,170 B，2.56%）；待新版本构建复计。九语种 889 键对齐，RTL 根与 body 方向同步；当前提供者图标门禁覆盖 180 个，检索门禁 179 个／5,485 模型。未测低内存实体机器的峰值，未将构建进程内存当应用工作集。

跨平台：Windows 更新/进程/事务、Unix 与 macOS 的 cfg 分支已在模块拆分中隔离；原始门禁 Linux/Windows 两端的事实分列；源码检查不等同于 macOS、Linux ARM64 或 Windows ARM64 打包与运行。

## Sprint 5：验收口径和待项

Windows 11 Edge 159 浏览器使用真实浏览器和合成编辑器输入，桌面 IPC 在浏览器套件中由测试桥提供；C3 E2E 46/46、Web canary 21/21，C5 E2E 45/47、canary 21/21，C7 两项定向复跑 2/2。不能把不同提交的结果拼成同一提交全绿。

Windows C7 原生程序 core smoke 退出 0、4,366ms，真实 App 的原子文件、WAE1、Word/Excel 原字节、PPTX OOXML 编辑和 loopback Agent SSE（Hel→lo）六项通过；不是 native GUI 全功能或已签名安装包。C8 Windows Rust 全量测试 257/257（另含 0 个 binary/doc harness 测试）。

当前锁文件 Vite 6.4.6；C8 npm audit full/production 均为 0 个**未豁免 high/critical**，现有两项例外本次均未匹配。此结果不等于所有等级或所有软件不存在问题。宿主六平台打包要求 PR；本分支不自动触发，未开 PR/合并，未获得 six-platform GitHub Actions 结果。

C8 是可复核的持续工程检查点。最终 21 命令、桌面交互截图、最终 gzip/内存和跨平台矩阵必须以同一实际候选的实跑结果补录；没有证据的条目保持待验，不填绿灯。

## C8 在 Windows 的补充证据

- 同一工作树的发布契约修复后退出 0，验证 LF/CRLF 以及实际浅克隆应被拒；初次 Windows 运行的错误记录保留。TypeScript 两个配置均通过。
- check:generated 发现 Windows 在有效输出目录已被开发服务监听时，即使 59 个文件逻辑内容完全相同，仍强制重命名目录并报 EPERM。本次完整执行 Rust 绑定导出后按全部输出的相对路径和文本比对；除 CRLF/LF 外不得有任何字符不同。若一致，不触碰正在使用的目录；内容/索引/文件集不一致仍走发布。目的目录存在并不构成通过。5 个正反断言与真实 check:generated 复跑通过；没有更改 DTO 快照。
- 新模块和新测试已登记；C8 一开始的 40 项旧结构脚本全绿，新脚本另有定向实跑。首次加入时遇到的 Rust 工具组件缺失已补；全量格式化检查退出 0。Clippy、41 项整批、最终浏览器和构建结果待在同一最终提交对账。

## C9：真实桌面故障与修复（非终版）

- C8 的普通 Windows Tauri/WebView2 窗口打开测试 TXT 后，界面显示已编辑，但 Ctrl+S 不能落盘，宿主明确返回只读。源码确认：明确打开文档的有效写票被同一路径的被动最近文件票覆盖。C9 区分宿主已经签发的“明确打开/另存为/重命名结果”与被动浏览票，保留原 Rust 路径权限、窗口所有权约束和只读列表，未创建新权限。相同 Windows 入口下，文本编辑后从真实磁盘读回；在第二张幻灯片编辑后重新读取 ZIP 内 slide2.xml；Markdown 修改后从磁盘读回并切换表格视图。测试仅使用独立配置和七个合成文件，未读写个人文件。QA 二进制使用 C8 相同原生代码，C9 变更在前端；仅 QA 标识及专用回环调试端口不同于生产配置。
- C8 到 C9：PDF 字体不再跨已替换的 Worker 共享安装状态，ACK 后或失败后不再留存原始字体。Windows Node 22 的真实 React hook、模拟字体读取/Worker ACK、8 × 2 MiB、每版 3 次：C8 强制 GC 后仍有 8 个源数组（16,777,216 B），C9 为 0 个（0 B）。不是应用工作集／物理机峰值。并发读取、可独立转移的缓冲区、失败重试、旧 Worker ACK、内置字体均有针对性断言。
- Playwright 每例生成 runtime-signals.json，统计 pageerror、console error、HTTP 4xx/5xx、requestfailed；任何未处理脚本错误须失败，三个普通工作区流程四项必须全零。启用门禁后 3/3 确实暴露 /favicon.ico 的 404；重用现有应用图标后同一组三项 3/3、四项计数全零。负向场景有意触发的错误单独保存，不能计作“全应用零错误”。
- 命令清单生成器在输出等价的 Windows CRLF 工作树重复执行也曾重写文件、失去 mtime：C8 固定时间戳回归失败，C9 相同用例通过，故意改坏数据仍拒绝。9 语种菜单、键盘操作及水平方向交互保留。
- 六种 CI 目标三元组均用 rustc 1.92.0 的真实 cfg 输出核对过（各带/不带 test 共 12 个组合），检查进程模块选择及共同函数签名；不是六平台编译、安装和实机验证。尚无 GitHub 的六平台构建结果。
- 在初始包体历史数值之外，C8 同机 gzip 为 349,442 B，比 main 的 358,163 B 少 8,721 B（2.44%）。

### 用户要求的 21 条命令逐条账本

下面是 C8 已有的对应证据；C9 及终版须对最终候选重新执行，不能挪用旧证据。日志名指 Windows 测试证据目录，非线上 Actions。

|#|原始命令|C8 已观察结果|证据日志|
|---:|---|---|---|
|1|`npm run check:engine-patches`|通过|c8-engines.log|
|2|`node scripts/check-version.mjs`|通过|c8-version.log|
|3|`npm run check:sensitive`|通过|c8-sensitive.log|
|4|`node scripts/release/test-release-contract.mjs`|通过（CRLF 修复后）|c8-verified-release-contract.log|
|5|`node scripts/check-npm-audit.mjs --mode full`|0 个未豁免 high / critical|c8-full-audit.log|
|6|`node scripts/check-npm-audit.mjs --mode production`|0 个未豁免 high / critical|c8-production-audit.log|
|7|`node scripts/release/verify-bundle-associations.mjs --platform windows --hooks src-tauri/windows/installer-hooks.nsh`|通过|c8-associations.log|
|8|`npm run check:i18n`|9 语种 × 889 键|c8-i18n.log|
|9|`npm run check:providers`|通过|c8-providers.log|
|10|`npm run check:generated`|通过；59 个输出文件逐项一致|c8-verified-generated.log|
|11|`npm run check:test-scripts`|通过|c8-complete-wired.log|
|12|`npm run typecheck`|通过|c8-verified-typecheck.log|
|13|`npm run test:structural`|旧 40 个整批通过；新增生成树回归另行执行，非同次 41 个|c8-final-structural.log|
|14|`npm run test:web-canaries`|固定 C8 21/21|win-c8-canaries.log|
|15|`npm run prepare:sidecar`|通过|c8-final-sidecar.log|
|16|`npm run build`|通过；起始 gzip 349,442 B|c8-final-build.log|
|17|`node scripts/release/check-bundle-inputs.mjs`|通过|c8-final-bundle-inputs.log|
|18|`cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check`|通过|c8-final-fmt.log|
|19|`cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`|通过，-D warnings|c8-final-clippy.log|
|20|`cargo test --manifest-path src-tauri/Cargo.toml`|Windows GNU 257/257|c8-final-test.log|
|21|`WAE_E2E_TEST_TIMEOUT_MS=120000 WAE_E2E_STEP_TIMEOUT_MS=45000 WAE_PERF_BUDGET_FACTOR=3 npm run test:e2e`|固定 C8 47/47，Edge + 仿真桌面桥|win-c8-all-e2e.log|

C9 实机当前可逐图复核的已通过步骤：01-workspace、02-native-text-save、03-native-presentation-navigation、04-native-presentation-edit-save、06-native-markdown。截图与 JSON 来自 native-evidence-c9-explicit；未完成或未通过之项未列为成功。后续候选须继续全量验收。

## C10：原生脚本启动、PDF 光标与文档写入（迭代检查点）

- **原生代码运行/调试**：C9 同一小型自有 JS、相同 Node，普通盘符参数 + 两种工作目录皆输出 42/退出 0；把同一文件作为 Windows verbatim 盘符参数时，两种工作目录皆因 EISDIR/退出 1。真实 Tauri “运行”输出复现相同错误，调试控制台亦有相同堆栈。现在文件授权仍以原生实际文件校验，只在交给子程序、调试 URL/事件时使用已授权路径的无歧义表示。中文+空格路径覆盖精确指回同一文件与断点文件名一致，不扩大对其他路径的访问。
- **文本保存**：真实桌面 C9 的 11 项中 9 项通过，包括打开 Word、Excel 与 PDF；代码运行与调试两项未通过，并观察到一次 ResizeObserver 通知。C10 菜单/快捷键保存失败会保留原稿并显示实际 IO 错误，不再留未处理 Promise；模拟首写失败后再次 Ctrl+S，真实 Edge 4 个相关场景全部通过（含关闭时失败重试及保存途中继续输入）。关闭最后一个文档标签后只恢复之前的浏览票；没有浏览票则清除。后端仍强制校验，删除与重命名仍清除旧记录。
- **PDF 原位点击**：C9 同一合成等宽 PDF 行在 20% 位置误差 34.9625 CSS px，字符宽 7.609375 px，容许值 5.8046875 px。旧实现将零宽、但有准确左坐标的折叠 Range 错当作框左边。C10 使用浏览器原生插入点命中，旧 WebView 的备选路径复用一个 Range、保留有效坐标；20%/48%/73% 三处均通过各自“半个字符宽+2px”门禁，原来对字色、行距、删图/撤销、超采样的用例亦通过（Edge 2/2）。
- **长文档批量替换**：普通 ASCII/区分大小写的查找不再为每个 UTF-16 单位生成偏移表；需要 Unicode 变长转换的非 ASCII 路径仍保留。全部替换用一次拼接代替每次命中重建全文。覆盖美元符号字面替换、CRLF、emoji、U+0130、空查询、不重叠命中及无命中。
- **Windows GNU 打包准备**：固定 C9 的全新 npm ci 成功，初跑生成文件和 Clippy 被缺少 GNU 后缀的 esbuild 阻断。C10 明确区分 Rust 目标后缀与实际 Windows x64 的 Go esbuild，不运行跨架构程序，保留 MSVC/正式六平台默认及校验；这不是第七个发行包或任何线上 Actions 结果。

Windows v22.20.0、100,890 UTF-16 单位、6,000 处命中、输出内容完全一致；7 轮交替顺序，查找+替换中位耗时 98.075 → 1.982 ms。测量为 Node 内生产查找与替换算法，不是整窗渲染延迟。

|C10 核对项|本次有据结果|
|---|---|
|Rust 原生脚本参数回归|通过|
|Rust 原生断点文件匹配|通过|
|Tauri 测试标识普通应用新构建|通过|
|生成树及本机目标选择|通过|
|GNU sidecar 本机实跑及版本比对|通过|
|Windows 原生 01-workspace|通过|
|Windows 原生 02-native-text-save|未通过；详见 native-evidence-c10/native-interactions.json 与 PNG|
|Windows 原生 03-native-presentation-navigation|通过|
|Windows 原生 04-native-presentation-edit-save|通过|
|Windows 原生 06-native-markdown|通过|
|Windows 原生 07-native-code-run|通过|
|Windows 原生 08-native-code-debug|通过|
|Windows 原生 09-native-word|通过|
|Windows 原生 09b-native-word-save|通过|
|Windows 原生 10-native-excel|通过|
|Windows 原生 11-native-pdf|通过|
|Windows 原生 11b-native-pdf-text|通过|
|Windows 原生 12-native-menus|通过|

原生阶段记录的诊断条目数（包括观察器告警）：1。未完成的步骤不在通过数内；这是隔离 QA 程序、七份合成文件，不是签名生产发行包或跨平台证明。

固定 C9 (ebd259d) 原始 21 项门禁至此已记录 exit 0 编号：1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 15, 16, 17, 18；非零原始记录：[(10, 101), (14, 1), (19, 101), (20, 101)]。其余尚未记录，修正环境后的重跑独立保存。未建 PR、未合并 main，未据此宣称六平台打包/实机完成。

## C11：保存全部并发写入与浏览器预览边界（迭代检查点）

- **Notepad 写入：** C10 的真实 Edge 通过 Ctrl+Alt+S 写第一版，等待模拟磁盘时继续编辑；首写结束后再次保存全部，旧实现没有把新版交给写入端。原用例一红，普通 Ctrl+S 对照一绿。C11 用同一条按标签身份串行的写入路径处理当前、后台、具名与未命名文档；只有实际写过的文本才更新保存基线，不再保存后强制切回先前标签。模拟两次延迟回执的同一组 2/2 通过；这是 Edge + 明确模拟写入端，不冒称真实磁盘。
- **纯浏览器预览：** C9 的两个颜色对话框交互本身可操作，但未提供 Tauri 时，真实 Edge 每条产生 4 个未处理异常与 60 条 console.error。C11 不为浏览器伪造文件、模型或事件。仅在有真实/测试桌面宿主时才注册原生事件、持久化会话并请求 Agent 清单；若真实宿主返回错误仍留下诊断。
- **固定 C9（ebd259d）门禁：** 21 条原命令同一 Git 树原跑 16 项退出 0。原生生成/Clippy/Rust 三项在补齐精确 GNU esbuild 前置后的独立复跑退出 0，保留原始非零日志。独立结构整跑 41/41，但 web-canaries 内复跑时一项结构脚本超时；Edge 45/47，失败为上述两个无宿主颜色用例。这不是 C9 全绿。
- **固定 C10（6dc2f89）追验：** C10 候选原生 12/13 的 TXT 首开 5 秒未就绪；单项在完全相同 5 秒阈值下分别 1.166s / 3.301s，操作真实 TXT、Ctrl+S 后独立回读磁盘，两次都通过，无异常。单项复测不与原套件拼成 13/13。

- Windows Node 22 的渲染器与工具 TypeScript 编译退出 0。
- 严格 Edge 对照；纯网页与有桌面 bridge 的工作区：当前日志显示 4 项通过；本条不替代 21 门禁或原生结果。
- 固定 C10 一次结构全套：当前日志显示 41 项通过；本条不替代 21 门禁或原生结果。
- 固定 6dc2f89、树 75249f6168、本机 QA exe SHA256 5a23479189da9e5ca2feb108f43f3b8b1f526e3b5e9834826163375ee976bcac；原生 13/13，另有 1 条完整记录，不删除异常。

未创建 PR，未改动 main；跨平台的 GitHub Actions 工件、签名、实际设备分别记账。

## C12：原生冷切换、真实落盘、全页面诊断（候选检查点）

**首次切换 Word → Excel。** 固定 C10 独立 QA EXE 的 SHA256 为 5a23479189da9e5ca2feb108f43f3b8b1f526e3b5e9834826163375ee976bcac；结构一次 41/41，13 项原生操作完成，但有一条 ResizeObserver 错误，严格探针退出 2。C11 连续真实编辑并保存 Word、再切 Excel，4 对操作完成，首对仍有同一诊断。定向采集发现旧 Word 工具栏、页尺和编辑面板在加载另一个引擎时收到 0×0 几何。确定性的真实 Edge 回归暂停 Excel 的冷加载：旧 Word DOM 在 5 秒后仍有 1 个实例（应为 0）；按编辑器类型隔离 React Suspense 生命周期后，同一断言通过，且实际表格可见。没有修改 ClearType、Word 缩放策略或过滤观察器错误。

**PDF 生命周期。** 当前 worker、几何代次、页请求三者共同拥有渲染结果；同一规则适用于失败和成功。已销毁 worker 的迟到拒绝不再误删新页请求或发假警报，现役请求的错误仍上报。React 真实挂载测试分别使旧、新请求失败，验证两种行为。PDF 测试夹具按真实协议返回会话列表；此前 9 个用例均有夹具诊断。9 个编辑、撤销、重开及字体基线场景本次 9/9，全部四类浏览器信号为零。

**浏览器证据。** 此前 Excel 4 个明暗/DPR 用例已在真实页面完成像素断言，却只监测了另一个默认空页的诊断。现通过 Playwright 自身的被测页面设定对应 DPR/尺寸，不改像素阈值；暗色 1/1.25/1.5 和浅色 1 共 4/4，实际表格页每项 pageerror、console.error、失败请求、HTTP 错误均为 0。全套用例一律执行四项零容忍门禁，模拟保存失败仍须由界面正常处理。

**记事本。** 从主组件提取格式化命令、标题/清单前缀和选区所有权处理；另一个文档的选区不能被空预览误格式化。修正复选清单改标题意外保留方括号标记、格式化后恢复外部选区；链接继续检查允许协议，以 DOM 属性和文本生成。新增标题别名与 1–6 级、复选标记、跨文档选区和特殊文字链接往返测试。主文件从基线 3097 行到当前 2366 行，不声称已成为小文件。

**真实 Windows 候选，不是签名生产发行或多平台实机。** 以下不注入桌面 IPC、不替换 ResizeObserver，只用 QA 程序、七份合成文件。十五步完成、严格探针退出 0。Word、PPTX、TXT、Markdown 均从磁盘核查；Excel A1 经独立 ExcelJS 重新读盘确认 NativeSheet42，PDF 经独立 MuPDF 重新打开最终磁盘文件查得 Native PDF written 42。旧固定 C10 与当前候选不拼作一次运行。

|原生步骤|实际用时（ms）|
|---|---:|
|01-workspace|321|
|02-native-text-save|2513|
|03-native-presentation-navigation|3260|
|04-native-presentation-edit-save|760|
|06-native-markdown|807|
|07-native-code-run|7199|
|08-native-code-debug|744|
|09-native-word|12586|
|09b-native-word-save|1256|
|10-native-excel|2766|
|10b-native-excel-edit-save|739|
|11-native-pdf|1701|
|11b-native-pdf-text|98|
|11c-native-pdf-edit-save|1753|
|12-native-menus|374|

**错误本地化与平台条件。** 用 TypeScript AST 精确读取每个 errors 对象（不以全文查词替代），将 Rust 114 个错误码与 ar/de/en/es/fr/ja/pt/ru/zh-CN 逐一比对：1,026 个非空翻译，缺失、重复、多余均 0。真实 Edge 九语言菜单验证阿语文档方向 RTL、其他八个语言 LTR。

更新模块逐处登记 Windows/Unix/macOS/Linux 条件（包含测试）共 121 个位置。三系统的 query_process_identity(pid: u32) → AppResult<ProcessIdentity> 和 terminate_process_tree_if_same(expected: &ProcessIdentity) → AppResult<()> 签名一致。下表为源级核对，不等同于在所有六个目标编译或实机运行。

|源码模块|条件位置|核对重点|
|---|---:|---|
|src-tauri/src/update_health.rs|36|平台模块/导入、Windows 句柄及互斥查询入口|
|src-tauri/src/update_health/guardian.rs|7|脱离终端与平台识别|
|src-tauri/src/update_health/linux_processes.rs|15|pidfd 与旧内核路径|
|src-tauri/src/update_health/macos_processes.rs|6|原生进程身份和子树查询|
|src-tauri/src/update_health/payload_files.rs|10|权限及符号链接元数据|
|src-tauri/src/update_health/platform_metadata.rs|7|Windows 安装登记与其他平台|
|src-tauri/src/update_health/process_identity.rs|4|系统身份与引导 ID|
|src-tauri/src/update_health/rollback.rs|2|按系统选择恢复入口|
|src-tauri/src/update_health/storage_lock.rs|15|平台文件打开/锁与权限|
|src-tauri/src/update_health/tests.rs|9|Windows 专属进程夹具|
|src-tauri/src/update_health/windows_processes.rs|10|句柄、创建时间、进程退出|

云电脑的 Rust std 仅安装 x86_64-pc-windows-gnu；不因此声称 Windows ARM、macOS 双架构或 Linux ARM 的官方 CI、签名或设备验收。待这次提交固定后，另行登记原始 21 项门禁，不以先前或局部测试替代。

## C13：固定候选的逐命令实证

这一节只绑定实际运行过的 Git 提交 9cfafb3cfb1bb1afb87f5f0d0401d872201712d2（tree 3110f939abc29deb100ea7a76a0936af1bf6e456），不把前一版、预提交测试或不同操作系统的结果并成一次验收。逐步时间、退出码、截图哈希和独立诊断见 [Windows 验收记录](docs/validation/ASTRA_WPS_WINDOWS_EVIDENCE.json)。

原始 21 项中当前明确退出 0：19/21；非零编号：无；未收到正式退出记录：[19, 20]。

|原始序号|门禁|退出码|实耗（秒）|
|---:|---|---:|---:|
|1|engine-patches|0|0.78|
|2|version|0|0.09|
|3|sensitive|0|2.89|
|4|release-contract|0|9.75|
|5|audit-full|0|2.23|
|6|audit-production|0|2.08|
|7|associations|0|0.14|
|8|i18n|0|7.7|
|9|providers|0|26.5|
|10|generated|0|69.12|
|11|wiring|0|0.91|
|12|typecheck|0|20.14|
|13|structural|0|21.78|
|14|web-canaries|0|197.72|
|15|sidecar|0|0.73|
|16|build|0|253.3|
|17|bundle-inputs|0|2.48|
|18|fmt|0|11.12|
|21|e2e|0|182.39|

已留存 51 条浏览器单测诊断记录；各项普通交互的真实页面错误、控制台错误、失败请求、HTTP 错误均按独立计数表列示。

固定该 SHA 的原生二进制复测仍在排队或执行；不以预提交 15/15 代替。

以上为本机证据。未据此宣称官方 GitHub 六平台工件、签名发行、六台实体机或默认分支的验收。

## C14：固定 Windows 候选的合并验收账本

这次只更新文档。被测试的代码固定为 9cfafb3cfb1bb1afb87f5f0d0401d872201712d2（tree 3110f939abc29deb100ea7a76a0936af1bf6e456），完整命令、开始/结束时间与原始返回码见 [机器可读验收记录](docs/validation/ASTRA_WPS_WINDOWS_EVIDENCE.json)。

原始门禁已退出 0：**21/21**；退出非零：无；未收到原始退出记录：无。新增测试不代替原要求，失败不撤销。

|编号|实际入口|退出码|秒|
|---:|---|---:|---:|
|1|engine-patches|0|0.78|
|2|version|0|0.09|
|3|sensitive|0|2.89|
|4|release-contract|0|9.75|
|5|audit-full|0|2.23|
|6|audit-production|0|2.08|
|7|associations|0|0.14|
|8|i18n|0|7.7|
|9|providers|0|26.5|
|10|generated|0|69.12|
|11|wiring|0|0.91|
|12|typecheck|0|20.14|
|13|structural|0|21.78|
|14|web-canaries|0|197.72|
|15|sidecar|0|0.73|
|16|build|0|253.3|
|17|bundle-inputs|0|2.48|
|18|fmt|0|11.12|
|19|clippy|0|117.94|
|20|rust-tests|0|22.5|
|21|e2e|0|182.39|

初载 JS/CSS gzip：main 358,163 B → 候选 350,184 B，减少 7,979 B（2.23%）。不把该数字当所有懒加载资源大小或常驻内存。

41 个结构检查在同一条命令中完成；九语种 889 键对齐，114 个 Rust 错误码逐语种对应；full 与 production 审计均为 0 个未豁免的 high/critical 项，不是所有级别都没有问题。

独立原生办公程序：15/15，严格退出码 0，记录的诊断 0 条。
- 01-workspace：通过
- 02-native-text-save：通过
- 03-native-presentation-navigation：通过
- 04-native-presentation-edit-save：通过
- 06-native-markdown：通过
- 07-native-code-run：通过
- 08-native-code-debug：通过
- 09-native-word：通过
- 09b-native-word-save：通过
- 10-native-excel：通过
- 10b-native-excel-edit-save：通过
- 11-native-pdf：通过
- 11b-native-pdf-text：通过
- 11c-native-pdf-edit-save：通过
- 12-native-menus：通过

追加真实桌面交互（右栏、两个独立 cmd、文件树快速切换、PPTX 点击动画）：7/7，严格退出码 0，记录的诊断 0 条。
- 01-workspace：通过
- 02-native-agent-collapse-and-restore：通过
- 03-native-terminal-first-command：通过
- 04-native-terminal-second-session-isolated：通过
- 05-native-terminal-close-and-restore：通过
- 06-native-file-tree-rapid-switch：通过
- 07-native-slideshow-real-click-animation：通过

追加终端用 Windows cmd 内置算术验证，不调用外部模型。早期探针误假设 Node 位于隔离终端 PATH，返回“命令不存在”；另一轮未进入终端即截屏超时。两次均未计为终端通过。

用户云电脑上的截图包：D:\Temp\WpsAstra-v2\ASTRA_WPS_C12_WINDOWS_EVIDENCE.zip；SHA-256 9e6c3fc9c0bae5c8960d59317a51c21722b54db5b274bb2932eb887dd1351d9d。仅含有授权的合成文档窗口截图及结果清单，不包含环境变量、shell 历史或个人数据。

Windows x64 真桌面与 Edge 测试桥分别列账。本地验证不代表原生 macOS/Linux/Windows ARM 实机、六平台 hosted PR 构建、签名发行或实际调用第三方模型。未更改 main、未创建 PR 或发行标签。

## C15：整进程组内存对照进度与附件复开

测试源码仍为 9cfafb3cfb1bb1afb87f5f0d0401d872201712d2；默认分支 9479c463c9e86970d7f3b6293fc8fa0d3604f48d 仅作只读 detached 对照。详细结果见 [机器可读验收记录](docs/validation/ASTRA_WPS_WINDOWS_EVIDENCE.json)。

同日在此 Windows 机器分别从原锁与对应补丁重建，真实初载 gzip：main 358,159 B → C12 350,184 B，减少 7,975 B（2.23%）。C14 所引较早 main 样本为 358,163 B；此处以同日重建为准。

仅附件 UI：真实 Edge 打开生产构建，经可见的代理下拉框选择本地夹具代理，正文留空、选择附件、发送、刷新后从历史恢复；3/3，运行诊断 0 条。独立本地 fixture 保存 2 次、恢复 1 次；临时 grant 只随当次调用，不写历史。首轮遗漏选择代理未找到输入框，未计为通过。本项没有访问外部模型；Rust 的独立重启回归是另一条证据。

同机 A/B 尚在准备或执行，未拿到全部成对窗口数据，不报告整机内存改善。主程序、补丁及 Rust 依赖均取各自提交，不能以 C12 库冒充 main。已完成可比重放 1/6；基线准备：01-main-exact-npm-ci=0, 02-main-prepare-sidecar=0, 03-main-release-renderer=0, 04-main-isolated-ordinary-qa-bin=101, 05-main-link-auxiliary-cdylib-only=0。 当前独立原生构建记录了 370 条 crate 编译进度，最后一项 which v8.0.6。

## C16：整进程组内存对照与附件复开

测试源码仍为 9cfafb3cfb1bb1afb87f5f0d0401d872201712d2；默认分支 9479c463c9e86970d7f3b6293fc8fa0d3604f48d 仅作只读 detached 对照。详细结果见 [机器可读验收记录](docs/validation/ASTRA_WPS_WINDOWS_EVIDENCE.json)。

同日在此 Windows 机器分别从原锁与对应补丁重建，真实初载 gzip：main 358,159 B → C12 350,184 B，减少 7,975 B（2.23%）。C14 所引较早 main 样本为 358,163 B；此处以同日重建为准。

原版 main 在 Tauri 辅助 DLL 的 GNU 链接步骤失败（导出序号 197727）。仅对该辅助 DLL 使用和候选相同的禁止隐式导出参数；没有改变 main 跟踪源码、最终 EXE 的链接参数或运行配置。初始失败及补充构建日志均保留。

同一 Windows x64 机器、同一 Edg/159.0.4402.78 与视口，分别从两个 Git 树以相同编译设置构建原生 QA 宿主及对应生产渲染资源。每组 3 次独立启动；固定打开 TXT → Word → Excel → PDF。每个时点 UI 就绪静置 2 秒，再每秒取样，共 5 次。仅合计该 Tauri 宿主和核实了专属 profile 的 WebView2 后代当时的私有提交字节。这里不是 RSS、JS heap、系统整机用量或不同时间的峰值相加。

|就绪时点|main 中位 MiB|C12 中位 MiB|候选变化|
|---|---:|---:|---:|
|TXT 稳态|141.56|138.59|-2.09%|
|Word 已就绪|214.90|211.52|-1.57%|
|从 Word 切 Excel|232.58|240.89|+3.57%|
|PDF 文字层就绪|309.92|311.89|+0.63%|

正数表示候选占用更高，负数表示更低；三对重放不外推所有设备，更不把早期字体数组 16 MiB→0 当作整进程内存。完整局部样本、散列和截图均可复查。

本机综合包：D:\Temp\WpsAstra-v2\ASTRA_WPS_C12_WINDOWS_AND_MEMORY.zip，SHA-256 67a3d93cab25f85ce21abcd217a4ad68f0334f70d853e33bef17a7dc0f6f932b。本节不代表 hosted 六平台构建、签名发布或六台实体机实测。

## C17：PR 全历史的严格祖先证明

首次 [CI #40](https://github.com/Glace678/wps-agent-editor/actions/runs/51539778269) 的完整深度检出确为 PR 的双亲合并测试对象；另一独立运行复现同一报错，两个运行均没有产物。GitHub 提交比较和独立全量检出分别证明，原始大小基线 8234cb9 确实可从该合并对象到达。Windows 使用同一 Git 主版本未复现旧命令误判，不能称已复现 runner 的内部原因。

门禁现直接流式遍历精确 HEAD 的父提交图，排除 commit-graph 索引对这个证明的影响；只接受遍历中确实出现的完整基线 SHA，同时仍须校验原提交日期、初始 gzip 数字、实际输出文件、懒加载布局及原有大小限额。测试创建真实双亲合并：第二父链祖先通过；存在于仓中但与 HEAD 无关的同树孤立提交及错误日期都拒绝。未更新或放宽基线，未改 CI 触发器/权限，未改变产品源码。

特性分支本机实际通过 release 合同、脚本登记、敏感内容检查、原始 npm run check:web-bundle。本节仅记录修复提交前的实证；是否消除 hosted 失败、是否生成六平台工件须按后续独立 run 判定。

## C18：恢复 PR 检出的真实父历史；Excel 额外归因

GitHub 的合并检出 8396639 在大小门禁时明确为 shallow。CI 现先核对 GitHub 指定 SHA，只在必要时从已知公开仓库读取其缺失父历史，再检查 HEAD 完全未变，要求原基线日期和实际祖先证明都通过。保留 fetch-depth:0、persist-credentials:false、原始阈值、verify 与六个平台的所有步骤。测试用本机 file 协议建立真实 depth-one 合并克隆，单独获取的基线对象虽然存在仍先被拒；补全后同一 HEAD 通过；错误 HEAD 直接拒绝。全历史正常本机可离线验证。

Excel 的原定实验（C16，三对）仍是切换早期 +3.57%。另有两项分开的补充诊断，不能拿来替换原数据：
- 每版本额外两次原生启动，每轮连续从 Word 切 Excel 五回。各次仅 1 个已连接工作簿与 1 张同尺寸画布，没有残留已连接 Word 编辑根；末次单独诊断 GC 后 JS heap：main 37.21/37.24 MiB，候选 37.06/37.04 MiB。
- 再开四个全新专属原生进程组，按 WebView2 服务分别读取私有提交，不强制 GC。切 Excel 后额外等待约 20 秒，main 215.17/211.19 MiB，候选 214.36/209.89 MiB。两边 GPU 约 22.6 MiB，浏览器实际接收的 JS 解码字节少 28,407。短时进程数据有方差，这既不支持“所有状态全面降低”，也不证明普遍零泄漏。

原始六次主测与两项补充均独立存档；两种来源通过不同的原始数值核验。C18 不改产品源文件，并未提前宣布 GitHub 打包已过。

## C19：处理真实 PR 的构建堆错误和两个重试才过的测试

C18 在 Windows 通过无凭据公网真实复现和修复 depth-one PR 合并检出，Ubuntu verify 在同一 4081b858 合并 SHA 也记录 shallow 从 true 变回 false。原始大小门禁测得 350,175 B；21/21 web canaries、Rust 256/256。51 条 Chromium 中 49 条首次成功，2 条重试才成功。Mac ARM 在 Vite transform 的 2,044 MB 左右遇到 Node 堆上限，随后 Intel macOS 在同一步报 ineffective mark-compacts near heap limit，两者均 exit 134。不是 DMG、签名或浅克隆错误。

- 仅两个有实证 OOM 的 macOS 架构的两处 Vite 调用（独立 renderer，及 Tauri beforeBuildCommand 的嵌套 renderer）使用有界 4,096 MiB old-space。该公开仓 [标准 macOS runner 标称 M1 7 GB、Intel 14 GB](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)；在真实作业中另记总量/空闲/实际 V8 堆限。其余目标、安装后的应用、产物大小门限均不变。
- Excel 字体用例先实点 A1 并目视确认对应字体和宽度已稳定，再选择 B1 验证其真实字体。工具栏必须比 A1 多装按钮，分隔符、留白、菜单持续打开等原断言保持。右侧栏的 240 ms 视觉帧追踪现在从页面收到可信点击时开始，不把 Playwright 等待按钮可操作的时间算入动画；原有位移、防 GPU 闪烁和对齐阈值未放宽。
- Windows 真实 Edge、2 个 worker、禁止重试；两个曾抖动的场景分别重复 6 遍，12/12 通过。发布合同与 TypeScript 同步通过。官方 CI 新设置会把重试才过视为失败，不能用重试掩盖后续抖动。完整本地 C12 与 C18 hosted 结果仍依各自 SHA 分开列账。

## C20：固定 C19 的 Windows 严格整跑与 hosted 进度（非终版）

从干净的独立 C19 检出完整结构一次 41/41，真实 Windows Edge 用 2 个 worker、禁重试一次运行全套，51/51 首次成功。每例原始信号与 Playwright 的附件副本逐字节比对：51 个独立用例，页面错误、console.error、失败请求、HTTP 错误均为零。原有产品、本机 C12 的其他门禁和这次收紧后的 C19 不混计。

[C18 的 CI #44](https://github.com/Glace678/wps-agent-editor/actions/runs/51544324202) 记录 4 个当时实际上传的工件；[C19 的 CI #45](https://github.com/Glace678/wps-agent-editor/actions/runs/51548154595) 当时已有 0 个，其他作业仍按实际状态记录。两次 run 和各产物 SHA 不互相替代，尚不能只因已有部分包就宣布六平台完成。

## C21：已产生的包和 macOS ARM 调度事实（非终版）

- [GitHub #45](https://github.com/Glace678/wps-agent-editor/actions/runs/51548154595)，固定 PR head a224e1434aff58876eb5e7aaceffa5210929cde8：此时上传 4 个可见包，其中 4 个已二次核对打包日志里的文件名、上传 ZIP 的 SHA-256、字节数和 Actions 工件 ID；未宣称下载验签或多平台真机启动。
- [GitHub #46](https://github.com/Glace678/wps-agent-editor/actions/runs/51552328138)，固定 PR head 0adb17d41d86797b72dd77a1807593abc9ac2580：此时上传 4 个可见包，其中 4 个已二次核对打包日志里的文件名、上传 ZIP 的 SHA-256、字节数和 Actions 工件 ID；未宣称下载验签或多平台真机启动。

#45 的 macOS ARM64 从 09:03:50 到 09:18:51 UTC 没有获得可执行的 hosted runner（ID=0、步骤列表为空）。GitHub 官方注释明确写明容量不足。该作业取消，不是成功，也没有足以断言产品失败的执行结果。各次矩阵相互独立；保留本期数据，不拼接它们凑出六个包。

## C22：流式聊天滚动竞争的源码备份（验收仍在进行）

[C21 #47](https://github.com/Glace678/wps-agent-editor/actions/runs/51556733094) 首轮离底 780px（要求 ≤1px）；其余 50 项首次通过，这项重试才过，严格门禁判为失败。现已改生产组件：用变动前的底部距离判断是否跟随内容尺寸变化，而不是等待异步 scroll 回调。回归将滚到底与收到下一 token 放进同一浏览器任务；原 1px、草稿、焦点及不抢阅读位置的断言都保留。

首轮 Windows 冷启动超时发生在用例运行前（0 项），未算作产品通过或失败。正在独立物理 QA 目录预先启动同一 Vite，仍用真实 Edge、禁重试跑前后对照。此刻尚未收到 Windows TypeScript 通过凭据。未把前一产品的已绿矩阵、原生桌面或不含此修复的安装包计到 C22。
