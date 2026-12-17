# aisbench-sla 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 0.8.7（2026-12-17）

- 区分「探测点进程异常退出 / 指标无数据」与「SLA 阈值不满足」（issue #284）：`PointResult` 增加 `failure_kind`（`sla` / `unevaluable`）与 `unevaluable_reason`，摘要/CSV 行随点输出；预检遇到执行异常或指标无数据时状态为 `preflight_unevaluable`（其余预检阈值越线仍为 `preflight_failed`），起始并发点无法判定时整体状态为 `unevaluable`。这两种情况不给出「阈值与服务能力矛盾、请放宽 SLA」的提示，改为提示先排查执行/服务/指标并指向点日志。
- `run.sh` 读取 `sla_summary.json` 的 status/note：`preflight_unevaluable` / `unevaluable` 映射为 `RUNNER_NONZERO_EXIT`（原因写明不可判定与点日志位置），只有真正的阈值越线才保留 `SLA_PRECHECK_FAILED` / `SLA_NO_FEASIBLE_CONCURRENCY`。
- 测试：新增 `tests/test_failure_classification.py` 覆盖进程异常、指标无数据与阈值越线的分类及提示差异。
- 内容变化，`version`、`image` tag 与 `run.sh` 的 `VERSION` 同步从 0.8.6 升到 0.8.7；新镜像需由下一次 Runner 发布流水线构建。

## 0.8.6（2026-12-17）

- AISBench 探测点子进程统一走共享进度适配器 `argus_progress.py`：PTY 下维护 tqdm 当前进度并写 `$AG_OUTPUT_DIR/.argus-progress.json`，stdout / 点日志只保留普通日志与最终进度行，不再产生逐 revision 的行洪泛。
- 超时仍按进程树终止；`version` / `image` tag 同步升到 0.8.6。

## 0.8.5（2026-12-17）

- 多行 JSONL：**每行 = 一个独立实验组**（空行与 `#` 注释行跳过；原文件行号、组号均为 1-based）。开跑前整体预检每行的 JSON 合法性、对象类型、白名单字段、必填项、类型/范围/跨字段（`start ≤ max`、`repeat_rate` 范围等）与 SLA 语法；任一行非法写 `result.json(status=failed, error.code=VALIDATION_ERROR)` 并 `exit 2`，错误消息带原文件行号与组号。空输入保持原有必填校验行为，CLI 公共参数（`--url`/`--model_name`/`--model_path`）仍全局生效。
- 每组进入前重置全部 shell 变量（含 `SLA_ITEMS`/`METRICS_INFO_ITEMS` 数组、`AISBENCH_EXTRA`、`dataset`、`work_path` 等），各自独立运行一次 `sla_search`，不跨行继承/累加参数。产物按组隔离到 `sla_out/g<组>/`（`sla_summary.json`、`group.json`、`run.log`、`points/**` 等）；用户 `work_path` 仍做存在与可写预检，工具实际使用每组派生的 `<work_path>/argus-g<组>`，临时模型配置与数据集挂载不跨组碰撞，组结束即删临时模型配置。
- 组间容错：一组工具退出码 1/2/3、超时、摘要损坏或 work_path 不可写只记该组失败并继续其他组。至少一组工具退出码 0 且摘要有效则整体 `succeeded`、`error=null`、`exit 0`，失败组写入 `notes`；全部失败则 `failed`/`exit 1`，错误码优先级 `RUNNER_NONZERO_EXIT > RESULT_INVALID > SLA_PRECHECK_FAILED > SLA_NO_FEASIBLE_CONCURRENCY`。
- `result.json`：`metrics` 只汇总成功组的指标，每个 metric 的 `labels` 增加 1-based 整数 `group`（单组也加），保留原有 `concurrency`/`scope`/`point`/`endpoint` 维度，跨组同名指标不会撞键。`workload` 单组保持原有键；多组增加 `group_count` 与 `groups[]`（每组原参数、有效 work_path、状态/错误码/结论并发），`sla_max_concurrency` 等结论按组记录。
- 展示：`result.csv` 开头新增 `group` 列（一行 = 组 × 探测点，不同组的 SLA 额外列取并集），保留原阶梯表列；`result.html` 扩展为多组对比（结论速览总表 + 按组结论卡/SLA/最大并发/关键指标/探测阶梯/趋势/降级警告），仍为自包含 HTML。`report.py` 的 `--summary` 可重复（按出现顺序作组号，兼容旧单组用法），新增 `--groups-root sla_out` 读取 `g<组>/group.json` 与摘要；报告失败仍不影响 `result.json` 与退出码。
- 测试：新增 `tests/test_multiline_jsonl.py` 宿主端到端回归（两组独立运行、目录/摘要隔离、不继承参数、`labels.group` 不撞键、CSV/HTML 多组、一组失败不吞成功组、全失败错误码与非法行 exit 2）；同步 `tests/test_report.py`、`tests/test_result_mapping.py`、`tests/smoke.sh`（含多行冒烟用例与新目录布局）。
- 版本同步：`runner.yaml` 的 `version`、`image` tag 与 `run.sh` 的 `VERSION` 从 0.8.4 升到 0.8.5；README 补充多行语义、组目录/产物布局、聚合错误规则与逐组 work_path。

## 0.8.4（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 0.8.3 升到 0.8.4；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 0.8.3）

用前缀缓存 SLA 搜索找出「满足延迟约束的最大并发」与「最高输出吞吐」。
预检（并发=1）→ 指数阶梯（×2）→ 二分收敛，每条 SLA 约束是「指标.统计量:阈值」，多条 AND 生效；
逐点写 ais_bench 配置并调用 ais_bench 压测，命中率按目标服务 /metrics 快照差分给出（只作证据，不参与判定）。
只回答「这套服务在给定负载形态下能扛到几并发、吞吐多少」；是否达标由下游消费指标判断。

0.8.3 资源重估（真机 OOM 实证）：memory 2Gi→8Gi、shm 8Gi→2Gi。ais_bench 在**进程内**
tokenize 整个数据集（Python list[int] ≈36B/token、原文 ≈4B/token，多进程分发再放大），
镜像基线（torch+transformers+tokenizer）~1.5Gi——160×128k（约 2000 万 token）峰值 2~3Gi
直接撞 2Gi 硬顶：容器 OOMKilled 后主进程继续走完、汇总器报 SUMM-FILE-001，最终被误读成
「并发=1 不满足 SLA，请放宽约束」。shm 是 memory-backed 卷，tmpfs 用量**计入容器内存
limit**（不进 requests/limits），2Gi 硬顶下声明 8Gi 毫无意义。

0.8.2 修 `hard_fail()` 形参错位（issue #237，同 aisbench-prefix 0.2.8）：error.code
此前落成中文 note；顺带把 run.sh 里滞留的 VERSION 串（0.8.0）对齐到实际版本。

0.8.1 参数说明重写为白话（repeat_rate 三种写法列全、work_path/tolerance/max_bisect 去行话，
issue #233 跟进），行为与镜像内容不变。

0.8.0 新增 `metrics_info`（metrics 端点列表，完整 URL）：PD 分离时各 P 节点的 metrics
常在不同端口/路径，默认只抓被测服务 host:port 往往一个也拿不到。给了就按这些端点做
前后快照差分，并**逐端点 + 合计**都上报（result.json 的 hit_rate 带 labels.endpoint，
result.html 出「按 metrics 端点」表，sla_summary.json 的 points 带 hit_rate_by_endpoint）。
旧的 `pods`（host:port）仍兼容，同时给时以 `metrics_info` 为准。

0.7.0 重写人读结果（用户反馈「result.html 根本看不清结果」）：结论卡（实测/配置口径的
最大可行并发、SLA 内最高吞吐、峰值吞吐、探测点统计）→ 判定口径与负载形态同屏 →
探测阶梯（被 SLA 约束的列**表头直接印阈值**、越线单元格标红）→ 趋势图（x 改为**并发升序**，
旧版按探测顺序画，二分点会往回跳导致锯齿；阈值虚线、FAIL 红圈）。另新增 **result.csv**
（与阶梯表同列同序，平台 CSV 页直读；全列原始值仍在 sla_out/sla_points.csv）。

0.6.0 起镜像与 aisbench-prefix 统一为**自打多架构**（python:3.10-slim + CPU torch +
pip `ais-bench-benchmark==3.1.20260630`，~1.5GB）：官方镜像只有 x86_64 tag 且 6.4GB，
NPU/CANN 栈本 Runner 用不上。版本从钉死的 0330 漂移到 20260630——已在 kind 上用
20260630 真跑通整条链路（Task t-20261127-TMXF），parse.py 依赖的汇总表格式在该版本
解析正常；aisbench_cmd 仍可指向 stub 供离线回归。
0.4.0 起 `sla_max_concurrency` 只取**实测并发达到目标 80%** 的 PASS 点：压不满的点标
degraded、不参与取值；`ENDPOINT_API_KEY` 只走环境变量（不进 argv、不落日志、不留临时配置）。

输入要点：url / model_name / model_path 不在输入文件里——由平台以 AG_SERVED_URL /
AG_SERVED_MODEL_NAME / AG_MODEL_PATH 注入，服务根地址由本 Runner 自行处理（去掉末尾
/v1 再交给工具）。work_path **不要**写 /benchmark：平台 Job 的根文件系统只读，
/benchmark 属 root 不可写；run.sh 会用 AIS_BENCH_DATASETS_CACHE + --config-dir 把
/tmp 下的影子源码根接给 ais_bench。
0.5.1 起 placeholder 收敛为单行合法 JSONL（跨行美化 JSON 复制/填示例即报行号错误，D-67）。
