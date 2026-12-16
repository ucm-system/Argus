# sleep 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.1（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.0 升到 1.0.1；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.0.0）

什么都不做的 test Runner：睡满 `duration_seconds` 后直接成功。
用途：占位与编排调试——验证 Task 状态机、超时/取消链路、runner 串行编排，
或在两个有副作用的 runner 之间人为拉开时间间隔。不发请求、不碰服务端点、
不产出任何业务指标（result.json 只带空 metrics，满足 D-74 三选一产物契约）。
