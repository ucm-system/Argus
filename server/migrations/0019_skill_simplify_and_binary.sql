-- D-101：Skill 元数据收敛 + 附件支持二进制 + 去掉人为小限制。
--
-- 1) 删除 runner_version_range：Runner 可多选，单个全局版本范围无法表达，且 Skill 是建议性指南；
--    runners[] 是 Skill → Runner 的唯一关系来源。
-- 2) refs 移除 kind='runner'（与 runners[] 重复）：保留 deploy_yaml / issue / profile / dataset / url。
-- 3) skill_version_files.content 从 text 改为 bytea：附件可以是任意二进制文件（图片 / PDF / 压缩包…）；
--    存量文本按 UTF-8 转为 bytea，sha256 不变。附件大小只受平台单包技术上限（10 MiB）保护，
--    不再有 50 个文件 / 单文件 200 KiB / 整包 512 KiB 的业务限制。

ALTER TABLE skills DROP COLUMN runner_version_range;

UPDATE skill_versions v
   SET refs = COALESCE((
         SELECT jsonb_agg(elem)
           FROM jsonb_array_elements(v.refs) AS elem
          WHERE elem->>'kind' <> 'runner'
       ), '[]'::jsonb)
 WHERE v.refs @> '[{"kind":"runner"}]'::jsonb;

ALTER TABLE skill_version_files DROP CONSTRAINT IF EXISTS skill_version_files_content_ck;
ALTER TABLE skill_version_files
  ALTER COLUMN content TYPE bytea USING convert_to(content, 'UTF8');
ALTER TABLE skill_version_files
  ADD CONSTRAINT skill_version_files_content_ck CHECK (octet_length(content) <= 10485760);
