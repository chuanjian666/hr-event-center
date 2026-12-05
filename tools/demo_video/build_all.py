"""Build the whole film or selected chapters, e.g. --chapters 04 05."""

import argparse
import fcntl
import json
import shutil
import subprocess
import tempfile
from contextlib import contextmanager, nullcontext
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from . import OUTPUT, ROOT, WORK, compose, narration, qa, recorder, tts
from .storyboard import CHAPTERS


class ConsoleHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        if not Path(path).suffix and not Path(self.translate_path(path)).is_file():
            self.path = "/index.html"
        super().do_GET()

    def log_message(self, format, *args):
        pass


@contextmanager
def console():
    subprocess.run(["npm", "run", "build"], cwd=ROOT, check=True)
    directory = ROOT / "apps/web/dist"
    if not (directory / "index.html").is_file():
        raise FileNotFoundError(directory / "index.html")
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(ConsoleHandler, directory=str(directory))) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def chapter_id(value):
    for n, ch in enumerate(CHAPTERS):
        if value in (str(n), f"{n:02}", ch.slug):
            return n
    raise argparse.ArgumentTypeError(f"Unknown chapter {value!r}. Choose 00 through 06 or a slug.")


def build(numbers):
    full = numbers == list(range(len(CHAPTERS)))
    live = any(CHAPTERS[n].live for n in numbers)
    if not shutil.which("ffprobe"):
        raise RuntimeError("Install ffprobe (brew install ffmpeg).")
    if live and not Path(recorder.CHROME).is_file():
        raise FileNotFoundError(recorder.CHROME)
    tts.ffmpeg()
    for n in numbers:
        for script in CHAPTERS[n].beats.values():
            narration.render(script)
    with console() if live else nullcontext() as base:
        for n in numbers:
            ch = CHAPTERS[n]
            folder = WORK / ch.slug
            folder.mkdir(parents=True, exist_ok=True)
            print(f"Building {ch.slug}", flush=True)
            with tempfile.TemporaryDirectory(prefix="capture-", dir=folder) as tmp:
                native = Path(tmp)
                timeline = recorder.record(n, base, folder, native) if ch.live else None
                compose.chapter(n, timeline, native)
    if full:
        compose.full()
    qa.verify(numbers, full)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chapters", type=chapter_id, nargs="+", metavar="CHAPTER",
                        default=list(range(len(CHAPTERS))), help="Numbers or slugs; default is the full film.")
    numbers = sorted(set(parser.parse_args().chapters))
    WORK.mkdir(parents=True, exist_ok=True)
    with (WORK / "build.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        report = dict(scope=[CHAPTERS[n].slug for n in numbers], passed=False)
        qa.write_report({**report, "status": "building"})
        try:
            build(numbers)
        except Exception as exc:
            # Preserve the measured QA diagnostics when verify() itself failed.
            current = json.loads((OUTPUT / "qa_report.json").read_text())
            if current.get("status") == "building":
                qa.write_report({**report, "error": str(exc)})
            raise


if __name__ == "__main__":
    main()
