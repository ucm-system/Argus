# CHANGELOG — swe-bench-eval

## 0.1.0

- 首个 PoC：薄 Runner 调用独立 `swe-bench-service`，支持 predictions 读取、幂等提交、轮询、取消传播、raw 结果/日志落盘与 Argus `result.json` 指标归一化。
- 支持 `max_parallel`、`timeout_seconds`、`poll_interval_seconds`、`request_timeout_seconds`、`download_logs`、`instance_ids` 可调参数。
- 附带 stdlib stub 服务与离线测试（不依赖集群/Docker）。

