# exist-deploy 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.9（2026-12-17）

- `runner.yaml` 新增顶层 `input_cardinality: single`：仅接受单条 JSON 对象（一条非空记录）；出现多条有效记录时，平台在提交期拒绝，独立运行时报参数错误。
- 修正独立运行的输入解析：逐行扫描输入文件，跳过空白行与 `#` 开头的注释行（注释行前允许空白，行号按原文件 1-based），取第一条有效记录按原有 `jq` 字段解析、默认值与必填校验处理；不再只看文件首行。
- 出现第二条有效记录时，在发起任何 `/models` 探测前写入 `deploy-state.json`（`phase=blocked`、`failure.code=VALIDATION_ERROR`、`failure.reason=input_cardinality_single`，`failure.message` 带第二条记录的行号与「仅接受单条记录（input_cardinality: single）」），以退出码 2 结束，不写 `exports.env`。
- `tests/run_tests.sh` 新增多行拒绝与注释/空行混合单条记录通过用例；`tests/stub_models.py` 增加 `/__requests` 计数端点，断言拒绝时零 `/models` 请求。空输入仍按 env 缺省与 `url` 必填校验处理。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.8 升到 1.0.9；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.8（2026-12-16）

- 修复未填 `model_name` 且 `/models` 返回多个模型时，取首项管道因 SIGPIPE(141) 在 `set -euo pipefail` 下静默终止、未写 `deploy-state.json` / `exports.env` 的问题（#369）：`sed -n '1p'` 读完输入后只输出首行；读取失败时写入 `DEPLOY_FAILED` 失败状态并以可读原因退出。
- 新增 `tests/run_tests.sh` 回归测试：本地 stub 的 `/models` 返回多个模型，覆盖 `model_name` 缺失/为空时成功取首项并写产物，以及显式 `model_name` 仍优先。
- `run.sh` 内容发生变化，`version` 与 `image` tag 同步从 1.0.7 升到 1.0.8；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.7（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.6 升到 1.0.7；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.0.6）

内置 deploy Runner（D-79）：「已有服务」的接入动作由它承载——不做任何部署，
只探 `{url}/models` 确认服务可达、补全模型名，然后写 deploy-state（phase=ready）
并导出四件套。**不创建任何集群对象**，因此不声明 clean_runner（无 clean 阶段）。
可用性仍由 pre_check runner 判定（§9.1）。

提交页的「模型路径」下拉是**平台目录服务**（D-81），与本 Runner 无关：提交前就能用，
不依赖 Task 是否已提交。mock-deploy 是本 Runner 的预设条目（逻辑同源、独立镜像独立
版本线，1.2.5 起解除同镜像约束，D-80/D-85）。

1.0.2（用户裁决 2026-12-02）：**已填的 model_name 不再校验 /models 列表**——不是所有
服务都实现 /models，校验只会把「服务正常、只是没这个端点」误判成 DEPLOY_FAILED
（内网 t-20261202-7D41 的 model_not_found 即此）。探测 404 的语义按分支：已填 =
视为可达（WARN，可用性归 pre_check）；未填 = 快速失败并提示填 model_name（不白等窗口）。
同步修正：脚本内 VERSION 常量从 1.0.0 追平到本版本。
1.0.3：model_path 支持由 Task env `AG_MODEL_PATH` 兜底（参数优先）——mock-deploy
预设靠它给下游 tokenizer runner 缺省值（内网 t-20261202-13QR：AG_MODEL_PATH 为空时
aiperf 去连 HuggingFace 数 token，直接 TokenizerError）。本 Runner 不带缺省值
（model_path 属于接入方语境，不属于平台）。
1.0.5 资源清理：去掉装饰性 shm 声明（shell+curl 不用共享内存，tmpfs 用量反而计入容器内存 limit）。
