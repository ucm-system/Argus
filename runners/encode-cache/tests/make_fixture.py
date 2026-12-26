#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""生成离线冒烟用的最小多模态数据集 fixture（CMMMU / MMMU-Pro / DocVQA / OmniBench）。"""
from __future__ import annotations

import argparse
import io
import math
import random
import struct
import wave
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
from PIL import Image, ImageDraw


def make_image(index: int) -> bytes:
    rng = random.Random(1000 + index)
    width, height = (64 + (index % 3) * 8, 48 + (index % 2) * 8)
    image = Image.new("RGB", (width, height),
                      (rng.randrange(256), rng.randrange(256), rng.randrange(256)))
    draw = ImageDraw.Draw(image)
    for _ in range(6):
        x0 = rng.randrange(width)
        y0 = rng.randrange(height)
        x1 = min(width - 1, x0 + rng.randrange(4, 20))
        y1 = min(height - 1, y0 + rng.randrange(4, 20))
        draw.rectangle([x0, y0, x1, y1],
                       fill=(rng.randrange(256), rng.randrange(256), rng.randrange(256)))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def make_wav(index: int, duration_s: float = 0.12, sample_rate: int = 8000) -> bytes:
    rng = random.Random(5000 + index)
    frame_count = int(duration_s * sample_rate)
    freq = 180.0 + (index % 7) * 35.0
    samples = []
    for sample_index in range(frame_count):
        envelope = 0.2 + 0.1 * rng.random()
        value = int(32767 * envelope * math.sin(2 * math.pi * freq * sample_index / sample_rate))
        samples.append(max(-32768, min(32767, value)))
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(sample_rate)
        writer.writeframes(b"".join(struct.pack("<h", value) for value in samples))
    return buffer.getvalue()


IMAGE_TYPE = pa.struct([("bytes", pa.binary()), ("path", pa.string())])


def write_cmmmu_fixture(base_dir: Path, rows: int = 20) -> Path:
    dataset_dir = base_dir / "CMMMU"
    dataset_dir.mkdir(parents=True, exist_ok=True)
    data = []
    for index in range(rows):
        sample_id = f"fixture-{index:03d}"
        image_bytes = make_image(index)
        data.append({
            "id": sample_id,
            "question": f"第 {index} 题：请根据图片选择正确答案。",
            "option1": "选项 A",
            "option2": "选项 B",
            "option3": "选项 C",
            "option4": "选项 D",
            "image_1": {"bytes": image_bytes, "path": f"{sample_id}.png"},
            "image_2": None,
        })
    table = pa.table({
        "id": [row["id"] for row in data],
        "question": [row["question"] for row in data],
        "option1": [row["option1"] for row in data],
        "option2": [row["option2"] for row in data],
        "option3": [row["option3"] for row in data],
        "option4": [row["option4"] for row in data],
        "image_1": pa.array([row["image_1"] for row in data], type=IMAGE_TYPE),
        "image_2": pa.array([row["image_2"] for row in data], type=IMAGE_TYPE),
    })
    path = dataset_dir / "cmmmu-val.parquet"
    pq.write_table(table, path)
    return path


def write_mmmu_pro_fixture(base_dir: Path, rows: int = 20) -> Path:
    """MMMU-Pro standard (4 options) 结构：options 为 Python list 字符串，image_1..7。"""
    dataset_dir = base_dir / "MMMU_Pro" / "standard (4 options)"
    dataset_dir.mkdir(parents=True, exist_ok=True)
    data = []
    for index in range(rows):
        sample_id = f"test_Subject_{index}"
        second = {"bytes": make_image(5000 + index), "path": f"{sample_id}_2.png"} if index % 4 == 0 else None
        data.append({
            "id": sample_id,
            "question": f"Which option best describes <image 1>? item {index}",
            "options": repr([f"option {index} A", f"option {index} B",
                             f"option {index} C", f"option {index} D"]),
            "explanation": "?",
            "image_1": {"bytes": make_image(2000 + index), "path": f"{sample_id}_1.png"},
            "image_2": second,
            "image_3": None,
            "image_4": None,
            "image_5": None,
            "image_6": None,
            "image_7": None,
            "img_type": "['Diagrams']",
            "answer": "A",
            "topic_difficulty": "Medium",
            "subject": "Subject",
        })
    columns: dict[str, pa.Array] = {
        "id": pa.array([row["id"] for row in data], type=pa.string()),
        "question": pa.array([row["question"] for row in data], type=pa.string()),
        "options": pa.array([row["options"] for row in data], type=pa.string()),
        "explanation": pa.array([row["explanation"] for row in data], type=pa.string()),
    }
    for image_index in range(1, 8):
        key = f"image_{image_index}"
        columns[key] = pa.array([row[key] for row in data], type=IMAGE_TYPE)
    columns.update({
        "img_type": pa.array([row["img_type"] for row in data], type=pa.string()),
        "answer": pa.array([row["answer"] for row in data], type=pa.string()),
        "topic_difficulty": pa.array([row["topic_difficulty"] for row in data], type=pa.string()),
        "subject": pa.array([row["subject"] for row in data], type=pa.string()),
    })
    path = dataset_dir / "mmmu_pro-test.parquet"
    pq.write_table(pa.table(columns), path)
    return path


def write_docvqa_fixture(base_dir: Path, rows: int = 12) -> Path:
    dataset_dir = base_dir / "DocVQA"
    dataset_dir.mkdir(parents=True, exist_ok=True)
    data = []
    for index in range(rows):
        data.append({
            "questionId": f"docvqa-q-{index}",
            "question": f"What is the value shown in document {index}?",
            "image": {"bytes": make_image(7000 + index), "path": f"doc_{index}.png"},
            "answers": [f"answer-{index}"],
        })
    table = pa.table({
        "questionId": pa.array([row["questionId"] for row in data], type=pa.string()),
        "question": pa.array([row["question"] for row in data], type=pa.string()),
        "image": pa.array([row["image"] for row in data], type=IMAGE_TYPE),
        "answers": pa.array([[row["answers"][0]] for row in data], type=pa.list_(pa.string())),
    })
    path = dataset_dir / "docvqa-validation.parquet"
    pq.write_table(table, path)
    return path


def write_omni_bench_fixture(base_dir: Path, rows: int = 12) -> Path:
    dataset_dir = base_dir / "OmniBench"
    dataset_dir.mkdir(parents=True, exist_ok=True)
    data = []
    for index in range(rows):
        data.append({
            "index": index,
            "question": f"What is happening in sample {index}?",
            "options": [f"option {index} A", f"option {index} B",
                        f"option {index} C", f"option {index} D"],
            "image": {"bytes": make_image(9000 + index), "path": f"omni_{index}.png"},
            "audio": {"bytes": make_wav(index), "path": f"omni_{index}.wav"},
        })
    table = pa.table({
        "index": pa.array([row["index"] for row in data], type=pa.int64()),
        "question": pa.array([row["question"] for row in data], type=pa.string()),
        "options": pa.array([row["options"] for row in data], type=pa.list_(pa.string())),
        "image": pa.array([row["image"] for row in data], type=IMAGE_TYPE),
        "audio": pa.array([row["audio"] for row in data], type=IMAGE_TYPE),
    })
    path = dataset_dir / "omni_bench-train.parquet"
    pq.write_table(table, path)
    return path


def write_fixture(base_dir: Path, rows: int = 20) -> Path:
    """同时生成四套 fixture，返回 CMMMU 文件路径。"""
    cmmmu_path = write_cmmmu_fixture(base_dir, rows)
    write_mmmu_pro_fixture(base_dir, rows)
    write_docvqa_fixture(base_dir, max(4, rows // 2))
    write_omni_bench_fixture(base_dir, max(4, rows // 2))
    return cmmmu_path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--rows", type=int, default=20)
    args = parser.parse_args()
    path = write_fixture(Path(args.out), args.rows)
    print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
