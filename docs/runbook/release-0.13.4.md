# Argus v0.13.4

这一版是 **genet-deploy 1.0.15**（#310 #315）：1.0.11 的两个现场问题——Genet namespace
栅栏 500 不重试（必变 `release_not_visible`，真因被掩盖）与 model_path 解析成功但零回显；
加上任务身份审计（OOM 归因）与资源上限 warn-only 体检。

## 镜像

完整镜像清单（平台 + 全部 Runner，含实测 index digest）由 release.yml 自动生成，见 GitHub Release
v0.13.4 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（1 个，镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| genet-deploy | 1.0.11 → **1.0.15** | `ghcr.io/ucm-system/argus-runner-genet-deploy:1.0.15` |

（1.0.14 = 审计；1.0.15 = 现场修复。旧 Task 钉的 1.0.11/1.0.12 仍可解析，历史版本保留。）

## 1. 任务身份审计（#310）

- `deploy-state.json` 新增 **identity 块**（`task_id` / `attempt` / `runner` /
  `submitted_by` 原文 / `user_label` 脱敏）：Pod 名前缀 = release_name（`arg-<hash>`），
  集群侧事故（OOM / 异常 Pod）凭 Pod 名反查任务与提交者——映射落盘 NFS，不再依赖
  「用户自己报」。
- 平台向所有 runner 恒注入 `AG_TASK_SUBMITTED_BY`（原文）与 `AG_TASK_USER_LABEL`
  （`domain.SanitizeLabelValue` 脱敏——`:` 不在 K8s label value 合法集、63 上限，
  直接当标签会被 API server 拒）。Genet OpenAPI 支持 labels 字段后由此接线工作负载
  标签（后续版本）。
- **资源上限体检（恒 warn-only）**：`limits.memory` 超过 `AG_DEPLOY_WARN_MEMORY_LIMIT`
  （缺省 200Gi，设 0/off 关闭）或 `/dev/shm` sizeLimit 超过 limits 一半时 WARN——
  Guaranteed Pod 受 kubelet 保护（oom_score_adj≈-997），上限远超单 NUMA 容量时节点
  global OOM 只能杀系统守护进程。硬拦请用外部准入。

## 2. Genet namespace 栅栏 500 可重试（#315A）

同 namespace 并发提交（现场 73ms 双击）时，Genet identity fence 只放一个 fresh
reservation、第二个 POST 直接 500；栅栏 ~1s 即释放。genet-deploy 现在对 fence 类 5xx
**退避重试 5 次/~60s**（旧版只轮询一个永远不会存在的 release，180s 后报
`release_not_visible`，真因只在日志里）。`failure.message` 现在带 POST 失败上下文。

## 3. model_path 回显 + 终极约定（#315B）

- **终极约定（优先级最高）**：values 顶层显式写 `model_path: /mnt/model/<模型目录>`——
  纯结构化、不依赖任何启发式；不写也不会出错，runner 按序降级：values-check 简易
  shell 解析器（**变量名无关**：解析脚本体赋值表 + serve 命令引用，WEIGHTS/CKPT/…
  都能沿「实际被加载的路径」命中）→ 行级启发式 → `/mnt/model` 挂载目录推断
  （恰好一个子目录时采用）。
- 解析结果（含来源）**任何 phase** 都写 `deploy-state.json` 三字段
  （`model_path` / `model_path_source` / `served_model_name`），日志同步带值——失败
  终态也能看到「当时解析成了什么」。

## 升级注意

1. **chart 版本 0.13.3 → 0.13.4**。server 与 mockLlm 的 `tag` 跟随 0.13.4（`digest` 保持空，按 tag 部署）。
2. **Runner**：genet-deploy 升到 1.0.15（镜像随本版构建）；旧 Task 钉的 1.0.11/1.0.12 仍可解析。
3. **行为变化**：`release_not_visible` 的 failure.message 可能带「POST 曾失败：…」上下文
   （#315A）；`deploy-state.json` 新增 `identity` / `model_path` / `model_path_source` /
   `served_model_name` 只读字段（旧 runner 不写，Parse 放行）。
4. **数据库**：本版无新增迁移。
