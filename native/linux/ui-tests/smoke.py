#!/usr/bin/env python3
"""Real-window UI test of the native Linux client through AT-SPI (dogtail), under headless mutter.

    dbus-run-session -- mutter --headless --wayland --no-x11 --virtual-monitor 1280x800 -- \
        python3 native/linux/ui-tests/smoke.py <crane-linux> <seeded CRANE_HOME>

What a user does, through the accessibility tree only (no app-side hooks):
start → Core handshake → sidebar shows the seeded sessions → open one → its rows appear → type in
「开发指令」 and press 发送 → the fake model's answer appears → 「跳到最早」 / 「回到最新」 exist and click →
close the window → Core is gone (desktop.json removed). Every step is a PASS/FAIL line; exit 1 on any FAIL.
"""
import json
import os
import subprocess
import sys
import time

os.environ.setdefault("GTK_A11Y", "atspi")
from dogtail import tree  # noqa: E402
from dogtail.config import config  # noqa: E402

config.searchCutoffCount = 20
config.defaultDelay = 0.2

app_bin, home = sys.argv[1], sys.argv[2]
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), str(detail)[:300]))
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail else ""), flush=True)
    return ok


def wait(pred, secs=60, step=0.25):
    end = time.time() + secs
    while time.time() < end:
        try:
            v = pred()
            if v:
                return v
        except Exception:  # noqa: BLE001 — the tree changes under us while the app works
            pass
        time.sleep(step)
    return None


def press(node):
    """Activate through AT-SPI (works on Wayland and X11); fall back to a raw click only if the node has no action."""
    for name in ("click", "activate", "press"):
        try:
            node.doActionNamed(name)
            return f"action:{name}"
        except Exception:  # noqa: BLE001
            pass
    node.click()
    return "raw-click"


def select_row(list_node, row, opened):
    """Select a sidebar row: AT-SPI Selection on the ListView (index of the row's ancestor that is the ListView's
    child), then the row's own actions, then a raw click. `opened()` says whether the conversation switched."""
    from gi.repository import Atspi
    path, node = [], row
    while node is not None and node != list_node:
        path.append(f"{node.roleName}:{node.name!r}")
        child, node = node, node.parent
    tried = []
    if node is not None:
        try:
            idx = child.indexInParent
            ok = Atspi.Selection.select_child(list_node, idx)
            tried.append(f"selection[{idx}]={ok}")
            if ok and wait(opened, 20):
                return "selection " + " / ".join(tried)
        except Exception as e:  # noqa: BLE001
            tried.append(f"selection err {e!r}"[:120])
    for n in [row] + ([child] if node is not None and child is not row else []):
        try:
            tried.append(press(n))
            if wait(opened, 10):
                return " / ".join(tried)
        except Exception as e:  # noqa: BLE001
            tried.append(f"press err {e!r}"[:120])
    try:
        row.click()
        tried.append("raw-click")
        if wait(opened, 10):
            return " / ".join(tried)
    except Exception as e:  # noqa: BLE001
        tried.append(f"click err {e!r}"[:120])
    print("select_row path:", " < ".join(path), "|", " / ".join(tried), flush=True)
    return None


def type_into(entry, text):
    """Put text into the entry: AT-SPI EditableText when the toolkit offers it, raw keyboard otherwise."""
    from gi.repository import Atspi
    try:
        if Atspi.EditableText.set_text_contents(entry, text):
            return "editable-text"
    except Exception:  # noqa: BLE001
        pass
    press(entry)
    entry.typeText(text)
    return "raw-keys"


seed = json.load(open(os.path.join(home, "bench-seed.json")))
env = dict(os.environ, CRANE_HOME=home, CRANE_USER_HOME=os.path.join(home, "user-home"))
proc = subprocess.Popen([app_bin], env=env)
try:
    app = wait(lambda: tree.root.application("crane-linux"), 60)
    check("应用出现在无障碍树 / app on the AT-SPI bus", app)
    if not app:
        raise SystemExit(1)
    sidebar = wait(lambda: app.child(name="会话列表", retry=False), 90)
    check("侧栏「会话列表」", sidebar)
    title_a = seed["a"]["title"]
    row = wait(lambda: app.child(name=title_a, retry=False), 90)
    check(f"侧栏有会话「{title_a}」", row)
    last = seed["a"]["lastUserText"]
    newest = lambda: app.child(name=f"你：{last}", retry=False)  # noqa: E731
    how = select_row(sidebar, row, newest) if row else None
    check("选中会话", how, how)
    got = wait(newest, 60)
    check("打开会话后出现最新一行", got, last)

    entry = app.child(name="开发指令")
    how = type_into(entry, "UI 测试发出的一条消息")
    check("输入框可输入", wait(lambda: "UI 测试发出的一条消息" in (entry.text or ""), 5) or how == "raw-keys", how)
    press(app.child(name="发送", roleName="button"))
    answer = wait(lambda: [n for n in app.findChildren(lambda n: (n.name or "").startswith("Crane") and "UI 测试发出的一条消息" in (n.name or ""))], 60)
    check("发送后出现假模型的回复", answer)

    press(app.child(name="跳到最早", roleName="button"))
    first = wait(lambda: app.child(name=f"你：{title_a}", retry=False), 20)
    check("「跳到最早」后看到第一条", first)
    press(app.child(name="回到最新", roleName="button"))
    back = wait(lambda: app.child(name=f"你：UI 测试发出的一条消息", retry=False).showing, 20)
    check("「回到最新」后看到刚发的那条", back)

    # Quit the way a session logout does (SIGTERM → the app's normal quit path, which stops its Core).
    proc.terminate()
    proc.wait(15)
    check("应用正常退出 / clean exit", proc.returncode == 0, f"exit {proc.returncode}")
    gone = wait(lambda: not os.path.exists(os.path.join(home, "state", "desktop.json")), 10)
    check("退出后 Core 已停止（desktop.json 已删）", gone)
except Exception as e:  # noqa: BLE001 — a missing node is a FAIL line, not a traceback
    check("界面测试异常", False, repr(e))
finally:
    if proc.poll() is None:
        proc.kill()

failed = [r for r in results if not r[1]]
md = ["### 原生 Linux 界面测试（dogtail，无头 mutter）", "", "| | 检查 | 说明 |", "|---|---|---|"]
md += [f"| {'✅' if ok else '❌'} | {n} | {d.replace('|', '/')} |" for n, ok, d in results]
if os.environ.get("GITHUB_STEP_SUMMARY"):
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
        f.write("\n".join(md) + "\n\n")
print("UI_OK" if not failed else f"UI_FAIL {len(failed)}")
sys.exit(1 if failed else 0)
