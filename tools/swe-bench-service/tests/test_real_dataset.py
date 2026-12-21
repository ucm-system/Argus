"""Optional integration check against the real pinned SWE-bench Verified snapshot.

Run with:
  SWEBENCH_TEST_DATASET=/path/to/test-00000-of-00001.parquet \
  PYTHONPATH=tools/swe-bench-service:/path/to/pinned/SWE-bench \
  python -m unittest tools/swe-bench-service/tests/test_real_dataset.py -v
"""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from swebench_service.dataset import DatasetRegistry  # noqa: E402
from swebench_service.grader import Grader  # noqa: E402

REVISION = "78f471bf655a3137b2e8a75af1501690ec009ec3"


@unittest.skipUnless(os.environ.get("SWEBENCH_TEST_DATASET"), "set SWEBENCH_TEST_DATASET to the real parquet")
class RealDatasetTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.registry = DatasetRegistry(os.environ["SWEBENCH_TEST_DATASET"], "SWE-bench_Verified", REVISION)
        cls.grader = Grader()

    def test_verified_snapshot_shape(self):
        self.assertEqual(len(self.registry), 500)
        self.assertEqual(len(set(self.registry.ids)), 500)
        sample = self.registry.get("astropy__astropy-12907")
        self.assertEqual(sample["image"], "swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest")
        self.assertEqual(sample["log_parser"], "parse_log_astropy")
        self.assertIn("pytest -rA astropy/modeling/tests/test_separable.py", sample["eval_script"])

    def test_upstream_make_test_spec_works_for_real_instance(self):
        inst = self.registry.get("astropy__astropy-12907")
        spec = self.grader.make_test_spec(inst)
        self.assertEqual(spec.image, inst["image"])
        script = self.grader.eval_script(inst)
        self.assertIn(">>>>> Start Test Output", script)
        self.assertIn(">>>>> End Test Output", script)
        self.assertIn(">>>>> Test Exit Code", script)


if __name__ == "__main__":
    unittest.main()

