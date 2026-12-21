# swe-bench-eval

Argus 的薄 SWE-bench Runner：**调用独立的 `swe-bench-service`，不在 Runner 容器或 Kubernetes 凭据下运行补丁**。服务地址、判分与实例 Pod 生命周期都在服务侧；本 Runner 只负责 Argus 契约。

## 契约

| 项 | 值 |
|---|---|
| role | `test`（`on_failure: continue`） |
| entry | `["/runner/run.sh"]`，Python 仅用 stdlib |
| 输入 | 单条 JSONL（`input_cardinality: single`） |
| 必填参数 | `predictions_path`（共享存储上的 predictions JSONL） |
| 可选参数 | `dataset`（默认 `SWE-bench_Verified`）、`dataset_revision`（默认固定 2026-08 Verified 快照）、`instance_ids`、`max_parallel`=4、`timeout_seconds`=1800、`poll_interval_seconds`=5、`request_timeout_seconds`=30、`download_logs`=true |
| 必填 env | `AG_SWE_BENCH_SERVICE_URL`（非 secret）、`SWE_BENCH_SERVICE_TOKEN`（secret） |
| 产物 | `result.json`（schema 2.0）、`raw/results.json`、`raw/instances.jsonl`、`raw/logs/*.log`（默认）、`logs/runner.log` |
| 退出码 | 0 评测完成（即使存在 unresolved/infra 错误，指标由下游判断）；1 服务不可用/评测流程失败；2 参数/认证/输入错误 |

### 输入示例

```json
{"predictions_path":"/mnt/private/swe-bench/predictions/run-001.jsonl","dataset":"SWE-bench_Verified","dataset_revision":"78f471bf655a3137b2e8a75af1501690ec009ec3","instance_ids":[],"max_parallel":4,"timeout_seconds":1800,"poll_interval_seconds":5,"request_timeout_seconds":30,"download_logs":true}
```

predictions JSONL 每行含官方预测字段：

```json
{"instance_id":"astropy__astropy-12907","model_name_or_path":"my-model","model_patch":"diff --git ..."}
```

`model_patch` 为空字符串表示空补丁（服务计为 `empty_patch`，不创建 Pod）。也可用 `instance_ids` 限定子集；文件中的其他预测会被过滤。

### 可调参数说明

| 参数 | 默认 | 说明 |
|---|---|---|
| `predictions_path` | 必填 | 容器内 predictions 文件路径；最大 64 MiB |
| `dataset` | `SWE-bench_Verified` | 服务端固定数据集名 |
| `dataset_revision` | `78f471bf…` | 必须等于服务端配置的 revision |
| `instance_ids` | 省略 | 子集数组；省略/空 = 预测覆盖的实例 |
| `max_parallel` | 4 | 传给服务的单评测并发实例数（服务端还会与全局上限取小） |
| `timeout_seconds` | 1800 | 单实例测试超时（GNU timeout，容器内执行） |
| `poll_interval_seconds` | 5 | 轮询服务间隔（1..60） |
| `request_timeout_seconds` | 30 | 单次 HTTP 请求超时（3..600） |
| `download_logs` | true | 完成后是否逐个拉日志写 `raw/logs/`；大量实例可设 false 加速 |

服务地址示例：`http://swe-bench-service.argus-swe.svc:8080`。token 通过 Task secret 注入；不会出现在 argv、日志或产物。

## 结果指标

`result.json.metrics[]` 写入（labels 含 `dataset`、`split=test`、`dataset_revision`）：

- `resolved_rate`、`completed_rate`、`infra_failure_rate`、`empty_patch_rate`（unit=ratio，mean，sample_size=total）
- `instance_duration` p50/p95（unit=ms，仅统计实际运行过的实例）
- `queue_wait` p50/p95（unit=ms）

原始计数与 failure reasons 在 `raw/results.json`；每实例明细在 `raw/instances.jsonl`。取消（SIGTERM/SIGINT）时 Runner 调服务 `DELETE /v1/evaluations/{id}`，由服务清理实例 Job。

## 测试

```bash
python runners/swe-bench-eval/tests/test_runner.py       # 单测 + stub 集成（无需集群）
bash runners/swe-bench-eval/tests/smoke.sh              # 也可直跑 run.sh + stub
```

`tests/test_runner.py` 覆盖：三态流程、resolved/unresolved 指标、raw 产物与日志、token 不落产物、参数校验 exit 2、服务不可用 exit 1、取消传播。

## 人工验证（Argus）

1. 服务启动后，在 Task 中挂载 predictions 目录（例如 `agentx`/自定义 shared mount 的 `/mnt/private/...`）。
2. Task 提交一个 `swe-bench-eval` runner：`input` 使用上面的单行 JSONL；Task env 配 `AG_SWE_BENCH_SERVICE_URL`，Task secrets 配 `SWE_BENCH_SERVICE_TOKEN: <k8sSecret>/<key>`。
3. 查看 `result.json`、`raw/results.json`、`raw/instances.jsonl`、`raw/logs/`。

仓库内 runner registry 会在 argusd 启动扫描时自动发现该目录；修改内容须同步升 `runner.yaml.version` 与镜像 tag。

