-- 0011_user_email_slug.sql（issue #334：Pod 名用邮箱前缀标识，覆盖 runner 与 Genet 负载）
--
-- 1) user_profiles.email：登录成功时与 display_name 一起 upsert（auth.ProfileSink）；
--    只用于命名派生与审计，不进任何 API 响应（/users 仍只回 sub + display_name）。
-- 2) tasks.submitted_email：提交时快照提交者邮箱（api 层从会话注入）。
--    快照的理由（issue #334）：任务可能由「已存在的账号」提交但该账号从未在本平台
--    登录过（服务账号/Agent，user_profiles 查不到）；快照还保证「提交当时的身份」
--    不被后续改名影响——已提交任务的名字片段恒定，不随邮箱变更漂移。

ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS submitted_email text;
