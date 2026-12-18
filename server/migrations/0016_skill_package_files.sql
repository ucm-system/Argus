-- 0016: Skill 库按 Agent Skills 规范升级为多文件包（D-93）
--
-- Agent Skills 规范（https://agentskills.io/specification）：一个 Skill 是目录，至少含
-- SKILL.md（YAML frontmatter + Markdown 正文），可选 scripts/、references/、assets/ 与其他文件。
-- 本次迁移：
--   1) 把 slug 的 CHECK 收紧到规范的 name 约束（1–64 位小写字母/数字/连字符，无首尾连字符、无连续连字符）；
--   2) 给历史版本 content 补齐规范 frontmatter（name=slug、description=summary、metadata 带 owner/kind），
--      并重算 sha256——存量 Skill 不需要人工重写就能通过规范校验；
--   3) 新增 skill_version_files 表存附加文本文件（scripts/ / references/ / assets/ …），
--      SKILL.md 本身仍存 skill_versions.content（向后兼容 content 字段）。

ALTER TABLE skills DROP CONSTRAINT skills_slug_ck;
ALTER TABLE skills
  ADD CONSTRAINT skills_slug_ck
  CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 64);

WITH fixed AS (
  SELECT v.skill_id,
         v.version,
         E'---\nname: ' || s.slug ||
         E'\ndescription: ' || to_json(s.summary)::text ||
         E'\nmetadata:\n  argus_owner: ' || to_json(s.owner)::text ||
         E'\n  argus_kind: ' || to_json(s.kind)::text ||
         E'\n---\n\n' || v.content AS new_content
    FROM skill_versions v
    JOIN skills s ON s.id = v.skill_id
   WHERE v.content !~ '^---'
)
UPDATE skill_versions v
   SET content = fixed.new_content,
       sha256 = encode(sha256(convert_to(fixed.new_content, 'UTF8')), 'hex')
  FROM fixed
 WHERE v.skill_id = fixed.skill_id
   AND v.version = fixed.version;

CREATE TABLE skill_version_files (
  skill_id text NOT NULL,
  version  int  NOT NULL,
  path     text NOT NULL,                   -- 相对 Skill 根目录（scripts/foo.py、references/REFERENCE.md …）
  content  text NOT NULL,                   -- UTF-8 文本（脚本 / 引用 / 模板 / 数据）
  sha256   text NOT NULL,                   -- content 原文 SHA-256 hex
  PRIMARY KEY (skill_id, version, path),
  CONSTRAINT skill_version_files_version_fk FOREIGN KEY (skill_id, version)
    REFERENCES skill_versions (skill_id, version),
  CONSTRAINT skill_version_files_path_ck CHECK (path <> 'SKILL.md' AND btrim(path) <> '' AND length(path) <= 255),
  CONSTRAINT skill_version_files_content_ck CHECK (length(content) <= 204800)
);
