#!/usr/bin/env python3
"""Generate the SWE-bench Verified instance image list from the pinned parquet.

The generated list is intentionally derived from the dataset's ``image`` column;
it is the exact set of instance images the service will render (after applying
SWEBENCH_IMAGE_PREFIX at runtime).
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path

import pandas as pd

DEFAULT_REVISION = "78f471bf655a3137b2e8a75af1501690ec009ec3"
DEFAULT_TARGET_PREFIX = "harbor.internal/dockerhub-proxy/"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True, help="path to SWE-bench Verified parquet")
    parser.add_argument("--revision", default=DEFAULT_REVISION)
    parser.add_argument("--dataset-name", default="SWE-bench_Verified")
    parser.add_argument(
        "--target-prefix",
        default=DEFAULT_TARGET_PREFIX,
        help="Harbor prefix used for target refs (literal prefix before dataset image ref)",
    )
    parser.add_argument("--out-dir", default="tools/swe-bench-service/deploy/images")
    args = parser.parse_args()

    dataset = Path(args.dataset)
    raw = dataset.read_bytes()
    frame = pd.read_parquet(dataset)
    for column in ("instance_id", "image"):
        if column not in frame.columns:
            raise SystemExit(f"dataset missing column: {column}")
    if len(frame) != 500:
        raise SystemExit(f"expected 500 rows in SWE-bench Verified snapshot, got {len(frame)}")
    if frame["instance_id"].duplicated().any():
        raise SystemExit("duplicate instance_id in dataset")
    if frame["image"].duplicated().any():
        # Current snapshot has 500 unique images; fail loudly if a new snapshot changes that.
        raise SystemExit("duplicate image reference in dataset")
    prefix = args.target_prefix.rstrip("/")
    prefix = prefix + "/" if prefix else ""
    rows = []
    for item in frame[["instance_id", "image"]].itertuples(index=False):
        source = str(item.image)
        target = (prefix + source) if prefix else source
        rows.append({"instance_id": str(item.instance_id), "source_image": source, "target_image": target})

    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    (out / "verified-images.source.txt").write_text(
        "".join(r["source_image"] + "\n" for r in rows), encoding="utf-8"
    )
    (out / "verified-images.target.txt").write_text(
        "".join(r["target_image"] + "\n" for r in rows), encoding="utf-8"
    )
    with (out / "verified-images.csv").open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=["instance_id", "source_image", "target_image"])
        writer.writeheader()
        writer.writerows(rows)
    manifest = {
        "dataset": args.dataset_name,
        "revision": args.revision,
        "dataset_sha256": hashlib.sha256(raw).hexdigest(),
        "dataset_bytes": len(raw),
        "count": len(rows),
        "target_prefix": prefix,
        "images": rows,
    }
    (out / "verified-images.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"wrote {len(rows)} images to {out} (target prefix: {prefix or '<none>'})")


if __name__ == "__main__":
    main()

