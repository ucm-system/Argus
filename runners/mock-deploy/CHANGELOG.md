# mock-deploy 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.2.11（2026-12-17）

- `runner.yaml` 新增顶层 `input_cardinality: single`：仅接受单条 JSON 对象（一条非空记录）；出现多条有效记录时，平台在提交期拒绝，独立运行时报参数错误。
- 修正独立运行的输入解析：逐行扫描输入文件，跳过空白行与 `#` 开头的注释行（注释行前允许空白，行号按原文件 1-based），取第一条有效记录按原有 `jq` 字段解析、默认值与必填校验处理；不再只看文件首行。
- 出现第二条有效记录时，在发起任何 `/models` 探测前写入 `deploy-state.json`（`phase=blocked`、`failure.code=VALIDATION_ERROR`、`failure.reason=input_cardinality_single`，`failure.message` 带第二条记录的行号与「仅接受单条记录（input_cardinality: single）」），以退出码 2 结束，不写 `exports.env`。
- `tests/run_tests.sh` 新增多行拒绝与注释/空行混合单条记录通过用例；`tests/stub_models.py` 增加 `/__requests` 计数端点，断言拒绝时零 `/models` 请求。空输入合法行为不变，继续全部走 env 缺省。
- 内容发生变化，`version` 与 `image` tag 同步从 1.2.10 升到 1.2.11；新镜像需由下一次 Runner 发布流水线构建。

## 1.2.10（2026-12-16）

- 修复未填 `model_name` 且 `/models` 返回多个模型时，取首项管道因 SIGPIPE(141) 在 `set -euo pipefail` 下静默终止、未写 `deploy-state.json` / `exports.env` 的问题（#369）：`sed -n '1p'` 读完输入后只输出首行；读取失败时写入 `DEPLOY_FAILED` 失败状态并以可读原因退出。
- 新增 `tests/run_tests.sh` 回归测试：本地 stub 的 `/models` 返回多个模型，覆盖 `model_name` 缺失/为空时成功取首项并写产物，以及显式 `model_name` 仍优先。
- `run.sh` 内容发生变化，`version` 与 `image` tag 同步从 1.2.9 升到 1.2.10；新镜像需由下一次 Runner 发布流水线构建。

## 1.2.9（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.2.8 升到 1.2.9；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.2.8）

内置 deploy Runner（D-80）：`exist-deploy` 的**预设条目**——同一镜像、同一实现，
只是把平台常驻 mock 服务的**地址与模型路径**预填好（env 缺省，UI/CLI 空输入都生效）。
**选中它不需要填任何输入**：空输入 + env 缺省 = 接入 chart 内置的 `mock-llm`
（`mockLlm.enabled`，平台常驻组件），并把 `AG_MODEL_PATH` 缺省到 `/models/Qwen3-32B`
——下游 aisbench-*/aiperf 靠它找 tokenizer（数 token），缺了会去连 HuggingFace
（内网 t-20261202-13QR 的 TokenizerError 即此）。

需要指向别的 OpenAI 兼容服务时，填 `url` 参数或设 Task env `AG_ENDPOINT_URL` 即可；
行为与退出码完全等同 `exist-deploy`（探 `{url}/models` → 写 deploy-state → 导出四件套）。
不创建任何集群对象 → 不声明 clean_runner（无可拆除物）。

1.2.1：补回目录内的 `run.sh`（转交镜像里的 exist-deploy 入口）。1.2.0 删掉它后
注册表校验「entry 文件必须存在于 Runner 目录」拒绝启动（K-3 的可追溯性要求）。
1.2.3：**不再预填模型名**（D-85）——模型列表属于 mock 实现，不属于平台契约：
内置 Go mock 只有一个 `mock-llm`，gpt-zero 有五个（首项 gpt-3.5-turbo），钉任何
默认值都会在换实现时 DEPLOY_FAILED（model_not_found）。留空 = Runner 自动取
/models 首项（exist-deploy 镜像行为，1.0.1 起就有）。版本闸教训：改 runner.yaml
内容必须同步升 version——#187 只改默认值没升版本，同版本不同内容撞注册闸。
1.2.4：镜像跟 exist-deploy@1.0.2——**已填的 model_name 不再校验 /models**
（不是所有服务都实现它；可用性归 pre_check），探测 404 按分支处置（详见
exist-deploy 1.0.2 changelog）。
1.2.5：**预填 AG_MODEL_PATH=/models/Qwen3-32B**（env 缺省 + placeholder 示例）；
**恢复独立镜像**（D-85 用户裁决：解除 D-80「同镜像」约束——mock 仅仅只是预填，
不该与通用 runner 版本互相绑架）。逻辑拷贝自 exist-deploy@1.0.3 按预设裁剪
（无 --list-models 模式），独立版本线：exist-deploy 升级不再牵动本 Runner 重发。
1.2.7 资源清理：去掉装饰性 shm 声明（shell+curl 不用共享内存，tmpfs 用量反而计入容器内存 limit）。
