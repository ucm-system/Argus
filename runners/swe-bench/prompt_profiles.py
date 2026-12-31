"""Fixed-tier system prompt expansion for SWE-bench KV-cache benchmarking.

Supported tiers (``prompt_profile``):
  - ``default``: native mini-swe-agent system prompt (no expansion)
  - ``5k``:      ~5,120 tokens
  - ``10k``:     ~10,240 tokens
  - ``20k``:     ~20,480 tokens
  - ``30k``:     ~30,720 tokens

The expansion appends a deterministic, realistic software engineering reference
handbook *after* the native system template so the core bash-tool and
``COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT`` submission instructions remain at the
top and intact. When ``tokenizer_path`` is provided, token counts are calibrated
against the actual model tokenizer; otherwise a 4-chars/token heuristic is used.
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path
from typing import Callable

RUNNER_DIR = Path(__file__).resolve().parent
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

PROMPT_PROFILE_TARGETS: dict[str, int] = {
    "default": 0,
    "5k": 5120,
    "10k": 10240,
    "20k": 20480,
    "30k": 30720,
}

# Realistic, high-entropy engineering reference entries used to build a stable
# long shared prefix without degenerate repetition.
_TOPICS: tuple[tuple[str, str, str], ...] = (
    (
        "Repository Navigation & Search Hygiene",
        "Prefer targeted searches (`git grep -n`, `rg -n`, `find`) over recursive dumps of large trees. "
        "Before modifying any symbol, inspect all call sites, re-exports in `__init__.py`, and public API "
        "signatures so backwards-compatible keyword arguments and return types are preserved.",
        "Always check `git status` and `git diff --stat` before finalizing to ensure no stray untracked files, "
        "debug prints, or unrelated formatting changes remain in `/testbed`.",
    ),
    (
        "Minimal Reproduction & Test Isolation",
        "Write a focused reproduction command using the repository's native test runner (`pytest -q`, "
        "`python -m unittest`, or Django's `runtests.py`) before editing production files. Verify that the "
        "reproduction fails on the base commit with the exact exception or assertion described in the issue.",
        "After applying a fix, re-run both the new regression test and the surrounding test module to confirm "
        "no regressions were introduced in neighboring code paths.",
    ),
    (
        "Python Data Model & Edge Cases",
        "Watch carefully for mutable default arguments, subtle truthiness checks (`if x:` vs `if x is not None:`), "
        "NaN/Inf comparisons, empty iterables, generator exhaustion, and subclass `__eq__`/`__hash__` invariants. "
        "When refactoring comparison or serialization helpers, preserve exception types and error messages.",
        "Verify behavior across both scalar and container inputs, boundary indices (`0`, `-1`, `len(seq)`), "
        "unicode strings, and mixed numeric types (`int`, `float`, `Decimal`, `numpy` scalars).",
    ),
    (
        "Django ORM, Migrations & Query Compilation",
        "When debugging query generation, inspect `Query.sql_with_params()`, `WhereNode`, `ExpressionWrapper`, "
        "and backend-specific `as_sql()` implementations. Pay attention to alias deduplication, `GROUP BY` "
        "clauses, `Subquery`/`Exists` annotation references, and `NULL` ordering semantics.",
        "For migration autodetector or schema editor bugs, verify both forward and backward state transitions, "
        "field deconstruction stability, and database constraint naming across SQLite and PostgreSQL.",
    ),
    (
        "Astropy Units, Modeling & Coordinates",
        "Check `Quantity` unit propagation, `Model.evaluate` broadcasting rules, compound model separability "
        "matrices, and coordinate frame transformations. Ensure array shapes, masked values, and dtype "
        "preservation hold for 0-D scalars, 1-D arrays, and multi-dimensional inputs.",
        "Inspect FITS header card truncation, table column metadata cloning, and WCS axis ordering carefully "
        "when touching I/O or transformation pipelines.",
    ),
    (
        "SymPy Symbolic Manipulation & Assumptions",
        "Be mindful of canonical expression ordering, `Basic.func`/`Basic.args` immutability, assumption "
        "propagation (`is_real`, `is_positive`, `is_zero`, `is_finite`), and cache interactions (`@cacheit`). "
        "Never mutate cached tuples or rely on floating-point equality where exact rational arithmetic applies.",
        "Test edge cases including piecewise functions, unevaluated expressions (`evaluate=False`), "
        "infinite limits, matrix rank/determinant corner cases, and non-commutative symbols.",
    ),
    (
        "Scikit-Learn Estimators & Validation",
        "Follow estimator conventions: `__init__` must only store parameters without mutating them; learned "
        "attributes end with a trailing underscore; `check_is_fitted`, `validate_data`, and sample weight "
        "handling must work uniformly across dense NumPy arrays, sparse CSR/CSC matrices, and pandas DataFrames.",
        "Verify `clone(estimator)`, `get_params`/`set_params`, `pickle` round-trips, deterministic behavior "
        "under fixed `random_state`, and multi-output / multiclass shapes.",
    ),
    (
        "Matplotlib Rendering, Layout & Transforms",
        "Trace artist transforms (`transData`, `transAxes`, `transFigure`), bounding box computation during "
        "draw callbacks, and legend/colorbar layout engines. Avoid mutating shared rcParams or global figure "
        "state inside helper functions.",
        "Validate tick locators/formatters under log scales, inverted axes, empty datasets, and non-interactive "
        "Agg backends without requiring a display server.",
    ),
    (
        "Pytest Collection, Fixtures & Parametrization",
        "Inspect `conftest.py` scoping, fixture finalizer ordering, mark expression parsing, and assertion "
        "rewriting hooks. Keep changes isolated from unrelated plugin lifecycles and preserve exit codes.",
        "When testing CLI output or terminal reporting, check both verbose and quiet modes, color stripping, "
        "and tracebacks under `--tb=short` and `--tb=native`.",
    ),
    (
        "Sphinx Documentation & Autodoc Pipelines",
        "Examine docutils node trees, domain cross-reference resolution, type-annotation stringification "
        "(`from __future__ import annotations`), and incremental build environment pickling.",
        "Confirm HTML, LaTeX, and text builders handle missing references, overloaded signatures, and "
        "inherited members without emitting unexpected warnings.",
    ),
    (
        "Patch Quality & Diff Verification",
        "Keep patches concise, idiomatic, and strictly scoped to the root cause. Avoid duplicating logic "
        "already available in internal utility modules; prefer extending existing helpers cleanly.",
        "Before submitting, review the entire `git diff` line by line to confirm imports are sorted, "
        "dead code is removed, and every modified branch is exercised by tests.",
    ),
    (
        "Concurrency, Caching & State Isolation",
        "Audit module-level caches, thread-local storage, and lazily initialized singletons for re-entrancy "
        "and cross-test leakage. Prefer explicit context managers and deterministic cleanup in `finally` blocks.",
        "When touching subprocess or I/O wrappers, handle partial reads, UTF-8 decoding errors with replacement, "
        "timeouts, and explicit resource closure cleanly.",
    ),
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


def _make_section(index: int, seed: int) -> str:
    title, body1, body2 = _TOPICS[index % len(_TOPICS)]
    chapter = index // len(_TOPICS) + 1
    digest = hashlib.sha256(f"swe-bench-ref:{seed}:{index}".encode("utf-8")).hexdigest()[:12]
    return (
        f"## Section {index + 1}.{chapter}: {title} [ref-{digest}]\n"
        f"- Primary guideline ({index + 1}a): {body1}\n"
        f"- Verification checklist ({index + 1}b): {body2}\n"
        f"- Diagnostic note ({index + 1}c): Record exact module path, failing test identifier, "
        f"input boundary conditions, and invariant tag `{digest}` before editing implementation files.\n"
    )


def build_system_prompt(
    base_template: str,
    profile: str,
    *,
    tokenizer_path: str = "",
    prompt_seed: int = 0,
) -> tuple[str, int]:
    """Expand ``base_template`` to match ``profile`` and return ``(prompt, tokens)``."""
    tier = (profile or "default").strip().lower()
    if tier not in PROMPT_PROFILE_TARGETS:
        allowed = ", ".join(PROMPT_PROFILE_TARGETS)
        raise ValueError(f"prompt_profile 必须是 {allowed} 之一，得到 {profile!r}")
    counter = _load_counter(tokenizer_path)
    base_tokens = counter(base_template)
    target = PROMPT_PROFILE_TARGETS[tier]
    if target <= 0 or base_tokens >= target:
        return base_template, base_tokens

    salt_line = f"Cache-Isolation-Seed: {prompt_seed}\n" if prompt_seed > 0 else ""
    header = (
        "\n\n---\n"
        "# Engineering Reference Handbook (Read-Only Context)\n"
        "The following reference notes are provided as background engineering guidelines. "
        "Always prioritize the task instructions and submission format defined above.\n"
        + salt_line
        + "\n"
    )
    prefix = base_template + header
    sections: list[str] = []
    idx = 0
    # Grow exponentially in section count until we exceed target tokens.
    while counter(prefix + "\n".join(sections)) < target:
        step = max(1, min(32, (target - counter(prefix + "\n".join(sections))) // 80 + 1))
        for _ in range(step):
            sections.append(_make_section(idx, prompt_seed))
            idx += 1

    # Binary search on section count to get the largest prefix <= target.
    lo, hi = 0, len(sections)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if counter(prefix + "\n".join(sections[:mid])) <= target:
            lo = mid
        else:
            hi = mid - 1

    chosen = prefix + "\n".join(sections[:lo])
    # Fine-tune with words from the next section so we land close to target.
    if lo < len(sections):
        words = sections[lo].split(" ")
        w_lo, w_hi = 0, len(words)
        sep = "\n" if lo > 0 else ""
        while w_lo < w_hi:
            w_mid = (w_lo + w_hi + 1) // 2
            candidate = chosen + sep + " ".join(words[:w_mid])
            if counter(candidate) <= target:
                w_lo = w_mid
            else:
                w_hi = w_mid - 1
        if w_lo > 0:
            chosen = chosen + sep + " ".join(words[:w_lo])

    return chosen, counter(chosen)
