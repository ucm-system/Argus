-- 0022: runners.readme —— Runner 目录里可选的 README.md（只读展示，不参与注册校验与 ContentSHA）
--
-- 注册表扫描 Runner 根目录时读取 README.md 原文并随注册行保存；没有 README（或空文件）时
-- 保持空串。空串 = 没有 README = API 不暴露该 Runner 的 README、文档页不渲染、详情不出链接。
--
-- README 是文档不是运行期契约：修改 README 不改 content_sha，不要求升 version；
-- 同版本同 content_sha 的重扫仍会刷新本列（见 store.RunnerRegistry.UpsertRunner）。

ALTER TABLE runners ADD COLUMN IF NOT EXISTS readme text NOT NULL DEFAULT '';
