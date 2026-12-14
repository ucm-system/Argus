# Argus v0.14.1

这一版是 **auth 侧两项收口**（#331 #310 跟进）：IdP 展示名归一化（属性串 `cn=…,en=…`
只显示中文名）与 **runner Job/Pod 名带工号片段**（`argus-<工号>-<task>-…`，OOM 归因
肉眼可见）。无 Runner 版本变化、无新增迁移。

## 镜像

完整镜像清单（平台 + 全部 Runner，含实测 index digest）由 release.yml 自动生成，见 GitHub Release
v0.14.1 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化：无**（genet-deploy 1.0.16、aisbench-acc/perf 3.0.0 沿用
v0.14.0 构建的镜像，无需重建——runner 命名是 server/executor 侧代码，不在 runner 镜像里）。

## 1. IdP 展示名归一化（#331）

企业 IdP 的 `name` 字段常是 RFC4514 属性串（`cn=<中文名>,en=<Latin name>`），#322 的
展示名一路取字段原值 → UI 与 `user_profiles.display_name` 存满 `key=value` 串。

- 新增 `auth.NormalizeDisplayName`：属性串识别（拆段跳过 `\` 转义、引号内逗号不分段）
  → **优先取 cn** → 无 cn 回落 `displayName/name/en/uid` → 非属性串原样 → 空回落工号
  → 64 rune 截断（utf8 安全）；
- 接线点在 auth 层（oidc `displayFromRaw` 与 oauth2 `displayOf`，含 `DisplayField`
  配置路径）——`/me`、`/api/v1/users`、会话 cookie、存储四处一起干净；Agent/API
  消费者同样拿到干净值；
- `user_profiles` 里已存的脏值在当事人**下次登录时被干净值覆盖**（不做迁移回填）。

## 2. runner Job/Pod 名带工号片段（#310 跟进）

Genet 工作负载进 Pod 名了（v0.14.0），argus 自己的 runner Job/Pod 还是
`argus-<taskid>-<att>-<seq>`，身份只在 env 里。现在提交者非空时 Job/Pod 名为
**`argus-<工号>-<taskid>-<att>-<seq>`**（片段放任务号前面——肉眼扫 Pod 列表按工号聚集）：

- 片段 = `domain.UserFragment(submittedBy)`（与 release 名同规则：脱敏 → 字符集压缩 →
  截 16）；`store.JobNameWithUser` 与 `executor.Naming` 两处派生逐字一致（parity 测试
  对账）；DB 的 `job_id`/`executor_ref`、GC 按名反查、watch 的 Get 指向同一对象；
- **向后兼容**：空提交者（本地/外接/历史）→ 与旧公式逐字一致；只影响新建 Job，
  老 Job 名不变（GC 走 label）；总长 ≤63 有 digest 兜底。

## 升级注意

1. **chart 版本 0.14.0 → 0.14.1**。server 与 mockLlm 的 `tag` 跟随 0.14.1（`digest` 保持空，按 tag 部署）。
2. **Runner**：无版本变化——genet-deploy 1.0.16 与 aisbench-acc/perf 3.0.0 沿用 v0.14.0 镜像。
3. **行为变化**：IdP 属性串登录后，`/me.display_name`、`/api/v1/users`、`user_profiles`
   落库的都是归一化后的中文名（旧脏值下次登录覆盖）；runner Pod 名出现工号片段
   （旧命名格式的 Pod 在滚动替换期并存，GC 照常回收）。
4. **数据库**：本版无新增迁移。
