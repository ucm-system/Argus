# AGENTS.md

Argus：面向 LLM 服务的云原生测试编排平台。控制面、Web、CLI/MCP 与 Runner 均已落地；**设计先行**指修改行为时先核对规格，不表示仓库仍处于原型阶段。

## 权威来源与阅读顺序

- 术语先读根目录 [`GLOSSARY.md`](GLOSSARY.md)。
- 设计裁决看 [`design/ARCHITECTURE.md`](design/ARCHITECTURE.md)；实现前按 [`design/views/README.md`](design/views/README.md) 的路径阅读：状态机看 `02`，表结构看 `03`，API 看 `07`，实现方案看 `design/impl/`。
- 唯一机读 API 契约是 [`server/api/openapi.yaml`](server/api/openapi.yaml)。本仓没有独立 `schemas/` 目录，不要再引用或新建一套平行契约。
- `web/public/openapi.yaml` 是静态分发副本，用 `make sync-spec` 同步；`web/public/llms.txt` 是 Agent 文档入口。
- 预置看板娘宠物包放在 `web/pets/*.zip`，开发/构建前由 `web/scripts/sync-pets.mjs` 自动解压到 `web/public/pets/` 并生成 `index.json`（不入库）。
- 状态机、数据表、API 三处必须同步修改；代码、规格与机读契约不一致时，不要只在某一处静默改语义。

## 开发流程

- 分支与合入按 [`CONTRIBUTING.md`](CONTRIBUTING.md)：不直接提交或推送 `main`，走分支 + PR。
- 改动后运行与变更面相匹配的检查；OpenAPI 至少跑契约工具与 lint，前端至少跑构建，脚本至少做语法检查。
- CI（`.github/workflows/ci.yml` 与 `release.yml` PR `build-only`）已按变更路径触发；`web` 快档 `test:fast` 只留核心冒烟，全量回归由 `web-regression.yml` 每日夜间与 `main` push 兜底。
- 通用 README、runbook 与技能写可复现步骤，不记录个人绝对路径、临时 Task ID、密钥 preview、固定事故现场或某台机器的私有工具配置。历史证据只留在明确标注的 release/research/验收快照中。

## Runner 与脱敏红线

- **严禁将内网信息入库**：代码、配置默认值、测试、文档与 PR 正文中不得写入真实内网域名、内网/集群 IP、代理账号、员工工号、个人分支或本机绝对路径；示例统一使用 `*.example.internal` 与 RFC 5737 IP（`192.0.2.x` / `198.51.100.x`）。内网设施（如 `sweBenchService.imagePrefix`、`runners.imagePrefixMap`、`genet.baseURL`、`observe.genet.url`）一律通过私有 `values-<env>.yaml` 注入。
- **`RUNNER_VERSION_PINNED`（§5.7）**：修改任何会进入 Runner 镜像构建上下文的文件（含 `runner.yaml`、`description`、`placeholder` 以及被 `COPY` 进镜像的 `tool/tests/*`）都必须同步递增 `runner.yaml.version` 与 `image` tag，避免触发 `runner.yml` 时撞上已发布 tag。
- **`runner.yaml` 字段约束**：`description` 不超过 1,600 字符（CI 强校验）。
- **Python 3.12 + `mmengine 0.10.7`**：`mmengine` 会将顶层 `import os` 误改写为 `LazyObject`，导致 `os.environ.get(...)` 抛 `RuntimeError`。所有生成给 `mmengine` 的模型配置模板一律使用 `__import__("os").environ.get(...)`。

## 前端 UI 变更（ui-deslop）

- 新增或修改用户可见的前端界面前，先按 [`oxmumu3/ui-deslop`](https://github.com/oxmumu3/ui-deslop/blob/main/skills/ui-deslop/SKILL.md) 的 `skills/ui-deslop/SKILL.md` 做只读 UI 体检：扫描实际入口（样式、组件、文案；跳过 `node_modules/dist/build/tests` 等），按 `S1–S8` / `C1–C3` 输出带 `file:line` 的编号发现与豁免项；除非用户明确要求直接修改，先等用户选择要修的条目，再只对批准项做最小化、可回滚的修改。
- 核心规则是 **Every Pixel Earns Its Keep**：每个边框、渐变、徽章、图标、动画、标签和说明句都必须用于定位、表达真实状态变化或减少操作成本。删掉自我证明式装饰、PRD/内部实现话术、空洞文案、复读提示、AI 风格解释句，以及「未上报 / 待上报」这类占位；未知值用 `—` 或直接不显示该项，不造 0，不把“数据源没给”写成说明文字。
- 不破坏应用逻辑、无障碍属性、键盘导航、既有 `testid` 和既定设计系统；改后至少跑前端 typecheck、build、文案质量检查和相关 Playwright，并复核浅色/深色与窄屏。

## Issue tracker

Issues 位于 **GitHub `ucm-system/Argus`**，通用读写路径使用 `gh` CLI，详见 [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md)。

- Triage 标签约定见 [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md)。已实现的问题按 `completed` 关闭；`wontfix/not planned` 只用于决定不做或维持既定行为。
- 关闭前核对 Issue 的验收条件、后续评论和当前实现。代码合入但真机/E2E 证据仍缺失时，不要把“部分完成”当成可关闭。
- 评论、关闭、建票和改依赖都是外部写操作；按用户授权范围执行，不批量清扫开放 Issue。

## Domain docs

本仓是 single-context：共用根目录 `GLOSSARY.md`，架构裁决在 `design/ARCHITECTURE.md`，补充 ADR 放 `docs/adr/`（有相关内容时）。详见 [`docs/agents/domain.md`](docs/agents/domain.md)。

## Repo skills

动手型技能在 [`skills/`](skills/README.md)：提交 Task、开发 Runner、本地 kind 环境与发版。执行对应操作前先读相应 `SKILL.md`。

技能是“权威文档 + 可执行捷径 + 通用排障”，不是个人 shell 历史。与权威源冲突时以 `design/`、`server/api/openapi.yaml` 和当前脚本为准，并在同一 PR 修正技能。
