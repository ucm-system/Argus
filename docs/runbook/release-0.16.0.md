# Argus v0.16.0

这一版的主题是 **多行输入分组、EvalScope 精度评测与流式 tqdm 进度**。
平台新增 `input_cardinality`（迁移 0013）、独占池节点视图与视觉整理；
新增 `evalscope-acc` Runner，数据集挂载统一到 `/mnt/private/dataset`；
AISBench / EvalScope / AgentX 的 tqdm 进度改走独立快照并在日志面板实时展示。

## 镜像

完整镜像清单（平台 + 全部 Runner，含本次 run 实测 index digest）由 release.yml 自动生成，
见 GitHub Release v0.16.0 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（11 个，1 个新增；镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| agentx | 1.0.22 → **1.0.25** | `ghcr.io/ucm-system/argus-runner-agentx:1.0.25` |
| aisbench-acc | 3.0.1 → **3.0.4** | `ghcr.io/ucm-system/argus-runner-aisbench-acc:3.0.4` |
| aisbench-perf | 3.0.1 → **3.0.4** | `ghcr.io/ucm-system/argus-runner-aisbench-perf:3.0.4` |
| aisbench-prefix | 0.3.1 → **0.3.2** | `ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.3.2` |
| aisbench-sla | 0.8.4 → **0.8.6** | `ghcr.io/ucm-system/argus-runner-aisbench-sla:0.8.6` |
| endpoint-probe | 1.0.8 → **1.0.9** | `ghcr.io/ucm-system/argus-runner-endpoint-probe:1.0.9` |
| evalscope-acc | **新增 1.0.1** | `ghcr.io/ucm-system/argus-runner-evalscope-acc:1.0.1` |
| exist-deploy | 1.0.8 → **1.0.9** | `ghcr.io/ucm-system/argus-runner-exist-deploy:1.0.9` |
| genet-clean | 1.0.7 → **1.0.8** | `ghcr.io/ucm-system/argus-runner-genet-clean:1.0.8` |
| mock-deploy | 1.2.10 → **1.2.11** | `ghcr.io/ucm-system/argus-runner-mock-deploy:1.2.11` |
| sleep | 1.0.1 → **1.0.2** | `ghcr.io/ucm-system/argus-runner-sleep:1.0.2` |

其余 1 个 Runner（`genet-deploy` 1.0.22）版本不变，镜像随本版 tag 按各自 `runner.yaml.version` 构建。

## 1. 多行 JSONL 按组执行与 `input_cardinality`

- `agentx`、`aisbench-acc`、`aisbench-perf`、`aisbench-sla`、`endpoint-probe`、`sleep`
  支持每行一条独立实验组，独立校验/执行并按 `labels.group` 聚合结果、隔离产物；
- Runner 注册表新增 `input_cardinality: single | multi`（仅 `input_format: jsonl`）：
  `single` 拒绝多条非空记录（`TOO_MANY_RECORDS`），deploy / clean Runner 声明为 single；
- 新增数据库迁移 `0013_runner_input_cardinality.sql`；历史 Runner 默认按 multi 回填；
- Web 单条 Runner 输入编辑器/校验与 OpenAPI、设计文档同步，新增多行 mock 回归与验收记录。

## 2. EvalScope 精度评测 Runner 与数据集挂载对齐

- 新增 `evalscope-acc`（EvalScope 1.16.0，自包含多架构镜像，运行期强制离线）：
  支持 13 个本地验证数据集、多行 JSONL 分组、只读 symlink 数据集视图、
  `result.json` / `result.csv` / `result.html` / `evaluation_summary.csv` 与原生报告保留；
- `argus-dataset` 卷按新 NFS 导出根挂载到 `/mnt/private`，容器内数据集根改为
  `/mnt/private/dataset`；`aisbench-acc` / `aisbench-perf` / `agentx` 的默认配置目录、
  相对数据集解析与兼容候选同步调整，旧 `/data` 路径仍保留兼容回退。

## 3. 流式 tqdm 进度与日志

- 新增 Runner 进度侧通道：Runner 侧 `argus_progress.py` 在 PTY / 终端行模型下把
  AISBench、EvalScope（外层 + 内层嵌套条）与 AgentX（AIperf `--ui simple`）的 tqdm
  当前帧写到 `.argus-progress.json`，平台新增
  `GET /api/v1/tasks/{task_id}/runners/{seq}/progress`（及 attempt 级）；
- Web 日志面板顶部新增实时进度卡（原生进度条 + 原始进度/统计行），独立于日志字节流，
  不再把每个 `\r` revision 写成日志行，也不再占用 2 MiB 日志预览预算；
- 原始日志仍保留完整字节；Deploy Pod 日志新增 `overlap` 轮询刷新，修复 CR 原地改写的
  尾行只读一次就冻结的问题；
- Runner 侧共享适配器随镜像内副本分发，Runner CI 增加六处副本一致性检查。

## 4. 独占池节点视图与界面整理

- 独占池/节点资源视图拆分节点、服务与用量展示，配额与排队信息更易定位；
- 全站视觉系统与共享组件统一，清理说明性/内部话术与冗余装饰；
- 本地多节点资源池 E2E 方法与停环境脚本沉淀到 runbook（无运行时变更）。

## 升级注意

1. **Helm chart 0.15.1 → 0.16.0**；`server` 与 `mockLlm` 的 `tag` 跟随 `0.16.0`，`digest` 保持为空（按 tag 部署）。
2. **数据库**：执行迁移 `0013_runner_input_cardinality.sql`（新增 `runners.input_cardinality` 列与约束）。
3. **数据集路径**：共享卷挂载点改为 `/mnt/private`，默认数据集根为 `/mnt/private/dataset`。
   仍使用旧 `/data/...` 绝对路径的 Runner 输入/配置需改为新路径或改用相对数据集名（平台与 Runner 保留兼容回退）。
4. **Runner**：本版 11 个 Runner 版本变化（见上表），其中 `evalscope-acc` 为新增；
   部署时请一起使用 v0.16.0 构建的镜像。建议平台与 Runner 同时升级。
5. **API / UI**：新增 runner progress 端点与日志面板进度卡；`input_cardinality` 约束对
   历史 Runner 默认 multi，不改变既有单行输入；`single` 类型（deploy / clean）提交多行会返回
   `TOO_MANY_RECORDS`。
6. **日志**：Deploy Pod 日志增量轮询新增可选 `overlap` 参数（旧调用方不传时语义不变）。
