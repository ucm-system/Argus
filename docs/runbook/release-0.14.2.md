# Argus v0.14.2

这一版是 **genet-deploy 1.0.17**（#334）：Pod 名里的用户标识从工号改为**邮箱前缀
slug**——runner Job/Pod 名 `argus-<slug>-<task>-…`、Genet 工作负载
`arg-<hash12>-<slug>-engine-0-0`；email 落库 + 提交快照 + 平台权威 release 名防漂移。

## 镜像

完整镜像清单（平台 + 全部 Runner，含实测 index digest）由 release.yml 自动生成，见 GitHub Release
v0.14.2 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（1 个，镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| genet-deploy | 1.0.16 → **1.0.17** | `ghcr.io/ucm-system/argus-runner-genet-deploy:1.0.17` |

## 1. email 落库 + 提交快照（#334）

- 迁移 0011+0012：`user_profiles.email`（登录时与 display_name 一起 upsert）+
  `tasks.submitted_email`（提交时从会话快照冻结——服务账号/Agent 未登录过为空）；
  快照保证「提交当时的身份」不被改名影响，已提交任务的名字片段恒定；
- 0012 把 `tasks.submitted_email` 回填 `''` 并 SET NOT NULL——持久库老行 NULL 会让
  Scan 撞 `cannot scan NULL into *string`（真 PG CI 实测）；
- email 只用于命名派生与审计，**不进任何 API 响应**。

## 2. user_slug 命名（#334）

- `domain.UserSlug(email)`：取 `@` 前 → 小写 → 非 `[a-z0-9-]` 折 `-` → 去首尾 →
  超 16 截 7 + `-<sha8>`（总长恰 16，稳定）；
- `RunnerNameFragment(email, by)`：**slug 优先，缺失回落工号片段**（#310 语义保留
  为兜底）；runner Job/Pod 名 `argus-<slug>-<task>-…`、Genet 负载
  `arg-<hash12>-<slug>-engine-0-0`；
- **权威 release 名（建议路径 (a)，防重试漂移）**：role=deploy 的 runner 收到
  `AG_DEPLOY_RELEASE_NAME`（平台冻结自 tasks.deploy），genet-deploy 1.0.17 优先采用、
  缺失才回退自算公式（SLUG → 工号 → 无片段）——恢复 GET / 重试 POST 都按权威名找
  release。

## 升级注意

1. **chart 版本 0.14.1 → 0.14.2**。server 与 mockLlm 的 `tag` 跟随 0.14.2（`digest` 保持空，按 tag 部署）。
2. **Runner**：genet-deploy 升到 **1.0.17**（镜像随本版构建）；**server 与 runner 应同时升级**——
   旧 runner（1.0.16）对提交者带邮箱的新任务会自算旧工号片段名，与平台冻结值漂移
   （0.14.2 的 `AG_DEPLOY_RELEASE_NAME` 权威值只对 1.0.17 生效）。
3. **行为变化**：runner Pod 名出现邮箱前缀片段（旧命名格式的 Pod 在滚动替换期并存，
   GC 照常回收）；`tasks.submitted_email` 为空的提交（服务账号/Agent/历史）回落工号
   旧格式。
4. **数据库**：迁移 0011+0012（user_profiles.email / tasks.submitted_email，新增列，
   启动自动迁移）。
