# 预置 Codex-Pet 宠物包

将符合 `codex-pet` 格式的 `.zip` 放入本目录，构建 / 启动开发服务器时 `web/scripts/sync-pets.mjs` 会自动解压到 `web/public/pets/` 并生成 `index.json`。

增删预置宠物只需在本目录添加或删除 `.zip` 文件，无需修改代码。

每个 `.zip` 需包含：
- `pet.json`（至少包含 `id`、`displayName`、`spritesheetPath`）
- 对应的精灵图（如 `spritesheet.webp` 或 `spritesheet.png`，标准 V1 为 `1536×1872` / 8×9 帧，V2 为 `1536×2288` / 8×11 帧，单帧 `192×208`）
