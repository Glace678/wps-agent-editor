# WPS Agent Editor v2：修复与实测验收报告

**冻结产品：[630bec93e344](https://github.com/Glace678/wps-agent-editor/commit/630bec93e344f4ad216958cf911011d1ab4d8bf5)；基线：[9479c463c9e8](https://github.com/Glace678/wps-agent-editor/commit/9479c463c9e86970d7f3b6293fc8fa0d3604f48d)。** 特性分支 `feat/astra-v2-ultimate-opt`；产品树 `ed36f8ae4601c2720943cd5168194c2ccba1828b`。本报告和截图在随后单独提交，未合并、未改写 `main`，未签名或发布。

Windows 11 x64 同一版本原任务 21/21 条命令退出 0。真实 Edge **57/57**，无重试；57 份严格诊断中浏览器异常、控制台 error、HTTP 错误与失败请求四项全零。普通 Windows Tauri/WebView2：主流程 **16/16**、独立补测 **7/7**，Excel/PPT 缺陷另测 **2/2**；生产渲染器的纯附件发送/重开 **3/3**。三种证据不同，不相加冒充全平台实机。

[Draft PR #3](https://github.com/Glace678/wps-agent-editor/pull/3) · [GitHub Actions #60：verify 与 6 个打包作业](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796) · [Windows、内存和工件机器可读证据](docs/validation/ASTRA_WPS_WINDOWS_EVIDENCE.json) · [实机截图目录](docs/validation/astra-windows/)。

**关闭 Word 的资源生命周期。** 从 C30 的 A/B 发现回退后进行了三轮单独诊断。定位并处理四类持有：本实例的 Pinia 待注册项、排版器注册在 Window 的滚动/缩放监听、列表编号委托对最后一个编辑器的闭包，以及 Pinia 活动指针和 store 对 Vue app 的引用。沿用上游 disposePinia 的五个清理动作，只清理当前文档自己创建的实例；编号重启仍把原文档与参数交给同一函数。

同一普通 Tauri 宿主及同尺寸 WebView2 使用真实 Word→TXT 三轮。C31 每轮卸载后 DOM 节点 [1080, 1631, 2182]、监听 [546, 673, 800]，三棵工具栏脱离页面后仍被持有。冻结产品的 DOM 与监听分别为 [529, 529, 529]、[419, 419, 419]；检测到的脱离工具栏为 0。专用测试固定宿主、只更换直接从分支构建且校验过的生产渲染器，独立原生验收与整组私有内存另列。不能据此声称全部 JS 对象或整机内存都下降。 这组定向 GC 诊断取自 C33 的同一运行时代码；C34 只改 Excel 永久测试及索引。57 项及在用内存 A/B 在 C34 另外重跑。

历史 C30 与 main 的同机私有提交中位数：Word 216.27→231.54 MiB（+7.06%）、Word→Excel 232.33→251.11 MiB（+8.08%）。不能把 C30 的数字直接当作本次，再次完整六轮实测见 Sprint 4。诊断中强制垃圾回收只用来测已卸载对象是否可释放，不用于五个使用场景的内存 A/B。

**冻结代码与严格验证。** 运行时源代码最后一笔是 [76434a8fd8d3](https://github.com/Glace678/wps-agent-editor/commit/76434a8fd8d332b6538e07200e2f878b6d78d3c3)；本报告绑定 [630bec93e344](https://github.com/Glace678/wps-agent-editor/commit/630bec93e344f4ad216958cf911011d1ab4d8bf5)，只改一份永久 Excel 回归及索引。旧用例用固定 300ms 当作加载完毕，且把边界拖回分隔条左沿，距离真实按下点 3px。旧 [CI #59](https://github.com/Glace678/wps-agent-editor/actions/runs/51606194548) 在 Chromium 得到 25→27 个可见控件，56 项首跑成功、1 项重试才过；严格门禁拒收，没有六包。

同机 12 次真实视口对照发现，在 868px 工具栏，旧基线仍是 Times New Roman（122.48px，27 项），即便精确回到同一宽度，A1 的实际 Segoe UI（71.75px）已就绪，显示 28 项。现用真正 XLSX 明写 A1 字体，在 A1、字体和控件几何都实测就绪后记基线，回到真实按下点，鼠标仍按住时要求宽度和项目数同时完全相等；保留两段收缩、左右两侧、重叠/空白和动态换字体断言。直接 3 项和独立重复 9 项全绿，无重试；之后在此 SHA 严格整跑。

## 结论边界

**显式遗留：打开 Word 的在用内存。** 相比同机主线，本次五个场景中四项中位数下降，打开 Word 的宿主＋专用 WebView2 当前私有提交仍从 219.58 升至 230.52 MiB（+4.98%）；三组配对两正一负，不能下结论说全部场景或低内存实体设备都更省。专项已确认三次关闭后脱离的工具栏从 3 变 0；它回答的是对象生命周期，不等于把打开时的工作负载内存全部找回。没有证据把剩余 10.94 MiB 归到某个未释放对象。


- 浏览器实操使用真实 Edge 和独立生成的文档、明确标记的本地 IPC 夹具。另一套 Windows 原生套件未注入桌面命令桥，实际执行 Tauri、WebView2、PTY、文件读写及 Office 文档独立反读。它们都不是在线商业模型、签名安装包、实体六机运行或穷尽世界上所有 Office 文件的证明。
- 六平台证据是同一 GitHub PR 运行产生的六个未签名测试包。合并、发布、RC 标签、真实 macOS/ARM Windows 交互均未执行。公网模型计费、真实第三方账户、实体低配笔记本功耗、本地打印机出纸均未测试。
- 所有内存场景一并列出。此处的“内存”是 Windows 同时刻专属进程组的私有提交字节，不是 RSS、全系统工作集、GPU 内存或进程各自的生命周期峰值之和。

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

### 后续由真实集成或负对照查出的缺陷

|问题|根因与改法|独立观察|
|---|---|---|
|Windows 文本保存与文档写授权|被动文件树浏览记录覆盖了明确打开获得的可写票。区分两种来源，沿用原宿主授权与所有权检查。|普通 Tauri 中 TXT、Markdown、Word、Excel、PPTX、PDF 的落盘结果；Excel/PDF 是独立解析器反读。|
|保存全部时产生新输入|一次进行中的保存不能清理用户在写入之后键入的草稿。保存只确认相同版本，文件/另存为/关闭均按打开代次处理。|Edge 故意悬挂写入后继续输入；下方整套和六编辑器原生步骤。|
|流式输出遇用户手动滚动|区别主动浏览历史、滚动布局与恢复底部读写；不重画历史消息和输入草稿。|160 条消息、8 个流片段专项历史结果 3840→0 次旧内容读取；最终真实浏览器持续检查回底和草稿，原生另有一步。不是 RSS。|
|Run/Debug 与终端|Windows 命令启动、生命周期、暂停继续及临时会话清理按真实可执行入口处理；终端与 Agent 隔离。|原生 JS 真运行/调试、两个独立 Windows PTY 会话执行内建算式（42 和 84），关闭/恢复。不是远程命令或私人文件。|
|PDF 字体/WASM 与迟到图像|释放不再需要的字体原数组；图像读取、异步更换文件、保存对话框与工作器的回执与发起的文档绑定。|C26 负对照：旧文件回执在新文件把图像数 1 误变 2，修复后保持 1，仍能正常撤销。该历史专项与最终 57 项分列。|
|PPT 保存和全屏光标|编辑/编辑/保存基于上一轮确认的字节依序执行，处理失败和文件更换；重复 fullscreen 通知不重置已消费的点击。|C27 负对照同两次右键，旧版停第 1 页，修复翻至第 2 页；冻结产品也进行实际原生放映。|
|PPT 进行中动画在重绘时消失|旧版仅还原“已消费”这件事，没还原仍在播放的画面。现在沿用 CSS 实际时长与原启动时间恢复剩余部分，已完成的动画不重放。|旧版在 360ms 入场中的第 140ms 更换 DOM 即丢失动画；同一测试现为 −140ms 入场／−80ms 出场。真实 Edge 另验证可信按键触发实际 CSS animationstart。|
|记事本、PDF 与 PPT 编辑表面|打印仅在 beforeprint 生成快照、afterprint 释放；不在源码打字时预渲染整份文档。PDF 根据可用高宽与当前页适配。PPT 文本框内的点击不再重置未保存草稿。|旧版三个负对照：打印副本一直驻留、窗口变矮页面仍 636px、草稿回退原文；下一版同三项连同保真/保存共 8/8，冻结产品正式整跑。|
|Excel 响应式工具栏的错误测试坐标|硬编码 x=110 在宽首列仍是 A1，无法证明已点到 B1。实际鼠标遵循渲染中的行列边界，并从公式栏地址框同时确认 A1、B1。|宽首列、两种字体、更窄/更宽工具栏、无孤立分隔；与 PPT 两项在普通 Edge 先 2/2，再独立重复 5 轮 10/10，无重试。旧版真实首开也确实会显示 A1:NaN，产品故障单列如下。|
|Excel 首开出现 A1:NaN，行列高亮消失或首击被覆盖|真实窗口有 84 行×60 列有效几何，但 Fortune 把初始范围写成行列都只有起点，迟到的初始化还能覆盖用户已点选的范围。修复两个分发模块：默认使用完整的双端点，并保留所属工作表已有选择。早先“补几何”的无效试验已撤掉。|原例宽列旧版 5 次全败。改后 5 轮真实鼠标检验、6 次另开受控窗口均无 NaN，B1 和字体恢复；从 pristine 重新施打补丁，ESM/CJS 哈希分别吻合。|
|构建与工程契约|保留基线历史证明。修复 Windows CRLF 与 Git 真实浅克隆、macOS V8 构建堆额和固定输入登记；没有降低包体/签名/祖先约束。|最终 GitHub 同一运行六个打包作业和 API/上传日志匹配；故意缺历史时发布契约仍拒绝。|

## Sprint 4：16 个入口、性能、九种语言

同一 Git 对象读取的物理行数，含空行。拆分不等于删功能；仍大的入口如实保留原数。这里没有额外自定“每文件 450 行”的过关口径。

|入口|main|冻结产品|减少行数|
|---|---:|---:|---:|
|src/lightweight-office/editors/TextEditor.tsx|3,097|1,659|1,438|
|src/lightweight-office/editors/PdfViewer.tsx|2,545|1,516|1,029|
|src/lightweight-office/utils/xlsx-convert.ts|2,002|202|1,800|
|src/lightweight-office/editors/PresentationViewer.tsx|1,828|790|1,038|
|src/lightweight-office/editors/ExcelEditor.tsx|1,805|483|1,322|
|src/lightweight-office/pdf/mupdf.worker.ts|1,453|243|1,210|
|src/lightweight-office/editors/CodeEditor.tsx|1,135|923|212|
|src/lightweight-office/LightweightDocumentEditor.tsx|984|808|176|
|src-tauri/src/update_health.rs|4,533|965|3,568|
|src-tauri/src/documents/presentation.rs|3,548|796|2,752|
|src-tauri/src/documents/converter.rs|2,002|799|1,203|
|src-tauri/src/documents/word.rs|1,971|728|1,243|
|src-tauri/src/agents/runtime.rs|1,723|420|1,303|
|src-tauri/src/agents/provider.rs|1,591|315|1,276|
|src-tauri/src/process/debugger.rs|1,570|407|1,163|
|src-tauri/src/agents/conversations.rs|1,085|618|467|

**体积与热点。** 同机分别生产构建和重算：main 初始 gzip 358,159 B，冻结产品 350,160 B，减少 7,999 B（2.23%）。保留原门禁；不是完整安装包大小。真实 80 页 OOXML 夹具，当前页可编辑节点索引从物化 80 页变成 1 页，节点文本、路径和坐标等价。一次同夹具索引 264.93→6.36ms，不泛化为整机速度或 RSS。

**Windows 应用私有内存。** main 与冻结版本各启动三次，以 main/候选/候选/main/main/候选配对，同机同 WebView2、同源合成文件和窗口；各场景字体就绪并稳定 2 秒后，每次同时测 5 个进程组样本，中位数再跨三次取中位数。同盘核对两个版本各自的生产资源。

|场景|main MiB|冻结产品 MiB|变化|
|---|---:|---:|---:|
|打开小 TXT|142.94|137.36|-3.91%|
|打开 Word|219.58|230.52|+4.98%|
|Word 后切 Excel|239.64|236.80|-1.18%|
|打开 PDF|276.16|272.62|-1.28%|
|大 TXT 输入后（8,192 个换行）|326.64|323.55|-0.95%|

每次原始中位数、配对差、进程类别和采样范围见 JSON。下降只适用于表中对应情形；上升或随机波动不隐藏，不据三次样本声称所有设备更省内存。

**本地化、生成类型与跨平台。** 9 个语种（ar/de/en/es/fr/ja/pt/ru/zh-CN），每种 889 个键；AppError 映射与阿语 RTL 保有结构/界面检查。图标目录 180 个提供方；检索实测 179 个、5,485 个模型、9 个语言。类型与命令注册生成核对零差；Windows、Unix 与 macOS 更新/恢复/文件/进程的 cfg 构建覆盖详见下方各 runner。本次另以冻结源码逐一核实六组三元组各带/不带 test 的 cfg，区别于同一时点在六台真机操作。

**具名 Zustand 整仓订阅核对。** 统计 Git 中生产 TypeScript/TSX 直接无参数调用，不把选择器、getState 或别名误算为零参数调用。main 291 个文件，冻结版本 360 个文件。

|Hook|main 直接整仓调用|冻结产品|
|---|---:|---:|
|`useAgentStore`|1|0|
|`useDebugStore`|0|0|
|`useFileSessionStore`|0|0|
|`useFileStore`|2|0|
|`usePanelStore`|0|0|

**Rust 条件编译交叉核对。** 下表的普通与 test 两套来自冻结代码，用同一个 rustc 读取目标 cfg 并核对对应恢复模块的进程身份/清理签名，以及 6 个生产文件中的条件分派。它是源码与编译器契约；真正的各平台打包记录另见同一 GitHub 运行。

|目标三元组|系统标记|生效模块|普通 / test|
|---|---|---|---|
|`x86_64-pc-windows-msvc`|`target_os="windows"`|`windows_processes.rs`|已复核 / 已复核|
|`aarch64-pc-windows-msvc`|`target_os="windows"`|`windows_processes.rs`|已复核 / 已复核|
|`x86_64-apple-darwin`|`target_os="macos"`|`macos_processes.rs`|已复核 / 已复核|
|`aarch64-apple-darwin`|`target_os="macos"`|`macos_processes.rs`|已复核 / 已复核|
|`x86_64-unknown-linux-gnu`|`target_os="linux"`|`linux_processes.rs`|已复核 / 已复核|
|`aarch64-unknown-linux-gnu`|`target_os="linux"`|`linux_processes.rs`|已复核 / 已复核|

生产分派清单（含对应源码 Git blob 与具体行号的 JSON 已附）：
- `src-tauri/src/update_health.rs`：38 条条件编译标记。
- `src-tauri/src/update_health/guardian.rs`：7 条条件编译标记。
- `src-tauri/src/update_health/payload_files.rs`：10 条条件编译标记。
- `src-tauri/src/update_health/storage_lock.rs`：15 条条件编译标记。
- `src-tauri/src/files/atomic.rs`：15 条条件编译标记。
- `src-tauri/src/process/terminal.rs`：20 条条件编译标记。

内存 A/B 的三次 main 启动分别记录到 1, 1, 1 条已知主线 ResizeObserver 诊断；三次冻结版本分别为 0, 0, 0。没有过滤任何冻结版本的诊断；main 的对照数据不是本版本的通过记录。

**基线构建说明。** main 的安装依赖和生产渲染器是在同一台云电脑上按固定 main 提交实际生成，本次重新算双方 bundle 与摘要；没有把早先的读数当成本次内存样本。main 仅为生成 GNU 原生 QA 的附属 cdylib 需要与候选等效的导出设置（原始尝试退出 101、辅助链接复跑退出 0），没有改 main 的跟踪源码、宿主可执行文件或其依赖的链接选项。比较的是同一台机器的两个普通 QA 宿主，不是两台不同设备或签名发布包。

## Sprint 5：原任务 21 条命令、Windows 交互与六平台

固定产品的每一条退出码均来自该次执行。安装准备独立：Windows 使用先前在同一台机器、完全相同 lockfile 的真实 npm ci 静态依赖副本；校验物理清单、关键文件哈希；对 Fortune 的两个分发文件回到 pristine，再施加当前产品补丁并核验哈希，最后重新执行 npm ls。没有复用旧 Vite 缓存/构建结果，也未把独立准备误报为“本 SHA 新跑了 npm ci”。CI 自行全新安装。

|#|实际命令（省略绝对工具目录）|退出码|耗时 s|
|---:|---|---:|---:|
|1|`cmd /d /c npm.cmd run check:engine-patches`|0|1.00|
|2|`node.exe scripts/check-version.mjs`|0|0.22|
|3|`cmd /d /c npm.cmd run check:sensitive`|0|2.91|
|4|`node.exe scripts/release/test-release-contract.mjs`|0|25.81|
|5|`node.exe scripts/check-npm-audit.mjs --mode full`|0|2.92|
|6|`node.exe scripts/check-npm-audit.mjs --mode production`|0|1.70|
|7|`node.exe scripts/release/verify-bundle-associations.mjs --platform windows --hooks src-tauri/windows/installer-hooks.nsh`|0|0.19|
|8|`cmd /d /c npm.cmd run check:i18n`|0|8.81|
|9|`cmd /d /c npm.cmd run check:providers`|0|27.88|
|10|`cmd /d /c npm.cmd run check:generated`|0|125.20|
|11|`cmd /d /c npm.cmd run check:test-scripts`|0|0.76|
|12|`cmd /d /c npm.cmd run typecheck`|0|21.61|
|13|`cmd /d /c npm.cmd run test:structural`|0|33.05|
|14|`cmd /d /c npm.cmd run test:web-canaries`|0|114.61|
|15|`cmd /d /c npm.cmd run prepare:sidecar`|0|0.75|
|16|`cmd /d /c npm.cmd run build`|0|144.81|
|17|`node.exe scripts/release/check-bundle-inputs.mjs`|0|2.75|
|18|`cargo.exe fmt --manifest-path src-tauri/Cargo.toml --all -- --check`|0|10.06|
|19|`cargo.exe clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`|0|70.70|
|20|`cargo.exe test --manifest-path src-tauri/Cargo.toml`|0|22.66|
|21|`cmd /d /c npm.cmd run test:e2e`|0|125.91|

完整结构 41 项在**一次**调用完成；Web Canary 21/21；Rust Windows GNU 库 259 项通过、0 项忽略；Clippy 用 -D warnings；full、production 两类 npm audit 均以仓库登记的未豁免 high/critical 口径审查，并非声称所有低严重度结果均为零。Playwright 57 项、零重试；严格捕获相互独立的四类诊断，逐例数值在 JSON。

|实际入口|证据|
|---|---|
|Win11 Edge × 六编辑器、侧栏/设置、拖拽、文件、字体、语言|57 个独立用例，测试同时回读截图/运行信号；网络诊断记录 HTTP 4xx/5xx 和 requestfailed，区别于页面 JavaScript/console。不是逐一枚举无穷的菜单组合。|
|普通 Tauri 主流程|01-workspace, 02-native-text-save, 03-native-presentation-navigation, 04-native-presentation-edit-save, 06-native-markdown, 07-native-code-run, 08-native-code-debug, 09-native-word, 09b-native-word-save, 10-native-excel, 10b-native-excel-edit-save, 11-native-pdf, 11b-native-pdf-text, 11c-native-pdf-edit-save, 12-native-menus, 16-stream-resume-at-end-with-draft。|
|同一原生 EXE 独立补测|01-workspace, 02-native-agent-collapse-and-restore, 03-native-terminal-first-command, 04-native-terminal-second-session-isolated, 05-native-terminal-close-and-restore, 06-native-file-tree-rapid-switch, 07-native-slideshow-real-click-animation。|
|仅附件消息|生产构建真实 Edge 选择受控本地代理 → 正文为空时选附件和发送 → 刷新重开历史；持久化 2 次，恢复 1 次，无临时 grant 落盘。无真实外部 Provider 调用。|

**最终缺陷的原生实操（独立 2/2）。** 同一冻结 EXE 与专用 WebView2，无模拟桌面桥。① 打开实际 XLSX 时 A1 的行/列双端点都是 [0,0]，同时显示有效选框和行列头；第一次真实鼠标即点击 B1，750ms 后行仍为 [0,0]、列为 [1,1]，未出现 NaN 或迟到回到 A1。② 实际 PPT 全屏，真实方向键启动入场；测试专用 WebView 视口从 1332×1052 调整为 1159×933，真实渲染器更换节点，替换节点继续播放的 CSS 延迟为 -128.7ms（负值为已经播放的时间）。总计仅一次从零播放；下一次方向键由第 1 页进第 2 页。这里没有修改动画时长或产品 DOM，也不是切换实体显示器模式。
独立核对：用应用“视图→全屏”，Win32 自身窗口从有边框切为无边框，客户区与显示器均为 1332×1052，HTML Fullscreen 也为真，重绘后仍为原生全屏，退出后恢复。早先 C30 的两次未通过专项取证留在其历史记录；不计入本 SHA。


**可复查的页面操作样例。** 以下名称来自此次 57 份实测记录；中文列仅为索引，同一测试不重复计入总数。记事本源码/打印快照、PPT 草稿保留、Markdown 与代码断点另见前文负对照和原生图集。

|页面或用户动作|本次真实 Edge 用例|
|---|---|
|Word：跨页表格点击 / 缩放|`clicking text in a multipage split table causes zero vertical wobble and no page thrash`；`Word zoom across the two-page threshold is seamless (no page rebuild, paired spreads, cover + anchor)`|
|Excel：首笔粘贴 / 重载保存|`keeps the first XLSX paste dirty even before Fortune baseline settlement`；`Control+S saves the actual XLSX after accepting an external reload`|
|Excel：实际 A1/B1 指针 / 侧栏|`excel toolbar repacks dynamically when cell font width changes and omits orphan overflow dividers`；`right agent sidebar collapse/expand syncs Excel live without GPU-layer flash or post-collapse lag`|
|PDF：高度适配 / 原位编辑|`PDF fit to page follows a height-only window resize without changing document zoom`；`PDF editor edits original body text in place and saves it`|
|PPT：点击/翻页/动画|`a late fullscreen notification keeps the consumed slide animation and the next key advances`|
|程序菜单 / 语言 RTL|`opens every application menu in every supported language`；`dispatches every visible application menu action`|
|多标签 / Agent 草稿|`protects an unsaved draft when switching to another document tab`；`streamed chat follows the bottom without stealing a reader’s place or draft`|
|终端：四会话 / 早退出|`routes ANSI, Unicode, input, resize, exit, and four tabs by exact session id`；`keeps a terminal exited if its shell exits before startup is acknowledged`|

[同次 GitHub Linux verify 原始作业](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/job/159517704118)：严格 Chromium 57/57，无 flaky；Rust 测试 256 项，0 失败/忽略；审计、类型、Canary 和 Clippy 的实际步骤在 JSON。它独立于前述 Windows Edge，也不是实体 ARM 设备实测。

未经签名的六个 GitHub 测试包均对应冻结分支头 [630bec93e344](https://github.com/Glace678/wps-agent-editor/commit/630bec93e344f4ad216958cf911011d1ab4d8bf5)；PR 测试合并树是 [abd3e29c9aff](https://github.com/Glace678/wps-agent-editor/commit/abd3e29c9aff28140f027e033295741dc7bbd0b1)，不是改动 main。每一行核对同一次运行的上传日志、ID、大小和 SHA-256 与工件 API；表中到期时间见 GitHub。

|工件|字节|到期 UTC|SHA-256|构建日志|
|---|---:|---|---|---|
|[unsigned-pr-linux-aarch64](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/artifacts/17780481792)|95,979,523|2026-12-31T15:30:54Z|`f24c753dab206cbfcac015938d71557b80a955f1d1850a1918fd539967552f90`|[日志](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/job/159524131042)|
|[unsigned-pr-linux-x86_64](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/artifacts/17779222697)|98,246,496|2026-12-31T15:26:24Z|`e2d69c7db80ba90ebd225bf08baf138ae2803977931f845cb31c26fa5f968a5b`|[日志](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/job/159524131171)|
|[unsigned-pr-macos-aarch64](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/artifacts/17781860154)|20,015,264|2026-12-31T15:43:44Z|`a32f5d7fa1f7d400d452fabf750c4bd2d6438fd158a09173d970486e5c44dd9b`|[日志](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/job/159524131066)|
|[unsigned-pr-macos-x86_64](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/artifacts/17781738183)|20,462,595|2026-12-31T15:54:47Z|`fd8f01dfcc5607e6fc144c25652271c6bba490b6c0c43eee4f36edc562d5afa3`|[日志](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/job/159524131091)|
|[unsigned-pr-windows-aarch64](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/artifacts/17780407205)|17,661,626|2026-12-31T15:31:55Z|`6e261cfad1d2750a934da1556e340640822bd8a9a39f2964b14267e977792522`|[日志](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/job/159524131103)|
|[unsigned-pr-windows-x86_64](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/artifacts/17780181750)|18,473,474|2026-12-31T15:31:15Z|`b07287c11144efb15dd88a31e4372228c9da6e48ef95e2c93e3c1a3d55232491`|[日志](https://github.com/Glace678/wps-agent-editor/actions/runs/51609424796/job/159524131094)|

失败历史保留：C27 [CI #53](https://github.com/Glace678/wps-agent-editor/actions/runs/51578875362) 的两个场景仅重试才过，严格检查当时失败，未生成六个包；没有用先前 C22 六包或局部专项测试替代上表。本轮未创建发布、标签或合并。
