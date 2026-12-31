"""Prebuilt static system prompt profiles for SWE-bench.

All profiles (including ``default``) append ``prompts/offline_rules.md`` so the
agent knows the rollout container has no external internet access, dependencies
are pre-installed, and it must not loop on ``pip install`` / ``pip download``
or timed-out commands (Issue #13).

For long-context KV-cache benchmarking, fixed tiers load checked-in static
markdown files from ``prompts/``:
  - ``default``: native mini-swe-agent prompt + offline rules
  - ``5k``:      + ``prompts/5k.md``  (~5K tokens)
  - ``10k``:     + ``prompts/10k.md`` (~10K tokens)
  - ``20k``:     + ``prompts/20k.md`` (~20K tokens)
  - ``30k``:     + ``prompts/30k.md`` (~30K tokens)
"""
from __future__ import annotations

import sys
from pathlib import Path
from typing import Callable

RUNNER_DIR = Path(__file__).resolve().parent
PROMPTS_DIR = RUNNER_DIR / "prompts"
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

PROMPT_PROFILE_TARGETS: dict[str, int] = {
    "default": 0,
    "5k": 5120,
    "10k": 10240,
    "20k": 20480,
    "30k": 30720,
}

_OFFLINE_RULES_FALLBACK = (
    "---\n"
    "# Offline Execution Environment Rules (MANDATORY)\n\n"
    "1. This container (/testbed) has NO internet access. All required packages are pre-installed.\n"
    "2. NEVER run `pip install`, `pip download`, `conda install`, `apt-get`, `git fetch`, or external network commands.\n"
    "3. If a command times out (rc=124) or fails due to offline/network errors, NEVER repeat the same command; "
    "inspect the local environment (`which python`, `pip list`, `ls /testbed`) instead.\n"
)


def _load_counter(tokenizer_path: str) -> Callable[[str], int]:
    if tokenizer_path:
        try:
            try:
                from perf_proxy.tokenizer import load_tokenizer_counter
            except ImportError:
                _local_proxy = RUNNER_DIR.parents[1] / "tools" / "swe-bench-perf-proxy"
                if str(_local_proxy) not in sys.path:
                    sys.path.insert(0, str(_local_proxy))
                from perf_proxy.tokenizer import load_tokenizer_counter

            counter = load_tokenizer_counter(tokenizer_path)
            if counter is not None:
                return counter
        except Exception:  # noqa: BLE001
            pass
    return lambda text: max(1, (len(text.encode("utf-8")) + 3) // 4) if text else 0


def _read_prompt_file(filename: str) -> str:
    path = PROMPTS_DIR / filename
    if not path.is_file():
        raise FileNotFoundError(f"预置提示词文件不存在：{path}")
    return path.read_text(encoding="utf-8").strip()


def load_offline_rules() -> str:
    path = PROMPTS_DIR / "offline_rules.md"
    if path.is_file():
        return path.read_text(encoding="utf-8").strip()
    return _OFFLINE_RULES_FALLBACK.strip()


def build_system_prompt(
    base_template: str,
    profile: str,
    *,
    tokenizer_path: str = "",
    prompt_seed: int = 0,
) -> tuple[str, int]:
    """Combine ``base_template``, offline rules, and the prebuilt static tier file."""
    tier = (profile or "default").strip().lower()
    if tier not in PROMPT_PROFILE_TARGETS:
        allowed = ", ".join(PROMPT_PROFILE_TARGETS)
        raise ValueError(f"prompt_profile 必须是 {allowed} 之一，得到 {profile!r}")

    parts: list[str] = [base_template.rstrip(), load_offline_rules()]
    if prompt_seed > 0:
        parts.append(f"Cache-Isolation-Seed: {prompt_seed}")
    if tier != "default":
        parts.append(_read_prompt_file(f"{tier}.md"))

    combined = "\n\n".join(p for p in parts if p)
    counter = _load_counter(tokenizer_path)
    return combined, counter(combined)
