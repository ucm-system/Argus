# Argus v0.18.0

这一版的主题是 **SWE-bench 完整链路接入 Argus：独立评测服务、rollout Agent Runner 与 LLM API 性能代理**。
平台新增可选的 `sweBenchService` 与 `sweBenchPerfProxy` 内置组件，提供从 `predictions.jsonl` 到官方
SWE-bench 判分，以及从 Agent 流式模型请求到 TTFT/TPOT/ITL/E2E 观测的完整闭环；新增
`swe-bench-eval` 与 `swe-bench-agent` 两个 Runner，均支持 `result.json` schema 2.0 和自包含 `result.html`。

## 镜像

完整镜像清单（平台 + 新增 SWE-bench 内置镜像 + 全部 Runner，含本次 run 实测 index digest）由
release.yml 自动生成，见 GitHub Release v0.18.0 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（2 个新增；镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| swe-bench-eval（新增） | **0.1.0** | `ghcr.io/ucm-system/argus-runner-swe-bench-eval:0.1.0` |
| swe-bench-agent（新增） | **0.1.0** | `ghcr.io/ucm-system/argus-runner-swe-bench-agent:0.1.0` |

其余 12 个 Runner（agentx 1.0.25、aisbench-acc 3.0.4、aisbench-perf 3.0.4、aisbench-prefix 0.3.2、
aisbench-sla 0.8.7、endpoint-probe 1.0.9、evalscope-acc 1.0.1、exist-deploy 1.0.9、genet-clean 1.0.8、
genet-deploy 1.0.24、mock-deploy 1.2.11、sleep 1.0.2）版本不变，镜像随本版 tag 按各自
`runner.yaml.version` 构建。

新增平台内置镜像（tag 跟随平台版本 `0.18.0`）：

| 镜像 | 构建源 |
| --- | --- |
| `ghcr.io/ucm-system/argus-swe-bench-service:0.18.0` | `tools/swe-bench-service/Dockerfile` |
| `ghcr.io/ucm-system/argus-swe-bench-perf-proxy:0.18.0` | `tools/swe-bench-perf-proxy/Dockerfile` |

## 1. 新增 Runner

- **`swe-bench-eval`**：薄评测 Runner，调用独立 `swe-bench-service` 提交评测并读取判分结果；支持
  `predictions_path`、`instance_ids`、`max_parallel`、`timeout_seconds`、`dataset` revision 等参数，
  产出 `result.json`（含 resolved/completed 等质量指标）。
- **`swe-bench-agent`**：基于 mini-swe-agent 2.4.6 的 rollout Runner，镜像内自带流式适配器，把模型请求
  经 `swe-bench-perf-proxy` 发出；支持内置 SWE-bench Verified 数据集（500 例，约 6.3 MB）、
  `image_prefix` 默认 `registry.example.internal/`、实例/步数限制/环境/采样参数；产出
  `predictions.jsonl`、`raw/agent/` 轨迹、`raw/llm-summary.json`、`raw/llm-requests.jsonl`、
  `result.json`（含 `llm_ttft`/`llm_tpot`/`llm_e2e`/token/requests 等指标）与自包含 `result.html`。

## 2. SWE-bench 独立服务与内置组件

- 新增 `swe-bench-service`：FastAPI + SQLite 状态，通过 K8s Job/ConfigMap 执行每个实例，使用上游
  SWE-bench harness 判分；支持取消、重试、清理、metrics、Python/HTTP 健康检查和幂等提交。
- 新增 `swe-bench-perf-proxy`：真流式透明代理，支持 OpenAI Chat/Completions/Responses 与 Anthropic，
  记录 TTFT（any/visible/content/reasoning）、TPOT、ITL、E2E、usage、工具调用首 token；
  usage 缺失时可用本地 tokenizer 回退并标记 `token_count_source=tokenizer`；提供 `/v1/summaries`、
  `/v1/requests` 与 `/metrics`。
- Argus chart 新增可选的 `sweBenchService` / `sweBenchPerfProxy`（默认关闭），各自支持独立
  worker/data namespace、PVC、Secret、NetworkPolicy、资源限制与镜像覆盖；不向 `argusd` 添加任何 K8s 权限。
- **数据集内置**：SWE-bench Verified parquet 已打入 service 与 agent Runner 镜像；默认无需 dataset PVC。
  500 个 SWE-bench 实例镜像体积仍很大（约 621 GiB 压缩体积），不内置，需要单独同步到内网镜像仓。
- **默认内网镜像源**：`SWEBENCH_IMAGE_PREFIX` 与 agent Runner `image_prefix` 默认
  `registry.example.internal/`，dataset 的 `swebench/<name>:latest` 自动重写为
  `registry.example.internal/swebench/<name>:latest`；空字符串可关闭重写。

## 升级注意

1. **Helm chart 0.17.0 → 0.18.0**；`server`、`mockLlm` 以及新增的 `sweBenchService`/`sweBenchPerfProxy`
   镜像 `tag` 跟随 `0.18.0`，`digest` 保持为空（按 tag 部署）。
2. **数据库**：本版没有新增数据库迁移；已有 Tasks/数据保持不变。
3. **可选组件默认不启用**：仅升级 chart 不会部署 SWE-bench service/proxy，也不会改变现有 Task 行为。
4. **SWE-bench 镜像**：500 个实例镜像需预先同步到 `registry.example.internal/swebench/`（或通过
   `SWEBENCH_IMAGE_PREFIX` 改到实际镜像仓）；service/proxy 镜像由本版 release.yml 构建。
   默认 `SWEBENCH_IMAGE_PREFIX=registry.example.internal/` 会改变旧部署中如果显式依赖空前缀的行为；
   如需保持原样请把该环境变量设为空字符串。
5. **Runner 版本**：新增 `swe-bench-eval` 0.1.0 与 `swe-bench-agent` 0.1.0，其余 Runner 版本不变；
   `swe-bench-agent` 默认读取镜像内置 Verified parquet，`image_prefix` 默认
   `registry.example.internal/`。需要自定义数据或镜像仓时分别通过 `dataset_path`/`image_prefix` 覆盖。
6. **模型性能观测**：`swe-bench-agent` 需把 `AG_SERVED_URL` 指向 `sweBenchPerfProxy`（Service 名
   `swe-bench-perf-proxy:8080`），并配置代理的 `upstreamURL`；不启用代理时 Runner 仍可解题，但
   结果中没有 `llm_*` 指标。

