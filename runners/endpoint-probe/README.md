# endpoint-probe：服务就绪探测（Pre-Check）

回答一个二值问题：**这个 LLM 端点此刻真的能出 token 吗？**

- 角色 `pre_check`：失败时平台强制终止整个 Task，后续 runner 标 `SKIPPED`、正在跑的 `CANCELED`（§7.3）
- 入口 `/runner/run.sh`（由 `runner.yaml` 的 `entry: ["/runner/run.sh"]` 声明，§5.2）
- 契约 [ARCHITECTURE.md](../../design/ARCHITECTURE.md) §5.2、§5.3、§5.4、§5.4.1、§5.11、附录 A

## 目录结构

```text
endpoint-probe/
├── runner.yaml       # 唯一权威：元数据 + entry + input_format + 参数 schema + 资源/并发
├── run.sh            # 唯一执行入口（平台调它，独立运行也跑它）
├── build/
│   └── Dockerfile    # 构建定义（构建上下文 = 本目录）
├── run-local.sh      # 本地便捷脚本（只 run，不 build）
├── tests/
│   ├── smoke.sh      # 离线冒烟（宿主直跑，mock OpenAI 服务）
│   └── mock_openai.py # 测试用最小 mock 服务（仅测试依赖 Python，运行期不用）
└── README.md
```

**这里没有、也不该有：**

- `deployment.yaml` / `job.yaml` —— 部署由内置 genet-deploy runner + Genet 负责（§9），特殊运行时需求走 `runner.yaml.k8s` 的受限字段（§6.8）。
- `results/` —— 容器内固定写 `/workspace/output`，由平台挂到最终存储路径；本地调试写到 `.local/out`。

## 怎么判定

`POST /v1/chat/completions`，`max_tokens=1`、`stream=true`、`temperature=0`：

| 响应 | 判定 | 是否继续等 |
|---|---|---|
| 2xx 且响应体出现 `data:` 帧 | **就绪**，首包 token 说明后端确实在出字 | — |
| 5xx / 404 / 429 / 408 / 连接被拒 / 超时 | 服务还没起来或正在加载 | 等到窗口用尽 |
| 400 / 405 / 406 / 413 / 415 / 422 / 501 | 请求本身不对，重试不会自愈 | **立即失败**（`retryable: false`） |
| 401 / 403 | 认证失败，重试不会自愈 | **立即失败** |
| 2xx 但带 `error` 对象 | 网关把错误包成了 200 | **立即失败** |
| DNS 解析失败 / TLS 证书错误 | 地址或证书配错了 | **立即失败** |

两个关键点来自现网 E2E 踩的坑：**限制 `max_tokens=1` 且默认流式**——否则服务一路生成到 EOS，慢模型几十分钟才返回，被误判成"没起来"；**404 不算致命**——PD 分离下 router 先可达、后端 model server 注册要等，这类错误应留在窗口内重试。

## 和两条平台约束的关系

**Fail Fast on Pre-Check（§1）**：`runner.yaml` 声明了 `on_failure: abort_task`——本 Runner 失败时，平台终止整个 Task（未开始的 runner `SKIPPED`、正在跑的 `CANCELED`），不再消耗测试资源。Runner 这一侧要保证不空等：不可重试的错误（4xx、认证、DNS/TLS、2xx 包错误）立即结束并置 `retryable: false`，只有"服务还没起来"才耗窗口。否则它是独占 runner，会一直占着该服务，把后面的测试全挡住。

**Isolation by Default（§1）**：默认隔离来自两件事——Runner 只写 `${AG_OUTPUT_DIR}`（本 attempt 的目录），不碰共享路径；影响扩散则**显式声明**：`on_failure: abort_task` 声明失败时要终止 Task，`concurrency.endpoint_exclusive: true` 声明运行期间要独占该服务（v2 中仅外接模式可能有并行测量，§6.7）。两条都不依赖平台的隐含规则。

## 怎么调用（v2：输入文件 + env，不走 argv）

业务输入只走输入文件，平台执行 entry 时 argv 恒空（§5.3）。输入读取优先级：
`--params-file <path>` > `$AG_PARAMS_FILE` > `/workspace/input/params.jsonl`。

输入是 **JSONL**：每个非空行是一条独立记录；空白行与以 `#` 开头的注释行跳过（注释行前允许空白），行号按原文件 1-based，组号按有效记录从 1 开始。每条记录独立套用缺省值并校验，后面的行不会覆盖前面的值，也不会继承上一行的字段；未声明字段从严拒绝。单行示例：

```json
{"wait_timeout_seconds": 600, "retry_interval_seconds": 15, "max_tokens": 1, "stream": true}
```

所有记录先全部在本地完成校验，之后才访问网络（包括未提供模型名时查询 `/models`）。任意一条非法都会立即 `exit 2` + `VALIDATION_ERROR`，说明带原文件行号/组号，并且不发起任何请求（含 `/models`）。没有任何有效记录（无输入文件、空文件，或只有空白/注释行）时按一条缺省记录执行，保持空输入直接探测一次的行为。

```bash
# 平台内：entry=[​"/runner/run.sh"]，参数文件落盘在 /workspace/input/params.jsonl（只读挂载）
# 独立运行（§5.10）：CLI 显式传入口与公共参数
/runner/run.sh \
  --params-file /tmp/params.jsonl \
  --url=http://10.0.0.10:8000/v1 \
  --model_name=Qwen3-32B \
  # 业务参数也可以全走文件：输入里 {"wait_timeout_seconds":18000}
```

**url 是 OpenAI 兼容的 base URL**（业界统一形态）：写 `http://host:8000/v1`；不带 `/v1` 会自动补，末尾斜杠忽略。探活路径由 Runner 自己拼（`<url>/chat/completions`、`<url>/models`），**不单独暴露 path 参数**。

| 通道 | 内容 |
|---|---|
| 输入文件 | 全部业务参数（JSONL，见上）。平台做词法/结构校验后原样落盘（§5.4） |
| 环境变量（公共参数） | `AG_SERVED_URL` / `AG_SERVED_MODEL_NAME`（§5.4.1；独立运行可用 `--url` / `--model_name` 覆盖） |
| 环境变量（元信息） | `AG_TASK_ID` / `AG_ATTEMPT` / `AG_RUNNER_SEQ`（缺省 `local` / `1` / `1`） |
| 凭据 | `ENDPOINT_API_KEY`（可选）。平台上由 Task 级 `secrets` 注入（§12.4）；独立运行时自己 `-e` |
| 输出目录 | `/workspace/output`（可用 `AG_OUTPUT_DIR` 覆盖）：`result.json`、`logs/probe.log`、`raw/` |

url / model_name 是**公共参数**（§5.4.1），来源看场景：**Task 里有 `deploy`** 时平台注入 deploy 导出；**外接模式**来自 Manifest 的 `service` 块；**独立运行**时用 CLI 或环境变量自己传。`AG_MODEL_PATH` 本 Runner 用不到，但会容忍。

## 参数清单

`runner.yaml.parameters` 是结构化 schema（§5.4）：平台提交期校验**类型**与 **required 存在性**；
范围/枚举/跨字段语义仍归本 Runner 运行时校验。url / model_name 不在其中（公共参数走环境变量）。

以下参数在每条记录上独立套缺省值并独立校验，省略字段不会继承其他记录的值：

| 参数 | 默认 | 说明 |
|---|---|---|
| `wait_timeout_seconds` | `600` | 就绪等待总窗口，`0` 表示只探一次；PD/慢模型可到 `18000` |
| `retry_interval_seconds` | `15` | 轮询间隔，`>= 1` |
| `max_tokens` | `1` | 探活请求的 token 上限，**不要调大** |
| `stream` | `true` | 首包即通过；`false` 时要求 `content` 非空 |

## 多条记录的执行与结果

- 多组按记录顺序逐组执行原有探测循环；每组使用自己的 `wait_timeout_seconds`、`retry_interval_seconds`、`max_tokens`、`stream`，从本组开始独立计时、独立计数重试次数。
- URL、模型名与 `ENDPOINT_API_KEY` 凭据对所有组共用；未提供模型名时只查询一次 `/models`，选中的模型用于全部组。
- 日志 `logs/probe.log` 每行带 `[组 i/N]` 前缀；原始响应按组隔离在 `raw/group-<i>/last-response.txt`，旧路径 `raw/last-response.txt` 保留为最近一次请求响应的镜像。
- 整体 `status`：**全部组就绪才 `succeeded`**；任一组失败则整体 `failed`。可重试失败（窗口用尽、不可达等）之后继续执行其余组；遇到不可重试失败（401/403、请求参数类 4xx、DNS/TLS 等）后不再执行后续组，后续组在 `workload.groups` 标 `status=skipped` 并在 `notes` 说明。
- 整体 `error.code` 取第一个不可重试失败组（若存在），否则取第一个失败组；`error.message` 与 `error.detail`（`group` / `line` / `last_http_status`，多组时另有 `failed_groups`）指明失败组，`retryable` 沿用该组的探活规则。退出码不变：`0` 全部就绪；`1` 任一组未就绪/不可达/失败；`2` 参数或输入错误。
- `result.json.metrics` 仍为原来的三项指标（`precheck_attempts` / `precheck_wait_seconds` / `precheck_last_http_status`，保留 name/unit/statistic），按组聚合，每组都带数字 `labels.group`（1-based；单组也是 `1`），保证 `(name,statistic,labels)` 唯一。未执行的跳过组三项为 0；`notes` 标注成功/失败/跳过组。
- `workload`：单组保持原有键（`base_url` / `model_name` / `model_source` / `max_tokens` / `stream`）；多组在原有键之外增加 `group_count` 与 `groups`，每组摘要含 `group`、`line`、`wait_timeout_seconds`、`retry_interval_seconds`、`max_tokens`、`stream`、`status`、`precheck_attempts`、`precheck_wait_seconds`、`precheck_last_http_status` 与失败时的 `error`。多组时顶层 `max_tokens` / `stream` 取第一组，各组自己的取值以 `groups` 为准。除 `result.json` 外不再额外产生其他根目录结果文件。

## 退出码

> 产物契约（D-74）：test / pre_check Runner 产出 `result.json` / `result.html` / `result.csv` **至少其一**。
> 本 Runner 选择产出 `result.json`（结构见附录 A schema 2.0）。


| 码 | 含义 | `result.json.error.code` |
|---|---|---|
| `0` | 就绪 | — |
| `1` | 未就绪 / 不可达 | `PRECHECK_FAILED` / `ENDPOINT_UNREACHABLE` |
| `2` | 参数或输入错误 | `VALIDATION_ERROR` |

平台看到 `role: pre_check` 的 runner 失败，即按 `on_failure: abort_task` 终止 Task，正式测试 runner 标 `SKIPPED`。

## 独立运行

**与平台里完全同构**（§5.10）：镜像由 CI 产出，这里只 `docker run`，不 build。

```bash
export IMAGE=ghcr.io/ucm-system/argus-runner-endpoint-probe@sha256:<digest>
echo '{"wait_timeout_seconds":60}' > /tmp/params.jsonl
docker run --rm \
  -e ENDPOINT_API_KEY=... -e AG_OUTPUT_DIR=/workspace/output \
  -v /tmp/out:/workspace/output \
  -v /tmp/params.jsonl:/workspace/input/params.jsonl:ro \
  ${IMAGE} \
  /runner/run.sh --url http://10.0.0.10:8000/v1 --model_name Qwen3-32B
# 或者用便捷脚本（.local/params.jsonl 存在时自动挂载为输入文件）：
#   IMAGE=ghcr.io/ucm-system/argus-runner-endpoint-probe:<version> \
#     ./run-local.sh --url=http://10.0.0.10:8000/v1 --model_name=Qwen3-32B
jq . .local/out/result.json
```

不用容器也可以（需要 bash / curl / jq）：

```bash
AG_OUTPUT_DIR=.local/out bash run.sh \
  --params-file /tmp/params.jsonl --url=10.0.0.10:8000 --model_name=Qwen3-32B
```

## 离线冒烟

宿主直跑，不需要 Docker / 集群 / 真实模型服务。依赖 `bash`、`jq`、`curl` 与测试用 `python3`（仅用于启动本地 mock OpenAI 服务；Runner 运行期仍只依赖 bash/jq/curl，镜像不装 Python）：

```bash
bash runners/endpoint-probe/tests/smoke.sh
```

覆盖单组兼容；两行不同参数（含第二条空对象回落到自己的缺省值）都执行、`/models` 只推断一次且 metrics 有两组 `labels.group`；第二行非法时 `exit 2` 且零请求（含 `/models`）；可重试失败后继续跑完其余组并保留成功组结果/失败说明；认证失败等不可重试错误后后续组标 `skipped` 且不再发请求。mock 会记录每次请求的路径与请求体，断言见 [`tests/smoke.sh`](tests/smoke.sh)。

## 构建（只发生在 CI）

```powershell
# 在仓库根执行；<version> 必须等于 runner.yaml.version
pwsh deploy/docker/build-push.ps1 -Component runner:endpoint-probe -Tag '<version>' -Push
# 正式发布由 .github/workflows/runner.yml 产出同名版本 tag 与 sha-<12> tag
```

**构建方式不做规范**：没有 build 脚本也可以，能把构建上下文与命令写清楚就行（Dockerfile 注释或本节的这几行）。平台、SSH 主机、本地一律只 `docker pull` + `docker run`（§6.2）——在目标机器上 build 会让"跑的是哪个版本"不可追溯。

## 部署注意

- **网络可达性**：K8s ClusterIP 之类地址不保证控制端可达，所以 Pre-Check 也必须经 Executor 在集群内执行（§5.11）。
- **挂载权限**：镜像以 UID 10001 运行，挂载目录需 `fsGroup: 10001`（K8s）；自己 `docker run` 时用 `-u $(id -u):$(id -g)`（`run-local.sh` 已处理）。
- **代理**：脚本用 `--noproxy '*'` 直连，避免代理返回的 502 被当成"服务没起来"。
- **镜像引用**：`runner.yaml` 里写 CI 产出的镜像（tag 或 digest 均可，平台不校验形态）；拉取失败平台报 `IMAGE_PULL_FAILED`。
