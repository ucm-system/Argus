-- D-99：部署 YAML 库草稿版本可原地修改 / 丢弃（与 Skill 库 D-97 对齐）。
--
--   * latest_version 且 locked = false（从未发布过）→ 可 PUT 原地替换 yaml / note；
--   * 发布（POST .../publish）过的版本永久 locked = true；回滚发布不会解锁；
--   * 丢弃（DELETE .../versions/{version}）只允许最新且未发布过的版本：
--       - latest_version > 1：删除该候选版本并把 latest_version 回到 N-1；
--       - latest_version = 1：丢弃唯一个草稿版本 = 归档整个条目（保存行与版本用于审计，列表不再显示）。
-- 存量回填：已发布过的条目的全部既有版本保守锁定（无法从旧数据精确区分曾发布版本）；
-- 之后追加的新版本仍从未锁定开始，可编辑 / 丢弃。
ALTER TABLE deploy_yaml_versions ADD COLUMN locked boolean NOT NULL DEFAULT false;

UPDATE deploy_yaml_versions v
   SET locked = true
  FROM deploy_yaml_entries e
 WHERE e.id = v.entry_id
   AND e.published_version IS NOT NULL;
