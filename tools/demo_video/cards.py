"""1920 × 1080 editorial cards with measured ink boxes and a reserved subtitle band."""

from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from . import WORK
from .storyboard import CHAPTERS

SIZE = (1920, 1080)
SAFE_Y = 917
BG, PANEL, EMPHASIS, STROKE = "#131c31", "#1c2742", "#222d52", "#334166"
BRAND, LILAC, MINT, INK, MUTED = "#6366f1", "#9396ff", "#4fd1a5", "#f4f7fc", "#b8c3d9"
ROUTE = (
    ("事件源接入", "测试飞书长连接，查看插件配置"),
    ("参数契约", "查看入职提醒的字段、敏感标记与历史版本"),
    ("订阅治理", "按角色配置过滤、脱敏、聚合与审批"),
    ("链路追踪", "模拟首日提醒，追踪派生待办并恢复投递"),
    ("MCP 接入", "查询授权历史，核验循环拦截与审计记录"),
)


@lru_cache
def font_path():
    for path in ("/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/Hiragino Sans GB.ttc",
                 "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"):
        if Path(path).is_file():
            return Path(path)
    raise RuntimeError("Install PingFang, Hiragino Sans GB or Noto Sans CJK for Chinese typesetting.")


@lru_cache
def font(size, bold=False):
    path = font_path()
    return ImageFont.truetype(str(path), size, index=2 if bold and path.name.startswith("Hiragino") else 0)


class Slide:
    def __init__(self):
        self.image = Image.new("RGB", SIZE, BG)
        self.draw = ImageDraw.Draw(self.image)
        self.draw.rectangle((0, 0, 1919, 12), fill=BRAND)
        self.text((100, 74, 960, 136), "序流 · HR Event Center", 36, bold=True)
        self.text((1592, 83, 1820, 134), "端到端产品演示", 28, MUTED)
        for y in (162, SAFE_Y - 1):
            self.draw.line((100, y, 1820, y), fill=STROKE, width=1)

    def text(self, box, value, size, color=INK, bold=False):
        x, y, right, bottom = box
        if not (0 <= x < right <= SIZE[0] and 0 <= y < bottom <= SAFE_Y):
            raise ValueError(f"Invalid text box {box}: {value}")
        face = font(size, bold)
        for line in value.splitlines():
            left, top, end, base = self.draw.textbbox((0, 0), line, font=face)
            if x + end - left > right or y + base - top > bottom:
                raise ValueError(f"Text exceeds {box}: {line}")
            self.draw.text((x - left, y - top), line, font=face, fill=color)
            y += max(size, base - top) + 12

    def panel(self, box, active=False):
        self.draw.rounded_rectangle(box, radius=18, fill=EMPHASIS if active else PANEL,
                                    width=2, outline=LILAC if active else STROKE)

    def heading(self, section, title):
        self.text((100, 210, 1820, 254), section, 28, MINT)
        self.text((96, 280, 1820, 362), title, 65, bold=True)


def opening(closing=False):
    s = Slide()
    s.text((100, 275, 1750, 340), "序流 HR 事件中心" if closing else "轻量化 HR 事件中心", 42, LILAC)
    s.text((95, 389, 1820, 556), "感谢观看" if closing else "员工入职 180 天", 118, bold=True)
    s.text((100, 600, 1820, 678), "让每个业务事件契约清晰、按需订阅、智能体友好" if closing
           else "从入职提醒到转正面谈，跟随一条事件走完整个协作周期", 43, MUTED)
    if not closing:
        s.draw.line((130, 765, 1700, 765), fill=STROKE, width=3)
        for i, title in enumerate(("入职首日", "30 天", "90 天", "180 天")):
            x = 130 + i * 493
            s.draw.ellipse((x-8, 757, x+8, 773), fill=MINT)
            s.text((x-10, 800, x+220, 852), title, 31)
    return s


def columns(section, title, panels, active):
    s = Slide()
    s.heading(section, title)
    for i, (label, heading, detail) in enumerate(panels):
        x = 100 + i * 584
        s.panel((x, 407, x + 552, 849), active=i == active)
        s.text((x+34, 449, x+519, 496), label, 29, MINT)
        s.text((x+32, 552, x+519, 619), heading, 46, bold=True)
        s.text((x+34, 676, x+520, 817), detail, 31, MUTED)
    return s


def route():
    s = Slide()
    s.heading("演示路线", "从事件接入到智能体回写")
    for i, (name, detail) in enumerate(ROUTE):
        y = 390 + 97 * i
        s.panel((100, y, 1820, y + 82), active=i == 0)
        s.text((134, y+24, 226, y+66), f"{i+1:02}", 29, LILAC)
        s.text((244, y+20, 630, y+70), name, 35, bold=True)
        s.text((680, y+24, 1760, y+73), detail, 31, MUTED)
    return s


def divider(n):
    ch = CHAPTERS[n]
    s = Slide()
    s.text((100, 302, 1270, 362), f"第 {n:02} 章   /   {ch.role}", 38, LILAC)
    s.text((96, 424, 1310, 547), ch.title, 65, bold=True)
    s.text((100, 615, 1310, 704), ROUTE[n-1][1], 37, MUTED)
    s.draw.line((1390, 280, 1390, 680), fill=STROKE, width=3)
    for i, (name, _) in enumerate(ROUTE):
        y = 280 + i * 100
        active = i + 1 == n
        s.draw.ellipse((1380, y-10, 1400, y+10), fill=MINT if active else STROKE)
        s.text((1430, y-15, 1495, y+30), f"{i+1:02}", 27, MINT if active else MUTED)
        s.text((1510, y-16, 1820, y+32), name, 32, INK if active else MUTED, active)
    return s


def boundaries():
    s = Slide()
    s.heading("产品定位", "轻量化事件中心的四条边界")
    limits = (
        ("流程编排", "通过发布订阅解耦，流程编排交给专用引擎。"),
        ("基础设施", "单库即可运行，存量消息队列可按需接入。"),
        ("运营看板", "聚焦事件流转与投递治理，复杂报表由下游承接。"),
        ("机密数据", "订阅须经审批，出站数据按权限脱敏。"),
    )
    for i, (name, detail) in enumerate(limits):
        x, y = 100 + (i % 2)*875, 400 + (i // 2)*231
        s.panel((x, y, x+845, y+200))
        s.text((x+34, y+34, x+810, y+94), name, 39, LILAC, True)
        s.text((x+34, y+117, x+810, y+182), detail, 29, MUTED)
    return s


def render_chapter(n, destination=WORK):
    ch = CHAPTERS[n]
    folder = Path(destination) / ch.slug
    folder.mkdir(parents=True, exist_ok=True)
    layouts = {
        "welcome": opening, "route": route, "card": lambda: divider(n),
        "problem": lambda: columns("业务痛点", "点对点对接，难在哪里？", (
            ("扩展", "新增订阅方", "每增加一个协作方，\n上游都要调整对接代码。"),
            ("权限", "员工隐私", "不同角色需要不同字段，\n全量传输容易过度暴露。"),
            ("运维", "投递与循环", "消息遗漏或反复触发时，\n难以定位问题发生的位置。")), 1),
        "positioning": lambda: columns("架构定位", "一条业务事件如何抵达下游", (
            ("上游 · 接入", "系统与智能体", "员工中心、飞书长连接、\n存量队列及智能体派生事件"),
            ("中心 · 治理", "序流事件中心", "参数校验、条件过滤、\n字段脱敏与投递重试"),
            ("下游 · 订阅", "按需消费", "业务系统实时或聚合订阅，\n智能体通过 MCP 接入。")), 1),
        "summary": lambda: columns("价值回顾", "回到员工入职 180 天", (
            ("接入", "统一参数契约", "上游按版本发布，\n新增订阅方无需逐一对接。"),
            ("协作", "最小字段范围", "首日设备准备只看所需名单，\n试用期面谈由关怀督办跟进。"),
            ("追踪", "可核验的回写", "顺着因果链查看承接结果，\n异常投递可定位、可重试。")), 2),
        "boundaries": boundaries, "thanks": lambda: opening(True),
    }
    paths = {}
    for key in ch.beats if not ch.live else ("card",):
        path = folder / (key + ".png")
        layouts[key]().image.save(path)
        paths[key] = path
    return paths


def render_slides(destination=WORK):
    """Render the complete set of twelve production cards in playback order."""
    return [path for n in range(len(CHAPTERS)) for path in render_chapter(n, destination).values()]
