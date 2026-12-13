# Argus v0.14.0

这一版是**前端的一轮整体收口**（弹层退场动效与状态过渡、深色模式、提交页 Runner 行内折叠、
无障碍与一致性、UI 体检清理），加上 **#322 身份与展示解耦**（UI 展示 IdP 姓名，身份仍用工号）、
**#320 managed 裸 Pod 终态满龄回收**，以及 Runner 侧 **aisbench v3（1.6.1 → 3.0.0）** 与
**genet-deploy 1.0.16**。

## 镜像

完整镜像清单（平台 + 全部 Runner，含实测 index digest）由 release.yml 自动生成，见 GitHub Release
v0.14.0 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（3 个，镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| aisbench-acc | 1.6.1 → **3.0.0** | `ghcr.io/ucm-system/argus-runner-aisbench-acc:3.0.0` |
| aisbench-perf | 1.6.1 → **3.0.0** | `ghcr.io/ucm-system/argus-runner-aisbench-perf:3.0.0` |
| genet-deploy | 1.0.15 → **1.0.16** | `ghcr.io/ucm-system/argus-runner-genet-deploy:1.0.16` |

（aisbench v3 = #313；genet-deploy 1.0.16 = #318。旧 Task 钉的旧版本仍可解析，历史版本保留。）

## 1. 前端：动效、主题与提交页（#321 #323 #324 #327）

- **弹层退场动效**（#321）：Dialog / Drawer / Sheet / Tooltip / 命令面板 / 用户菜单 / 三个 Popover
  关闭时播 150ms 退场（原来只有进入动画，关闭是"啪"地消失）；页签下划线、分段控件滑块改为滑动指示条；
  `<details>` 展开收起做高度插值；`Button` 的 `transition-all` → `transition-colors`；两套骨架脉冲合一；
  路由懒加载兜底从一行文字换成骨架屏。
- **深色模式**（#323）：同一套语义令牌在 `.dark` 下的另一组值，**默认跟随系统**，
  用户菜单「外观」可固定浅色 / 深色 / 跟随系统；pre-paint 定主题，不闪白。
  CodeMirror 主题跟随应用主题；裸调色板类（`bg-white` / `text-white`）全部换成语义 token。
- **提交页 Runner 行内折叠**（#324 / #267）：≥2 个 Runner 时每行可收起成一行摘要
  （序号 / 名称 / 所选 Runner / 输入是否已填），新增 Runner 时自动收起其余行；
  多 Runner 时行内编辑器封顶 `min(70vh, 16rem)`（原来每张都能独占 70% 视口）。
- **无障碍与一致性**（#327）：用户菜单补键盘行为（打开焦点移入、↑↓ / Home / End、Esc 归还焦点、
  `aria-controls`）；资源池服务行不再给 `tr` 加 `tabIndex`（键盘走名称按钮）；Runner 目录的版本号不再是按钮；
  可点元素高度补到 ≥32px（`ui-audit` 两档的 2 条既有 P0 清零）；长文行高 14px/24px、
  标题 `text-wrap: balance`、按钮按下态、进度条宽度过渡。

## 2. UI 体检清理与审计对齐（#325 #328）

- 用户文案里的内部术语 / 决策号 / 字段路径清理：`落盘`、`dry-run 通过`（统一成「配置校验通过」）、
  `（D-89）`、`deploy.input`、「执行环境（Execution Profiles）」等；禁用按钮的原因从读不到的 `title`
  改成按钮旁的可见文字（`disabled:pointer-events-none` 让鼠标永远看不到 title）。
- 规格写回：`design/impl/web-and-delivery.md` §1 标注路由 / 服务端状态的实现现状，
  §2 写回 #279 的决策（概览表只留执行进度列），§3 分页按 D-61 改成「UI offset、agent / CLI 游标」。
- 审计脚本：`ui-audit` 去掉已废的 11px 档并新增 Tailwind 调色板类检查；
  `layout-audit` 的品牌图断言从 TestPlane 时代改成当前品牌图（此前两档恒定 8 处 FAIL，现在 **220/220**）。
- `docs/demo/20–29 ux-*.png` 评审截图按当前 UI 重出。

## 3. 身份与展示解耦（#322）

- 身份仍是 IdP 工号（`submitted_by` / actor / `AG_ADMIN_USERS` / 审计口径零迁移），UI 展示 IdP 姓名；
  展示名缺失（历史提交人、dev、`system:*`）时回落 `user:<工号>` 原文。
- 新增 `GET /api/v1/users`（viewer+，`?subs=` 可限定，只回 sub + display_name）与 `/me.display_name`。
- 迁移 **0010**（`user_profiles` 表）：argusd 启动时自动迁移；只做展示、不参与鉴权、不做历史回填。

## 4. managed 裸 Pod 终态满龄回收（#320 / #319）

- 带 `argus.io/managed=true` 但没有 `job-name` 的裸 Pod，**终态且创建超过 GCTerminalAge（1h）**才回收；
  Running / Pending 一律不动（可能正在被调试）；没带标签的终态 Pod 只计数不删。
- GC 每轮打一条计数日志（deleted / kept jobs、bare-pods kept、unlabeled-terminal），
  过去只能靠人肉数 Pod 才发现泄漏。

## 5. Runner：aisbench v3（#313）与 genet-deploy 1.0.16（#318）

- aisbench-acc / aisbench-perf 升到 **3.0.0**：脚本与镜像内容变化（v3），`runner.yaml` 声明的参数未变。
- genet-deploy **1.0.16**：release 名追加提交者片段（`userName` 合法化后进 podName），
  集群侧凭 Pod 名即可反查提交者。

## 升级注意

1. **chart 版本 0.13.4 → 0.14.0**。server 与 mockLlm 的 `tag` 跟随 0.14.0（`digest` 保持空，按 tag 部署）。
2. **数据库**：新增迁移 **0010**（`user_profiles`），argusd 启动时自动迁移；只做展示不参与鉴权。
3. **行为变化**：调试用 `kubectl run --labels=argus.io/managed=true …` 起的裸 Pod，终态满 1h 会被 GC 回收
   ——请改用 `kubectl run --rm --restart=Never`（退出即删，源头减残留）。
4. **Runner**：aisbench-acc / aisbench-perf **1.6.1 → 3.0.0**（镜像随本版构建，内容为 v3），
   genet-deploy 1.0.15 → 1.0.16；旧 Task 钉的旧版本仍可解析，历史版本保留。
5. **前端**：深色模式默认跟随系统；要固定浅色在用户菜单「外观」里选「浅色」。
