-- 0010_user_profiles.sql（issue #322：身份继续用工号，UI 展示 IdP 姓名）
--
-- 只做展示，不参与鉴权：sub 仍是 IdP 工号（与 tasks.submitted_by 去掉 user: 前缀后
-- 同值），display_name 是 IdP 给的姓名。写入点 = 登录成功时 upsert（auth.Config
-- .ProfileSink 回调注入，auth 包不碰 SQL）；读取点 = GET /api/v1/users（viewer+）。
-- 不做历史回填：老任务提交人等当事人下次登录自然补齐。

CREATE TABLE IF NOT EXISTS user_profiles (
  sub          text PRIMARY KEY,
  display_name text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_profiles_sub_ck  CHECK (btrim(sub) <> ''),
  CONSTRAINT user_profiles_name_ck CHECK (btrim(display_name) <> '' AND length(display_name) <= 200)
);
