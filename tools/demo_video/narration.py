"""Reusable speech cache keyed by the source copy and speech processing recipe."""

import asyncio
import hashlib
import time
import wave
from pathlib import Path

from . import WORK, tts


def audio_path(text):
    recipe = Path(tts.__file__).read_bytes()
    digest = hashlib.sha256(recipe + b"\0" + text.encode()).hexdigest()
    return WORK / "speech" / (digest + ".wav")


def render(text):
    target = audio_path(text)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        try:
            with wave.open(str(target), "rb") as wav:
                if ((wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (tts.HZ, tts.CHANNELS, 2)
                        and wav.getnframes() and len(wav.readframes(wav.getnframes())) == wav.getnframes() * tts.FRAME_BYTES):
                    return target
        except (wave.Error, EOFError):
            pass
    for attempt in range(3):
        try:
            asyncio.run(tts.synthesize(text, target))
            return target
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
