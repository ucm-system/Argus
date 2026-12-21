"""Regression: litellm must not print its provider-list banner to Runner logs."""
from __future__ import annotations

import contextlib
import io
import sys
import unittest
from pathlib import Path

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import litellm
import streaming_model  # noqa: F401  (import sets suppress_debug_info)


class LitellmBannerTests(unittest.TestCase):
    def test_provider_list_banner_is_suppressed(self) -> None:
        self.assertTrue(litellm.suppress_debug_info)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            try:
                litellm.get_llm_provider("unprefixed-model", api_base="http://127.0.0.1:9/v1")
            except Exception:
                pass
        self.assertNotIn("Provider List:", buf.getvalue())


if __name__ == "__main__":
    unittest.main()

