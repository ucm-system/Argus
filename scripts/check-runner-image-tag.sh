#!/bin/bash
# =============================================================================
# Runner 发布一致性断言（issue #309）：runners/*/runner.yaml 的 image tag 后缀
# 必须等于同文件的 version。
#
# 为什么：runner.yaml 有两条互不相交的线——
#   * release.yml/runner.yml 构建/打 tag 用 **version** 字段；
#   * 注册表（DB 里 tasks 实际拉的镜像）用 **image** 字段（imagePrefixMap 只改前缀）。
# 1.0.12 发版时 version 抬了、image 行漏了 → 构建的镜像是对的（:1.0.12），DB 注册的
# 镜像却是旧的（:1.0.11）→ 「修复静默不生效」，现场排查半天。CI 在 PR（runners/**）
# 与发版 discover 阶段各拦一次，让这类失配在最便宜的位置爆炸。
#
# 范围：断言 image tag == version（全部 runner 通用）；genet-deploy 另断言 run.sh 的
# VERSION= 与 runner.yaml version 一致（它在启动 / 诊断日志里打印这个版本号，漂移了会
# 误导排障）。其余 runner 的 run.sh VERSION 语义不一，不做统一断言。
# =============================================================================
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

fail=0
for f in runners/*/runner.yaml; do
  name="$(dirname "$f" | xargs basename)"
  ver="$(sed -n 's/^version:[[:space:]]*//p' "$f" | head -n1 | tr -d '"[:space:]')"
  img="$(sed -n 's/^image:[[:space:]]*//p' "$f" | head -n1 | tr -d '"[:space:]')"
  if [ -z "${ver}" ] || [ -z "${img}" ]; then
    echo "FAIL ${name}: runner.yaml 顶层 version/image 解析失败（${f}）"
    fail=1
    continue
  fi
  tag="${img##*:}"
  if [ "${tag}" != "${ver}" ]; then
    echo "FAIL ${name}: runner.yaml image tag=${tag} != version=${ver}（${f}；issue #309：构建用 version、注册用 image，两条线必须一致）"
    fail=1
  else
    echo "OK   ${name}: image tag == version == ${ver}"
  fi
  if [ "${name}" = "genet-deploy" ]; then
    sh_ver="$(sed -n 's/^VERSION="\([^"]*\)".*/\1/p' "runners/${name}/run.sh" | head -n1)"
    if [ "${sh_ver}" != "${ver}" ]; then
      echo "FAIL ${name}: run.sh VERSION=${sh_ver:-<空>} != runner.yaml version=${ver}（runners/${name}/run.sh；启动日志会打印错误版本）"
      fail=1
    else
      echo "OK   ${name}: run.sh VERSION == version == ${ver}"
    fi
  fi
done
exit ${fail}
