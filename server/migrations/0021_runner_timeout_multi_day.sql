-- 0021: allow multi-day Runner timeouts (SWE-bench 500-instance tasks can run for days).
-- Default AG_RUNNER_TIMEOUT is 7 days; AG_RUNNER_TIMEOUT_MAX is 30 days.
ALTER TABLE task_runners DROP CONSTRAINT IF EXISTS task_runners_timeout_seconds_check;
ALTER TABLE task_runners ADD CONSTRAINT task_runners_timeout_seconds_check
  CHECK (timeout_seconds > 0 AND timeout_seconds <= 2592000);
