"""Chrome CDP capture, presentation clock, error observation and camera controls."""

import base64
import json
import re
import struct
import time
from contextlib import contextmanager

from playwright.sync_api import expect, sync_playwright

from . import tts
from .narration import audio_path
from .storyboard import CHAPTERS

CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
VIEW = {"width": 1600, "height": 900}
DPR = 2
NATIVE = (3200, 1800)

OVERLAY = r"""
document.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent = `
    .ant-message { top:52px !important }
    #film { position:fixed;inset:0;width:100vw;height:100vh;margin:0;border:0;padding:0;
            pointer-events:none;background:transparent;overflow:hidden;color:#f4f7fc }
    #film b { position:absolute;top:8px;left:50%;transform:translateX(-50%);border-radius:20px;
              padding:5px 15px;background:#131c31ed;font:500 14px/20px sans-serif }
    #film i { position:absolute;box-sizing:border-box;opacity:0 }
    #pointer { width:17px;height:23px;background:#6366f1;top:0;left:0;
               clip-path:polygon(0 0,100% 65%,59% 67%,40% 99%);transition:transform .18s ease-out }
    #focus { border:2px solid #6366f1bb;border-radius:6px;box-shadow:0 0 0 4px #9396ff30;transition:opacity .22s }
    #ripple { width:26px;height:26px;border-radius:50%;border:2px solid #6366f1 }
  `;
  document.head.append(style);
  const film = document.createElement('div');
  film.id = 'film';
  film.setAttribute('popover', 'manual');
  film.innerHTML = '<b></b><i id="focus"></i><i id="pointer"></i><i id="ripple"></i>';
  document.body.append(film);
  film.showPopover();
  film.querySelector('b').textContent = BADGE;
  const focus = film.querySelector('#focus'), pointer = film.querySelector('#pointer');
  document.addEventListener('mousemove', e => {
    pointer.style.opacity = 1;
    pointer.style.transform = 'translate('+e.clientX+'px,'+e.clientY+'px)';
  }, true);
  document.addEventListener('pointerdown', e => {
    const ripple = film.querySelector('#ripple');
    Object.assign(ripple.style, {left:e.clientX-13+'px', top:e.clientY-13+'px'});
    ripple.animate([{opacity:1, transform:'scale(.25)'},{opacity:0, transform:'scale(2.7)'}], 620);
  }, true);
  let fade;
  window.filmFocus = el => {
    const r = el.getBoundingClientRect();
    Object.assign(focus.style, {left:r.left-3+'px', top:r.top-3+'px', width:r.width+6+'px',
                                height:r.height+6+'px', opacity:1});
    clearTimeout(fade);
    fade = setTimeout(() => focus.style.opacity=0, 1700);
  };
  const seen = new WeakSet();
  window.filmErrors = [];
  window.filmAllowed = null;
  new MutationObserver(() => {
    for (const el of document.querySelectorAll('.ant-message-error')) {
      const text = el.textContent.trim();
      if (!text || seen.has(el)) continue;
      seen.add(el);
      window.filmErrors.push({text, allowed:window.filmAllowed !== null && text === window.filmAllowed});
    }
  }).observe(document.body, {childList:true, subtree:true, characterData:true, attributes:true,
                              attributeFilter:['class']});
});
"""


class Camera:
    def __init__(self, page):
        self.p = page
        self.console_errors = []
        self.page_errors = []
        self.zooms = []
        self.sample = None
        page.on("console", lambda msg: self.console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda exc: self.page_errors.append(str(exc)))
        page.set_default_timeout(10000)

    def check(self):
        toasts = self.p.evaluate("window.filmErrors")
        errors = self.console_errors + self.page_errors + [t["text"] for t in toasts if not t["allowed"]]
        if errors:
            raise RuntimeError(f"Browser error: {errors}")
        return toasts

    @contextmanager
    def allow_errors(self, text):
        self.check()
        self.p.evaluate("s => window.filmAllowed = s", text)
        try:
            yield
            self.p.wait_for_function("s => window.filmErrors.some(e => e.allowed && e.text === s)", arg=text)
        finally:
            self.p.evaluate("window.filmAllowed = null")
        self.check()

    def focus(self, target):
        target.wait_for(state="visible")
        target.scroll_into_view_if_needed()
        target.evaluate("""el => {
            const r = el.getBoundingClientRect();
            if (r.top < 45 || r.bottom > innerHeight - 85)
                el.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
            window.filmFocus(el);
        }""")
        box = target.bounding_box()
        x = max(2, min(1598, box["x"] + box["width"] * .5))
        y = max(2, min(898, box["y"] + min(box["height"] * .5, 40)))
        self.p.mouse.move(x, y, steps=5)
        return target

    def click(self, target):
        self.focus(target)
        self.p.wait_for_timeout(180)
        target.click()
        self.check()

    def button(self, name, scope=None):
        # AntD may insert a space in the name of two-character Chinese buttons.
        pattern = r"\s*".join(map(re.escape, name)) if len(name) == 2 else re.escape(name)
        return (scope or self.p).get_by_role("button").filter(has_text=re.compile(r"^\s*" + pattern + r"\s*$"))

    def tab(self, name, scope=None):
        self.click((scope or self.p).get_by_role("tab", name=re.compile(re.escape(name) + "$")))

    def select(self, combo, option):
        widget = combo.locator("xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' ant-select ')][1]")
        self.click(widget)
        popup = self.p.locator(".ant-select-dropdown:visible")
        item = popup.locator(".ant-select-item-option-content").filter(has_text=re.compile("^" + re.escape(option) + "$"))
        item.wait_for(state="visible")
        self.p.wait_for_timeout(450)
        self.click(item)

    def at(self, fraction):
        """Stage the next visible action at a fraction of this beat's measured voice track."""
        remain = self.beat_start + fraction * self.voice_seconds - time.monotonic()
        if remain > 0:
            self.p.wait_for_timeout(round(remain * 1000))

    def zoom(self, target, seconds=2.4):
        """Log a settled viewport for a native-pixel eased crop during composition."""
        box = self.focus(target).bounding_box()
        center = [box["x"] + box["width"]/2, box["y"] + box["height"]/2]
        start = time.monotonic() - self.origin
        self.p.wait_for_timeout(round(seconds * 1000))
        end = time.monotonic() - self.origin
        self.zooms.append(dict(start=start, end=end, center=center))
        self.sample = (start + end) / 2


class FrameCapture:
    def __init__(self, page, directory):
        self.session = page.context.new_cdp_session(page)
        self.directory = directory
        self.offset = time.monotonic() - time.time()
        self.entries = []
        self.bad_size = None

    def frame(self, event):
        data = base64.b64decode(event["data"])
        size = struct.unpack(">II", data[16:24])
        if size != NATIVE:
            self.bad_size = size
        else:
            name = f"{len(self.entries):06}.png"
            (self.directory / name).write_bytes(data)
            self.entries.append((event["metadata"]["timestamp"] + self.offset, name))
        self.session.send("Page.screencastFrameAck", {"sessionId": event["sessionId"]})

    def start(self, page):
        self.session.on("Page.screencastFrame", self.frame)
        self.session.send("Page.startScreencast", dict(format="png", maxWidth=NATIVE[0],
                                                       maxHeight=NATIVE[1], everyNthFrame=1))
        deadline = time.monotonic() + 6
        while not self.entries and not self.bad_size and time.monotonic() < deadline:
            page.wait_for_timeout(50)
        if self.bad_size or not self.entries:
            raise CaptureStartupError(f"Chrome capture expected {NATIVE}, got {self.bad_size or 'no frames'}")

    def validate(self):
        if self.bad_size or not self.entries:
            raise RuntimeError(f"Chrome capture expected {NATIVE}, got {self.bad_size or 'no frames'}")

    def finish(self, origin):
        self.session.send("Page.stopScreencast")
        self.session.detach()
        self.validate()
        return [(stamp-origin, name) for stamp, name in sorted(self.entries)]


class CaptureStartupError(RuntimeError):
    """The initial Chrome compositor surface was unavailable or had the wrong scale."""


def record(n, base, folder, frames):
    for attempt in range(3):
        try:
            return record_once(n, base, folder, frames)
        except CaptureStartupError:
            if attempt == 2:
                raise
            print("Relaunching Chrome to calibrate the native capture surface", flush=True)


def record_once(n, base, folder, frames):
    from .scenes import ACTIONS

    ch = CHAPTERS[n]
    badge = f"第 {n:02} 章 · {ch.title}  /  {ch.role}"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME, args=[
            "--force-device-scale-factor=2", "--window-size=1600,1060", "--screen-info={3600x2200}",
        ])
        try:
            # A new nonpersistent context gives every chapter its own seeded localStorage.
            ctx = browser.new_context(viewport=VIEW, screen=VIEW, device_scale_factor=DPR, locale="zh-CN")
            ctx.add_init_script(OVERLAY.replace("BADGE", json.dumps(badge)))
            page = ctx.new_page()
            camera = Camera(page)
            page.goto(base)
            expect(page.locator(".metric")).to_have_count(5)
            expect(page.locator("#film b")).to_have_text(badge)
            capture = FrameCapture(page, frames)
            capture.start(page)
            camera.origin = time.monotonic()
            beats = []
            for key, script in ch.beats.items():
                if key == "card":
                    continue
                print(f"Recording {ch.slug} / {key}", flush=True)
                camera.beat_start = time.monotonic()
                camera.voice_seconds = tts.probe_duration(audio_path(script))
                camera.sample = None
                ACTIONS[key](camera)
                done = time.monotonic() - camera.origin
                camera.at(1)
                page.wait_for_timeout(400)
                camera.check()
                beats.append(dict(key=key, start=camera.beat_start-camera.origin,
                                  sample=camera.sample if camera.sample is not None else done))
            duration = time.monotonic() - camera.origin
            entries = capture.finish(camera.origin)
            timeline = dict(beats=beats, duration=duration, zooms=camera.zooms,
                            capture=dict(size=NATIVE, viewport=VIEW, dpr=DPR, frame_count=len(entries)),
                            toasts=camera.check(), console_errors=camera.console_errors, page_errors=camera.page_errors)
            (folder / "timeline.json").write_text(json.dumps(timeline, ensure_ascii=False))
            return {**timeline, "frames": entries}
        finally:
            browser.close()
