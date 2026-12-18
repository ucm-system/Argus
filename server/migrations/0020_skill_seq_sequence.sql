-- 0020：skills.seq 改用数据库序列，保证丢弃唯一草稿 Skill（物理删除行）后不会复用序号。
-- 既有行不动；序列从当前 MAX(seq)+1 开始（空表从 1 开始）。

CREATE SEQUENCE IF NOT EXISTS skills_seq_seq AS bigint;
SELECT setval('skills_seq_seq', COALESCE((SELECT MAX(seq) FROM skills), 0) + 1, false);
