-- 0013: runners.input_cardinality —— JSONL Runner 的记录数约束声明
--
-- runner.yaml 新增可选 `input_cardinality: single | multi`（仅 input_format: jsonl）：
--   * multi（缺省）：每个非空行是一条独立记录，全部交给 Runner 消费；
--   * single：最多只接受一条非空、非 `#` 注释的 JSON 对象记录（deploy/clean 等单次执行）。
-- 只是平台提交校验与 Web 编辑方式的声明，不改变 params.jsonl 文件协议。
-- 历史行默认回填 multi，保持既有语义。

ALTER TABLE runners ADD COLUMN IF NOT EXISTS input_cardinality text;
ALTER TABLE runners DROP CONSTRAINT IF EXISTS runners_input_cardinality_ck;
ALTER TABLE runners ADD CONSTRAINT runners_input_cardinality_ck
  CHECK (input_cardinality IS NULL OR input_cardinality IN ('single','multi'));
