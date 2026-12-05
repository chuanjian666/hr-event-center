"""Public console interactions. Every result is checked against the visible application."""

import json
import re
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect

EC = "ec.onboarding.milestone.reminder"
FOLLOWUP = "aira.probation.followup.created"


def nav(c, path):
    c.click(c.p.locator(f'aside nav a[href="{path}"]'))


def row(c, text, scope=None):
    scope = scope or c.p
    return scope.get_by_role("row").filter(has=c.p.get_by_text(text, exact=True))


def drawer(c):
    return c.p.get_by_role("dialog")


def close(c):
    c.click(drawer(c).locator(".ant-drawer-close"))
    expect(drawer(c)).to_have_count(0)


def code(c, title, scope=None):
    return (scope or c.p).locator(".code-block").filter(has=c.p.get_by_text(title, exact=True)).locator("pre")


def masked(data):
    employees = data["employees"]
    if not employees or not all(e["email"] == e["hrbpId"] == "***" for e in employees):
        raise ValueError("Expected masked email and HRBP for every employee")


def show_line(pre, field):
    pre.evaluate(r"""(el, field) => {
        const line = el.textContent.split('\n').findIndex(s => s.includes(field));
        el.scrollTop = Math.max(0, line-5) * parseFloat(getComputedStyle(el).lineHeight);
    }""", field)


def overview(c):
    c.focus(c.p.locator(".metrics"))
    c.at(.35)
    c.zoom(c.p.locator(".flow-nodes"))
    c.at(.70)
    c.focus(c.p.get_by_role("heading", name="近期事件流"))


def sources_list(c):
    nav(c, "/sources")
    for plugin in ("http_push", "feishu_ws", "mcp", "kafka_consumer"):
        expect(c.p.get_by_role("cell", name=plugin, exact=True)).to_be_visible()
    c.zoom(c.p.locator("tbody"))


def test_feishu(c):
    source = row(c, "飞书开放平台")
    c.click(c.button("测试连接", source))
    toast = c.p.locator(".ant-message-success").filter(has_text="模拟握手成功")
    c.zoom(toast, 1.4)
    c.focus(source)


def dynamic_form(c):
    c.click(c.button("新建事件源"))
    combo = drawer(c).get_by_role("combobox", name="接入插件")
    c.select(combo, "飞书长连接 · feishu_ws")
    c.focus(drawer(c).get_by_text("应用 ID", exact=True))
    c.at(.45)
    c.select(combo, "Kafka Consumer · kafka_consumer")
    c.zoom(drawer(c).get_by_label("消费组", exact=True))
    c.at(.90)
    close(c)


def catalog_list(c):
    nav(c, "/events")
    expect(row(c, FOLLOWUP)).to_contain_text("CONFIDENTIAL")
    c.zoom(c.p.locator("tbody:visible"))


def visual_fields(c):
    c.click(c.button("参数与版本", row(c, EC)))
    c.focus(row(c, "milestone", drawer(c)))
    c.at(.40)
    search = drawer(c).get_by_placeholder("搜索字段路径")
    c.focus(search).fill("employees")
    expect(row(c, "employees[].email", drawer(c))).to_contain_text("敏感")
    c.zoom(drawer(c).locator("tbody:visible"))


def schema_sync(c):
    c.tab("JSON Schema", drawer(c))
    c.focus(drawer(c).get_by_role("textbox", name="JSON Schema"))
    c.at(.37)
    c.tab("示例 Payload", drawer(c))
    c.focus(drawer(c).get_by_role("textbox", name="示例 Payload"))
    c.at(.69)
    combo = drawer(c).get_by_role("combobox", name="历史版本")
    c.select(combo, "v1 · 历史版本")
    c.zoom(drawer(c).locator(".inline-bar").filter(has=c.p.get_by_role("combobox", name="历史版本")))


def consumers(c):
    nav(c, "/subscriptions")
    c.focus(row(c, "sys-payroll"))
    c.at(.35)
    c.zoom(row(c, "agent-aira").locator(".scopes"))


def rules_list(c):
    c.tab("订阅与路由规则")
    expect(row(c, "审批跟进试运行")).to_contain_text("PENDING_APPROVAL")
    c.zoom(c.p.locator("tbody:visible"))
    c.at(.68)
    c.focus(row(c, "部门薪酬异动汇总"))


def filter_redact(c):
    c.click(c.button("编辑", row(c, "首日设备准备")))
    c.focus(drawer(c).get_by_label("CEL 过滤规则"))
    c.at(.23)
    c.click(c.button("用事件示例试跑", drawer(c)))
    # The catalog sample is DAY_180 and the IT rule deliberately excludes it.
    c.zoom(drawer(c).get_by_text("CEL 结果 · false", exact=True), 1.6)
    c.at(.50)
    c.click(c.button("预览出站报文", drawer(c)))
    out = code(c, "出站参数预览", drawer(c))
    masked(json.loads(out.inner_text()))
    show_line(out, '"hrbpId"')
    c.zoom(out)
    c.at(.92)
    close(c)


def approval(c):
    sub = row(c, "审批跟进试运行")
    c.focus(sub)
    c.at(.35)
    c.click(c.button("通过", sub))
    c.click(c.button("确认", c.p.locator(".ant-popconfirm:visible")))
    expect(sub).to_contain_text("ACTIVE")
    c.zoom(sub)


def dry_run(c):
    # Resolve the seeded two-hop root before publishing; table row order changes on publish.
    href = c.p.locator(".overview-middle a[href^='/traces?event=']").get_attribute("href")
    c.seed_root = parse_qs(urlparse(href).query)["event"][0]
    nav(c, "/events")
    c.tab("Event Playground")
    c.select(c.p.locator(".panel-body label .ant-select input"), "员工入职周期提醒 · " + EC)
    editor = c.p.locator(".playground textarea")
    data = json.loads(editor.input_value())
    data["milestone"] = "DAY_1"
    c.focus(editor).fill(json.dumps(data, ensure_ascii=False, indent=2))
    editor.evaluate("el => el.scrollTop = 0")
    c.at(.32)
    c.click(c.button("试跑校验与路由预览"))
    expect(c.p.locator(".playground h3 .status")).to_have_text("VALID")
    for identity in ("agent-aira", "agent-it"):
        preview = c.p.locator(".preview-route").filter(has_text=identity)
        expect(preview).to_contain_text("路由命中")
        c.focus(preview.locator("strong"))
    out = code(c, "变换后出站数据", preview)
    masked(json.loads(out.inner_text()))
    for pre in preview.locator("pre").all():
        show_line(pre, '"hrbpId"')
    c.zoom(preview.locator(".form-pair"))


def publish_and_trace(c):
    c.click(c.button("模拟真实发布"))
    expect(c.p.get_by_text("事件已发布", exact=True)).to_be_visible()
    link = c.p.get_by_role("link", name="查看本次链路追踪 →")
    event_id = parse_qs(urlparse(link.get_attribute("href")).query)["event"][0]
    c.click(link)
    expect(drawer(c).get_by_text(event_id, exact=True)).to_be_visible()
    c.focus(drawer(c).locator(".tree-box"))
    c.at(.42)
    aira = drawer(c).locator(".ant-collapse-item").filter(has_text="agent-aira")
    # Collapse's default active item depends on whether the callback arrived before mount.
    expect(aira).to_contain_text("SUCCEEDED")
    if not aira.locator(".delivery-detail").is_visible():
        c.click(aira.locator(".ant-collapse-header"))
    summary = aira.locator("pre").filter(has_text="已推送 3 位 HRBP")
    c.zoom(summary)


def multi_hop(c):
    close(c)
    c.click(c.button("查看链路", row(c, c.seed_root)))
    tree = drawer(c).locator(".tree-box")
    expect(tree).to_contain_text("HOP 0")
    c.zoom(tree)
    c.at(.47)
    child = tree.locator(".tree-title").filter(has_text=FOLLOWUP)
    expect(child).to_contain_text("HOP 1")
    c.click(child)
    care = drawer(c).locator(".ant-collapse-header").filter(has_text="agent-care")
    expect(care).to_contain_text("DELIVERED")
    c.zoom(care)


def dlq_retry(c):
    close(c)
    c.tab("死信队列（1）")
    delivery = row(c, "首日设备准备")
    expect(delivery).to_contain_text("503")
    c.zoom(delivery, 1.6)
    c.click(c.button("查看链路", delivery))
    failed_event = drawer(c).locator(".trace-meta code").filter(has_text=re.compile("^evt_")).inner_text()
    close(c)
    c.at(.42)
    c.click(c.button("立即重试", delivery))
    expect(c.p.locator(".ant-message-success").filter(has_text="投递已重试")).to_be_visible()
    c.zoom(c.p.get_by_text("暂无匹配记录", exact=True), 1.6)
    expect(c.p.get_by_role("tab", name="死信队列（0）")).to_be_visible()
    c.at(.68)
    c.tab("事件实例")
    c.click(c.button("查看链路", row(c, failed_event)))
    it = drawer(c).locator(".ant-collapse-item").filter(has_text="agent-it")
    expect(it.locator(".ant-collapse-header")).to_contain_text("DELIVERED")
    if not it.locator(".delivery-detail").is_visible():
        c.click(it.locator(".ant-collapse-header"))
    c.zoom(it.get_by_text("#4 · HTTP 202", exact=True), 1.8)


def mcp_config(c):
    nav(c, "/mcp")
    c.zoom(c.p.locator(".endpoint"))
    c.at(.54)
    c.zoom(code(c, "hrmc://catalog/events"))


def identity(c, label):
    c.select(c.p.get_by_role("combobox", name="模拟身份"), label)


def tool(c, label):
    c.select(c.p.locator(".mcp-grid .ant-select input"), label)


def mcp_history(c):
    identity(c, "IT 资产 Agent · agent-it")
    tool(c, "query_event_history · 查询授权历史")
    c.click(c.button("执行工具"))
    out = code(c, "工具响应")
    records = json.loads(out.inner_text())
    if not records or any(r["eventType"] != EC or r["data"]["milestone"] != "DAY_1" for r in records):
        raise ValueError("IT history contains unexpected events or is empty")
    for record in records:
        masked(record["data"])
    c.focus(out)
    c.at(.54)
    show_line(out, '"hrbpId"')
    c.zoom(out)


def mcp_loop_guard(c):
    identity(c, "Aira HR Agent · agent-aira")
    tool(c, "publish_event · 发布派生事件")
    c.click(c.button("载入循环示例"))
    c.at(.35)
    with c.allow_errors("LOOP_DETECTED · 因果链中已出现相同事件源和事件类型"):
        c.click(c.button("执行工具"))
        error = code(c, "调用错误")
        expect(error).to_contain_text("LOOP_DETECTED")
    c.zoom(error)
    c.at(.73)
    c.tab("工具调用记录")
    audit = row(c, "publish_event")
    expect(audit).to_contain_text("agent-aira")
    expect(audit).to_contain_text("LOOP_DETECTED")
    expect(row(c, "query_event_history")).to_contain_text("OK")
    c.zoom(audit)


ACTIONS = {f.__name__: f for f in (
    overview, sources_list, test_feishu, dynamic_form, catalog_list, visual_fields, schema_sync,
    consumers, rules_list, filter_redact, approval, dry_run, publish_and_trace, multi_hop,
    dlq_retry, mcp_config, mcp_history, mcp_loop_guard,
)}
