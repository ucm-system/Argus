# endpoint-probe 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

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
