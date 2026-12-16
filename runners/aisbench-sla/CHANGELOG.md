# aisbench-sla 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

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
