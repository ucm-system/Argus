# Argus v0.20.0

主题：**云端少女主题（浅/深专用原画、可拖动看板娘、统一外观菜单） + Runner README 站内/Agent 入口 + 精度 Runner 升级（多模态、AISBench 配置收敛、SGLang 命中率与自定义 header）。**

## 镜像

- 平台/Chart **0.20.0**；`argus-server:0.20.0`、`argus-web:0.20.0`、`argus-mock-llm:0.20.0`、`argus-swe-bench-service:0.20.0` 随本次 tag 构建（平台镜像另带 `:sha-<12>`）。
- Runner 版本变化：

  | Runner | version / image tag（旧 → 新） | 主要变化 |
  |---|---|---|
  | `evalscope-acc` | `1.0.1` → `1.1.0`（`ghcr.io/ucm-system/argus-runner-evalscope-acc:1.1.0`） | 6 个多模态数据集与开关、子集/额外参数、生成与采样参数 |
  | `aisbench-acc` | `3.0.4` → `3.1.1`（`ghcr.io/ucm-system/argus-runner-aisbench-acc:3.1.1`） | 配置由镜像内置并严格预检、移除配置目录挂载依赖、多模态开关、最终 19 个数据集 |
  | `aisbench-prefix` | `0.3.3` → `0.3.5`（`ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.3.5`） | SGLang 命中率自动探测、每组自定义 HTTP header |

- 其它 Runner 版本不变：`swe-bench` 0.5.7、`agentx` 1.0.25、`aisbench-perf` 3.0.4、`aisbench-sla` 0.8.7、`endpoint-probe` 1.0.9、`exist-deploy` 1.0.9、`genet-clean` 1.0.8、`genet-deploy` 1.0.24、`mock-deploy` 1.2.11、`sleep` 1.0.2。
- 完整镜像清单（平台四件 + 全部 Runner，逐行实测 index digest）以 GitHub Release v0.20.0 的「镜像清单」段为准，不手写 digest。

## 主要变更

### Web：Argus 云端少女主题

- 浅色 / 深色各一张专用的 1368×736 原画背景（中心留白、周围 Argus 字标 / 星球 / 云朵 / 夹板 / 印刷少女已缩小）。桌面直接全不透明铺满并随主题切换专用图，不再从单图拆层、抠像、叠径向蒙版或压暗浅色图；玻璃材质沿用语义 token。
- 窄屏（手机竖屏与窄高视口）把原画分上下两段等比贴顶 / 贴底，中间用中线附近的浅蓝 / 夜蓝填充，主内容为顶部装饰带留位，避免纵向拉伸盖住列表。
- 透明动画看板娘：待机循环、点击欢呼、空闲约 16 秒举镜查看；鼠标/笔按住可拖动，位置本机持久化，气泡固定头顶居中且不越出视口；默认落位保持页面真控件优先（「加载更多」等不被挡）。
- 深色模式下只对看板娘视频自身轻微压暗/降饱和，不在角色外加光晕、投影或底板；浅色保持原色。
- 外观统一收进右上用户信息下拉：主题三选一（浅色 / 深色 / 跟随系统）+「背景」「看板娘」两个单行开关，默认开启、互相独立、立即生效并持久化，保留完整键盘 roving / Esc 还焦点。顶栏原独立「装扮」入口移除。
- 原画、透明 WebM、转码脚本、预览与取舍见 `docs/research/argus-cloud-theme/README.md`。

### Runner README：站内渲染与 Agent 读取入口

- 注册表扫描 Runner 时读取可选 `README.md` 原文并随 `runners` 行保存（迁移 `0022` 新增 `runners.readme`）；README 不进入 `content_sha`，只改文档不需要升 Runner 版本。
- REST `Runner` 新增 `has_readme` / `readme_url`，并新增 `GET /api/v1/runners/{name}/readme`（返回最新版本 Markdown 原文，没有 README 返回 404）；`/meta` 增加 `features.runner_readme` / `agent_caps.runner_readme`。
- Web `/docs` 增加「Runner README」入口，新路由 `/docs/runners/:name` 站内渲染标题/表格/代码块；`RunnerDrawer` 只在有 README 时显示跳转。
- 内网 Agent 可通过 REST、MCP 新工具 `argus_get_runner_readme`（工具数 17）或 CLI `argus runner-readme <name>` 读取同一份原文；契约与设计已同步。

### evalscope-acc 1.1.0

- 新增 6 个可选多模态数据集：`cmmmu`、`mmmu_pro`、`gsm8k_v`、`omni_bench`、`seed_bench_2_plus`、`docvqa`（支持 canonical 名 / 目录名 / 仓库别名）。新增 `enable_multimodal`（默认 `false`）：未显式开启时不执行多模态项并记 `skipped`，仅选多模态且未开启时预检报 `VALIDATION_ERROR`；纯文本默认行为兼容。
- 新增 `dataset_subsets`、`dataset_extra_params` 与 `seed` / `repeats` / `temperature` / `top_p` / `max_tokens` / `request_timeout` / `retries` / `stream` / `collect_perf`，映射到 EvalScope 参数并记录在 `workload` 便于复现。
- 修正只读数据集视图为递归真实目录 + 文件符号链接，兼容多层或带空格目录，继续屏蔽 `dataset_infos.json` 且不改源数据。

### aisbench-acc 3.1.1

- 数据集配置改由镜像内置 `ais-bench-benchmark` 提供，不再依赖配置目录挂载；`datasets_dir` 参数移除（旧输入若带该字段会被忽略并提示），只使用 `datasets_root` 下的真实数据 `ais_bench/datasets/...`。
- 启动前按内置有效配置校验 `datasets`，裸名或拼错直接 `VALIDATION_ERROR` 并给出建议；新增 `enable_multimodal`（默认关闭、跳过语义与 evalscope 一致）。
- 数据集收敛到最终 19 个（`aime2024`、`aime2025`、`aime2026`、`ARC_c`、`ARC_e`、`ceval`、`cmmlu`、`gpqa`、`gsm8k`、`longbench`、`longbenchv2`、`mmlu`、`mmlu_pro`、`needlebench_v2`、`SuperGLUE_BoolQ`、`MMMU_Pro`、`MathVision`、`DocVQA`、`textvqa`）；`Video-MME` 因体积过大未下载、从推荐列表与裸名建议中移除。完整目录/配置/子项/准备方式统一在 `runners/aisbench-acc/README.md`。

### aisbench-prefix 0.3.4 / 0.3.5

- 命中率自动探测 SGLang 与 vLLM：SGLang 新版本用 `sglang:prompt_tokens_total` / `sglang:cached_tokens_total` 差分，旧版本回退 `sglang:cache_hit_rate` gauge 并在 notes 说明；`result.json` 的 `workload.metrics_backend` 记 `vllm` / `sglang` / `sglang_gauge` / `mixed`。
- JSONL 每组新增可选 `headers` 对象，作用于该组全部推理请求；启动前校验 header 名称/值并通过 `AGP_REQUEST_HEADERS` 传给包装模型，不写入 `temp_api.py` / `result.json`。可与 `prefix_cache_warmup` / `prefix_cache_hit` 与分离式 seed 组合。

## 验证

- 平台合并门禁：`go build / vet / test（含真 PG）`、`gofmt / 契约工具构建`、契约（openapi ↔ design）、`web 类型检查 / 构建 / Playwright（mock）`、`Helm chart lint / 渲染`、`本地 kind 清单可渲染` 全部通过；PR 镜像构建验证首次受上游 PyPI 清华镜像缺包影响失败，原 job 重跑通过。
- 云端主题：主题/交互 Playwright 22 条通过（云端 12 + 既有主题 6 + Runner README 相邻 4）；提交前完整 `test:fast` 148 passed / 1 skipped；`typecheck`、`build`、`check:copy` 通过。人工核对 1600×1000 浅/深、1280×720、1024×768、768×1024、390×844。
- Runner README：#436 的真实 PostgreSQL 与后端测试、Go/MCP/契约测试、Web 新增 4 条 Playwright 与快档通过；详见 PR #436。
- `evalscope-acc`：单测、stub 冒烟、真实 EvalScope 1.16.0 离线只读容器 19/19 数据集验证通过；`aisbench-prefix`：单测、离线全链路冒烟 `PASS=119 FAIL=0`；`aisbench-acc`：Python 单测与 smoke 通过，最终版本/镜像 tag 一致。详见 PR #434、#435、#437。
- 发布 PR 上已用 Helm 3.16.4 跑 `helm lint` / `helm template`（生产示例与 kind values）：lint 0 failed；生产渲染 `argus-server:0.20.0` / `argus-mock-llm:0.20.0`，kind values 渲染 `:kind-local`。

## 升级注意

- 升级 Chart 到 **0.20.0**，使用上表新镜像。`server` / `mock-llm` / `swe-bench-service` 默认 tag 同步为 `0.20.0`，digest 默认留空、按 tag 部署；需钉 digest 从 GitHub Release v0.20.0 镜像清单取值。
- 数据库迁移 `0022_runner_readme.sql` 随新控制面启动自动应用（新增 `runners.readme`）；升级前按惯例备份数据库。新版注册表扫描后，有 README 的 Runner 将具备 `has_readme/readme_url` 和站内/Agent 读取入口。
- `aisbench-acc` 3.1.x 有输入兼容性变化：不能再靠 `datasets_dir` 挂载配置，必须使用内置有效配置名（如 `gsm8k_gen_0_shot_cot_str`，不是裸目录名 `gsm8k`）；真实数据放到 `datasets_root` 下；多模态需显式 `enable_multimodal: true`；`Video-MME` 不在最终 19 个数据集中。旧任务回放请固定 3.0.4 或按新契约迁移输入。
- `evalscope-acc` 1.1.0 与 `aisbench-prefix` 0.3.5 对既有纯文本/未带 header 的输入兼容；只有显式使用新开关/子集/生成参数或 headers 才会改变行为。`aisbench-prefix` SGLang gauge 模式在 notes 标注其命中率为最近批次值，不应当作区间加权命中率。
- 云端少女主题默认开启，属于纯前端视觉/交互增强，不改 API 或数据；用户可通过右上用户信息下拉里的「背景」「看板娘」分别关闭。触摸设备看板娘只点按不拖动，偏好/位置仅存在本机浏览器。
- 其余 API、数据模型与 Runner 行为无变化。平台镜像不含 `:latest`；按 tag 部署时，发布 tag 指向合入后的 main 提交。
