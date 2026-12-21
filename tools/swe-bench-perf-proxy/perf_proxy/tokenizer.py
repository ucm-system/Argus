"""Optional local tokenizer fallback for missing model API usage."""
from __future__ import annotations

from pathlib import Path
from typing import Callable


def load_tokenizer_counter(path: str) -> Callable[[str], int]:
    """Load a tokenizer.json from a file or model directory.

    Uses the Rust ``tokenizers`` library (lighter than transformers). Raises a
    clear error if the path or optional package is unavailable.
    """
    if not path:
        raise ValueError("empty tokenizer path")
    candidate = Path(path)
    if candidate.is_dir():
        candidate = candidate / "tokenizer.json"
    if not candidate.is_file():
        raise ValueError(f"tokenizer file not found: {candidate}")
    try:
        from tokenizers import Tokenizer
    except ImportError as exc:  # pragma: no cover - depends on optional package
        raise RuntimeError(
            "PERF_PROXY_TOKENIZER_PATH 已配置，但当前镜像未安装 tokenizers；"
            "请安装 tokenizers>=0.20 或取消该配置"
        ) from exc
    tokenizer = Tokenizer.from_file(str(candidate))
    tokenizer.no_padding()
    tokenizer.no_truncation()

    def count(text: str) -> int:
        if not text:
            return 0
        return len(tokenizer.encode(text, add_special_tokens=False).ids)

    return count

