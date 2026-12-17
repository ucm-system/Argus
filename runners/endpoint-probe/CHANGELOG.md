# endpoint-probe 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.9（2026-12-17）

- 修复多行 JSONL 输入后面的值覆盖前面、只执行最后一组的问题：每个非空行是一条独立记录（空白行与 `#` 注释行跳过，行号按原文件 1-based，组号从 1 开始），每条记录独立套用默认的 `wait_timeout_seconds=600` / `retry_interval_seconds=15` / `max_tokens=1` / `stream=true`，独立做类型、范围与未声明字段校验；所有记录先全部校验通过，之后才访问网络（包括 `/models` 推断模型名）。任一非法即 `exit 2` + `VALIDATION_ERROR`，说明带原文件行号/组号。
- 多组按记录顺序逐组执行原有探测循环：每组使用自己的等待窗口、间隔、`max_tokens`、`stream`，从本组开始独立计时与计数。全部组就绪才整体 `succeeded`；任一组失败则整体 `failed`。可重试失败（窗口用尽/不可达）后继续执行其余组；不可重试失败（认证、请求参数错误、DNS/TLS 等）后不再执行后续组，在结果中标为 `skipped` 并在 `notes` 说明。整体 `error.code` 取第一个不可重试失败组（没有则第一个失败组），`error.message`/`error.detail` 指明失败组，`retryable` 沿用原探活规则；退出码仍为 0 全部就绪 / 1 未就绪、不可达或失败 / 2 参数错误。
- `result.json` 的 `metrics` 按组聚合原有三项指标（`precheck_attempts` / `precheck_wait_seconds` / `precheck_last_http_status`，保留 name/unit/statistic），每组都带数字 `labels.group`（1-based，单组也是 1），保证 `(name,statistic,labels)` 唯一；未执行的跳过组各项为 0。`workload` 单组保持原有键，多组增加 `group_count` 与 `groups`（含每组参数、状态、尝试次数、等待秒数、最后 HTTP 状态与失败原因）；`notes` 标注成功/失败/跳过组。公共 URL、模型名与凭据仍全局共用，模型名推断只做一次。
- 日志 `logs/probe.log` 每行带 `[组 i/N]` 前缀；原始响应按组隔离到 `raw/group-<i>/last-response.txt`，并保留旧路径 `raw/last-response.txt` 作为最近一次响应的镜像。
- 新增离线冒烟 `tests/smoke.sh` + `tests/mock_openai.py`（仅测试用 Python 标准库 mock，运行期镜像仍只依赖 bash/jq/curl），覆盖单组兼容、多行不同参数与各自默认值、`/models` 只推断一次、第二行非法时零请求、可重试失败后继续其余组并保留成功结果、认证等不可重试失败后跳过后续组。
- 内容发生变化，`version` 与镜像 tag 从 1.0.8 升到 1.0.9；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.8（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.7 升到 1.0.8；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.0.7）

对已部署的 LLM 服务执行生成型探活：POST <url>/chat/completions，max_tokens=1、stream=true，
首包 token 一到即判定可服务，避免慢模型/长思考模型「等到 EOS 才返回」被误判为未就绪。
只回答「服务此刻能不能出字」；部署是否 ready/blocked 由内置 service-deploy runner 与 Genet 负责（§9）。
输入要点：url / model_name 不在输入文件里——由平台以 AG_SERVED_URL / AG_SERVED_MODEL_NAME
注入；探活路径由本 Runner 自行拼 /chat/completions 与 /models，不单独暴露 path 参数。
1.0.3 起 placeholder 收敛为单行合法 JSONL（跨行美化 JSON 复制/填示例即报行号错误，D-67）。
1.0.6 资源清理：去掉装饰性 shm 声明（shell+curl+jq 不用共享内存，tmpfs 用量反而计入容器内存 limit）。
