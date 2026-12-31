import os, sys, json, time, urllib.request, subprocess, traceback
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

out = Path(os.environ.get("EVIDENCE", "browser-evidence"))
url = os.getenv("DASHBOARD_URL", "http://127.0.0.1:18446/")
out.mkdir(parents=True, exist_ok=True)
axe = Path(os.environ["AXE_JS"])
mode = sys.argv[1]
local = mode in ("local", "perf")
proc = None
checks = []
errors = []
violations = []
times = []


def check(ok, name):
    assert ok, name
    checks.append(name)


def wait(p):
    p.locator("#content:not([aria-busy]) > :first-child").wait_for(
        state="attached", timeout=30000
    )


def goto(p, s):
    p.goto(url + s)
    wait(p)


def click(p, sel):
    p.locator(sel).first.click()
    wait(p)


def audit(p, title):
    p.evaluate(axe.read_text())
    r = p.evaluate(
        """async()=> (await axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','best-practice']}})).violations.map(v=>[v.id,v.impact,v.nodes.slice(0,3).map(a=>[a.target,a.failureSummary])])"""
    )
    if r:
        violations.append([title, r])


def capture(p, name):
    check(
        p.evaluate("document.documentElement.scrollWidth<=innerWidth"), name + " fits"
    )
    p.screenshot(path=out / (mode + "-" + name + ".png"), full_page=True)


def run(p):
    p.set_default_timeout(7000)
    p.on("pageerror", lambda e: errors.append(str(e)[:140]))
    t = time.perf_counter()
    goto(p, "")
    times.append(round((time.perf_counter() - t) * 1000))
    if mode == "perf":
        check("100,000" in p.locator("#content").inner_text(), "100k rendered")
        for suffix in ["?view=events", "?view=workloads"]:
            t = time.perf_counter()
            goto(p, suffix)
            times.append(round((time.perf_counter() - t) * 1000))
            check(p.locator("tbody tr").count() > 0, "rendered " + suffix)
        print("render", times)
        return
    print("Overview rendered", flush=True)
    check("6" in p.locator(".stat strong").first.inner_text(), "live six")
    check("3 boosts" in p.locator("#content").inner_text(), "three boosts")
    check(p.locator("#timelineDataBody tr").count() > 0, "chart equivalent")
    p.keyboard.press("Tab")
    check(
        p.evaluate("document.activeElement.classList.contains('skip-link')"),
        "skip link",
    )
    p.keyboard.press("Enter")
    check(p.evaluate("document.activeElement.id==='main'"), "skip to main")
    for w, h, name in [
        (1440, 960, "desktop"),
        (820, 1100, "tablet"),
        (390, 844, "mobile"),
    ]:
        p.set_viewport_size({"width": w, "height": h})
        p.reload()
        wait(p)
        for theme in ["light", "dark"]:
            if p.locator("html").get_attribute("data-theme") != theme:
                click(p, "#theme")
            capture(p, name + "-" + theme)
            if name != "tablet":
                audit(p, name + "-" + theme)
    p.set_viewport_size({"width": 1440, "height": 960})
    click(p, "#theme")
    p.locator("#group").select_option("namespace")
    wait(p)
    check("group=namespace" in p.url, "timeline group")
    click(p, "#sample")
    check(
        "37" in p.locator(".stat strong").first.inner_text(),
        "37 isolated sample events",
    )
    check("1 increase past" in p.locator("#notice").inner_text(), "overdue")
    click(p, '[data-view="events"]')
    capture(p, "events")
    audit(p, "events")
    check(p.locator("#eventsTable tbody tr").count() == 25, "pagination first")
    click(p, "#nextPage")
    check(p.locator("#eventsTable tbody tr").count() == 12, "pagination second")
    click(p, "#previousPage")
    click(p, '[data-sort="pod"]')
    check("sort=pod" in p.url, "sort")
    p.locator("[name=search]").fill("catalog")
    click(p, "#applyFilters")
    check(p.locator("#eventsTable tbody tr").count() == 6, "search")
    click(p, "[data-open]")
    check(p.locator("dialog dl").count() == 2, "drawer pair")
    capture(p, "detail")
    audit(p, "drawer")
    p.keyboard.press("Escape")
    p.locator("summary").filter(has_text="Visible columns").click()
    p.locator('[data-col="image"]').uncheck()
    check(p.locator('[data-sort="image"]').count() == 0, "visibility")
    p.once("dialog", lambda d: d.accept("Catalog only"))
    click(p, "#save")
    click(p, "#resetFilters")
    p.locator("#saved").select_option("0")
    wait(p)
    check("search=catalog" in p.url, "saved view")
    click(p, "#forget")
    click(p, "#resetFilters")
    p.locator("[name=namespace]").fill("finance")
    p.locator("[name=event_type]").select_option("increase")
    click(p, "#applyFilters")
    check(p.locator("#eventsTable tbody tr").count() == 6, "namespace + type")
    click(p, "#more")
    p.locator("[name=container]").fill("worker")
    click(p, "#applyFilters")
    check(p.locator("#eventsTable tbody tr").count() > 0, "container")
    click(p, "#resetFilters")
    click(p, "[data-view=workloads]")
    capture(p, "workloads")
    audit(p, "workloads")
    click(p, "[data-owner]")
    check(
        "owner_name=" in p.url and p.locator("#eventsTable tbody tr").count() > 0,
        "owner drilldown",
    )
    click(p, "[data-view=export]")
    audit(p, "export")
    for fmt in ["csv", "json"]:
        with p.expect_download() as download:
            p.locator("#" + fmt).click()
        path = download.value.path()
        if fmt == "json":
            body = json.loads(path.read_bytes())
            check(body["meta"]["rowCount"] == len(body["rows"]) == 7, "matching json")
        else:
            check(len(path.read_text().splitlines()) == 8, "matching csv")
    click(p, "#resetFilters")
    click(p, "[data-view=health]")
    audit(p, "health")
    capture(p, "health")
    click(p, "#overdue")
    check(p.locator("#eventsTable tbody tr").count() == 1, "orphan drilldown")
    click(p, "#resetFilters")
    click(p, "[data-view=settings]")
    audit(p, "settings")
    p.locator("#auto").uncheck()
    check(p.evaluate("localStorage.getItem('cpu:auto')") == "false", "refresh setting")
    goto(p, "?view=events&search=impossible-678901")
    check(p.get_by_text("No matching events").count() == 1, "empty")
    for code in [403, 500, 200]:
        p.route("**/api/explorer*", lambda route: route.fulfill(status=code, json={}))
        goto(p, "")
        check(
            (
                "Access denied"
                if code == 403
                else "Incomplete response"
                if code == 200
                else "500"
            )
            in p.locator("#notice").inner_text(),
            str(code) + " error",
        )
        p.unroute("**/api/explorer*")
    goto(p, "?view=health")
    check(
        "Controller source" in p.locator("#content").inner_text(), "source information"
    )
    if not local:
        check(
            "Older history" in p.locator("#loadStatus").inner_text(),
            "stale event warning",
        )
        check(
            "Controller log stream open" in p.locator("#content").inner_text(),
            "controller stream",
        )
        check("Leader ready" in p.locator("#content").inner_text(), "leader")
    check(not errors, "no console errors")


try:
    if local:
        proc = subprocess.Popen(
            [
                "node",
                str(Path(__file__).with_name("serve.cjs")),
                "100000" if mode == "perf" else "6",
                "18446",
            ],
            env={**os.environ, "DEMO_MODE": "true", "RETENTION_DAYS": "0"},
            stdout=subprocess.DEVNULL,
        )
        for _ in range(125):
            try:
                urllib.request.urlopen(url + "health/ready", timeout=1)
                break
            except Exception:
                time.sleep(0.2)
    with sync_playwright() as pw:
        b = pw.chromium.launch(args=["--no-sandbox"] if os.geteuid() == 0 else [])
        page = b.new_page(
            viewport={"width": 1440, "height": 960},
            color_scheme="light",
            reduced_motion="reduce",
        )
        try:
            run(page)
        except Exception:
            page.screenshot(path=out / (mode + "-failure.png"))
            raise
        finally:
            b.close()
finally:
    if proc:
        proc.terminate()
        proc.wait(timeout=15)
    print(
        "Checks",
        len(checks),
        "errors",
        errors,
        "axe",
        [(a, [v[0] for v in b]) for a, b in violations],
    )
    (out / (mode + "-browser.json")).write_text(
        json.dumps(
            dict(checks=checks, violations=violations, errors=errors, elapsedMs=times),
            indent=2,
        )
    )
assert not violations and not errors
