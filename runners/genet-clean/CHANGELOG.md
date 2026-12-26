# genet-clean 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.9（2026-12-26）

- 修复 #440：deploy 被跳过/取消/阻塞时没有 `AG_DEPLOY_REF` 导出，旧兜底名 `arg-<hash12>` 不带提交者片段，而实际 release 名为 `arg-<hash12>-<slug/工号>`，clean 删错名字且 404 被当幂等成功，导致 Helm release 永久残留。
- `run.sh` 的 releaseName 解析新增平台权威来源 `AG_DEPLOY_RELEASE_NAME`（优先级：`AG_DEPLOY_REF` > deploy-state 副本 > `AG_DEPLOY_RELEASE_NAME` > 确定性派生）；确定性派生对齐 `genet-deploy`，提交者非空时追加 `AG_TASK_USER_SLUG`（优先）或 `AG_TASK_USER_LABEL`（回落）片段（清洗、截 16）。
- `runner.yaml` 更新 description 与来源优先级注释；`run-local.sh` 透传 `AG_DEPLOY_RELEASE_NAME` / `AG_TASK_USER_*` 便于本地复现。
- `tests/run_tests.sh` 新增 C9（权威 release 名命中带片段 release）、C10（兜底带 slug 片段）、C11（无 slug 回落工号片段）。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.8 升到 1.0.9；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.8（2026-12-17）

- `runner.yaml` 新增顶层 `input_cardinality: single`：仅接受单条 JSON 对象（一条非空记录）；出现多条有效记录时，平台在提交期拒绝，独立运行时报参数错误。
- `run.sh` 新增输入预检（在任何 Genet 调用前）：支持 `--params-file` > `$AG_PARAMS_FILE` > `/workspace/input/params.jsonl`；逐行扫描，跳过空白行与 `#` 开头的注释行（注释行前允许空白，行号按原文件 1-based）。出现第二条有效记录时以退出码 2 结束，日志带 `VALIDATION_ERROR`、第二条记录的行号与「仅接受单条记录（input_cardinality: single）」，不发起 DELETE/GET 请求。空输入与单条记录行为不变（本 Runner 无业务参数，不写 result.json / deploy-state.json，失败产物为 `logs/clean.log`）。
- `tests/run_tests.sh` 新增多行拒绝（断言退出码 2、行号、日志与零 Genet 请求）及空白/注释混合单条记录通过用例。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.7 升到 1.0.8；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.7（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.6 升到 1.0.7；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.0.6）

内置 clean Runner：消费 deploy 导出的 AG_DEPLOY_REF（缺失时用确定性 releaseName 兜底并注明 fallback），
调 Genet OpenAPI 卸载 Helm release（DELETE /api/open/helm/releases/{name}?keepHistory=false&force=true，
只能走 Genet OpenAPI——直接 helm uninstall 会被 admission webhook 拒绝，D-54），
然后**判干净**：GET release 404 **且** GET /pods 的 items==[]（两查同时满足、查询本身成功；
查询失败 ≠ 为空，不判成功——R9/D-50/D-54）。资源已不存在 = 幂等成功（exit 0）；
判不干净/调用失败 exit 1（平台记 cleanup_failed，不改 Task 终态，§9.1/§9.4）。
finally 语义执行（§7.6）：成功/失败/取消/超时四条路径都会被排程执行。

1.0.5 资源清理：去掉装饰性 shm 声明（shell+curl 不用共享内存，tmpfs 用量反而计入容器内存 limit）。
