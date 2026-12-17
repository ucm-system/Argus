# Argus 流式 tqdm 展示调研与实验

> 调研快照，2026-12-17。基线：Argus `v0.15.1`（`e6c4bb6`）、本机安装的 tqdm `4.67.3`、AISBench `3.1.20260630`（`1e7cb37e3d`）。调研阶段只做了真实采集和独立原型，没有修改生产代码。

> 后续实现已按第 7.2 节落地：AISBench 四个 Runner、EvalScope `evalscope-acc` 与 AgentX（AIperf `--ui simple`，兼容进度条在百分比前后的 tqdm 格式）统一接入 `scripts/runner-progress/argus_progress.py`（每份镜像内自带副本），新增 runner progress API 与日志面板进度卡，Deploy Pod 日志增加 `overlap` 尾行刷新。设计以 `design/impl/execution.md`、`design/impl/web-and-delivery.md` 和 `server/api/openapi.yaml` 为准。

## 1. 结论

1. **SSH 工具丝滑的根本原因不是“更会解析 `\r`”**：SSH 给远端进程分配 PTY，终端原始字节直接流到客户端，由终端仿真器维护光标、擦除、多行区域和回滚缓冲，再按帧重绘。它既不是行日志，也不是每 3 秒拉一次文件。见 [RFC 4254 §6.2](https://www.rfc-editor.org/rfc/rfc4254#section-6.2) 的 `pty-req`；xterm.js 也把一次解析后的重绘放在 `onWriteParsed`（at most once per frame）。
2. **AISBench 的 tqdm 在到达 Argus 浏览器前就已经不是一个适合流式的流了**。`aisbench-acc` 用二进制 `readline()`，只在换行时返回，tqdm 的 `\r` 刷新要等到整条进度结束才成批到达；`aisbench-perf` 用 `os.read()` 能实时读，但把每次 `\r` 刷新改写成独立的新行；`aisbench-prefix` 的 `tee` 保留原始字节，却又被 containerd CRI 的“按换行组帧、超过 16 KiB 才 partial 落盘”挡住。三条路径各不相同，但都不是 SSH 的即时终端流。
3. **前端现有解析器只对“单根、无前缀、没有上下移动”的 tqdm 条形有效**。实测真实单条样本能正确折叠成 1 行；但 AISBench 的真实前缀 `Monitoring tasks progress:` / `Progress:` 一律识别不到进度（0 条命中）。更严重的是 AISBench 的 `ProgressBar` 是两行（进度 + 统计），tqdm 用 `ESC[A` 上移光标重绘，现有解析器忽略 CSI 光标移动：本应 2 行，实际留下 16 行和 `...]2`、`...]5` 这样的残字。
4. **即便上游给的是完整原始字节，3 秒轮询也做不出“丝滑”**。AISBench 任务监控每 0.3 秒刷新，前端固定 3 秒才拉一次；`LogViewer` 每次拿到新文本都从头解析整个累积文本并重建 React 列表。实验节奏下，`perf` 路径的转发量约 885 B/s，2 MiB 预览上限约 40 分钟就会被进度刷新填满；达到上限后实时跟随停止，界面定格在旧的进度状态（`acc` 的单行样本约 1.7 小时；这是按本实验节奏的外推，不是实机跑时）。
5. **建议路线**：不要先把整个日志框换成 xterm.js。分两层做更划算：
   - 日志层：保留原始字节的审计副本；用**增量终端行模型**替代每次全量静态解析，以便 CR / BS / `ESC[A` / 擦行等真正生效。独立原型已用真实 tqdm 字节验证，结果与 pyte 完全一致，逐字符喂入与整块喂入也一致。
   - 实时层：另做 **AISBench 进度适配**。容器日志是非 PTY 来源，CR-only 不会被 CRI 及时放出来，所以必须由 runner 侧适配器产出带换行的进度快照（首选独立的结构化进度通道/字段；退而求其次才是把节流后的快照写进 stdout）。浏览器侧再用短间隔拉取或分块流 + 增量解析。仅靠前端优化，无法补齐已经丢失的时序。

另发现一条独立但同症状的缺陷：**Deploy Pod 日志**用不可变的“行号区间”分页。只要首次轮询消费到一条尚未换行的进度行，后续 CR 刷新就永远不会通过增量轮询更新；消费过首行后，游标停在 1，中间轮询为空，关闭后反而返回被前端忽略的空串。这条不影响 AISBench 的 Runner 日志页（那条走字节 offset）。默认 containerd 若把短进度条憋到关闭才交付整行，则首次读取可能直接拿到最终值而避开此分支；一旦中途出现未换行的行（如 CRI partial、PTY/其他日志源），缺陷就会触发；建议单修。

## 2. SSH / 终端类工具为什么丝滑

典型链路：

```text
远端程序 ── PTY ── SSH channel ── 客户端终端仿真器 ── 按帧渲染
             │
             ├─ termios 输出处理（如 ONLCR）让程序按终端规则工作
             ├─ 光标 / 颜色 / 擦除序列由仿真器维护成屏幕缓冲
             └─ raw 字节持续到达，40～60 帧/秒合并重绘
```

- PTY 让程序认为自己在交互终端上，输出 CR、ANSI 光标移动、清屏等；终端仿真器把“写字节”变成“改屏幕状态”，而不是追加文本记录。
- SSH 通道本身支持窗口和流控（RFC 4254 §6.7–6.8）；现代网页终端（VS Code 内置终端、Tabby、WebSSH 一类）通常把 PTY 输出通过 WebSocket 持续送进 xterm.js。
- 对比普通“日志查看器”：它围绕不可变文件、行号、搜索、复制、分页设计，天然倾向按 `\n` 组帧。把动态 TUI 塞进这种模型，通常只有两条路：**完整终端仿真**，或者**把进度改成结构化/规范化事件**。后者更符合 Argus 现有的日志定位与业务语义。

## 3. 真实调用形态：AISBench 的 tqdm 长什么样

本机 AISBench 版本与仓库 runner 注释里实测的版本一致：

- 任务监控条：`ais_bench/benchmark/runners/base.py::_update_tasks_progress`，`desc="Monitoring tasks progress"`，刷新间隔 0.3 秒；见 [固定提交源码](https://github.com/AISBench/benchmark/blob/1e7cb37e3d5d2101db47fe3fe2272c965375a69c/ais_bench/benchmark/runners/base.py#L169-L185)。
- 压测进度条：`ais_bench/benchmark/tasks/utils.py::ProgressBar._draw_progress` 创建两个 tqdm，`Progress` 在 `position=0`，统计信息 `POST=/RECV=/FAIL=/FIN=` 在 `position=1`，`bar_format="{desc}"`；见 [固定提交源码](https://github.com/AISBench/benchmark/blob/1e7cb37e3d5d2101db47fe3fe2272c965375a69c/ais_bench/benchmark/tasks/utils.py#L195-L261)。第二个 tqdm 会输出 `ESC[A` 光标移动。

tqdm 4.67.3 默认每次刷新只写 `'\r' + 当前文本 + 尾部补齐空格`，不写 `\n`（[tqdm/std.py:457–460](https://github.com/tqdm/tqdm/blob/v4.67.3/tqdm/std.py#L457-L460)）；只有 `close()` 才补最终换行（[1265–1307](https://github.com/tqdm/tqdm/blob/v4.67.3/tqdm/std.py#L1265-L1307)）。多行条用 `moveto()` 产生换行和上移（[1441–1444](https://github.com/tqdm/tqdm/blob/v4.67.3/tqdm/std.py#L1441-L1444)）。

捕获结果（[fixtures/manifest.json](fixtures/manifest.json)）：

| 样本 | 字节 | CR | LF | `ESC[A` | 终端语义下的逻辑行 |
|---|---:|---:|---:|---:|---:|
| `monitor.raw`：单个任务监控条，10 次更新 | 1014 | 13 | 1 | 0 | 1 |
| `two-rows.raw`：`Progress` + 统计信息，20 次更新 | 2385 | 53 | 17 | 15 | 2 |

## 4. 四个 runner 的四条现实路径

`run_with_timeout` / `aisbench-sla` / `prefix tee` 的代码位置不同，不能笼统说“都支持 tqdm”或“都不支持”。

| Runner | 读子进程 | 写到平台 stdout 时 | 实际效果 |
|---|---|---|---|
| `aisbench-acc` | 二进制 `readline()`，只在 `\n` 返回（[run_acc.py:854–868](../../../runners/aisbench-acc/run_acc.py#L854-L868)） | 正则去 ANSI，按 `\r` 拆开，每个非空 revision 补一个 `\n` | 本应在整条进度周期内流式更新，实际等到结束/换行才一次收到全部 revision；然后成为多行历史。runner 自己写的 `acc.log` 保留原文，但平台日志页读的是容器 stdout。 |
| `aisbench-perf` | `os.read(fd, 65536)`（[run_perf.py:790–818](../../../runners/aisbench-perf/run_perf.py#L790-L818)） | 同样剥 ANSI、按 `\r` 拆成独立 `\n` 行 | 时序上较实时，但每次刷新都追加一行：单条样本 12 行、双行样本 35 行，随运行线性增长。 |
| `aisbench-prefix` | shell 管道 `tee`（[run.sh:703–710](../../../runners/aisbench-prefix/run.sh#L703-L710)） | 原样保留 `\r` / ANSI | 数据保真最好；但还没到 Argus，容器的 CRI 日志已按换行组帧，CR-only 更新会被憋到换行或 16 KiB partial。之后前端静态解析也处理不了双行光标移动。 |
| `aisbench-sla` | `text=True` 的 `for line in proc.stdout`（[aisbench.py:216–234](../../../runners/aisbench-sla/tool/sla_tool/aisbench.py#L216-L234)） | `strip_ansi` 后在非 TTY 下直接写文本 stdout | Python 文本模式的 universal newlines 会把孤立 `\r` 也当行分隔，因此到达节奏可以很快，但同样变成逐刷新多行；并剥掉光标序列，双行信息会退化。 |

### 4.1 到达时序实验（8 次更新、每次间隔 0.2 秒）

命令：`python docs/research/tqdm-streaming/timeline.py`。子进程是真实 tqdm，写入 stderr 并合并到 stdout。

| 读取层 | 第一次看到进度 | 每次刷新单独到达？ | 接收事件数 |
|---|---:|---|---:|
| 原始字节管道 `os.read`（perf 的读法） | 0.135 秒 | 是 | 11 个读事件，10 个进度快照 |
| 二进制 `readline()`（acc 的读法） | 1.731 秒（关闭换行后） | 否，全部挤在一次 | 1 行，内含 10 个快照 |
| Python 文本行迭代（sla 的读法） | 0.127 秒 | 是（CR 被 universal newline 拆行） | 11 行，10 个快照 |
| containerd CRI 行组帧（默认 16 KiB） | 1.722 秒（关闭换行后） | 否，全部在一个 839 B 帧里 | 1 帧 |

containerd 的依据：[internal/cri/io/logger.go](https://github.com/containerd/containerd/blob/15e392667a93c0d99dd57066f00cd4cd72c6fd8b/internal/cri/io/logger.go) 用 `'\n'` 作行结束符，只有换行或缓冲超过 `maxLen` 才写 full/partial 日志；默认 `MaxContainerLogLineSize: 16 * 1024` 见 [internal/cri/config/config_unix.go](https://github.com/containerd/containerd/blob/15e392667a93c0d99dd57066f00cd4cd72c6fd8b/internal/cri/config/config_unix.go)。集群若改过该参数，数字会变，但“CR 不是组帧分隔符”不变。**结论：即使把 `acc/perf` 的转发修复为原样字节，raw CR-only 进度条在非 PTY 的容器日志里也无法做到每 0.1～0.3 秒可见。**

## 5. 当前前端实际渲染出了什么

命令：`node docs/research/tqdm-streaming/analyze.mjs`，直接 import 生产的 [ansi-log.ts](../../../web/src/lib/ansi-log.ts) 与 [log-text.ts](../../../web/src/lib/log-text.ts)，不是重写模拟。

| 输入 | 当前 `parseAnsiLines` 非空行 | `data-log-progress` 命中 | 说明 |
|---|---:|---:|---|
| 原始 `monitor.raw` | 1 | 0 | 单条最终值对了，但真实前缀不被识别为 tqdm，所以没有进度样式。 |
| `acc/perf` 转发后的同一样本 | 12 | 0 | 终端里应是 1 行，现在出现 0%～100% 共 12 行，刷新越多堆积越多。 |
| 原始 `two-rows.raw` | **16** | 0 | pyte 和原型都是 2 行；当前解析器忽略 `ESC[A`，留下历史快照和 `...]2` / `...]5` / `...]8` 残字（`parseAnsiLines` 只认 SGR，其他 CSI 被当作无操作跳过）。 |
| `acc/perf` 转发后的双行样本 | **35** | 0 | 数据已被拆成 35 行，任何前端都无可挽回。 |

根因定位：

- 进度识别正则 `^\s*\d{1,3}%\|[^|]*\|`（[log-text.ts:10–12](../../../web/src/lib/log-text.ts#L10-L12)）只接受行首就是百分比。AISBench 真实输出是 `Monitoring tasks progress:  ...%|` 和 `Progress: ...%|`，现有 UI 测试却只用合成的 `10%|...`（[ux-log-workbench.spec.ts:73–113](../../../web/tests/ux-log-workbench.spec.ts#L73-L113)），所以没有覆盖到。
- `parseAnsiLines` 对 CR/BS 做覆盖基本正确，但它把所有除 SGR 外的 CSI 忽略，没有光标移动/擦除/行上下文模型（[ansi-log.ts:186–235](../../../web/src/lib/ansi-log.ts#L186-L235)）。单条 tqdm 的 CR 重写可以靠覆盖近似；双行、rich、任何 `ESC[A` 重绘就不行。
- 浏览器侧固定轮询 `LOG_POLL_INTERVAL_MS = 3000`（[useLogTail.ts:5–15](../../../web/src/hooks/useLogTail.ts#L5-L15)），每次 `setText(previous => previous + delta)` 累积整份文本，`LogViewer` 用 `useMemo(() => parseAnsiLines(text), [text])` 全量重解析并重渲染所有行（[LogViewer.tsx:116](../../../web/src/components/app/LogViewer.tsx#L116)）。即使数据已经每 0.3 秒到，也只会每 3 秒跳一次。
- 2 MiB 预览上限的风险：`perf` 双行样本转发后 2656 B / 约 3 秒 ≈ 885 B/s，达到 2 MiB 预览上限约 40 分钟；上限后 `useLogTail` 在 `offset >= LOG_PREVIEW_MAX_BYTES` 处直接停止续读（[useLogTail.ts:99–120](../../../web/src/hooks/useLogTail.ts#L99-L120)、[230–232](../../../web/src/hooks/useLogTail.ts#L230-L232)），页面会冻结在旧快照。本样本是压缩节奏（每 0.15 秒更新一次），真实运行时长取决于任务完成速度和 AISBench 内部刷新，但**方向的结论成立：把每次刷新变成日志行会线性烧掉日志预算**。
- 另有一个普遍性风险：Runner 日志按字节 offset 切块读取，客户端每块 `res.text()` 单独解码（[client.ts:297–300](../../../web/src/api/client.ts#L297-L300)）。64 KiB 边界切到多字节 UTF-8（tqdm 的 `█` 等）会插入替换字符，最终需要流式 `TextDecoder`。

### 5.1 独立发现：Deploy Pod 日志对已消费的未换行行会“冻结”

命令：`python docs/research/tqdm-streaming/deploy_cursor.py`，按 [deploy_logs.go:1208–1223](../../../server/internal/api/deploy_logs.go#L1208-L1223) 的 `readAllLines`（只按 `\n` 拆）和 [DeployLogsPanel.tsx:117–174](../../../web/src/components/app/DeployLogsPanel.tsx#L117-L174)、[523–555](../../../web/src/components/app/DeployLogsPanel.tsx#L523-L555) 的不可变行区间去重模拟：

1. 第一次轮询看到未换行的进度行（例如 0%），服务端 `line_count=1`，前端消费后 `cursor=1`。
2. 同一个逻辑行之后被 tqdm 改成 30%、60%、90%，行数仍是 1。轮询请求 `offset=1`，服务端 `offset >= len(lines)` 返回 `entries: []`。
3. 进度条关闭追加 `\n` 后，服务端行数变为 2（第二行是空串），`offset=1` 返回 `[""]`；`deployLogEntriesFor` 仍构造 entry，但前端 `isRealEntry` 要求 `text.length > 0`，于是不消费、也不更新游标。原来那行 0% 已经在已消费的 offset 0..1 区间内，永远不会被新内容替换。

结果：**只要中途把一条未换行的进度行暴露给 API 并被前端消费，Deploy 面板就会停在最初的快照，直到刷新页面；关闭并不会修正它。** 默认 containerd 下短进度条可能被 CRI 缓冲到关闭，首次请求直接看到的是最终整行，从而避开该分支；但长进度条的 16 KiB partial、PTY 日志或其它提前交付部分行的来源都会触发。它与 Runner 日志的字节游标不是同一条代码路径，应单独修。

## 6. 原型实验：轻量增量终端行模型可行

文件：[prototype-terminal.mjs](prototype-terminal.mjs)（仅研究原型，不接入生产）。它是带状态的轻量 VT 子集：`\r`、`\n`、`\b`、TAB、CSI 上下左右移动、擦行、清屏；SGR 颜色/样式有意未建模，非 ASCII 宽度和 UTF-8 字节边界也留给生产实现（生产需 `TextDecoder({stream:true})` 和 wcwidth/Unicode 宽度）。换行按“行日志”处理为到下一行行首（等价于 xterm.js 的 `convertEol`，因为这里不是 PTY 输出；xterm.js 文档也建议非 PTY 来源用该选项，见 [xterm.js typings](https://github.com/xtermjs/xterm.js/blob/196f7bca6f8c60137c8ee7dbfdbb7859c5b2fe7b/typings/xterm.d.ts#L46-L58)）。

结果：

| 验证 | 结果 |
|---|---|
| 原始 `monitor.raw` 最终写入 pyte（独立 VT 仿真器）对比 | 1 行，逐字符一致 |
| 原始 `two-rows.raw` 最终写入 pyte 对比 | 2 行（进度 + 统计），逐字符一致 |
| 按 1、2、3、5、7、11、13 字符块喂入 vs 整块喂入 | 最终行完全一致；不完整的 ESC/CSI 跨块保留，不会被吞或误解析 |
| 把单条样本 12 个 revision 逐个喂入 | 非空行数始终为 1，百分比原地 0→10→…→100；不会追加历史行 |

复现：`node docs/research/tqdm-streaming/prototype-terminal.mjs`；依赖 pyte 的独立交叉验证：`python -m pip install pyte` 后 `python docs/research/tqdm-streaming/verify-reference.py`（两样本均 `MATCH`）。

可交互的回放对比见 [demo.html](demo.html)（从 `file://` 直接打开；由 [build-demo.mjs](build-demo.mjs) 生成，不是运行截图）。它把**实际** `acc/perf` 转发后的新行日志，与**实验路径**“原始字节 + 增量行模型”并排回放；左栏行数线性增长，右栏单条始终 1 行、双行始终 2 行。截图见 [screenshots/two-rows.png](screenshots/two-rows.png)。

## 7. 方案对比与适配建议

### 7.1 三条路线

| 路线 | 做法 | 优点 | 代价/局限 |
|---|---|---|---|
| A. SSH 式完整终端 | PTY + WebSocket/分块流 + xterm.js（`convertEol`），或服务端有头终端 | 光标、擦除、rich、全屏 TUI 都正确，最接近 SSH 手感 | 需要交互终端或 PTY 基础设施；日志从“行文件”变“屏幕快照”，行号/搜索/复制/分页/审计语义要重建；**仍要解决上游 CRI 和 3s 轮询**，不能单靠换组件。 |
| B. 增量终端行模型（日志层推荐） | 保留 raw 字节，前端按增量状态机维护有限行区域，只重绘被改写的行；样式/宽字符复用成熟实现或补测 | 对 tqdm 的 CR/BS/`ESC[A`/擦行足够；保留行日志、搜索、复制和原始下载；原型已验证与 pyte 一致；内存只是实际逻辑行数而非 revision 数 | 需要 raw 字节，不能接收已拆平的 `acc/perf` 日志；必须从全量解析改为增量状态；仍受 CRI/轮询限制。 |
| C. 结构化进度（产品层推荐并行做） | Runner 侧把当前进度归一成 `{name, current, total, percent, rate, eta, postfix?}` 或渲染后的状态行，走独立 JSON 字段/文件/事件；UI 用原生条形/摘要展示；原始日志只留低噪声快照 | 最适合“一眼看进度”，可置顶、移动端友好、无需终端仿真；可彻底绕开 CRI 行缓冲；与日志搜索/审计解耦 | 需要 runner/平台契约或 Runner 侧适配器；只适配有明确进度源（如 tqdm）的工具，不覆盖任意 TUI。 |

不建议把 C 做成“浏览器正则猜 tqdm 文本”：tqdm 的格式化是给人看的，带颜色、位置、宽字符和 postfix，解析脆弱。若要做 C，应由 runner 侧在产生输出时（PTY/终端模型/对 tqdm 的轻量钩子）生成结构化快照，或至少把规范化后的状态行放在明确标记中。

### 7.2 分阶段落地建议

**P0（正确性与止损，可独立做）**

- 修 Deploy Pod 日志的不可变行区间问题：改为字节 offset 并在服务端/前端允许替换最后一行；或至少轮询时回退返回最后一行并带 revision，前端识别“同一行更新”而不仅是追加。加一个“未换行行被 CR 改写”的 API/前端测试。
- 进度识别正则允许真实前缀，并只在当前行确实是进度行时使用进度样式；先用实验 fixture 替换合成测试，覆盖 `Monitoring tasks progress:`、`Progress:` 和统计行。
- 不要在 TTY/PTY 之外把 raw `\r` 直接丢掉或直接拆平；在明确做新通道前，至少让 runner 私有日志保留 raw 供事后查看，并修 UTF-8 分块解码。
- 这两项只“止血”：不会让 `acc` 变实时，也不会消除 3s 轮询和 CRI 的等待。

**P1（让 AISBench 真正可见地流动，建议先做一个最小闭环）**

1. **runner 侧适配器**（`aisbench-acc/perf/prefix/sla` 共用，优先 acc/perf）：用 PTY 启动 AISBench，或读取其输出时用独立终端行模型（原型已证明 tqdm 所需子集足够）；维护当前进度条/双行区域，以不超过 2–4 Hz 的节奏产出 newline-terminated 快照。
2. **快照出口二选一**：
   - 首选：新增每个 runner 的当前进度快照（共享文件或 API 字段），run/attempt/runner 状态查询或独立 poll 接口返回；UI 在日志上方显示置顶进度卡。不用把每帧塞进日志，不占 2 MB 日志预算。
   - 备选（更小改动）：把节流后的快照按带稳定 key 的新行写进 stdout；UI 明确识别并替换同一 key 的上一行，不追加历史。所有原始输出仍写 runner 自己的 `acc.log`/`perf.log`。必须保证每帧以 `\n` 结束，否则 CRI 仍会攒到 16 KiB。
3. **传输与渲染**：原始/快照日志改为分块流或把 live poll 缩短到约 250–500ms（仅页面可见且 live 时）；保留 offset 语义。前端增量解析只处理新字节，只更新被改的行，避免每次重新 parse 2 MB。若必须继续 3 秒轮询，则只能得到“3 秒一跳的准确进度”，不能宣称丝滑。
4. 在真实 `aisbench-acc`/`perf` 容器（Linux、containerd）里验证：进度在子进程结束前可见、无每修订一行洪泛、双行都正确、2 MB 上限不因进度刷新提前触发；这是后续实现验收的硬指标。

**P2（按需要扩展）**

- 若还要支持 `rich.Live`、任意 curses/TUI 或用户要看完整交互画面，再引入可选的“终端模式”（xterm.js），与行日志模式并存；别把它作为 AISBench tqdm 的必要前置条件。
- 若要统一处理其他 runner 的进度，优先让它们接 P1 的结构化快照/节流协议，而不是继续各自 `\r`→`\n` 的临时替换。

### 7.3 本轮没有做的事

- 没改生产 ANSI 解析、日志 API、轮询间隔或任何 runner；
- 没在真实 K8s/containerd 集群上跑 AISBench（数据来自本机真实 tqdm/AISBench 同构输出、源码时序实验和容器组帧模型；containerd 行为由上游源码确认）；
- 原型未处理 SGR 样式、宽字符宽度、超长行折行、鼠标/键盘和完整 VT，不能直接当作生产组件。

## 8. 复现实验

环境：Node.js ≥ 24（直接 import 生产 `.ts`）、Python 3.11、本机 tqdm/AISBench 版本见上。

```powershell
python docs/research/tqdm-streaming/capture.py
node   docs/research/tqdm-streaming/analyze.mjs
python docs/research/tqdm-streaming/timeline.py
python docs/research/tqdm-streaming/deploy_cursor.py
node   docs/research/tqdm-streaming/prototype-terminal.mjs
node   docs/research/tqdm-streaming/build-demo.mjs

# 可选：独立 VT 仿真器交叉验证原型
python -m pip install pyte
python docs/research/tqdm-streaming/verify-reference.py
```

`capture.py` 强制子进程 UTF-8 输出，并模拟 Linux 容器的 tqdm 光标行为（Windows 本机 tqdm 在缺 colorama 的管道里会省略 `ESC[A`，不能代表 runner 镜像）。生产采集是 Linux 容器，不需要该模拟。

## 9. 引用与对应代码

- AISBench `1e7cb37e3d`：`benchmark/runners/base.py`（任务监控条）、`benchmark/tasks/utils.py`（双行 ProgressBar）。
- tqdm `v4.67.3`：`tqdm/std.py` 的 `status_printer`、`close`、`moveto`。
- containerd `15e392667a`：`internal/cri/io/logger.go`、`internal/cri/config/config_unix.go`。
- xterm.js `196f7bca6f`：`typings/xterm.d.ts` 的 `convertEol`、`onWriteParsed`。
- xterm.js 的 `write()` 回调说明：写入是异步解析的，需在 callback/buffer 就绪后读状态（生产接入注意）。
- Argus 本地相关文件：[run_acc.py](../../../runners/aisbench-acc/run_acc.py#L854-L868)、[run_perf.py](../../../runners/aisbench-perf/run_perf.py#L790-L818)、[aisbench-sla/aisbench.py](../../../runners/aisbench-sla/tool/sla_tool/aisbench.py#L216-L234)、[aisbench-prefix/run.sh](../../../runners/aisbench-prefix/run.sh#L703-L710)、[useLogTail.ts](../../../web/src/hooks/useLogTail.ts#L5-L15)、[ansi-log.ts](../../../web/src/lib/ansi-log.ts#L186-L235)、[log-text.ts](../../../web/src/lib/log-text.ts#L10-L24)、[LogViewer.tsx](../../../web/src/components/app/LogViewer.tsx#L116)、[DeployLogsPanel.tsx](../../../web/src/components/app/DeployLogsPanel.tsx#L117-L174)、[deploy_logs.go](../../../server/internal/api/deploy_logs.go#L1208-L1223)。

本目录产物：

- `fixtures/*.raw`、`fixtures/manifest.json`：真实 tqdm 字节流与 SHA-256。
- `capture.py`、`analyze.mjs`、`timeline.py`、`deploy_cursor.py`：采集、解析器对照、时序、游标实验。
- `prototype-terminal.mjs`、`verify-reference.py`、`demo-template.html`、`build-demo.mjs`、`demo.html`、`screenshots/two-rows.png`：原型、终端参考验证与并排回放。
