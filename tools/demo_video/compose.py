"""Frame-locked clean and captioned edits from timestamped native Chrome PNGs and PCM."""

import json
import math
import re
import tempfile
import wave
from bisect import bisect_right
from pathlib import Path

from PIL import Image

from . import OUTPUT, WORK, cards, tts
from .narration import audio_path
from .storyboard import CHAPTERS

FPS = 30
SPF = tts.HZ // FPS
FULL = "hr_event_center_e2e_demo_full"


def wrap(text, limit=32):
    """Prefer punctuation near a balanced break while keeping every line within limit."""
    lines = []
    for line in text.splitlines():
        while len(line) > limit:
            target = math.ceil(len(line) / math.ceil(len(line) / limit))
            lower = max(target // 2, len(line) - limit * (math.ceil(len(line) / limit) - 1))
            stops = [i for i in range(lower, limit+1) if line[i-1] in "，。；：！？、 "]
            cut = min(stops, key=lambda i: abs(i-target)) if stops else target
            lines.append(line[:cut])
            line = line[cut:]
        lines.append(line)
    return "\n".join(lines)


def cues_for(text, audio, offset):
    """Locate whole, all-zero stereo frames. An ambiguous pause falls back to reading lengths."""
    parts = tts.clauses(text)
    with wave.open(str(audio), "rb") as wav:
        count = wav.getnframes()
        pcm = wav.readframes(count)
    stride = tts.FRAME_BYTES
    gap = round(tts.SENTENCE_PAUSE * tts.HZ) * stride
    boundaries = []
    for match in re.finditer(rb"\x00{" + str(gap).encode() + rb",}", pcm):
        start = (match.start()+stride-1)//stride
        end = match.end()//stride
        if start > 0 and end < count and end-start >= gap//stride:
            boundaries.append((start, end))
    if len(boundaries) == len(parts)-1:
        spans = zip([0, *(b for _, b in boundaries)], [*(a for a, _ in boundaries), count])
    else:
        weights = [len(tts.spoken_text(part)) for part in parts]
        total = sum(weights)
        edges = [round(count * sum(weights[:i]) / total) for i in range(len(parts)+1)]
        spans = zip(edges, edges[1:])
    return [(offset+a/tts.HZ, offset+b/tts.HZ, wrap(part)) for (a, b), part in zip(spans, parts)]


def timestamp(seconds, ass=False):
    k = 100 if ass else 1000
    sec, fraction = divmod(round(seconds*k), k)
    hour, rest = divmod(sec, 3600)
    minute, sec = divmod(rest, 60)
    if ass:
        return f"{hour}:{minute:02}:{sec:02}.{fraction:02}"
    return f"{hour:02}:{minute:02}:{sec:02},{fraction:03}"


def srt(path, cues):
    path.write_text("\n\n".join(f"{i}\n{timestamp(a)} --> {timestamp(b)}\n{text}"
                                for i, (a, b, text) in enumerate(cues, 1)) + "\n", encoding="utf-8")


def capsule(text):
    lines = text.splitlines()
    face = cards.font(300)
    scale = 30 / sum(face.getmetrics())
    w = math.ceil(max(face.getlength(line) for line in lines) * scale) + 40
    h = 30 * len(lines) + 16
    r = min(h//2, 20)
    k = round(r*.5523)
    shape = (f"m {r} 0 l {w-r} 0 b {w-r+k} 0 {w} {r-k} {w} {r} l {w} {h-r} "
             f"b {w} {h-r+k} {w-r+k} {h} {w-r} {h} l {r} {h} "
             f"b {r-k} {h} 0 {h-r+k} 0 {h-r} l 0 {r} b 0 {r-k} {r-k} 0 {r} 0")
    return rf"{{\an7\pos({(1920-w)//2},{1058-h})\p1\1c&H311C13&\1a&H38&}}{shape}"


def subtitles(path, cues):
    face = cards.font(30).getname()[0]
    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,{face},30,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,40,40,30,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    events = []
    for a, b, text in cues:
        timing = f"{timestamp(a, True)},{timestamp(b, True)},Caption,,0,0,0,,"
        events.append("Dialogue: 0," + timing + capsule(text))
        events.append("Dialogue: 1," + timing + text.replace("\n", r"\N"))
    path.write_text(header + "\n".join(events) + "\n", encoding="utf-8")


def silence(wav, samples):
    if samples < 0:
        raise ValueError("Voice tracks overlap or extend beyond the last frame")
    while samples:
        chunk = min(samples, tts.HZ)
        wav.writeframesraw(bytes(chunk * tts.FRAME_BYTES))
        samples -= chunk


def assemble(path, clips, frames):
    with wave.open(str(path), "wb") as wav:
        wav.setparams((tts.CHANNELS, 2, tts.HZ, 0, "NONE", "not compressed"))
        for start_frame, clip in clips:
            silence(wav, start_frame * SPF - wav.getnframes())
            with wave.open(str(clip), "rb") as src:
                if src.getparams()[:3] != (tts.CHANNELS, 2, tts.HZ):
                    raise ValueError(f"Unexpected PCM format: {clip}")
                while data := src.readframes(tts.HZ):
                    wav.writeframesraw(data)
        silence(wav, frames * SPF - wav.getnframes())


def crop(size, shot, at):
    w, h = size
    if not shot:
        return (0, 0, w, h)
    ramp = min(.8, (shot["end"]-shot["start"])/3)
    t = min(1., (at-shot["start"])/ramp, (shot["end"]-at)/ramp)
    ease = t*t*(3-2*t)
    # At full zoom the output still has > 1920 native pixels across.
    spans = [extent / (1 + .25*ease) for extent in size]
    left, top = [max(0, min(extent-span, (coord*dpr-extent/2)*ease + (extent-span)/2))
                 for extent, span, coord, dpr in zip(size, spans, shot["center"], (w/1600, h/900))]
    return (left, top, min(w, left+spans[0]), min(h, top+spans[1]))


def pictures(timeline, native, dest, count):
    times, names = zip(*timeline["frames"])
    previous = source = None
    starts = []
    try:
        for i in range(count):
            at = i/FPS
            frame = max(0, bisect_right(times, at)-1)
            shot = next((z for z in timeline["zooms"] if z["start"] <= at < z["end"]), None)
            if previous is None or frame != previous[0]:
                if source:
                    source.close()
                source = Image.open(native / names[frame])
            box = crop(source.size, shot, at)
            if (frame, box) != previous:
                path = dest / f"ui-{i:06}.png"
                source.resize(cards.SIZE, Image.Resampling.LANCZOS, box=box).save(path, compress_level=1)
                starts.append((i, path))
                previous = (frame, box)
    finally:
        if source:
            source.close()
    return starts


def encode(folder, starts, frames):
    # Explicit per-image time base prevents 25 fps quantisation in the concat demuxer.
    lines = ["ffconcat version 1.0"]
    for (i, path), (j, _) in zip(starts, starts[1:] + [(frames, None)]):
        lines += [f"file '{path.relative_to(folder)}'", f"option framerate {FPS}", f"duration {(j-i)/FPS:.9f}"]
    lines += [f"file '{starts[-1][1].relative_to(folder)}'", f"option framerate {FPS}"]
    (folder / "edit.ffconcat").write_text("\n".join(lines) + "\n")
    fonts = folder / "fonts"
    fonts.mkdir(exist_ok=True)
    font = fonts / cards.font_path().name
    if not font.exists():
        font.symlink_to(cards.font_path())
    filt = (f"fps={FPS},trim=end_frame={frames},setsar=1,format=yuv420p,split[clean][base];"
            "[base]ass=subtitles.ass:fontsdir=fonts[hard]")
    opts = ["-c:v", "libx264", "-preset", "medium", "-crf", 15, "-pix_fmt", "yuv420p",
            "-threads", 4, "-video_track_timescale", 90000]
    tts.run_ff("-loglevel", "error", "-f", "concat", "-safe", 0, "-i", "edit.ffconcat",
               "-filter_complex", filt, "-map", "[clean]", *opts, "clean.mp4",
               "-map", "[hard]", *opts, "hard.mp4", cwd=folder)


def chapter(n, timeline=None, native=None):
    ch = CHAPTERS[n]
    folder = WORK / ch.slug
    slides = cards.render_chapter(n, WORK)
    starts, clips, cues, samples = [], [], [], {}
    frames = 0

    def voice(key, at):
        script = ch.beats[key]
        wav = audio_path(script)
        clips.append((at, wav))
        new_cues = cues_for(script, wav, at/FPS)
        cues.extend(new_cues)
        return math.ceil(tts.probe_duration(wav)*FPS)

    for key, slide in slides.items():
        starts.append((frames, slide))
        speak = frames + 7
        length = voice(key, speak)
        samples[key] = (speak + length/2)/FPS
        frames = speak + length + 12

    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        if ch.live:
            if [b["key"] for b in timeline["beats"]] != list(ch.beats)[1:]:
                raise ValueError(f"Incomplete recording of {ch.slug}")
            for beat in timeline["beats"]:
                voice(beat["key"], frames + round(beat["start"]*FPS))
                samples[beat["key"]] = frames/FPS + beat["sample"]
            count = math.ceil(timeline["duration"]*FPS)
            starts += [(frames+i, path) for i, path in pictures(timeline, native, Path(tmp), count)]
            frames += count
        assemble(folder / "aligned.wav", clips, frames)
        subtitles(folder / "subtitles.ass", cues)
        encode(folder, starts, frames)

    tts.master(folder / "aligned.wav", folder / "voice.m4a")
    tts.run_ff("-i", folder / "hard.mp4", "-i", folder / "voice.m4a", "-map", "0:v", "-map", "1:a",
               "-c", "copy", "-movflags", "+faststart", folder / "chapter.mp4")
    if ch.live:
        dest = OUTPUT / "chapters" / (ch.slug + ".mp4")
        dest.parent.mkdir(parents=True, exist_ok=True)
        (folder / "chapter.mp4").replace(dest)
    edit = dict(frames=frames, cues=cues, samples=samples)
    (folder / "edit.json").write_text(json.dumps(edit, ensure_ascii=False))
    return edit


def full():
    frames, clips, cues, durations = 0, [], [], []
    for ch in CHAPTERS:
        folder = WORK / ch.slug
        edit = json.loads((folder / "edit.json").read_text())
        clips.append((frames, folder / "aligned.wav"))
        cues.extend((a+frames/FPS, b+frames/FPS, line) for a, b, line in edit["cues"])
        frames += edit["frames"]
        durations.append(edit["frames"]/FPS)
    assemble(WORK / "full.wav", clips, frames)
    tts.master(WORK / "full.wav", WORK / "full.m4a")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUTPUT) as tmp:
        staging = Path(tmp)
        captions = staging / (FULL + ".srt")
        srt(captions, cues)
        for kind in ("hard", "clean"):
            manifest = WORK / (kind + ".ffconcat")
            manifest.write_text("ffconcat version 1.0\n" + "".join(
                f"file '{ch.slug}/{kind}.mp4'\nduration {duration:.9f}\n"
                for ch, duration in zip(CHAPTERS, durations)))
            args = ["-f", "concat", "-safe", 1, "-i", manifest, "-i", WORK / "full.m4a"]
            soft = kind == "clean"
            if soft:
                args += ["-i", captions]
            args += ["-map", "0:v", "-map", "1:a", "-c", "copy"]
            if soft:
                args += ["-map", "2:s", "-c:s", "mov_text", "-metadata:s:s:0", "language=zho",
                         "-disposition:s:0", "0"]
            name = FULL + ("_clean.mp4" if soft else ".mp4")
            tts.run_ff(*args, "-movflags", "+faststart", staging / name)
        for path in staging.iterdir():
            path.replace(OUTPUT / path.name)
