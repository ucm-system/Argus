# sleep 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.2（2026-12-17）

- 修复多行 JSONL 输入只有最后一组参数生效的问题：每个非空行是一条独立记录（空白行与 `#` 注释行跳过，行号按原文件 1-based），逐条独立套用默认值并校验类型/范围/未声明字段，组号从 1 开始；全部记录先校验，任一非法即 `exit 2` + `VALIDATION_ERROR`（说明带行号/组号），不会先睡已通过的组。
- 合法输入按记录顺序累计睡满各组 `duration_seconds` 之和，保留 ≤30s 分片心跳；日志写明组数、每组时长与总时长。
- `result.json`（schema 2.0）的 `workload` 保留 `duration_seconds`（现在为总时长）并新增 `group_count` 与 `groups:[{group,duration_seconds}]` 分组摘要；多组时 `notes` 说明累计。`metrics` 仍为空，状态/退出码语义不变。
- 离线冒烟新增多行（注释/空白跳过、默认值与显式 0 各自生效、累计时长与分组摘要）及「第二行非法直接 exit 2 且不等待第一组」用例。
- 内容发生变化，`version` 与镜像 tag 从 1.0.1 升到 1.0.2；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.1（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.0 升到 1.0.1；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.0.0）

什么都不做的 test Runner：睡满 `duration_seconds` 后直接成功。
用途：占位与编排调试——验证 Task 状态机、超时/取消链路、runner 串行编排，
或在两个有副作用的 runner 之间人为拉开时间间隔。不发请求、不碰服务端点、
不产出任何业务指标（result.json 只带空 metrics，满足 D-74 三选一产物契约）。
