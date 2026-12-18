-- 0014: Skill 库（D-91；views/07 §5.10）
--
-- 把「怎么正确使用某个 Runner / 某个场景怎么设计用例 / 这类部署怎么不踩坑」沉淀成
-- 可版本化、可检索、可发布的建议性操作知识。Skill 不是运行时配置，也不是校验器替代品：
-- 强制约束仍落在 runner.yaml / OpenAPI / 提交校验 / 后端逻辑里。
--
-- 语义要点：
--   - 一个 skill = 元数据（slug / title / summary / kind / owner / 适用 Runner / 标签）
--     + **追加式不可变**的版本快照（`skill_versions`：Markdown 正文 + 示例引用 + 变更说明）；
--   - 生命周期：draft → published → deprecated；`published_version` 指向对 Agent 生效的版本。
--     追加新版本不会自动上线：新版先成为未发布候选，显式 `POST /skills/{id}/publish` 才切换；
--     `status=published` 且 `latest_version > published_version` 表示有未发布的新版本；
--   - Agent 只读已发布面（`GET /skills/published*`）只返回 `status = 'published'` 的
--     `published_version`；草稿 / 已废弃 / 未发布的新版本一律不可见；
--   - 不存在物理删除：废弃（deprecated）保留行与全部版本供审计；
--   - `seq` 是稳定序号（创建时 MAX+1，事务级 advisory lock 串行化），不重排、不复用；
--   - 读 viewer+ / 写 operator+（07 §2.3）；写操作与 `audit_log` 同事务
--     （`object_type = skill`）。

CREATE TABLE skills (
  id                   text PRIMARY KEY,                     -- sk_<unixNano>_<12hex>
  seq                  int  NOT NULL,                        -- 稳定序号（列表按它升序）
  slug                 text NOT NULL,                        -- 稳定检索键（小写字母/数字/连字符，创建后不可改）
  title                text NOT NULL,
  summary              text NOT NULL,
  kind                 text NOT NULL,                        -- runner | deploy | test-design | troubleshooting
  status               text NOT NULL DEFAULT 'draft',        -- draft | published | deprecated
  owner                text NOT NULL,                        -- 责任人或团队（自由文本）
  runners              jsonb NOT NULL DEFAULT '[]',          -- 适用的 Runner 名列表（text 数组形态的 jsonb）
  runner_version_range text,                                 -- 可选版本约束（如 ">=1.0.0 <2.0.0"；空 = 任意版本）
  tags                 jsonb NOT NULL DEFAULT '[]',          -- 场景 / 主题标签
  latest_version       int  NOT NULL DEFAULT 0,              -- 已追加的最大版本号（只增不减）
  published_version    int,                                  -- 当前对 Agent 生效的版本（未发布过 = NULL）
  published_by         text,
  published_at         timestamptz,
  deprecated_by        text,
  deprecated_at        timestamptz,
  deprecated_note      text,
  created_by           text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           text NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skills_seq_uq UNIQUE (seq),
  CONSTRAINT skills_slug_uq UNIQUE (slug),
  CONSTRAINT skills_seq_ck CHECK (seq >= 1),
  CONSTRAINT skills_slug_ck CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  CONSTRAINT skills_title_ck CHECK (btrim(title) <> '' AND length(title) <= 200),
  CONSTRAINT skills_summary_ck CHECK (btrim(summary) <> '' AND length(summary) <= 500),
  CONSTRAINT skills_kind_ck CHECK (kind IN ('runner', 'deploy', 'test-design', 'troubleshooting')),
  CONSTRAINT skills_status_ck CHECK (status IN ('draft', 'published', 'deprecated')),
  CONSTRAINT skills_owner_ck CHECK (btrim(owner) <> '' AND length(owner) <= 200),
  CONSTRAINT skills_runners_ck CHECK (jsonb_typeof(runners) = 'array'),
  CONSTRAINT skills_tags_ck CHECK (jsonb_typeof(tags) = 'array'),
  CONSTRAINT skills_runner_range_ck CHECK (runner_version_range IS NULL OR length(runner_version_range) <= 100),
  CONSTRAINT skills_latest_ck CHECK (latest_version >= 0),
  CONSTRAINT skills_published_version_ck CHECK (published_version IS NULL OR published_version >= 1),
  CONSTRAINT skills_deprecated_note_ck CHECK (deprecated_note IS NULL OR length(deprecated_note) <= 500)
);

CREATE INDEX skills_seq_idx ON skills (seq);
CREATE INDEX skills_runners_idx ON skills USING gin (runners);
CREATE INDEX skills_tags_idx ON skills USING gin (tags);

CREATE TABLE skill_versions (
  skill_id   text NOT NULL REFERENCES skills (id),           -- 不级联删除：版本不可删
  version    int  NOT NULL,                                  -- 条目内从 1 起递增
  content    text NOT NULL,                                  -- Markdown 正文（≤200 KiB）
  refs       jsonb NOT NULL DEFAULT '[]',                    -- [{kind, ref, label?}] 关联对象（不校验存在性）
  note       text,                                           -- 变更说明（可空，≤500 字节）
  sha256     text NOT NULL,                                  -- content 原文的 SHA-256 hex（可复现性核对）
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (skill_id, version),
  CONSTRAINT skill_versions_version_ck CHECK (version >= 1),
  CONSTRAINT skill_versions_content_ck CHECK (btrim(content) <> '' AND length(content) <= 204800),
  CONSTRAINT skill_versions_refs_ck CHECK (jsonb_typeof(refs) = 'array'),
  CONSTRAINT skill_versions_note_ck CHECK (note IS NULL OR length(note) <= 500)
);

-- 生效版本必须真实存在（published_version 为 NULL 时 MATCH SIMPLE 不检查）。
ALTER TABLE skills
  ADD CONSTRAINT skills_published_version_fk FOREIGN KEY (id, published_version)
  REFERENCES skill_versions (skill_id, version);
