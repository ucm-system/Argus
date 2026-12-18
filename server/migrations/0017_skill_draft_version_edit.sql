-- D-97：Skill 草稿版本可原地修改（只允许最新且从未发布过的版本）。
--
-- 背景：D-91/D-93 的版本是追加式不可变的；但草稿 / 未发布候选在发布前需要能直接修改
-- SKILL.md / 附件，而不是被迫为改错字追加新版本。语义变成：
--   * 最新版本（latest_version）且 locked = false → 允许 PUT 原地替换；
--   * 发布（POST .../publish）过的版本永久 locked = true，之后任何编辑都只能追加新版本；
--   * 回滚发布旧版本不会解锁曾经发布过的版本；历史版本号与内容始终不可变。
--
-- 存量回填：已发布过的 Skill 不可区分“哪些旧版本曾发布过”（publish 允许回滚），保守地把
-- 当前 published_version 非空的 Skill 的全部既有版本标为 locked；之后追加的新版本仍会被解锁。
ALTER TABLE skill_versions ADD COLUMN locked boolean NOT NULL DEFAULT false;

UPDATE skill_versions v
   SET locked = true
  FROM skills s
 WHERE s.id = v.skill_id
   AND s.published_version IS NOT NULL;
