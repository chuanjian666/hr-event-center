"""Offline checks. No speech service, server or browser is started."""

import re
import tempfile
import unittest
import wave
from pathlib import Path

from PIL import Image

from . import ROOT, cards, compose, scenes, tts
from .storyboard import CHAPTERS


class PipelineTest(unittest.TestCase):
    def test_spoken_copy(self):
        cases = (
            ("Aira HRBP HR EC", "艾拉人力资源业务伙伴人力资源员工中心"),
            ("MCP", "M C P 协议"), ("MCP 协议", "M C P 协议"),
            ("CEL DLQ PII", "过滤表达式死信队列敏感隐私"),
            ("JSON Schema Payload Playground Digest Kafka", "参数规范报文调试台聚合窗口卡夫卡"),
            ("DAY_1 DAY_30 DAY_90 DAY_180", "首日三十天九十天一百八十天"),
            ("重放、重试、去重、重复、成功率", "崇放、崇试、去崇、崇复、成功律"),
            ("CHROME DAY_100 HRBP_ID 重型", "CHROME DAY_100 HRBP_ID 重型"),
        )
        for source, expected in cases:
            with self.subTest(source=source):
                self.assertEqual(tts.spoken_text(source), expected)

    def test_approved_storyboard_and_scene_dispatch(self):
        slugs = ("00_intro", "01_overview_sources", "02_event_catalog", "03_subscriptions",
                 "04_playground_trace", "05_mcp_hub", "06_outro")
        self.assertEqual(tuple(c.slug for c in CHAPTERS), slugs)
        doc = (ROOT / "docs/demo-video-spec.md").read_text().split("## 4.")[0]
        sections = re.split(r"^### 第 \d+ 章 ", doc, flags=re.M)[1:]
        self.assertEqual(len(sections), len(CHAPTERS))
        for ch, section in zip(CHAPTERS, sections):
            beats = re.findall(r"^- \*\*`(\w+)`\*\*", section, re.M)
            scripts = re.findall(r"^  > (.+)$|^- \*\*`card`\*\*（章节分隔卡）：(.+)$", section, re.M)
            self.assertEqual(list(ch.beats), beats)
            self.assertEqual(list(ch.beats.values()), [a or b for a, b in scripts])
        self.assertEqual(set(scenes.ACTIONS), {k for ch in CHAPTERS if ch.live for k in ch.beats if k != "card"})

    def test_all_cards_and_safe_zone(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = cards.render_slides(tmp)
            self.assertEqual(len(set(paths)), 12)
            for path in paths:
                with self.subTest(card=path.name), Image.open(path) as im:
                    self.assertEqual(im.size, (1920, 1080))
                    self.assertEqual(im.getpixel((0, 12)), (99, 102, 241))
                    self.assertEqual(im.getpixel((0, 13)), (19, 28, 49))
                    self.assertEqual(im.crop((0, 917, 1920, 1080)).getcolors(), [(1920*163, (19, 28, 49))])
        with self.assertRaises(ValueError):
            cards.Slide().text((100, 150, 101, 155), "试用期", 36)

    def test_captions(self):
        for text in [v for ch in CHAPTERS for v in ch.beats.values()] + ["事"*127]:
            for clause in tts.clauses(text):
                wrapped = compose.wrap(clause)
                self.assertEqual(wrapped.replace("\n", ""), clause)
                self.assertTrue(all(len(line) <= 32 for line in wrapped.splitlines()))
                self.assertIn(r"\p1", compose.capsule(wrapped))
        self.assertEqual(compose.wrap("首日提醒"), "首日提醒")

    def test_pcm_cues_and_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "beat.wav"
            voiced = b'\x31\x12\x31\x12' * tts.HZ
            gap = bytes(round(tts.HZ * tts.SENTENCE_PAUSE) * tts.FRAME_BYTES)
            for pause in (gap, b'', gap + voiced + gap):
                with wave.open(str(path), "wb") as wav:
                    wav.setparams((2, 2, tts.HZ, 0, "NONE", "not compressed"))
                    wav.writeframes(voiced + pause + voiced)
                a, b = compose.cues_for("首日。办理入职。", path, 5)
                self.assertEqual((a[0], a[2], b[2]), (5, "首日。", "办理入职。"))
                self.assertLessEqual(a[1], b[0])
                self.assertAlmostEqual(b[1], 5 + tts.probe_duration(path))
                if pause == gap:
                    self.assertAlmostEqual(a[1], 6)
                    self.assertAlmostEqual(b[0], 6 + tts.SENTENCE_PAUSE)
                else:
                    self.assertAlmostEqual(a[1], 5 + (b[1]-5)*3/8)
                self.assertEqual(len(compose.cues_for("一句话。", path, 0)), 1)


if __name__ == "__main__":
    unittest.main()
