-- 0012_task_submitted_email_not_null.sql（issue #334 跟进修复）
--
-- 0011 把 tasks.submitted_email 加成可空列后，持久测试库的老行是 NULL——
-- Scan 进 string 字段会撞 "cannot scan NULL into *string"。本迁移：
--   1. 老行回填 ''（空 = 未登录过/历史任务，命名回落工号）；
--   2. SET NOT NULL（空串语义落库层兜底，Scan 永不撞 NULL）。
-- DEFAULT 不设：Insert 始终显式传该列（store.task_repo），DEFAULT 仅作保险。

UPDATE tasks SET submitted_email = '' WHERE submitted_email IS NULL;
ALTER TABLE tasks ALTER COLUMN submitted_email SET NOT NULL;
ALTER TABLE tasks ALTER COLUMN submitted_email SET DEFAULT '';
