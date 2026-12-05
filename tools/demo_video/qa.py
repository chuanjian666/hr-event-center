"""Inspect encoded deliverables, browser observations and representative frames for every beat."""

import json
import math
import re
from fractions import Fraction
from io import BytesIO

from PIL import Image

from . import OUTPUT, WORK, tts
from .compose import FPS, FULL
from .storyboard import CHAPTERS


def inspect(path, frames, soft=False):
    streams = tts.probe(path)["streams"]
    video = next(s for s in streams if s["codec_type"] == "video")
    audio = next(s for s in streams if s["codec_type"] == "audio")
    subs = [s for s in streams if s["codec_type"] == "subtitle"]
    duration = float(video["duration"])
    delta = abs(duration - float(audio["duration"]))
    measured = tts.loudness(path)
    integrated = float(measured["input_i"])
    peak = float(measured["input_tp"])
    log = tts.run_ff("-i", path, "-map", "0:a:0", "-af", "silencedetect=noise=-55dB:d=2.5",
                     "-f", "null", "-").stderr
    gaps = [float(v) for v in re.findall(rb"silence_start: ([-\d.]+)", log)]
    checks = {
        "resolution": (video["width"], video["height"]) == (1920, 1080),
        "frame_rate": Fraction(video["r_frame_rate"]) == FPS and abs(frames / FPS - duration) < .002,
        "frame_count": int(video["nb_frames"]) == frames,
        "h264_yuv420p": video["codec_name"] == "h264" and video["pix_fmt"] == "yuv420p",
        "av_alignment": delta < .15,
        "ebur128_loudness": -18 <= integrated <= -14,
        "unclipped_peak": math.isfinite(peak) and peak < 0,
        "continuous_audio": not gaps,
        "audio_format": (int(audio["sample_rate"]), audio["channels"]) == (tts.HZ, tts.CHANNELS),
        "subtitle_stream": (len(subs) == 1 and subs[0]["codec_name"] == "mov_text"
                            and subs[0]["tags"]["language"] == "zho") if soft else not subs,
    }
    return dict(file=path.name, passed=all(checks.values()), checks=checks,
                video_seconds=duration, av_delta_seconds=delta, integrated_lufs=integrated,
                mean_volume_dbfs=tts.probe_volume(path), true_peak_dbtp=peak, silence_starts=gaps)


def check_recording(n):
    ch = CHAPTERS[n]
    timeline = json.loads((WORK / ch.slug / "timeline.json").read_text())
    allowed = [t["text"] for t in timeline["toasts"] if t["allowed"]]
    expected = ["LOOP_DETECTED · 因果链中已出现相同事件源和事件类型"] if n == 5 else []
    unexpected = [t["text"] for t in timeline["toasts"] if not t["allowed"]]
    capture = timeline["capture"]
    checks = dict(native_capture=capture["size"] == [3200, 1800] and capture["frame_count"] > 0,
                  no_page_errors=not timeline["page_errors"], no_console_errors=not timeline["console_errors"],
                  no_unexpected_toasts=not unexpected, intentional_toast=allowed == expected,
                  all_actions=[b["key"] for b in timeline["beats"]] == list(ch.beats)[1:])
    return dict(chapter=ch.slug, passed=all(checks.values()), checks=checks, allowed_errors=allowed,
                unexpected_toasts=unexpected, page_errors=timeline["page_errors"],
                console_errors=timeline["console_errors"])


def caption_ink(path, seconds):
    """Count bright pixels in the opening card's otherwise empty subtitle band."""
    data = tts.run_ff("-ss", seconds, "-i", path, "-map", "0:v:0", "-frames:v", 1,
                      "-vf", "crop=1920:162:0:918", "-f", "image2pipe", "-c:v", "png", "-").stdout
    with Image.open(BytesIO(data)) as image:
        return sum(image.convert("L").histogram()[160:])


def write_report(report):
    OUTPUT.mkdir(parents=True, exist_ok=True)
    staged = OUTPUT / "qa_report.tmp"
    staged.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
    staged.replace(OUTPUT / "qa_report.json")


def verify(numbers, full):
    out = OUTPUT / "qa_frames"
    out.mkdir(parents=True, exist_ok=True)
    checks = []
    report = dict(scope=[CHAPTERS[n].slug for n in numbers], full=full, checks=checks, passed=False)
    frames = 0
    hard = OUTPUT / (FULL + ".mp4")
    try:
        for n in numbers:
            ch = CHAPTERS[n]
            folder = WORK / ch.slug
            edit = json.loads((folder / "edit.json").read_text())
            path = OUTPUT / "chapters" / (ch.slug + ".mp4") if ch.live else folder / "chapter.mp4"
            checks.append(inspect(path, edit["frames"]))
            if ch.live:
                checks.append(check_recording(n))
            images = []
            for key, at in edit["samples"].items():
                src = hard if full else path
                at += frames/FPS if full else 0
                dest = out / f"{n:02}_{key}.png"
                dest.unlink(missing_ok=True)
                tts.run_ff("-loglevel", "error", "-ss", f"{at:.6f}", "-i", src, "-map", "0:v:0",
                           "-frames:v", 1, "-update", 1, dest)
                if not dest.is_file() or dest.stat().st_size == 0:
                    raise ValueError(f"No frame at {at:.3f} in {src.name}")
                images.append(dest.name)
            checks.append(dict(chapter=ch.slug, qa_frames=images, passed=list(edit["samples"]) == list(ch.beats)))
            frames += edit["frames"]
        if full:
            clean = OUTPUT / (FULL + "_clean.mp4")
            checks.append(inspect(hard, frames))
            checks.append(inspect(clean, frames, soft=True))
            opening = json.loads((WORK / CHAPTERS[0].slug / "edit.json").read_text())["cues"][0]
            at = (opening[0] + opening[1]) / 2
            checks.append(dict(check="hard_and_clean_subtitle_band",
                               passed=caption_ink(hard, at) > 100 and caption_ink(clean, at) == 0))
            srt = OUTPUT / (FULL + ".srt")
            lines = srt.read_text().splitlines()
            copy = "".join(s for s in lines if s and not s.isdecimal() and " --> " not in s)
            expected = "".join(text for ch in CHAPTERS for text in ch.beats.values())
            checks.append(dict(file=srt.name, passed=copy == expected))
        report["passed"] = all(item["passed"] for item in checks)
    except Exception as exc:
        report["error"] = str(exc)
        raise
    finally:
        write_report(report)
    if not report["passed"]:
        raise ValueError(f"QA failed. See {OUTPUT / 'qa_report.json'}")
    return report
