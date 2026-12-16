# genet-clean 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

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
