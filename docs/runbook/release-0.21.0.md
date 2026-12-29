# Argus v0.21.0

主题：**看板娘升级为 Codex-Pet 精灵图格式、新增高清版 Argus 娘与 12 款预置宠物，支持用户菜单内实时切换与增删 `.zip` 自动打包。**

## 镜像

- 平台/Chart **0.21.0**；`argus-server:0.21.0`、`argus-web:0.21.0`、`argus-mock-llm:0.21.0`、`argus-swe-bench-service:0.21.0` 随本次 tag 构建（平台镜像另带 `:sha-<12>`）。
- Runner 版本与 0.20.5 相同（各 Runner 仍按自己的 `runner.yaml.version` 打 tag，随本次 tag 一并构建），本次无 Runner 版本变化。
- 完整镜像清单（平台四件 + 全部 Runner）以 GitHub Release v0.21.0 的「镜像清单」段为准，digest 不手改。

## 主要变更

### Codex-Pet 看板娘运行时与预置宠物库

- `ArgusCloudPet` 从三段 VP9-alpha 视频改为 Canvas 逐帧播放 Codex-Pet 标准精灵图（兼容 V1 `8×9` 与 V2 `8×11`）：自动扫描每行有效非空帧，避免尾帧留白闪烁；支持 `pixelated` 按宠物切换平滑/像素插值。
- 保留原有穿透点击、自由拖动、位置持久化、头顶气泡、深色模式轻量调暗与 `prefers-reduced-motion`；拖动时按左右方向播放跑动行，点击播放打招呼行，空闲约 16 秒自动巡检。
- 新增 `web/scripts/sync-pets.mjs` 并接入 `predev` / `prebuild` / `pretypecheck`：构建时自动解压 `web/pets/*.zip` 至 `web/public/pets/` 并生成 `index.json`，后续维护预置宠物只需增删 `.zip`。
- 用户菜单 `ArgusAppearanceOptions` 新增带第 0 帧缩略图的「宠物」切换列表（`menuitemradio`，立即生效并持久化至 `argus:cloud-appearance.petId`）。

### 高清 Argus 娘与预置宠物包

- 制作高清 Q 版 `argus-chan.codex-pet.zip`（`1536×1872` 无损 WebP，含 9 行标准动作），并默认置顶。
- 预置共 13 个宠物包：`argus-chan`、`guga`、`ikun`、`liuying-firefly-pixel`、`luoxiaohei2d`、`anya`、`asuna-progressive`、`clawd`、`doro`、`duo`、`frieren`、`miku`、`yorha-sit-2b`。
- 移除已不再引用的旧视频素材 `web/public/theme/argus-sky/argus-{idle,cheer,inspect}.webm`。

### 测试与构建验证

- 更新 `web/tests/argus-cloud-theme.spec.ts` 覆盖 Codex-Pet Canvas 渲染、宠物切换与持久化、拖动跑动状态、穿透点击与 16 秒巡检。
- 前端构建（`tsc -b` + `vite build`）、文案质量检查及 Playwright 云端主题回归通过。

## 升级注意

- 升级 Chart 到 **0.21.0**，使用对应 `0.21.0` 镜像；digest 默认留空、按 tag 部署。
- 本版仅前端与静态资源变化，无数据库迁移、无 API 变化、无 Runner 版本变化；平台镜像不含 `:latest`。
- 新增宠物包均随 `argus-web` 镜像静态打包，无需额外挂载。
