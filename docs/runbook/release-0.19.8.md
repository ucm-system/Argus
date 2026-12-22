# Argus v0.19.8

主题：**aisbench-prefix Runner 支持分离式运行（只预热 / 只命中阶段），强化 seed 隔离与前缀缓存命中保证，并重写 Runner 文档。**

## 镜像

- 平台/Chart **0.19.8**；`swe-bench-service:0.19.8`（与 0.19.7 代码相同，随平台版本同步发布）。
- Runner `aisbench-prefix` **0.3.2 → 0.3.3**（`ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.3.3`）。
- 其它 Runner 版本不变：`swe-bench` 0.5.7、`agentx` 1.0.25、`aisbench-acc` 3.0.4、`aisbench-perf` 3.0.4、`aisbench-sla` 0.8.7、`endpoint-probe` 1.0.9、`evalscope-acc` 1.0.1、`exist-deploy` 1.0.9、`genet-clean` 1.0.8、`genet-deploy` 1.0.24、`mock-deploy` 1.2.11、`sleep` 1.0.2。
- 完整镜像清单以 GitHub Release v0.19.8 的「镜像清单」段为准，digest 不手改。

## 主要变更

### aisbench-prefix 0.3.3：分离式运行

- 新增 `dataset_type: "prefix_cache_warmup"`：只执行预热阶段，发送前缀数据集，把公共前缀灌入目标服务 KV cache。
- 新增 `dataset_type: "prefix_cache_hit"`：只执行第二阶段，发送完整数据集，测量延迟、吞吐与前缀缓存命中率。
- 两次运行使用相同的 `seed`、`seed_per_point`、负载口径与 `concurrency` 顺序时，对应并发点派生出的 seed 相同、生成的数据集逐字节一致，第二阶段可以命中第一阶段的预热结果。两个模式既可作为两个独立 runner 条目执行，也可写在同一个 JSONL 文件的两行中。
- 分离式模式按组内并发点序号派生 seed（`seed + 点序号`）；原有 `prefix_cache` / `normal` 仍按全局点序号，保持多组之间不重号。

### 同 seed 命中与跨 seed 隔离

- 每个公共前缀最前面插入由 `(seed, prefix 序号)` 决定的随机盐：同 seed 同 prefix 序号前缀一致；不同 seed 从首字符起就不同，即使挑到同一条 GSM8K 题目也不会跨 seed 命中。
- 每个请求前缀后的 3-token 标记保证行间唯一，避免同 seed 内命中其他请求的非前缀部分。
- 预热阶段发送的前缀文件就是第二阶段完整数据集每一行的字面开头，保证分离式 warmup/hit 可对上。

### 输出与文档

- 仅预热任务的 `result.json` 正常输出 `phase=prefix` 指标；`result.html` 在无 full 阶段时回退展示 prefix 阶段数据，并说明本次只运行预热。
- 重写 `runners/aisbench-prefix/README.md`，按分离式运行、seed 原理、参数、命中率采集、产物、资源限制、本地测试组织；`runner.yaml` placeholder 改为 warmup + hit 示例。
- 更新 `CHANGELOG.md`、`tool/VENDORED.md`；版本号与镜像 tag 同步升到 0.3.3。

## 验证

- aisbench-prefix Python 单测：57 条通过（含数据集确定性、seed 盐与唯一 marker、summarize warmup 模式）。
- 离线全链路冒烟：`PASS=110 FAIL=0`（新增分离式 warmup/hit、同 seed 数据集一致、点位 seed 对齐、跨 seed 前缀不同等断言）。
- Runner manifest 注册表 Go 测试通过；`run.sh` / 测试脚本 shell 语法检查、Python 语法检查与 `git diff --check` 通过。
- 离线冒烟使用桩 ais_bench 与 mock 服务，不验证真实模型性能数字。

## 升级注意

- 升级 Chart 到 **0.19.8**；使用分离式运行时 Runner 镜像需更新到 `aisbench-prefix:0.3.3`。
- 无需数据库迁移；平台 API、控制面与其它 Runner 行为无变化。
- `aisbench-prefix` 的 `prefix_cache` / `normal` 接口保持兼容，但数据集前缀现在包含 seed 盐（同一 seed 在不同 Runner 版本间生成的数据不再逐字节一致）；跨版本对比请固定同一 Runner 版本。
- 分离式两次运行必须打到同一个服务实例，并保持 `input_len`、`output_len`、`data_num`、`repeat_rate`、`prefix_num`、`dp`、`seed`、`seed_per_point` 与 `concurrency` 顺序一致；`seed: 0` 为纯随机，不能用于配对。
