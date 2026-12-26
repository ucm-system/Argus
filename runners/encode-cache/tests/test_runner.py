#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""encode-cache Runner 的离线单元回归（不联网、不调用真实推理服务）。"""
from __future__ import annotations

import importlib.util
import io
import json
import sys
import tempfile
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
RUNNER_DIR = HERE.parent
sys.path.insert(0, str(HERE))

spec = importlib.util.spec_from_file_location("run_encode_cache", RUNNER_DIR / "run_encode_cache.py")
assert spec and spec.loader
runner = importlib.util.module_from_spec(spec)
sys.modules["run_encode_cache"] = runner
spec.loader.exec_module(runner)

import make_fixture  # noqa: E402

FAILS: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    if condition:
        print("PASS", name)
    else:
        print("FAIL", name, detail)
        FAILS.append(name)


def expect_param_error(name: str, fn) -> None:
    try:
        fn()
    except runner.ParamError:
        print("PASS", name)
    except Exception as exc:  # noqa: BLE001
        print("FAIL", name, f"预期 ParamError，实际 {type(exc).__name__}: {exc}")
        FAILS.append(name)
    else:
        print("FAIL", name, "没有抛 ParamError")
        FAILS.append(name)


with tempfile.TemporaryDirectory(prefix="encode-cache-tests-") as tmp_text:
    tmp = Path(tmp_text)

    # --- 1. 参数校验 -------------------------------------------------------
    cfg = runner.normalize_group({}, 1, 1)
    check("默认 mode=latency", cfg["mode"] == "latency")
    check("默认 concurrency=[1]", cfg["concurrency"] == [1])
    check("默认 samples=16", cfg["samples"] == 16)
    check("默认 dataset=cmmmu", cfg["dataset"] == "cmmmu")
    check("默认 dataset_base_path", cfg["dataset_base_path"] == "/mnt/private/dataset/evalscope")

    cfg2 = runner.normalize_group({"dataset": "lmms-lab/CMMMU", "mode": "throughput",
                                   "concurrency": [2, 2, 4], "requests": 8,
                                   "headers": {"X-data-parallel-rank": 0}}, 3, 2)
    check("dataset 别名归一为 cmmmu", cfg2["dataset"] == "cmmmu")
    check("concurrency 去重保序", cfg2["concurrency"] == [2, 4])
    check("headers 数字值转字符串", cfg2["headers"] == {"X-data-parallel-rank": "0"})

    cfg_mmmu = runner.normalize_group({"dataset": "mmmu-pro"}, 1, 1)
    check("MMMU-Pro 别名归一且默认 standard (4 options)",
          cfg_mmmu["dataset"] == "mmmu_pro" and cfg_mmmu["dataset_format"] == "standard (4 options)")
    cfg_mmmu10 = runner.normalize_group({"dataset": "evalscope/MMMU_Pro",
                                         "dataset_format": "standard_10_options"}, 1, 1)
    check("MMMU-Pro dataset_format 别名归一",
          cfg_mmmu10["dataset_format"] == "standard (10 options)")
    cfg_vision = runner.normalize_group({"dataset": "mmmu_pro", "dataset_format": "vision"}, 1, 1)
    check("MMMU-Pro vision 格式", cfg_vision["dataset_format"] == "vision")

    expect_param_error("未知字段被拒", lambda: runner.normalize_group({"nope": 1}, 1, 1))
    expect_param_error("未知数据集被拒",
                       lambda: runner.normalize_group({"dataset": "not_a_dataset"}, 1, 1))
    expect_param_error("MMMU-Pro 未知格式被拒",
                       lambda: runner.normalize_group({"dataset": "mmmu_pro",
                                                       "dataset_format": "bogus"}, 1, 1))
    expect_param_error("cmmmu 不接受 dataset_format",
                       lambda: runner.normalize_group({"dataset": "cmmmu",
                                                       "dataset_format": "vision"}, 1, 1))
    expect_param_error("latency 并发必须 [1]",
                       lambda: runner.normalize_group({"mode": "latency", "concurrency": [2]}, 1, 1))
    expect_param_error("throughput requests < max(concurrency)",
                       lambda: runner.normalize_group({"mode": "throughput", "concurrency": [4],
                                                       "requests": 2}, 1, 1))
    expect_param_error("headers 含 CRLF 被拒",
                       lambda: runner.normalize_group({"headers": {"X-Test": "a\r\nb"}}, 1, 1))
    expect_param_error("headers 大小写重复被拒",
                       lambda: runner.normalize_group({"headers": {"X-Test": "a", "x-test": "b"}}, 1, 1))
    expect_param_error("headers 禁止 Host",
                       lambda: runner.normalize_group({"headers": {"Host": "evil"}}, 1, 1))
    expect_param_error("samples 必须 >=1",
                       lambda: runner.normalize_group({"samples": 0}, 1, 1))
    expect_param_error("request_timeout 必须 >0",
                       lambda: runner.normalize_group({"request_timeout": 0}, 1, 1))

    # --- 2. 统计与消息构造 -------------------------------------------------
    check("percentile p50", runner.percentile([1.0, 2.0, 3.0, 4.0], 50) == 2.5)
    check("percentile p95 非 None", abs((runner.percentile([1.0, 2.0, 3.0, 4.0], 95) or 0) - 3.85) < 1e-9)
    check("percentile 单值", runner.percentile([7.0], 95) == 7.0)
    check("percentile 空列表", runner.percentile([], 50) is None)

    messages = runner.build_messages(
        "问题文本", "feedbeef",
        [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}],
    )
    content = messages[0]["content"]
    check("nonce 文本在图片之前",
          content[0]["type"] == "text" and "feedbeef" in content[0]["text"]
          and content[1]["type"] == "image_url")
    audio_msg = runner.build_messages(
        "音频问题", "feedbeef",
        [{"type": "input_audio", "input_audio": {"data": "AAAA", "format": "wav"}}],
    )
    check("音频请求使用 input_audio content part",
          audio_msg[0]["content"][1]["type"] == "input_audio"
          and audio_msg[0]["content"][1]["input_audio"]["format"] == "wav")
    video_msg = runner.build_messages(
        "视频问题", "feedbeef",
        [{"type": "video_url", "video_url": {"url": "data:video/jpeg;base64,AAAA,BBBB"}}],
    )
    check("视频请求使用 video_url JPEG 帧序列",
          video_msg[0]["content"][1]["type"] == "video_url"
          and video_msg[0]["content"][1]["video_url"]["url"].startswith("data:video/jpeg;base64,"))

    # --- 3. 冷对照图片：同分辨率同格式、字节/像素不同 ----------------------
    image = Image.new("RGB", (80, 60), (10, 20, 30))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    media = runner._media_from_bytes(buffer.getvalue())
    assert media is not None
    seen = {media.sha256}
    twin = runner._perturb_image(media, "variant-1", seen)
    check("冷对照 hash 不同", twin.sha256 != media.sha256 and twin.sha256 in seen)
    check("冷对照尺寸相同", (twin.width, twin.height) == (media.width, media.height))
    check("冷对照 MIME 相同", twin.mime == media.mime)
    with Image.open(io.BytesIO(twin.data)) as check_image:
        check("冷对照可正常解码且尺寸不变", check_image.size == image.size)

    jpeg_buffer = io.BytesIO()
    Image.new("RGB", (50, 40), (200, 100, 50)).save(jpeg_buffer, format="JPEG", quality=85)
    jpeg_media = runner._media_from_bytes(jpeg_buffer.getvalue())
    assert jpeg_media is not None
    jpeg_twin = runner._perturb_image(jpeg_media, "jpeg-variant", {jpeg_media.sha256})
    check("JPEG 冷对照仍是 JPEG 且尺寸/字节不同",
          jpeg_twin.format == "JPEG" and jpeg_twin.mime == "image/jpeg"
          and (jpeg_twin.width, jpeg_twin.height) == (50, 40)
          and jpeg_twin.sha256 != jpeg_media.sha256)
    with Image.open(io.BytesIO(jpeg_twin.data)) as jpeg_check:
        check("JPEG 冷对照可解码", jpeg_check.size == (50, 40) and jpeg_check.format == "JPEG")

    # --- 4. fixture 加载、筛选、确定性选样 ---------------------------------
    dataset_base = tmp / "evalscope"
    make_fixture.write_fixture(dataset_base, rows=12)
    files = runner.resolve_dataset_files(str(dataset_base), "cmmmu")
    check("resolver 找到 CMMMU parquet", len(files) == 1 and files[0].suffix == ".parquet")
    rows = runner.load_cmmmu_rows(files)
    check("加载到 12 条样本", len(rows) == 12)
    check("每条样本有 1 张 64~80 宽图片",
          all(len(row.images) == 1 and row.images[0].width >= 64 for row in rows))
    b1, b2 = io.BytesIO(), io.BytesIO()
    with Image.new("RGB", (30, 20), (1, 2, 3)) as i1:
        i1.save(b1, format="PNG")
    with Image.new("RGB", (30, 20), (4, 5, 6)) as i2:
        i2.save(b2, format="PNG")
    multi_row = {
        "id": "multi",
        "question": "多图题",
        "option1": "A",
        "image_1": {"bytes": b1.getvalue(), "path": "1.png"},
        "image_2": {"bytes": b2.getvalue(), "path": "2.png"},
        "image_3": None,
    }
    extracted = runner._extract_row_images(multi_row)
    check("按 image_序号 顺序提取多张图片", len(extracted) == 2 and extracted[0].data == b1.getvalue())
    cfg_a = runner.normalize_group({"dataset_base_path": str(dataset_base),
                                    "samples": 4, "seed": 7}, 1, 1)
    selected_a = runner.select_target_samples(rows, cfg_a)
    selected_b = runner.select_target_samples(rows, cfg_a)
    check("同 seed 选样可复现", [s.sample_id for s in selected_a] == [s.sample_id for s in selected_b])
    cfg_other = dict(cfg_a, seed=99)
    selected_c = runner.select_target_samples(rows, cfg_other)
    check("不同 seed 选样不同（12 选 4）",
          [s.sample_id for s in selected_a] != [s.sample_id for s in selected_c])
    expect_param_error("samples 超过可用样本被拒",
                       lambda: runner.select_target_samples(
                           rows, dict(cfg_a, samples=99)))

    # --- 4b. MMMU-Pro：目录/格式选择、options 字符串解析、多图样本 ----------
    check("_parse_options_value 解析 Python list 字符串",
          runner._parse_options_value("['A', 'B', 'C', 'D']") == ["A", "B", "C", "D"])
    check("_parse_options_value 兼容真实 list",
          runner._parse_options_value(["A", "B"]) == ["A", "B"])
    mmmu_files = runner.resolve_dataset_files(str(dataset_base), "mmmu_pro",
                                              "standard (4 options)")
    check("MMMU-Pro 默认格式找到 fixture 文件", len(mmmu_files) == 1)
    mmmu_rows = runner.load_dataset_rows(mmmu_files, "mmmu_pro")
    check("MMMU-Pro 加载到 12 条样本", len(mmmu_rows) == 12)
    check("MMMU-Pro options 解析出 4 项",
          all(len(row.options) == 4 and row.options[0].endswith(" A") for row in mmmu_rows))
    check("MMMU-Pro fixture 同时有单图与双图样本",
          sum(1 for row in mmmu_rows if len(row.images) == 1) == 9
          and sum(1 for row in mmmu_rows if len(row.images) == 2) == 3)
    cfg_multi = runner.normalize_group({"dataset": "mmmu_pro", "dataset_base_path": str(dataset_base),
                                        "image_count": 2, "samples": 2}, 1, 1)
    selected_multi = runner.select_target_samples(mmmu_rows, cfg_multi)
    check("MMMU-Pro 可筛选双图样本",
          len(selected_multi) == 2 and all(len(s.images) == 2 for s in selected_multi))
    expect_param_error("MMMU-Pro 不存在的格式被拒",
                       lambda: runner.resolve_dataset_files(str(dataset_base), "mmmu_pro", "vision"))

    # --- 4c. DocVQA / OmniBench / 合成 video：模态选择、content part、冷对照 ---
    doc_cfg = runner.normalize_group({"dataset": "docvqa", "dataset_base_path": str(dataset_base),
                                      "samples": 2}, 1, 1)
    check("DocVQA 默认 modalities=[image]", doc_cfg["modalities"] == ["image"])
    doc_files = runner.resolve_dataset_files(str(dataset_base), "docvqa")
    doc_rows = runner.load_dataset_rows(doc_files, "docvqa")
    check("DocVQA 加载文档图片样本", len(doc_rows) >= 4 and doc_rows[0].sample_id.startswith("docvqa-q-"))
    doc_prepared = runner.prepare_sample(doc_rows[0], doc_cfg["modalities"])
    check("DocVQA 仍走 image_url 文档图片链路",
          doc_prepared.media_kinds == ("image",)
          and doc_prepared.media_parts[0]["type"] == "image_url")

    omni_audio_cfg = runner.normalize_group(
        {"dataset": "omni_bench", "dataset_base_path": str(dataset_base),
         "modalities": ["audio"], "samples": 2}, 1, 1)
    check("OmniBench 可只选音频模态", omni_audio_cfg["modalities"] == ["audio"])
    omni_rows = runner.load_dataset_rows(
        runner.resolve_dataset_files(str(dataset_base), "omni_bench"), "omni_bench")
    check("OmniBench 同时解析 image 与 audio 媒体",
          {m.kind for m in omni_rows[0].media} == {"image", "audio"})
    audio_item = next(m for m in omni_rows[0].media if m.kind == "audio")
    check("OmniBench 音频规范化为 WAV 且参数一致",
          audio_item.mime == "audio/wav" and audio_item.sample_rate > 0
          and audio_item.channels >= 1 and audio_item.duration_s > 0)
    omni_prepared = runner.prepare_sample(omni_rows[0], omni_audio_cfg["modalities"])
    check("OmniBench 音频请求为 input_audio wav",
          omni_prepared.media_parts[0]["type"] == "input_audio"
          and omni_prepared.media_parts[0]["input_audio"]["format"] == "wav")
    seen0 = {m.sha256 for m in omni_rows[0].media}
    audio_twin = runner._perturb_audio(audio_item, "audio-test", seen0)
    check("音频冷对照保持格式/采样率/时长且内容不同",
          audio_twin.sha256 != audio_item.sha256
          and audio_twin.sample_rate == audio_item.sample_rate
          and audio_twin.channels == audio_item.channels
          and abs(audio_twin.duration_s - audio_item.duration_s) < 1e-6)
    both_cfg = runner.normalize_group(
        {"dataset": "omni_bench", "dataset_base_path": str(dataset_base), "samples": 2}, 1, 1)
    check("OmniBench 默认同时使用 image+audio", both_cfg["modalities"] == ["image", "audio"])
    both_prepared = runner.prepare_sample(omni_rows[0], both_cfg["modalities"])
    cold_parts, cold_hashes = runner.make_cold_media_parts(both_prepared, "both-test", set(seen0))
    check("图+音频冷对照同时替换两类媒体且 hash 全变",
          [p["type"] for p in cold_parts] == ["image_url", "input_audio"]
          and len(cold_hashes) == 2
          and all(new != old for new, old in zip(cold_hashes, both_prepared.media_hashes)))
    expect_param_error("image 数据集拒绝 audio 模态",
                       lambda: runner.normalize_group({"dataset": "docvqa", "modalities": ["audio"]}, 1, 1))
    expect_param_error("OmniBench 拒绝 video 模态",
                       lambda: runner.normalize_group({"dataset": "omni_bench", "modalities": ["video"]}, 1, 1))

    video_cfg = runner.normalize_group(
        {"dataset": "video", "samples": 2, "video_frames": 4,
         "video_width": 64, "video_height": 48, "video_fps": 2.0}, 1, 1)
    check("合成 video 默认 modalities=[video]", video_cfg["modalities"] == ["video"])
    video_rows = runner.generate_video_samples(video_cfg)
    check("合成视频样本带 4 帧 JPEG",
          len(video_rows) == 2 and len(video_rows[0].media) == 1
          and video_rows[0].media[0].kind == "video"
          and len(video_rows[0].media[0].frames) == 4
          and (video_rows[0].media[0].width, video_rows[0].media[0].height) == (64, 48))
    video_prepared = runner.prepare_sample(video_rows[0], video_cfg["modalities"])
    video_part = video_prepared.media_parts[0]
    check("视频 content part 为 vLLM video_url jpeg 序列",
          video_part["type"] == "video_url"
          and video_part["video_url"]["url"].startswith("data:video/jpeg;base64,")
          and video_part["video_url"]["url"].count(",") == 4)
    video_cold_parts, video_cold_hashes = runner.make_cold_media_parts(
        video_prepared, "video-test", set())
    check("视频冷对照保持帧数且更换帧内容",
          video_cold_parts[0]["video_url"]["url"].count(",") == 4
          and video_cold_hashes[0] != video_prepared.media_hashes[0])
    expect_param_error("video 参数不能用于图片数据集",
                       lambda: runner.normalize_group({"dataset": "cmmmu", "video_frames": 4}, 1, 1))
    expect_param_error("video 数据集 image_count 必须为 1",
                       lambda: runner.normalize_group({"dataset": "video", "image_count": 2, "samples": 1}, 1, 1))

    # --- 5. 指标构造：labels 唯一、派生指标只在 warm/cold 都齐全时产出 ------
    outcomes = [{
        "group": 1, "line": 1, "status": "succeeded", "error": "",
        "points": [{
            "group": 1, "mode": "latency", "concurrency": 1,
            "warm_ttft": [10.0, 12.0, 11.0, 13.0],
            "cold_ttft": [80.0, 82.0, 81.0, 83.0],
            "warm_qps": None, "cold_qps": None,
            "warm_requests": 4, "cold_requests": 4,
            "warm_failures": 0, "cold_failures": 0,
            "status": "succeeded", "error": "", "network_error": False,
            "evalscope_warm": {"Avg TTFT (ms)": 11.0, "Avg Latency (s)": 0.011,
                               "Req Throughput (req/s)": 90.0, "Success Requests": 4,
                               "Total Requests": 4},
            "evalscope_cold": {"TTFT (ms)": 81.0, "Avg Latency (s)": 0.081,
                               "Req Throughput (req/s)": 12.0, "Success Requests": 4,
                               "Total Requests": 4},
        }],
    }]
    metrics, notes = runner.build_metrics(outcomes)
    keys = [(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True))
            for m in metrics]
    check("指标键唯一", len(keys) == len(set(keys)))
    names = {m["name"] for m in metrics}
    check("产出 ttft / ttft_reduction / ttft_speedup",
          {"ttft", "ttft_reduction", "ttft_speedup", "ttft_reduction_percent"} <= names)
    check("warm/cold TTFT 都有", all(
        any(m["name"] == "ttft" and m["labels"].get("cache") == cache for m in metrics)
        for cache in ("warm", "cold")
    ))
    speedup = next(m["value"] for m in metrics if m["name"] == "ttft_speedup")
    check("加速比计算正确（cold_p50/warm_p50）", abs(speedup - (81.5 / 11.5)) < 1e-6, str(speedup))
    check("指标带 labels.group", all(m["labels"].get("group") == 1 for m in metrics))
    ev_names = {m["name"] for m in metrics if m["name"].startswith("evalscope_")}
    check("EvalScope 汇总指标进入 result.json（兼容 1.8/1.16 TTFT key）",
          {"evalscope_ttft_avg", "evalscope_e2e_avg", "evalscope_request_throughput"} <= ev_names,
          str(ev_names))
    ev_warm_ttft = next(m["value"] for m in metrics
                        if m["name"] == "evalscope_ttft_avg" and m["labels"].get("cache") == "warm")
    ev_cold_ttft = next(m["value"] for m in metrics
                        if m["name"] == "evalscope_ttft_avg" and m["labels"].get("cache") == "cold")
    check("EvalScope warm/cold TTFT 解析正确", ev_warm_ttft == 11.0 and ev_cold_ttft == 81.0)
    check("无重复告警", not notes, str(notes))

    partial = [{
        "group": 1, "line": 1, "status": "failed", "error": "",
        "points": [{
            "group": 1, "mode": "latency", "concurrency": 1,
            "warm_ttft": [10.0], "cold_ttft": [],
            "warm_qps": None, "cold_qps": None,
            "warm_requests": 1, "cold_requests": 1,
            "warm_failures": 0, "cold_failures": 1,
            "status": "failed", "error": "cold failed", "network_error": False,
        }],
    }]
    partial_metrics, _ = runner.build_metrics(partial)
    check("缺 cold 时不产出派生指标",
          not any(m["name"] in ("ttft_reduction", "ttft_speedup") for m in partial_metrics))

    throughput_outcomes = [{
        "group": 1, "line": 1, "status": "succeeded", "error": "",
        "points": [{
            "group": 1, "mode": "throughput", "concurrency": 2,
            "warm_ttft": [10.0, 11.0], "cold_ttft": [80.0, 81.0],
            "warm_qps": 20.0, "cold_qps": 10.0,
            "warm_requests": 2, "cold_requests": 2,
            "warm_failures": 0, "cold_failures": 0,
            "status": "succeeded", "error": "", "network_error": False,
        }],
    }]
    throughput_metrics, _ = runner.build_metrics(throughput_outcomes)
    check("吞吐指标包含 request_throughput / throughput_gain_percent",
          {"request_throughput", "throughput_gain_percent"} <= {m["name"] for m in throughput_metrics})
    gain = next(m["value"] for m in throughput_metrics if m["name"] == "throughput_gain_percent")
    check("吞吐提升百分比正确", abs(gain - 100.0) < 1e-6, str(gain))

print(f"\n{'FAILED' if FAILS else 'OK'}: {len(FAILS)} failure(s)")
sys.exit(1 if FAILS else 0)
