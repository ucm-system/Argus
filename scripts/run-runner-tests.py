#!/usr/bin/env python3
"""Run every Runner's tests the way each Runner runs them: one process per test file.

Runner tests are scripts (top-level asserts + ``sys.exit``/``unittest.main()``) and the
runners share no package boundary: every runner has its own ``tests/`` and some a
``tool/``, so collecting them all from the repo root with pytest either finds nothing
(``collected 0 items``) or buries one runner's failure in another runner's output
(2026-12 audit P2-12).  One file per process also isolates environment variables and
temp directories.  Files are executed from the repo root (the invocation documented in
their headers) with ``<runner>`` and ``<runner>/tool`` on ``PYTHONPATH`` so vendored
``tool/tests`` files can import their siblings without editing upstream sources.

    python scripts/run-runner-tests.py                 # every runner that has tests
    python scripts/run-runner-tests.py aisbench-sla    # one runner

Exit code: 0 all passed, 1 something failed, 2 bad arguments.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNNERS = ROOT / "runners"
# 构建上下文（build/）与缓存目录不是测试源。
SKIP_PARTS = {"build", "node_modules", "__pycache__"}
# 个别 Runner 的模块在 import 期就校验运行环境：aisbench-prefix 的 tool/config.py 经
# prefix_env.parse_target() 要求有目标服务地址（容器里由 run.sh export AGP_URL 提供）。
# 这里给一个不会被连接的占位值，与 run.sh 的注入点一致，不改上游留档的测试文件。
TEST_ENV = {
    "aisbench-prefix": {"AGP_URL": "http://127.0.0.1:1"},
}


def list_tests(runner: Path) -> list[Path]:
    files = [p for p in runner.rglob("test_*.py") if p.is_file() and not SKIP_PARTS & set(p.parts)]
    return sorted(files)


def runners_with_tests() -> list[str]:
    return sorted(d.name for d in RUNNERS.iterdir() if d.is_dir() and list_tests(d))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("runner", nargs="?", help="只跑这一个 Runner（缺省 = 所有带测试的 Runner）")
    args = parser.parse_args()

    if args.runner:
        if not (RUNNERS / args.runner).is_dir():
            print(f"没有这个 Runner：runners/{args.runner}", file=sys.stderr)
            return 2
        names = [args.runner]
    else:
        names = runners_with_tests()

    env_base = dict(os.environ)
    # 结论是中文；Windows 控制台默认 GBK 会让子进程在 print 处崩掉。
    env_base["PYTHONIOENCODING"] = "utf-8"
    env_base["PYTHONDONTWRITEBYTECODE"] = "1"

    failed: list[str] = []
    passed = 0
    for name in names:
        print(f"== runners/{name}", flush=True)
        runner = RUNNERS / name
        # 只加本 Runner 的两层目录：更深的子包（如 tool/sla_tool）保持包内引用语义，
        # 且不同 Runner 之间同名模块（report/config）互不可见。
        env = dict(env_base)
        env.update(TEST_ENV.get(name, {}))
        env["PYTHONPATH"] = os.pathsep.join([str(runner / "tool"), str(runner)])
        if env_base.get("PYTHONPATH"):
            env["PYTHONPATH"] += os.pathsep + env_base["PYTHONPATH"]
        for test_file in list_tests(runner):
            started = time.time()
            proc = subprocess.run([sys.executable, str(test_file)], cwd=ROOT, env=env)
            elapsed = time.time() - started
            rel = test_file.relative_to(ROOT).as_posix()
            if proc.returncode == 0:
                passed += 1
                print(f"ok    {elapsed:6.1f}s {rel}", flush=True)
            else:
                failed.append(rel)
                print(f"FAIL  {elapsed:6.1f}s {rel} (exit {proc.returncode})", file=sys.stderr, flush=True)

    print(f"\nrunner tests: {passed} passed, {len(failed)} failed")
    for rel in failed:
        print(f"  FAILED {rel}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
