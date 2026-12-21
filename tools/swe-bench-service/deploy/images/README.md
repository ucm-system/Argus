# 离线镜像清单（SWE-bench 独立服务 + Runner）

范围：在已有 Argus 部署之外，启用 `swe-bench-service` + `swe-bench-eval` + `swe-bench-agent` + `swe-bench-perf-proxy` 需要的全部镜像。**不新增**数据库、Prometheus、Redis、Nginx 等基础镜像；较小的 SWE-bench Verified parquet（约 6.3 MB）已内置进 service 与 agent Runner 镜像，见第 4 节。

## 1. 清单文件

| 文件 | 内容 |
|---|---|
| [`verified-images.source.txt`](verified-images.source.txt) | 500 个 SWE-bench Verified 实例镜像的**源引用**（每行一个，便于 `skopeo`/`crane` 循环同步） |
| [`verified-images.target.txt`](verified-images.target.txt) | 同样 500 个镜像在内网镜像仓的**目标引用**（默认前缀 `registry.example.internal/`，替换为你的前缀） |
| [`verified-images.csv`](verified-images.csv) | `instance_id, source_image, target_image` 映射，共 500 行 |
| [`verified-images.json`](verified-images.json) | 结构化 manifest：数据集 revision、parquet sha256、500 条映射 |
| [`extra-images.txt`](extra-images.txt) | 构建基础镜像、需要自建推送的 4 个交付镜像、PoC 可选镜像说明 |
| [`delivery-images.txt`](delivery-images.txt) | 4 个需由本仓构建并推送的交付镜像目标（每行一个） |

这 500 个引用来自固定的新版 Verified parquet（`SWE-bench/SWE-bench_Verified`，revision `78f471bf655a3137b2e8a75af1501690ec009ec3`，sha256 `030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25`），不是手工抄的列表。重新生成：

```bash
python tools/swe-bench-service/scripts/generate_image_list.py \
  --dataset /path/to/test-00000-of-00001.parquet \
  --target-prefix registry.example.internal/
```

## 2. 三类镜像

### A. 500 个 SWE-bench Verified 实例镜像（运行必需）

源引用形如：

```text
swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest
```

按当前 500 条数据集行，目标为：

```text
registry.example.internal/swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest
```

目标路径必须保持 `<HARBOR_PREFIX>/swebench/<原镜像名>:<tag>`（Harbor pull-through proxy cache，或导入时按此路径建仓）。服务运行时只需配置：

```yaml
SWEBENCH_IMAGE_PREFIX: "registry.example.internal/"
```

镜像站实测体量（2026-12-21，488/500 个 manifest 可读，12 个 sympy 被匿名限流）：压缩层合计 606.3GiB；中位 1.16GB、p90 1.93GB、最大 3.17GB；按均值外推 500 个约 **621GiB 压缩体积**（解压/节点缓存更大）。请据此规划 Harbor 与节点缓存。

> `:latest` 是可变 tag。同步时建议记录每个镜像的 manifest digest，并在生产把引用钉到 digest；当前 PoC 服务只做前缀重写，不自动改写 tag。匿名公网镜像站有 429 限流，应使用认证镜像代理或预先离线导入内网 Harbor。

### B. 构建基础镜像（只有在离线环境里**重新构建**镜像时才需要）

```text
python:3.11-slim-bookworm
```

四个 Dockerfile（service、eval Runner、agent Runner、perf-proxy）都使用它作为基础镜像。如果 CI 在外网/预构建环境完成构建，再把最终镜像推到 Harbor，则离线环境**不需要**此基础镜像。

离线重新构建还需要（不是镜像，但会影响构建）：

- `tools/swe-bench-service/Dockerfile` 构建时从 PyPI 安装 Python 包（`requirements.txt`），并从 GitHub 下载固定 SWE-bench 源码归档 `02e7a74ffd0b707aab73d203fe87bdc7c76afc8e`；纯离线需准备 pip wheelhouse/内部 PyPI 代理和该源码归档，并修改构建参数。
- 构建阶段 `apt-get install ca-certificates curl` 需要 Debian 包镜像或预置镜像层。
- 最省事的离线路径：**在可联网的构建机完成构建，只把下面四个最终镜像同步进 Harbor**。

### C. 需要由本仓构建并推送到 Harbor 的交付镜像（4 个）

| 组件 | Dockerfile / 构建上下文 | 建议 Harbor 目标（按你的项目调整） |
|---|---|---|
| `swe-bench-service` | `tools/swe-bench-service/Dockerfile`，上下文 `tools/swe-bench-service` | `harbor.internal/ucm-system/argus-swe-bench-service:0.18.0` |
| `swe-bench-eval` Runner | `runners/swe-bench-eval/build/Dockerfile`，上下文 `runners/swe-bench-eval` | `harbor.internal/ucm-system/argus-runner-swe-bench-eval:0.1.0` |
| `swe-bench-agent` Runner | `runners/swe-bench-agent/build/Dockerfile`，上下文 `runners/swe-bench-agent` | `harbor.internal/ucm-system/argus-runner-swe-bench-agent:0.1.0` |
| `swe-bench-perf-proxy` | `tools/swe-bench-perf-proxy/Dockerfile`，上下文 `tools/swe-bench-perf-proxy` | `harbor.internal/ucm-system/argus-swe-bench-perf-proxy:0.18.0` |

同步/部署时要同步修改：

- `tools/swe-bench-service/deploy/deployment.yaml` 的 `image:` 指向 service 内网镜像（生产用 digest）；
- Argus 的 runner 镜像覆盖配置（`runners.imageOverrides`）把 `ghcr.io/ucm-system/argus-runner-swe-bench-eval:0.1.0` 指到内网 Runner 镜像。

### D. 可选：仅合成 PoC 使用

```text
quay.io/podman/stable:latest
```

这是 `tools/swe-bench-service/tests/poc/Dockerfile.instance` 的 base（本机缓存已有，离线可构建合成实例）；**生产真实 SWE-bench 评测不需要它**。

## 3. 同步命令示例

使用 `skopeo`（推荐保留 digest/多架构信息；这些 Verified 实例是 linux/amd64 单架构）：

```bash
# 示例：把源列表同步到内网 Harbor；认证由部署方配置
export SRC_PREFIX=""                    # 源列表已经是完整源引用；若用镜像站可改为 docker.1ms.run/
export DST_PREFIX="registry.example.internal/"
while IFS= read -r src; do
  [ -z "$src" ] && continue
  dst="${DST_PREFIX}${src}"
  skopeo copy --retry-times 5 "docker://${SRC_PREFIX}${src}" "docker://${dst}"
done < tools/swe-bench-service/deploy/images/verified-images.source.txt
```

> `skopeo copy` 的源端如果走公网镜像站，把 `SRC_PREFIX` 设为镜像站 host 前缀；认证与 CA 按内网 Harbor 配置。也可用 `crane copy` 或 Harbor proxy cache（在 Harbor 中配置上游后直接按目标路径拉取）。以上命令是操作示例，本次会话没有实际对 500 个镜像执行同步。

## 4. 数据集与离线必需文件

| 文件 | 用途 | 校验 |
|---|---|---|
| `SWE-bench_Verified` parquet（新 schema） | **已内置**进 `swe-bench-service` 与 `swe-bench-agent` 镜像（`/data/` 与 `/runner/data/swe-bench-verified.parquet`）；仅在需要覆盖内置数据时另行挂载 | revision `78f471bf655a3137b2e8a75af1501690ec009ec3`；6,304,616 字节；sha256 `030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25` |
| predictions JSONL | 每次评测的模型补丁 | 用户提供；按 Task 挂载 |
| 服务配置 Secret | `SWEBENCH_SERVICE_TOKEN` | 部署方生成 |

从 `hf-mirror.com` 取数据集的示例：

```bash
curl -fL --retry 5 \
  https://hf-mirror.com/datasets/SWE-bench/SWE-bench_Verified/resolve/78f471bf655a3137b2e8a75af1501690ec009ec3/data/test-00000-of-00001.parquet \
  -o swe-bench-verified.parquet
```

## 5. 最少需要同步的数量

- **运行必需**：500 个 Verified 实例镜像 + 4 个本仓构建的交付镜像 = **504 个运行时镜像**（另加已有 Argus 基础设施镜像，不在本清单内）。
- **若在离线环境重建**：再加 1 个 `python:3.11-slim-bookworm` 基础镜像，以及内部 pip/apt/GitHub 源码归档。
- **可选 PoC**：`quay.io/podman/stable:latest`（仅合成测试）。
