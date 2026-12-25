# Argus 云端少女装扮

Argus Web 前端的浅色 / 深色云端少女主题。用户提供了两张配套原画（周围元素已缩小、中心留白）：浅色一张、深色一张（深色又给了优化后的干净版本，已替换）。两个主题各自直接使用专用原画，不再从一张图拆层、抠印刷少女或叠可读性蒙版。外观管理统一收进右上角**用户信息下拉**：主题三选一 +「背景」「看板娘」两个极简开关。透明动画看板娘可点击、可按住拖动，深色下只调暗她自身，不在角色周围加任何光晕。

交互参考 [Potterluo/MirrorX](https://github.com/Potterluo/MirrorX) 的 `BlogPet` / `blogPetRuntime`（独立开关、关闭即卸载、分段素材播放）；只借鉴了组织方式，本站为轻量实现，没有新增运行时依赖。

## 预览

| 浅色默认（1600×1000）：新浅色原画，四周元素已缩小；动画看板娘在左侧栏留白 | 深色默认：优化后的专用深色原画；看板娘只调色压暗，无外发光 |
|---|---|
| ![浅色默认](light.png) | ![深色默认](dark.png) |
| **用户信息下拉：主题三选一 + 背景 / 看板娘两个开关，仅此而已** | **点击看板娘：欢呼 + 头顶气泡完整可见** |
| ![统一外观菜单](menu.png) | ![点击欢呼](pet-cheer.png) |
| **深色、关背景：看板娘回原生右下，仍只调暗自身、无光晕** | **关看板娘：只保留新背景（右下印刷少女在原画里）** |
| ![深色原生右下](dark-native.png) | ![关闭看板娘](pet-off.png) |
| **关闭背景：原生界面，动画看板娘回右下** | **窄屏 390×844：原画上下两段等比贴顶/贴底，中间底色填充** |
| ![关闭背景](background-off.png) | ![窄屏上下裁切](mobile.png) |

## 最终素材与桌面背景

| 资源（`web/public/theme/argus-sky/`） | 来源 / 内容 | 大小（字节） |
|---|---|---:|
| `bg-light.webp` | 用户新生成的浅色背景，1368×736 RGB，原样转 WebP（质量 92，method 6），无裁切/无抠图/无改色。中心浅蓝留白；左上 Argus 机器人字标、右上星球、左下云朵与夹板、右下印刷少女 + 机器人都在图内且尺寸比旧版小。 | 49,150 |
| `bg-dark.webp` | 用户后续优化过的深色背景（干净版），1368×736 RGB，同样原样转 WebP。中心是更均匀的深海军蓝渐变，周围元素与浅色版位置一致、体积小、亮度柔和。 | 40,752 |
| `argus-idle.webm` / `argus-cheer.webm` / `argus-inspect.webm` | 透明 VP9-alpha 看板娘三段动画，沿用已验收素材（URL 未变）。 | 247,430 / 515,395 / 216,559 |

全部七份静态资源合计 **1,069,286 B ≈ 1.02 MiB**，同源静态文件，不依赖外网。旧的 `bg-base.webp`、`fg-cloud.webp`、`fg-girl.webp` 与 `build_layers.py` 已删除：新图是完整成品，印刷少女只在画里出现一次，不需要再叠独立少女层；旧的镜像云岸底图、透明轮廓层、径向蒙版与自动压暗全部不再使用。

`web/src/styles/argus-cloud.css`：

- **桌面 / 横向视口**：`html[data-argus-bg='on'] body::before` 是唯一的背景层，`position: fixed; inset: 0; z-index: 0; background-size: 100% 100%; background-repeat: no-repeat; background-position: center top; opacity: 1;`。浅色图为 `bg-light.webp`；`html.dark[data-argus-bg='on'] body::before` 仅把 `background-image` 换成 `bg-dark.webp`。没有 `mask-image`、没有 `filter`、没有 `::after` 叠层。
- **玻璃材质仍负责正文可读性**：主区域 `[data-slot='sidebar-inset']` 透明；浅色卡片/面板 `--color-card` / `--color-surface` alpha **0.60**、侧栏 alpha **0.28**、header 0.68、popover 0.95；深色卡片 alpha **0.80**、侧栏 **0.46**、header 0.74、popover 0.96，前景/状态色沿用主题 token。新原画本身中心已干净，文字直接落在渐变底与轻玻璃上。
- 浅色 `background-color: oklch(0.97 0.016 246)`；深色 `oklch(0.184 0.03 266)`（取优化后深色图中线附近的夜色）。桌面图全铺时底色只作加载兜底，窄屏时它填充中段。
- 开背景时隐藏应用自己的 `sidebar-brand` / `sidebar-brand-icon`（让背景自带的 Argus 字标出现），侧栏头部 104px 给字标留位；关背景立即恢复原生字标、原生配色与排版，动画看板娘回原生右下。
- 印刷少女 / 云 / 星球等属于原画本身，大小由新素材决定（相对 1368×736 源图约下方 36% 高）；CSS 不再单独缩放她们。桌面 1600×1000 用 100% 100% 铺满四角，轻微非等比拉伸是保留四角装饰的取舍。

## 窄屏：上下截开，中间填色

用户建议：窄屏用原画上半部分贴顶、下半部分贴底，中间颜色填充；已实现。媒体查询 `@media (max-width: 767px), (max-aspect-ratio: 4 / 5)`（手机竖屏、竖屏平板/窄高窗口）：

```css
/* 两段都按视口宽度等比：上半张 / 下半张各为 368/1368 的原图高度 = 26.9vw */
html[data-argus-bg='on'] body::before,
html[data-argus-bg='on'] body::after {
  content: '';
  position: fixed;
  left: 0; right: 0; z-index: 0;
  height: 26.9vw;
  pointer-events: none;
  background-size: 100% auto;
  background-repeat: no-repeat;
  opacity: 1;
}
html[data-argus-bg='on'] body::before { top: 3.5rem; background-position: center top; } /* header 56px 下沿 */
html[data-argus-bg='on'] body::after  { bottom: 0; background-position: center bottom; background-image: url('/theme/argus-sky/bg-light.webp'); }
html.dark[data-argus-bg='on'] body::before,
html.dark[data-argus-bg='on'] body::after { background-image: url('/theme/argus-sky/bg-dark.webp'); }
```

- 390×844 时每段高 **104.9px**：顶部一段从 56px 高的 sticky header 下沿开始，显示上半张原图的 Argus 小字标、星球与顶部线条；底部一段贴底，显示下半张的云朵、夹板、印刷少女 + 机器人。她的比例与原图一致，不再像整图纵向拉长那样盖住半张列表。
- 中间约 **634px** 露出 `<html>` 底色：浅色 `oklch(0.966 0.015 248)`（≈ 原图中线浅蓝）、深色 `oklch(0.184 0.03 266)`（≈ 原图中线夜蓝），与原画切边颜色接近，看不出拼接断线。
- 为避免顶部画面压住 header 图标：body 顶部切片从 `top: 3.5rem`（header 高度）开始，同时主内容容器 `main#main > div` 在主题开启时给上内边距让出装饰带：小屏 `padding-top: calc(1rem + 26.9vw)`；≥769px 的竖屏平板 `calc(1.75rem + 26.9vw)`。关背景时这些规则不生效，恢复原生 `p-4` / `p-7`。header 保持原生、sticky、可操作；切片 `pointer-events: none` 不参与点击。
- 深色窄屏两段都用 `bg-dark.webp`，底色也切夜蓝。打印 `@media print` 隐藏 before/after 与看板娘。
- 宽度 ≥768 且非窄高的横向桌面仍使用整图铺满；768×1024 等竖屏平板两段各 206.6px，中间及上下各保留原画边缘装饰。

## 透明动画看板娘

三段透明 WebM 叠在 232×252 舞台（`ArgusCloudPet.tsx`），同一时刻一段激活；`<muted playsInline preload="auto">`，非活动段暂停归零，卸载时暂停并清定时器。

| 素材 | 帧数 / 时长 | 触发 |
|---|---|---|
| `argus-idle.webm` | 233 帧 / 9.709s，循环 | 待机：举镜、眨眼；默认自动播放 |
| `argus-cheer.webm` | 241 帧 / 10.042s，单次 | 点击她 / 聚焦后 Enter、Space → 欢呼并冒泡「好耶！今天也要顺顺利利～」约 3.2s；播放中再点从 0 重播 |
| `argus-inspect.webm` | 217 帧 / 9.042s，单次 | 回到待机约 16s 后自动举镜查看一次，气泡「让我用放大镜看看……」约 3.2s，播完或点按后回待机 |

### 默认落位

- **关背景**：桌面原生右下（right 18px / bottom 6px，scale 1）；≤640px 右下缩到 0.72、right 2 / bottom 0。
- **开背景、≥768px**：动画默认让出右下给新原画自带的印刷少女，落在左侧栏「主导航末项 ↔ 底部 文档/API/GitHub 入口」之间留白：`left: 8px; bottom: calc(50vh - 266px)`。高度分档 `--argus-pet-scale` 1 / 0.86 / 0.72 / 0.58，对应 `--argus-pet-bubble-bottom` 216 / 186 / 157 / 127px、根 bottom `calc(50vh - 266/251/235/220px)`。侧栏折叠成 icon rail 时默认落位隐藏（自定义位置不隐藏）。缩放只作用于内部 scaler，root 232×252 与气泡不缩。
- **开背景、<768px**：动画停左下（left 10 / bottom 4，scale 0.58），在上下两段背景之间；右下印刷少女保留在底部原画切片里。移动端列表空间有限，动画轮廓仍可能飘在内容前，可用用户菜单里的「看板娘」开关收起。

### 拖动、气泡与点击

- 指针移到人物可见轮廓内且未被控件挡住时 `data-hit="true"`、光标 grab；**按住拖动鼠标或笔**超过 5px 开始拖动，`data-dragging="true"`，外层根矩形被夹在视口内（232×252），松手保存。取消（`pointercancel`）回滚。触摸目前只保证点按，不提供触摸拖动（避免抢滚动）。
- 位置存本机 `localStorage['argus:cloud-pet-position']`，JSON `{"x":number,"y":number}` 为根矩形左上视口坐标；读取校验有限数字并夹回当前视口，损坏/缺省回默认；刷新保持，窗口缩小自动夹回。没有“复位”按钮。自定义落位 `data-custom="true"` 用内联 left/top 覆盖默认 CSS；拖后 300ms 内吞掉原生 click 不误欢呼。
- **气泡在头顶居中**：`left:50%; translate:-50% 0; bottom: var(--argus-pet-bubble-bottom); width:max-content; max-width:224px`，不随 scaler 缩小，始终落在 232px 根宽内；拖到屏幕极限位置经 Playwright 断言 boundingBox 完全在视口内。`role="status" aria-live="polite"`。
- **让页面控件优先**：默认落位只有人物轮廓椭圆内、且该点不是按钮/链接/输入框/菜单项等真控件时才 `pointer-events:auto` 接收点击或拖动；身下是真控件时让给控件（如「加载更多」）。用户自定义位置后关闭“控件优先”，以便她停在控件上仍能抓住再拖走；轮廓外透明区域一直穿透。舞台是原生 `<button>`，focus-visible 主题焦点环，Enter/Space 欢呼；reduced-motion 去掉淡入过渡。

### 深色模式：只调暗自身，不加光晕

之前一版在 `.argus-cloud-pet-scaler::before` 上加了径向渐变装饰光晕——它在深色下看起来像抠图没抠干净的白边。**该规则已整体删除**（同时去掉 `::before`、`::after` 装饰、drop-shadow、模糊与 backdrop），视频素材本身的透明抠像没有改动。现在深色只对视频元素自身做 CSS 调色：

```css
html.dark .argus-cloud-pet-video {
  filter: brightness(0.7) contrast(1.03) saturate(0.8) hue-rotate(8deg);
}
```

- 没有外发光、阴影、圆环、额外底板；人物边缘保持视频原有 alpha。白毛与蓝白制服整体变暗、稍微降饱和，在深色原画与原生深色底上不再是一块刺眼白斑，五官与衣饰仍可辨认。
- 只作用于 `html.dark` 下看板娘的视频，**浅色模式 filter 为 none，保持原画色彩**；深色下无论默认左侧、被拖到任意位置，还是关背景后回原生右下都生效。filter 不改变 pointer hit、拖动坐标和路径。
- 首版深色背景偏灰、显脏，用户随后提供优化版（更干净的深海军蓝）；`bg-dark.webp` 已用优化版重建，所有深色截图都是新图。

## 统一外观管理（用户信息下拉）

- **入口只剩一个**：顶栏右上用户信息按钮（头像/用户名/角色徽章，`data-testid="user-menu-trigger"`、`aria-label="账号与角色"` 保持不变）；独立「装扮」按钮、`ArgusAppearanceMenu`、`appearance-menu-trigger`、`appearance-enabled-count` 全部删除。
- **菜单内容极简**：`UserMenu` 下拉（`data-testid="user-menu"`, `role="menu"`, `aria-label="账号与外观"`，宽 288px、`max-w-[calc(100vw-1.5rem)]`，`bg-popover` 保证云主题下也清晰）。身份区与 dev 身份切换之下是「主题」：`浅色 / 深色 / 跟随系统` 三行 `role="menuitemradio"`（`theme-option-*`，保留对勾）。分隔线之后只有两个单行开关：
  - `背景`（Cloud 图标 + 开关，`role="menuitemcheckbox"`, `role` 内 `aria-checked`, `data-testid="appearance-toggle-background"`）
  - `看板娘`（Sparkles 图标 + 开关，`data-testid="appearance-toggle-mascot"`）
  没有分组标题、说明句、启用数量徽章或脚注；面板高度 1000px 视口下约 329px。两行由 `ArgusAppearanceOptions.tsx` 渲染，选中状态同时用 `aria-checked`、图标色彩和滑块位置表达。
- **切换行为**：点击背景/看板娘/主题均立即生效、不关闭菜单，方便来回比较。背景只切 `html[data-argus-bg]`，看板娘只切 `html[data-argus-mascot]`，与 `html.dark` 三者正交。关闭背景只撤掉背景图与玻璃 token；关闭看板娘只卸载 `<ArgusCloudPet>` 三段视频、气泡与定时器，背景与原画不动。
- **键盘与无障碍**：沿用 `UserMenu` 的手写 menu 逻辑：打开后焦点进第一项；↑↓ / Home / End 在所有 `[role^="menuitem"]`（菜单项、主题 radio、云端 checkbox）之间 roving；Space/Enter 激活聚焦项且菜单保持；Esc 关闭并把焦点归还用户按钮；点击外部关闭。主题与两个开关都保留可读的 `aria-checked`。`aria-label="账号与角色"` 保留以兼容既有 oidc/dev 与主题回归。
- **持久化**：`localStorage['argus:cloud-appearance']` 存 `{"background":boolean,"mascot":boolean}`，缺省全开，缺字段/非布尔/损坏 JSON/存储抛错回落默认；只在切换时写。`web/index.html` 的 pre-paint 脚本在 React 挂载前落 `data-argus-*`，首帧不闪。看板娘位置单独存 `argus:cloud-pet-position`。

## 代码地图

| 文件 | 职责 |
|---|---|
| `web/src/styles/argus-cloud.css` | 两张专用背景的桌面/窄屏两套布局（上下切片 + 底色填充）、浅深玻璃 token、侧栏让位、看板娘落位/缩放/气泡/命中、深色仅滤镜调色 |
| `web/src/components/app/ArgusAppearanceOptions.tsx` | 用户在用户菜单里看到的两个极简 `menuitemcheckbox` 开关（背景 / 看板娘），复用 `useArgusAppearance` |
| `web/src/components/app/UserMenu.tsx` | 用户信息下拉、身份/令牌入口、主题三选一、挂入 `ArgusAppearanceOptions`、roving/Esc/外部点击、popover 材质 |
| `web/src/components/app/ArgusCloudPet.tsx` | 看板娘三段视频切换、点击/空闲气泡、轮廓命中与控件优先、pointer 拖动、视口夹界、位置持久化与卸载清理 |
| `web/src/hooks/use-argus-appearance.tsx` | `ArgusAppearanceProvider` / `useArgusAppearance`、解析持久化、落属性 |
| `web/src/hooks/use-theme.tsx` | 既有主题三选一；未改动，仍由 `UserMenu` 使用 |
| `web/src/App.tsx` / `components/app/AppShell.tsx` / `SiteHeader.tsx` / `src/index.css` / `index.html` | Provider、挂载看板娘、顶栏只留 UserMenu、样式 import、pre-paint 脚本 |
| `web/public/theme/argus-sky/` | `bg-light.webp` + `bg-dark.webp` + 三段透明 WebM，共 1,069,286 B |
| `web/tests/argus-cloud-theme.spec.ts` | 12 条主题/交互/深色/窄屏 Playwright 用例 |
| `web/tests/ux-theme.spec.ts` | 既有主题三选一、首帧、对比度、遮罩回归（未改动，随统一菜单一起跑） |
| `web/tests/layout.spec.ts` | 原生字标与导航对齐回归显式关闭云端背景后测量（未改断言语义） |
| `build_backgrounds.py`（本文档目录） | 两张 1368×736 来源 → `bg-light.webp` / `bg-dark.webp` 的可复现转码脚本 |

## 验证

- `pnpm run typecheck` ✅、`pnpm run build` ✅（Vite 构建成功，仅有仓库既有 chunk 体积提示）。
- `pnpm run check:copy`：扫描 155 个源文件、**6424** 条用户可见字符串，0 违规。
- `pnpm exec playwright test tests/argus-cloud-theme.spec.ts`：最终 **12 条**全部通过（结果见下）。
- 既有 `pnpm exec playwright test tests/ux-theme.spec.ts`：6 条全部通过（统一菜单前次合跑 17 passed；最终再跑见下）。
- `pnpm run test:fast`（18 个 spec，含 `layout`）：最终结果见下；本轮改了 UserMenu 宽度/背景与 SiteHeader，菜单相关的既有可见性用例需全量快档确认。
- 人工截图验收：浅色默认 `light.png`、深色默认 `dark.png`、深色原生右下 `dark-native.png`、统一菜单 `menu.png`、点击欢呼 `pet-cheer.png`、关看板娘 `pet-off.png`、关背景 `background-off.png`、移动端 `mobile.png`（及 1280×720 / 1024×768 / 768×1024 临时截图），浏览器 console 无错误/警告。核对：新浅色/新深色（优化版）背景分别生效；桌面四周小元素在；深色看板娘无白圈/光晕且不过亮；菜单只有主题三选一 + 两个单行开关；窄屏顶部小字标/星球与底部印刷少女等比、中间纯色干净，标题不被顶部装饰遮挡；关背景原生 UI 回来、看板娘回右下。
- 人工观察的已知边界：极宽/极端等比窗口下 100% 100% 全铺仍会拉伸周围装饰（印刷少女不再单独缩放）；<768 看板娘可能飘在滚动内容前，可关开关；浏览器偏好与位置只存本机，不跨设备同步；无复位位置按钮；触摸不拖动；没有睡觉/喂食物理。

### 最终回归结果

- `pnpm run typecheck`：**exit 0**，通过。
- `pnpm run check:copy`：**exit 0**，155 个源文件 / 6424 条字符串 / 0 违规。
- `pnpm run build`：**exit 0**，Vite 构建成功（仅有仓库既有的 chunk 体积提示）。
- `pnpm exec playwright test tests/argus-cloud-theme.spec.ts tests/ux-theme.spec.ts`（最终定稿代码，mock）：**18 passed，exit 0，56.6s**；其中云端主题 **12 条**、既有主题 **6 条**全绿。
- `pnpm run test:fast`（最终定稿代码，mock）：**148 passed，1 skipped，exit 0，4.1m**；跳过项为仓库原有的条件性用例，包含 `layout.spec.ts` 原生对齐回归。
- `git diff --check`：无输出。改动留在当前 detached 工作树，未提交、未推送、未动 `main`。

## 重新生成背景

```bash
python docs/research/argus-cloud-theme/build_backgrounds.py \
  --light <浅色 1368×736 原图路径> \
  --dark <优化后的深色 1368×736 原图路径> \
  --out web/public/theme/argus-sky
```

依赖 Python 3 + Pillow。脚本只做 `Image.open(...).convert("RGB")` → 尺寸断言 → `save("WEBP", quality=92, method=6)`，并输出两个文件的尺寸/字节数。不会裁切、抠图、重绘、镜像、调色或改背景元素；素材更新只需重跑并刷新页面。三段透明 WebM 由独立素材脚本制作，不由该脚本生成。
