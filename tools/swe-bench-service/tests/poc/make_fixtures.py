#!/usr/bin/env python3
"""Generate a synthetic Verified-schema dataset and predictions for the PoC.

This is NOT a claim about real SWE-bench scores. It exercises the exact service,
K8s Job flow, ConfigMap bundle, upstream TestSpec/log parser and grader paths on
a small offline instance image.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import pandas as pd

EVAL_SCRIPT = """#!/bin/bash
set -uxo pipefail
cd /testbed
: '>>>>> Start Test Output'
if [ -e /var/run/secrets/kubernetes.io/serviceaccount/token ]; then echo "K8S_SA_TOKEN_PRESENT=yes"; else echo "K8S_SA_TOKEN_PRESENT=no"; fi
if python3 -c 'import app; assert app.fixed()' >/dev/null 2>&1; then
  echo "PASSED tests/test_demo.py::test_fix"
else
  echo "FAILED tests/test_demo.py::test_fix"
fi
echo "PASSED tests/test_demo.py::test_keep"
: '>>>>> End Test Output'
"""

GOLD_PATCH = """diff --git a/app.py b/app.py
--- a/app.py
+++ b/app.py
@@ -1,2 +1,2 @@
 def fixed():
-    return False
+    return True
"""

WRONG_PATCH = """diff --git a/app.py b/app.py
--- a/app.py
+++ b/app.py
@@ -1,2 +1,3 @@
 def fixed():
     return False
+# still wrong
"""


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", default=".")
    args = parser.parse_args()
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    for i in range(1, 4):
        rows.append(
            {
                "instance_id": f"demo__repo-{i}",
                "repo": "demo/repo",
                "version": "1.0",
                "base_commit": "0" * 40,
                "environment_setup_commit": "0" * 40,
                "image": "swebench/sweb.eval.x86_64.demo_1776_repo-1:latest",
                "eval_script": EVAL_SCRIPT,
                "log_parser": "parse_log_pytest",
                "eval_type": "pass_and_fail",
                "FAIL_TO_PASS": ["tests/test_demo.py::test_fix"],
                "PASS_TO_PASS": ["tests/test_demo.py::test_keep"],
                "patch": GOLD_PATCH,
                "test_patch": "",
                "problem_statement": "Make app.fixed() return True.",
                "hints_text": "",
                "created_at": "2026-12-21T00:00:00Z",
                "difficulty": "<15 min fix",
            }
        )
    pd.DataFrame(rows).to_parquet(out / "synthetic-verified.parquet", index=False)
    predictions = [
        {"instance_id": "demo__repo-1", "model_name_or_path": "poc-gold", "model_patch": GOLD_PATCH},
        {"instance_id": "demo__repo-2", "model_name_or_path": "poc-wrong", "model_patch": WRONG_PATCH},
        {"instance_id": "demo__repo-3", "model_name_or_path": "poc-empty", "model_patch": ""},
    ]
    (out / "predictions.jsonl").write_text(
        "".join(json.dumps(item) + "\n" for item in predictions), encoding="utf-8"
    )
    print(out / "synthetic-verified.parquet")
    print(out / "predictions.jsonl")


if __name__ == "__main__":
    main()

