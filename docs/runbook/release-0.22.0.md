# v0.22.0 发布说明

## 主题

1. **全面脱敏并启用全新公开仓库 `ucm-system/Argus`**：清除历史与代码中的内网域名、IP、工号、本机路径与个人提交邮箱；将 `sweBenchService.imagePrefix` 默认值改为空字符串 `""`，内网基础设施统一通过部署侧 `values-<env>.yaml` 注入。
2. **四个 AISBench Runner 升级至 Python 3.12 与 `v3.1-20261217-master`**：统一基于 `python:3.12-slim-bookworm` 多架构基础镜像，固定上游 commit SHA `df22552cc9e5981b036d8af267c09f6fb7c53c50` 安装。
3. **`aisbench-prefix` 增强**：合入 UCM 分层命中率、MemCache / Mooncake 存储层命中率、`GSM8K-10k.jsonl` 题库扩容以及 `prefix_num` 超题库复用策略（`0.4.1`）。

## Runner 版本变化

| Runner | 版本变化 | `image` tag | 说明 |
|---|---|---|---|
| `aisbench-acc` | `3.1.1` → **`3.2.0`** | `ghcr.io/ucm-system/argus-runner-aisbench-acc:3.2.0` | Python 3.12 + AISBench `v3.1-20261217-master` |
| `aisbench-perf` | `3.0.4` → **`3.1.0`** | `ghcr.io/ucm-system/argus-runner-aisbench-perf:3.1.0` | Python 3.12 + AISBench `v3.1-20261217-master` |
| `aisbench-prefix` | `0.3.5` → **`0.4.1`** | `ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.4.1` | Python 3.12 + AISBench `v3.1-20261217-master`；UCM/MemCache/Mooncake 分层命中率；`GSM8K-10k.jsonl` 与超题库复用 |
| `aisbench-sla` | `0.8.7` → **`0.9.0`** | `ghcr.io/ucm-system/argus-runner-aisbench-sla:0.9.0` | Python 3.12 + AISBench `v3.1-20261217-master` |

> 完整平台与 Runner 镜像清单（含实测 index digest）由 `.github/workflows/release.yml` 自动写入 GitHub Release。

## 升级注意（必读）

- **唯一影响部署默认值的变更**：`sweBenchService.imagePrefix`（及 `SWEBENCH_IMAGE_PREFIX`、`runners/swe-bench` 默认值）由内网前缀改为空字符串 `""`。
  - 若启用 `sweBenchService.enabled: true` 且集群从内网镜像仓拉取 SWE-bench 实例镜像，请在私有 `values-<env>.yaml` 中显式设置：
    ```yaml
    sweBenchService:
      imagePrefix: "<你的内网-registry>/"   # 末尾保留 /
    ```
- 其它内网设施（`runners.imagePrefixMap`、`mockLlm.image.repository`、`genet.baseURL`、`observe.genet.url`、`oidc.*`、`ingress.hosts`）继续通过私有 `values-<env>.yaml` 注入。
