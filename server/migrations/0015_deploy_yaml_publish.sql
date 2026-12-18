-- 0015: 部署 YAML 库补齐发布态（D-92；与 Skill 库的 draft→published 语义对齐）
--
-- 背景：D-89 的部署 YAML 库只有「追加版本即生效」——`latest_version` 同时被 Web 选择器与
-- Agent 当作可直接使用的模板。追加一份尚未验证的 yaml 后，其他人/Agent 可能立刻拿它提交 Task。
-- 本次给条目补上「当前已发布版本」（published_version），与 Skill 库同一套措辞：
--   - 新建条目 / 追加版本先成为**未发布候选**（只有 latest_version 前进，published_version 不动）；
--   - 显式 `POST /deploy-yamls/{entry_id}/publish {version}` 才把 published_version 钉到某个
--     已存在版本（可发布旧版本 / 回滚）；发布不改变版本内容（版本仍追加式不可变）；
--   - Agent / 提交页默认只读已发布版本（`GET /deploy-yamls/{entry_id}/published`），
--     管理面仍可按版本号预览任意版本；从未发布过（published_version IS NULL）的条目对只读面 404；
--   - 归档（软删）语义不变；发布时刷新 updated_by / updated_at，并记审计 deploy_yaml_published。
--
-- 兼容存量数据：迁移前已经存在的条目把 published_version 回填为 latest_version
-- （它们原本就是"最新即生效"），并沿用 updated_by / updated_at 作为发布人与发布时间。

ALTER TABLE deploy_yaml_entries
  ADD COLUMN published_version int,
  ADD COLUMN published_by      text,
  ADD COLUMN published_at      timestamptz;

UPDATE deploy_yaml_entries
   SET published_version = latest_version,
       published_by      = updated_by,
       published_at      = updated_at
 WHERE latest_version >= 1
   AND published_version IS NULL;

ALTER TABLE deploy_yaml_entries
  ADD CONSTRAINT deploy_yaml_entries_published_version_ck
    CHECK (published_version IS NULL OR published_version >= 1),
  ADD CONSTRAINT deploy_yaml_entries_published_version_fk
    FOREIGN KEY (id, published_version) REFERENCES deploy_yaml_versions (entry_id, version);
