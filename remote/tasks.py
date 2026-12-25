"""读写飞书任务，供 Antumi 插件 lark-todo 和 bytedance-lark-todo 技能经 SSH 调用。运行在 Hermes 主机，用 ov-ingest 的字节账号。

清单 = 领域（对应项目文件夹），分组 = 日常运营或专项，字段「Antumi 会话」有值 = 已领取。
清单、分组和字段的 ID 在 ~/.config/todo-flow/config.json。
"""
import argparse, json, os, pathlib, re, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.expanduser("~/ov-ingest"))
from ov_ingest.lark import Lark  # noqa: E402
from ov_ingest.notify import read_env  # noqa: E402

CFG = json.load(open(os.path.expanduser("~/.config/todo-flow/config.json"), encoding="utf-8"))
LISTS, FIELD, INBOX = CFG["lists"], CFG["session_field"], "其他任务"
_env = read_env("~/.config/ov-ingest/env")
lk = Lark(_env["LARK_BIN"], _env.get("LARK_PROFILE", "bytedance"))


def guid(v):
    m = re.search(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", v)
    if not m:
        raise SystemExit("--task 需要任务链接或 GUID")
    return m[0]


def view(g):
    t = lk.call(["task", "tasks", "get", "--params", json.dumps({"task_guid": g})])["data"]["task"]
    where = []
    for x in t.get("tasklists") or []:
        for name, e in LISTS.items():
            if e["guid"] == x["tasklist_guid"]:
                group = next((n for n, s in e["sections"].items() if s == x.get("section_guid")), None)
                where.append({"list": name, "group": group, "folder": e["folder"]})
    due = int((t.get("due") or {}).get("timestamp") or 0)
    session = next((f.get("text_value") for f in t.get("custom_fields") or [] if f.get("guid") == FIELD), None)
    return {"guid": g, "title": t.get("summary"), "where": where, "session": session or None,
            "due": datetime.fromtimestamp(due / 1000, ZoneInfo("Asia/Shanghai")).strftime(
                "%Y-%m-%d" if t["due"].get("is_all_day") else "%Y-%m-%d %H:%M") if due else None,
            "done": t.get("completed_at") not in (None, "", "0"), "url": t.get("url"), "description": (t.get("description") or "").replace("\\n", "\n")}


def folder_of(path):
    """项目路径里最靠里的、有对应清单的那一级；在专项子文件夹里开会话也能找到领域。"""
    known = {e["folder"] for e in LISTS.values() if e["folder"]}
    parts = [x for x in path.split("/") if x]
    return next((x for x in reversed(parts) if x in known), parts[-1] if parts else "")


def list_tasks(folder):
    names = [n for n, e in LISTS.items() if (e["folder"] == folder if folder else True)]
    if folder and not names:
        print(f"没有对应「{folder}」的清单，只列「{INBOX}」", file=sys.stderr)
    ids = {}
    for n in dict.fromkeys(names + [INBOX]):
        for t in lk.paginate(["task", "tasklists", "tasks", "--params",
                              json.dumps({"tasklist_guid": LISTS[n]["guid"], "completed": False})], "items"):
            ids[t["guid"]] = 1
    with ThreadPoolExecutor(5) as pool:
        return [{k: v for k, v in t.items() if k not in ("description", "done")} for t in pool.map(view, ids)]


def set_session(g, text):
    lk.call(["task", "tasks", "patch", "--params", json.dumps({"task_guid": g}), "--data", json.dumps(
        {"task": {"custom_fields": [{"guid": FIELD, "text_value": text}]}, "update_fields": ["custom_fields"]}, ensure_ascii=False)])


def owner(session):
    return session.rsplit("｜", 1)[-1].strip() if session else None


def stage(g, session, to, text):
    """会话 session 把任务推进到 to，并返回会话该叫的名字。先写能重复执行的，评论放最后。"""
    now = view(g)
    held = owner(now["session"])
    if held and held != session:
        raise SystemExit(f"已被别的会话领取：{now['session']}")
    if not held and to != "进行中":
        raise SystemExit("这个会话还没有领取这条任务，先领取")
    if now["done"]:
        if to == "已完成":      # 重试：上次标完成后会话没改成名
            return f"[{to}] {now['title']}"
        raise SystemExit("这条任务已经完成")
    if to == "待验收" and not text:
        raise SystemExit("提交验收要写明成果位置和自查结果")
    title = now["title"] if to == "放弃" else f"[{to}] {now['title']}"
    set_session(g, "" if to == "放弃" else f"{title}｜{session}")
    if to == "已完成":
        lk.call(["task", "+complete", "--task-id", g])
    if text:
        lk.call(["task", "+comment", "--task-id", g, "--content", text])
    return title


def minutes(v):
    """妙记的摘要、待办、章节和逐字稿。逐字稿只落在临时目录，读完即删。"""
    m = re.search(r"/minutes/(\w+)", v) or re.fullmatch(r"(\w+)", v)
    if not m:
        raise SystemExit("--url 需要妙记链接")
    with tempfile.TemporaryDirectory() as tmp:
        d = lk.call(["minutes", "+detail", "--minute-tokens", m[1], "--summary", "--todo", "--chapter", "--transcript",
                     "--output-dir", "out", "--overwrite"], cwd=tmp)["data"]
        text = "\n".join(f.read_text(encoding="utf-8") for f in sorted(pathlib.Path(tmp).rglob("*")) if f.is_file())
    print(json.dumps(d.get("minutes") or d, ensure_ascii=False, indent=1))
    print("\n==== 逐字稿 ====\n" + text)


def comment(g):
    text = sys.stdin.read().strip()
    if not text:
        raise SystemExit("内容从 stdin 传入，不能为空")
    lk.call(["task", "+comment", "--task-id", g, "--content", text])


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="列出未完成的任务")
    p.add_argument("--folder", help="项目文件夹名；不填列出全部清单")
    p.add_argument("--path", help="项目路径，自动找出对应的文件夹")
    p = sub.add_parser("stage", help="会话推进任务：领取、提交验收、完成、放弃；评论从 stdin 传入，可为空")
    p.add_argument("--task", required=True)
    p.add_argument("--session", required=True, help="会话 ID")
    p.add_argument("--to", required=True, choices=["进行中", "待验收", "已完成", "放弃"])
    for name, text in (("show", "看正文、归属和评论"), ("claim", "领取：stdin 传入「会话标题｜会话 ID」"),
                       ("release", "放弃领取，清空会话"), ("comment", "写评论，内容从 stdin 传入"), ("done", "标为完成"),
                       ("move", "换清单或分组")):
        p = sub.add_parser(name, help=text)
        p.add_argument("--task", required=True)
        if name == "move":
            p.add_argument("--list", required=True, choices=list(LISTS))
            p.add_argument("--group")
    p = sub.add_parser("minutes", help="读妙记的摘要、待办、章节和逐字稿")
    p.add_argument("--url", required=True)
    a = ap.parse_args()
    if a.cmd == "minutes":
        return minutes(a.url)
    if a.cmd == "list":
        out = list_tasks(folder_of(a.path) if a.path else a.folder)
    else:
        g = guid(a.task)
        if a.cmd == "stage":
            name = stage(g, a.session, a.to, sys.stdin.read().strip())
        elif a.cmd == "claim":
            who, now = sys.stdin.read().strip(), view(g)
            if not who:
                raise SystemExit("缺少会话信息")
            if now["session"] and owner(now["session"]) != owner(who):
                raise SystemExit(f"已被领取：{now['session']}")
            set_session(g, who)
        elif a.cmd == "release":
            set_session(g, "")
        elif a.cmd == "comment":
            comment(g)
        elif a.cmd == "done":
            lk.call(["task", "+complete", "--task-id", g])
        elif a.cmd == "move":
            e = LISTS[a.list]
            if a.group and a.group not in e["sections"]:
                raise SystemExit("--group 可选：" + "、".join(e["sections"]))
            lk.call(["task", "+tasklist-task-add", "--tasklist-id", e["guid"], "--task-id", g]
                    + (["--section-guid", e["sections"][a.group]] if a.group else []))
            for w in view(g)["where"]:      # 只留在目标清单里
                if w["list"] != a.list:
                    lk.call(["api", "POST", f"/open-apis/task/v2/tasks/{g}/remove_tasklist",
                             "--data", json.dumps({"tasklist_guid": LISTS[w["list"]]["guid"]})])
        out = view(g)
        if a.cmd == "show":
            out["comments"] = [c.get("content") for c in lk.paginate(["task", "comments", "list", "--params", json.dumps(
                {"resource_type": "task", "resource_id": g})], "items")]
        elif a.cmd == "stage":
            out["conversation_title"] = name
        else:
            out.pop("description")
    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
