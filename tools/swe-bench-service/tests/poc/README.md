# SWE-bench service PoC（合成 Verified-schema 实例）

用途：在没有真实 SWE-bench 大镜像（或被镜像站限流）时，验证**完整链路**：
`swe-bench-eval` Runner → `swe-bench-service` HTTP API → K8s API → 每实例 Job/Pod → ConfigMap bundle → 实例执行 → 服务调用上游 parser 判分 → Runner 产物。

**不是** SWE-bench 真实得分复现；真实 Verified 对拍见根目录服务 README 的“已知限制”。

## 组成

- `Dockerfile.instance` + `app.py`：仿 SWE-bench 实例环境（`/testbed` git 仓、bash/python/git），故意使用缓存完整的 `quay.io/podman/stable` 作为 base 以离线构建。
- `make_fixtures.py`：生成 3 行 Verified-schema parquet（`image`、`eval_script`、`log_parser=parse_log_pytest` 等）和 3 条预测（gold、错误补丁、空补丁）。
- 服务端 `Grader` 使用固定上游 commit `02e7a74ffd0b707aab73d203fe87bdc7c76afc8e` 的真实 `make_test_spec` / `get_eval_report`，不是测试里的 fake grader。

## 通用步骤（Linux/WSL/kind 示例）

```bash
TMP=$(mktemp -d)
python tools/swe-bench-service/tests/poc/make_fixtures.py --out-dir "$TMP"

# 1) 构建合成实例镜像，模拟 Harbor 前缀重写后的引用
docker build -f tools/swe-bench-service/tests/poc/Dockerfile.instance \
  -t harbor.local/poc/swebench/sweb.eval.x86_64.demo_1776_repo-1:latest \
  tools/swe-bench-service/tests/poc
docker save harbor.local/poc/swebench/sweb.eval.x86_64.demo_1776_repo-1:latest -o "$TMP/instance.tar"
# 把 tar 导入目标 kind 节点的 k8s.io containerd namespace，例如：
# docker exec -i <kind-worker> sh -c 'cat > /tmp/instance.tar' < "$TMP/instance.tar"
# docker exec <kind-worker> sh -c \
#   'ctr -n k8s.io images import /tmp/instance.tar && rm -f /tmp/instance.tar'

# 2) 创建 argus-swe namespace/RBAC（deploy/rbac.yaml），启动 host 上的服务（见服务 README），
#    关键环境变量示例：
# SWEBENCH_IMAGE_PREFIX=harbor.local/poc/
# SWEBENCH_DATASET_NAME=SWE-bench_Verified SWEBENCH_DATASET_REVISION=poc-synthetic-1
# SWEBENCH_DATASET_PATH=$TMP/synthetic-verified.parquet
# SWEBENCH_WORKER_NODE_SELECTOR='{"kubernetes.io/hostname":"<worker-node>"}'
# SWEBENCH_WORKER_TOLERATIONS_JSON='[{"key":"genet.io/non-shared-pool","operator":"Equal","value":"true","effect":"NoSchedule"}]'
# （worker toleration 按集群实际 taint 调整；host 运行时 PYTHONPATH 需包含上游 swebench 源码）

# 3) 运行 Runner（见 runners/swe-bench-eval/README.md）
cat > "$TMP/params.jsonl" <<EOF
{"predictions_path":"$TMP/predictions.jsonl","dataset":"SWE-bench_Verified","dataset_revision":"poc-synthetic-1","max_parallel":2,"timeout_seconds":90,"poll_interval_seconds":1}
EOF
AG_OUTPUT_DIR="$TMP/out" AG_TASK_ID=t-poc AG_ATTEMPT=1 AG_RUNNER_SEQ=1 \
AG_SWE_BENCH_SERVICE_URL=http://127.0.0.1:18080 SWE_BENCH_SERVICE_TOKEN=<token> \
python runners/swe-bench-eval/run_swe_bench_eval.py --params-file "$TMP/params.jsonl"
```

预期：

- `result.json.status=succeeded`，`workload.resolved_instances=1`、`unresolved_instances=1`、`empty_patch_instances=1`；
- `raw/results.json`：`resolved_ids=["demo__repo-1"]`、`unresolved_ids=["demo__repo-2"]`、`empty_patch_ids=["demo__repo-3"]`；
- `raw/logs/demo__repo-1.log` 含 `Applied patch app.py cleanly`、`PASSED tests/test_demo.py::test_fix`、`K8S_SA_TOKEN_PRESENT=no`；
- 评测终态后 `kubectl -n argus-swe get jobs,pods` 为空。

本次实际执行得到上述结果（2026-12-21）；真实 SWE-bench 镜像 gold 对拍因匿名镜像站限流未完成。

