# sleep —— 定时等待（空跑）

什么都不做的 test Runner：睡满输入中各条记录的 `duration_seconds` 之和后直接成功。不发请求、不碰服务
端点、无集群副作用；唯一产物是平台契约要求的最小 `result.json`（`metrics` 为空数组，
D-74：role=test 三选一产物至少其一非 0 字节——全空会被判 `RESULT_MISSING`）。

## 用途

- 验证 Task 状态机 / 超时（`RUNNER_TIMEOUT`）/ 取消链路：给一个可精确预期时长的空负载。
- 编排调试与占位：在两个有副作用的 runner 之间人为拉开时间间隔。

## 参数（JSONL，input_format=jsonl）

| 字段 | 类型 | 缺省 | 说明 |
|---|---|---|---|
| `duration_seconds` | integer | `0` | 每条记录的等待时长（秒），`0` = 立即成功；可省略，按该条记录自己的缺省值处理。多条记录按顺序累计等待。上限由平台 Task 级 `timeout_seconds` 管辖，本 Runner 不另设上限。 |

placeholder（复制进 UI 即可过校验，D-67 单行 JSON 对象）：

```json
{"duration_seconds":60}
```

### 多条记录（JSONL）

每个非空行是一条独立记录；空白行与以 `#` 开头的注释行跳过（注释行前允许空白）。行号按原文件 1-based，组号按有效记录从 1 开始。每条记录独立套用默认值并校验（`duration_seconds` 必须是非负整数，未声明字段从严拒绝），后面的行不会覆盖前面的值，也不会把上一行的字段带给下一行。

所有记录先全部校验，之后才开始等待：任意一条非法都会立即 `exit 2` + `VALIDATION_ERROR`，错误说明带原文件行号与组号，不会先睡已通过的组。全部合法后，按记录顺序累计睡满各组 `duration_seconds` 之和。

没有任何有效记录（空输入，或文件里只有空白行/注释行）时按一条缺省记录执行：组 1、`duration_seconds=0`。下面三组的总等待为 1s（第二组省略字段取缺省 0，第三组显式 0）：

```json
{"duration_seconds":1}
{}
{"duration_seconds":0}
```

## 行为与契约

- 输入三通道（§5.3）：`--params-file` > `$AG_PARAMS_FILE` > `/workspace/input/params.jsonl`；
  逐行 JSON 对象；每个非空行独立套缺省值/校验，未声明字段从严拒绝（退出码 2），多行不覆盖、不泄漏。
- 全部记录校验通过后才开始等待；非法输入直接退出 2，错误带行号/组号。
- 按记录顺序累计睡满各组时长；长睡按 ≤30s 分片，每片落一行心跳日志（`logs/sleep.log`），便于区分「在睡」与「挂死」。日志写明组数、每组时长与总时长。
- 退出码（§5.8）：`0` 成功；`2` 参数/输入错误（负数、浮点、布尔、未声明字段）。
- 导出/消费：无（`exports: []`、`consumes: []`）；`endpoint_exclusive: false`——不独占任何端点。

## result.json 摘要

- `workload.duration_seconds`：所有组累计的等待总时长（秒）。
- `workload.group_count` 与 `workload.groups`：有效记录组数与分组摘要，形如
  `[{"group":1,"duration_seconds":1},{"group":2,"duration_seconds":0}]`。
- `metrics` 仍为空数组（本 Runner 无业务指标）；`status` / 退出码语义不变。
- 多组时 `notes` 说明总组数与累计等待时长；失败路径同样写出 `result.json`（`error.code=VALIDATION_ERROR`）。

## 版本与发布

- 镜像 `ghcr.io/ucm-system/argus-runner-sleep:<runner.yaml.version>`，CI（runner.yml）在
  `runners/**` 变化时按 `runner.yaml.version` 自动构建发布（§6.2）。
- 任何内容变化（含本 README 之外的 `runner.yaml` 描述）都必须 bump `version`——注册表按
  name+version 钉内容 sha，同版本不同内容启动即拒（`RUNNER_VERSION_PINNED`）。

## 本地验证

离线冒烟（宿主直跑，需要 bash + jq）：

```bash
bash runners/sleep/tests/smoke.sh
```

容器内联调（无需集群）：

```bash
cd runners/sleep
docker build -f build/Dockerfile -t argus-runner-sleep:dev .
docker run --rm -u "$(id -u):$(id -g)" \
  -e AG_OUTPUT_DIR=/tmp/out -e AG_TASK_ID=local \
  -v "$(pwd)/.tmp-out:/tmp/out" \
  argus-runner-sleep:dev --params-file /dev/stdin <<< '{"duration_seconds":3}'
cat .tmp-out/result.json   # status=succeeded、metrics=[]
```

平台侧验收（注册表加载契约测试）见 `skills/argus-develop-runner/SKILL.md` 的验收动线：
重启 argusd → `GET /api/v1/runners` 出现 `sleep:1.0.2` → `POST /tasks?dry_run=true` → 小参数真提交。
