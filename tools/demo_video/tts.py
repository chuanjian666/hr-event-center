"""Speech-only readings, trimmed PCM clauses and two-pass EBU R128 mastering."""

import json
import math
import re
import shutil
import subprocess
import tempfile
import wave
from functools import lru_cache
from pathlib import Path

import edge_tts
import imageio_ffmpeg

VOICE = "zh-CN-YunyangNeural"
RATE = "-6%"
HZ = 48000
CHANNELS = 2
FRAME_BYTES = CHANNELS * 2
SENTENCE_PAUSE = 0.32
LOUDNORM = "loudnorm=I=-16:TP=-1.5:LRA=11"

GLOSSARY = {
    "Aira": "艾拉", "HRBP": "人力资源业务伙伴", "HR": "人力资源", "EC": "员工中心",
    "MCP": "M C P 协议", "CEL": "过滤表达式", "DLQ": "死信队列", "PII": "敏感隐私",
    "JSON Schema": "参数规范", "Payload": "报文", "Playground": "调试台", "Digest": "聚合窗口",
    "Kafka": "卡夫卡", "DAY_1": "首日", "DAY_30": "三十天", "DAY_90": "九十天", "DAY_180": "一百八十天",
}
POLYPHONES = {"重放": "崇放", "重试": "崇试", "去重": "去崇", "重复": "崇复", "成功率": "成功律"}


def spoken_text(text):
    # Consume an existing 协议 after MCP once. Subtitle copy remains verbatim.
    text = re.sub(r'(?<![A-Za-z0-9_])MCP\s*协议', 'MCP', text, flags=re.I)
    for word, reading in sorted(GLOSSARY.items(), key=lambda item: -len(item[0])):
        text = re.sub(rf'(?<![a-z0-9_]){re.escape(word)}(?![a-z0-9_])', reading,
                      text, flags=re.I | re.ASCII)
    for phrase, reading in POLYPHONES.items():
        text = text.replace(phrase, reading)
    return re.sub(r'(?<=[\u3400-\u9fff]) +(?=[\u3400-\u9fff])', '', text)


def clauses(text):
    """Keep sentences together; divide unusually long sentences at a spoken clause."""
    result = []
    for sentence in re.findall(r'[^。！？；]+[。！？；]*|[。！？；]+', text):
        while len(sentence) > 64:
            breaks = [i + 1 for i, c in enumerate(sentence[:60]) if c in "，：、"]
            split = breaks[-1] if breaks else 60
            result.append(sentence[:split])
            sentence = sentence[split:]
        if sentence.strip():
            result.append(sentence)
    return result


@lru_cache
def ffmpeg():
    # Homebrew's minimal build may omit libass. Inspect the actual binary.
    try:
        bundled = imageio_ffmpeg.get_ffmpeg_exe()
    except RuntimeError:
        bundled = None
    for exe in dict.fromkeys((bundled, shutil.which("ffmpeg"))):
        if exe and shutil.which(exe):
            filters = subprocess.check_output([exe, "-hide_banner", "-filters"], text=True)
            if re.search(r'\bass\s+V->V', filters):
                return exe
    raise RuntimeError("Video mastering requires FFmpeg with libass.")


def run_ff(*args, cwd=None):
    proc = subprocess.run([ffmpeg(), "-nostdin", "-hide_banner", "-nostats", "-y", *map(str, args)],
                          capture_output=True, cwd=cwd)
    if proc.returncode:
        raise RuntimeError(proc.stderr.decode(errors="replace")[-4000:])
    return proc


def probe(path):
    exe = shutil.which("ffprobe")
    if not exe:
        raise RuntimeError("Install ffprobe (brew install ffmpeg) for stream inspection.")
    return json.loads(subprocess.check_output(
        [exe, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)]))


def probe_duration(path):
    if Path(path).suffix == ".wav":
        with wave.open(str(path), "rb") as wav:
            return wav.getnframes() / wav.getframerate()
    return float(probe(path)["format"]["duration"])


def probe_format(path):
    stream = next(s for s in probe(path)["streams"] if s["codec_type"] == "audio")
    return int(stream["sample_rate"]), stream["channels"]


def probe_volume(path):
    log = run_ff("-i", path, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-").stderr
    return float(re.search(rb"mean_volume:\s*([-+.\d]+|-inf) dB", log)[1])


def loudness(path):
    log = run_ff("-i", path, "-map", "0:a:0", "-af", LOUDNORM + ":print_format=json",
                 "-f", "null", "-").stderr
    return json.loads(log[log.rindex(b"{"):log.rindex(b"}") + 1])


def master(source, destination):
    values = loudness(source)
    options = {"input_i": "measured_I", "input_lra": "measured_LRA", "input_tp": "measured_TP",
               "input_thresh": "measured_thresh", "target_offset": "offset"}
    if not all(math.isfinite(float(values[k])) for k in options):
        raise ValueError(f"No measurable narration in {source}")
    measured = ":".join(f"{name}={values[k]}" for k, name in options.items())
    run_ff("-i", source, "-af", f"{LOUDNORM}:{measured}:linear=true", "-ar", HZ, "-ac", CHANNELS,
           "-c:a", "aac", "-b:a", "192k", destination)


async def synthesize(text, target):
    """Assemble trimmed clauses separated by exact digital silence, then publish atomically."""
    parts = clauses(text)
    if not parts:
        raise ValueError("A narration beat needs at least one spoken clause")
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        wav_path = Path(tmp) / "beat.wav"
        mp3 = Path(tmp) / "clause.mp3"
        trim = "silenceremove=start_periods=1:start_threshold=-60dB:start_silence=0.015"
        with wave.open(str(wav_path), "wb") as wav:
            wav.setparams((CHANNELS, 2, HZ, 0, "NONE", "not compressed"))
            for i, clause in enumerate(parts):
                await edge_tts.Communicate(spoken_text(clause), VOICE, rate=RATE).save(str(mp3))
                pcm = run_ff("-i", mp3, "-af", f"{trim},areverse,{trim},areverse",
                             "-ar", HZ, "-ac", CHANNELS, "-f", "s16le", "pipe:1").stdout
                if not pcm:
                    raise ValueError(f"Silent TTS response for {clause}")
                if i:
                    wav.writeframesraw(bytes(round(SENTENCE_PAUSE * HZ) * FRAME_BYTES))
                wav.writeframesraw(pcm)
        wav_path.replace(target)
