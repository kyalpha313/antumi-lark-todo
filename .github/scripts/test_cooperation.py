"""Only in-memory data. No tokens, network, plugin code or external commands."""

import base64
import hashlib
import io
import json
import re
import unittest
import zipfile
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock
from urllib.error import HTTPError
from urllib.parse import unquote

import cooperation as flow
import release
from github_api import BOT, REPO, GitHub, status

ROOT = Path(__file__).resolve().parents[1]
USER = {"login": "alice", "id": 10, "type": "User"}
OTHER = {"login": "bob", "id": 11, "type": "User"}
DATE = "2026-01-01T00:00:00Z"
NOW = datetime(2026, 1, 2, tzinfo=timezone.utc)
SHA = "a" * 40


def item(number):
    return {"number": number, "labels": [{"name": "custom"}], "title": "[缺陷] 页面空白",
            "assignees": [], "state": "open", "created_at": DATE}


class Fake(GitHub):
    def __init__(self):
        self.issues = {n: item(n) for n in (1, 2, 3)}
        self.comments = {n: [] for n in self.issues}
        self.history = []
        self.writes = []
        self.other_open_prs = []
        self.commits = {}
        self.pr = dict(number=4, title="[缺陷] 修复页面", body="Refs #1", commits=1,
                       head=dict(sha="abc", ref="patch", repo=dict(full_name="fork/project")),
                       base=dict(ref="main", repo=dict(full_name=REPO)), labels=[],
                       merged_at=None, updated_at=DATE, merge_commit_sha=None,
                       state="open", user=USER, author_association="NONE")

    def merge(self, message):
        self.pr.update(state="closed", merged_at=DATE, merge_commit_sha=SHA)
        self.commits[SHA] = {"sha": SHA, "message": message}

    def pages(self, path, **query):
        if path == "/issues":
            return [i for i in self.issues.values() if i["state"] == query["state"]]
        if path == "/pulls":
            assert query["base"] == "main"
            return [p for p in [self.pr, *self.other_open_prs] if p["state"] == query["state"]]
        if path.endswith("/comments"):
            return self.comments[int(path.split("/")[2])]
        if path == "/issues/1/events":
            return self.history
        if path == "/releases/8/assets":
            return self.assets
        raise AssertionError(path)

    def fetch(self, path, method="GET", body=None, binary=False):
        if path.startswith("/git/commits/"):
            assert method == "GET"
            return self.commits[path.split("/")[-1]]
        if path == "/releases/8":
            return self.release
        if path == "/git/ref/tags/v1.2.3":
            return {"object": {"type": "commit", "sha": "abc"}}
        if path.startswith("/contents/") and path.endswith("?ref=abc"):
            content = self.files[path[10:-8]].encode()
            return dict(content=base64.b64encode(content), encoding="base64", type="file")
        if binary and path == "/releases/assets/9":
            return self.raw
        assert path.startswith("/issues/")
        number = int(path.split("/")[2])
        issue = self.issues.get(number) or next(
            p for p in [self.pr, *self.other_open_prs] if p["number"] == number)
        if method != "GET":
            self.writes.append((method, path))
        if path == f"/issues/{number}" and method in ("GET", "PATCH"):
            issue.update(body or {})
        elif path.endswith("/labels") and method == "POST":
            issue["labels"].extend({"name": label} for label in body["labels"])
        elif "/labels/" in path and method == "DELETE":
            issue["labels"].remove({"name": unquote(path.split("/")[-1])})
        elif path.endswith("/comments") and method == "POST":
            self.comments[number].append(dict(body, user={"id": BOT}))
        elif path.endswith("/assignees") and body == {"assignees": ["alice"]}:
            issue["assignees"] = [USER] if method == "POST" else []
            self.history.append(dict(id=7, actor={"id": BOT}, assignee=USER, created_at=DATE,
                                     event="assigned" if method == "POST" else "unassigned"))
        else:
            raise AssertionError((method, path))
        return deepcopy(issue)


class Cooperation(unittest.TestCase):
    def setUp(self):
        self.api = Fake()
        self.issue = self.api.issues[1]

    def command(self, body, user=USER, date=DATE):
        flow.command(self.api, dict(issue=self.issue, sender=user,
                                    comment=dict(user=user, body=body, created_at=date)))

    def test_claim_once_and_release_by_owner_only(self):
        flow.update_issue(self.api, self.issue)
        self.assertEqual(status(self.issue), "待评估")
        self.command("/take")
        self.command("/take")
        self.command("/take", OTHER, "2026-01-02")
        self.command("/release", OTHER, "2026-01-02")
        self.assertEqual(status(self.issue), "进行中")
        self.assertEqual(self.issue["assignees"], [USER])
        self.command("/release", date="2026-01-03")
        self.command("/take")  # replay of old event
        self.assertEqual(status(self.issue), "待评估")
        self.assertEqual(len(self.api.history), 2)
        self.assertEqual({x["name"] for x in self.issue["labels"]}, {"bug", "custom", "待评估"})

    def test_manual_assignment_even_after_bot_assignment(self):
        self.command("/take")
        self.api.history.append(dict(self.api.history[-1], actor=OTHER))
        self.command("/release", date="2026-02-01")
        self.issue["assignees"].append(OTHER)
        self.command("/release", date="2026-02-01")
        self.assertEqual(self.issue["assignees"], [USER, OTHER])
        self.assertEqual(len(self.api.history), 2)

    def test_ignore_invalid_commands_and_pr_comments(self):
        for cmd in ("/take @bob", "/take\n/release", "/take $(echo)", "/release"):
            self.command(cmd)
        self.issue["pull_request"] = {}
        self.command("/take")
        self.assertFalse(self.api.writes)

    def test_reminder_only_once_and_never_release(self):
        self.command("/take")
        for day in (7, 8, 9):
            flow.remind(self.api, datetime(2026, 1, day, tzinfo=timezone.utc))
            self.assertEqual(len(self.api.comments[1]), int(day >= 8))
        self.assertEqual(self.issue["assignees"], [USER])

    def sync(self):
        flow.main(self.api, {"schedule": "7,22,37,52 * * * *"}, "schedule", NOW)

    def test_fork_review_edit_withdraw_and_reopen(self):
        self.command("/take")
        self.sync()
        self.assertEqual(status(self.issue), "待评审")
        self.assertEqual(self.api.pr["labels"], [{"name": "bug"}])
        first = list(self.api.writes)
        self.sync()
        self.assertEqual(first, self.api.writes)
        self.api.pr["body"] = "历史 #1"
        self.sync()
        self.assertEqual(status(self.issue), "进行中")
        self.api.pr["body"] = "Refs #1"
        self.sync()
        self.assertEqual(status(self.issue), "待评审")
        self.api.pr.update(state="closed")
        self.sync()
        self.assertEqual(status(self.issue), "进行中")
        self.assertEqual(self.issue["assignees"], [USER])
        self.api.pr.update(state="open")
        self.sync()
        self.assertEqual(status(self.issue), "待评审")

    def test_merge_uses_commit_not_mutable_body_or_push_text(self):
        self.api.pr.update(author_association="OWNER")
        self.sync()
        self.api.merge("合入改动\n\nRefs #1\r\nRefs #2\nRefs #1\n提到 #3\nRefs other/repo#3")
        self.api.pr["body"] = "Refs #3"
        push = {"ref": "refs/heads/main", "head_commit": {"message": "Refs #3"}}
        flow.main(self.api, push, "push", NOW)
        self.assertEqual([status(self.api.issues[n]) for n in (1, 2, 3)], ["待发布", "待发布", None])
        first = list(self.api.writes)
        self.api.pr["body"] = "Refs #3\nRefs #999"
        self.sync()
        flow.main(self.api, push, "push", NOW)
        flow.main(self.api, {"ref": "main"}, "workflow_dispatch", NOW)
        self.assertEqual(first, self.api.writes)
        self.assertTrue(all(i["state"] == "open" for i in self.api.issues.values()))
        self.issue["state"] = "closed"
        self.sync()
        self.assertEqual(self.issue["state"], "closed")

    def test_untrusted_merge_claims_cannot_promote(self):
        self.api.pr.update(state="closed", merge_commit_sha=SHA, body="Refs #1")
        data = {"ref": "refs/heads/main", "artifact": {"merged": True},
                "pull_request": dict(self.api.pr, merged=True, merged_at=DATE),
                "commits": [{"id": SHA, "message": "Refs #1"}]}
        flow.main(self.api, data, "push", NOW)
        self.api.merge("没有明确关联")
        self.sync()
        self.assertFalse(self.api.writes)
        self.api.merge("Refs #1")
        flow.main(self.api, dict(data, ref="refs/heads/untrusted"), "push", NOW)
        self.api.pr["base"]["ref"] = "other"
        self.sync()
        self.api.pr["base"] = dict(ref="main", repo=dict(full_name="other/repo"))
        self.sync()
        self.assertFalse(self.api.writes)

    def test_bad_merge_sha_is_rejected_before_writes(self):
        self.api.merge("Refs #1")
        self.api.commits[SHA]["sha"] = "b" * 40
        with self.assertRaises(ValueError):
            self.sync()
        self.api.pr["merge_commit_sha"] = "../issues/1"
        with self.assertRaises(ValueError):
            self.sync()
        self.assertFalse(self.api.writes)

    def test_delayed_merge_indexing_and_old_refs(self):
        self.api.pr.update(state="closed")
        self.sync()
        self.assertFalse(self.api.writes)
        self.api.merge("Refs #1\nRefs #2\nRefs #3\nRefs #9999")
        self.api.issues[2]["created_at"] = "2026-01-02T00:00:00Z"
        self.api.issues[3]["pull_request"] = {}
        self.sync()
        self.assertEqual([status(self.api.issues[n]) for n in (1, 2, 3)], ["待发布", None, None])
        self.api.pr.update(merged_at="2025-10-01T00:00:00Z")
        self.api.commits.clear()
        self.sync()
        self.assertEqual(status(self.issue), "待发布")

    def test_withdrawal_with_another_open_pr(self):
        self.issue["assignees"] = [USER]
        self.api.other_open_prs = [deepcopy(dict(self.api.pr, number=5))]
        self.sync()
        self.api.pr["body"] = "移除关联"
        self.sync()
        self.assertEqual(status(self.issue), "待评审")
        self.api.pr.update(body="Refs #1", state="closed")
        self.sync()
        self.assertEqual(status(self.issue), "待评审")
        self.api.other_open_prs.clear()
        self.sync()
        self.assertEqual(status(self.issue), "进行中")

    def test_unassigned_external_pr_cannot_move_issue(self):
        self.api.pr["head"]["ref"] = "dependabot/github_actions/test"
        self.sync()
        self.assertIsNone(status(self.issue))
        self.assertEqual(self.api.pr["labels"], [{"name": "bug"}])
        self.assertEqual(flow.refs("Refs #1\n参考 #2\nRefs org/repo#3\nRefs #1"), {1})

    def test_daily_reminder_after_review_sync(self):
        self.command("/take")
        daily = {"schedule": "17 3 * * *"}
        now = datetime(2026, 1, 10, tzinfo=timezone.utc)
        flow.main(self.api, daily, "schedule", now)
        self.assertFalse(self.api.comments[1])
        self.api.pr.update(state="closed")
        for _ in range(2):
            flow.main(self.api, daily, "schedule", now)
        self.assertEqual(len(self.api.comments[1]), 1)


def fixture(api):
    host = ">=0.23.4 <1.0.0"
    manifest = dict(id=release.PLUGIN, version="1.2.3", engines={"antumi": host},
                    entry=dict(runtime="node", main="main.mjs"), icon=dict(file="icon.svg"),
                    contributes=dict(pages=[dict(id="todos", entry="page/index.html", label="待办")]),
                    access=dict(antumi=[dict(scope="notify", why="提醒")], network=[],
                                files=[dict(path="example.json", mode="read")], processes=[]),
                    env=["HOME"])
    text = (ROOT / "RELEASE_TEMPLATE.md").read_text().split("<!-- 填写后")[0]
    for key, value in dict(version="1.2.3", host_range=host, issues="#1, #2, #1", issue="1",
                           date="2026-01-01", title_en="New features").items():
        text = text.replace("{{" + key + "}}", value)
    text = re.sub(r"\{\{\w+\}\}", "历史 #3，外部 other/project#3", text)
    text = text.replace("/issues/1)", f"/issues/1) [#2](https://github.com/{REPO}/issues/2)")
    api.release = dict(id=8, tag_name="v1.2.3", name="1.2.3 · 改进页面", draft=False,
                       prerelease=False, body=text.replace("\n", "\r\n"), published_at=DATE)
    api.files = {"package.json": json.dumps(dict(name=release.PACKAGE, version="1.2.3")),
                 "manifest.json": json.dumps(manifest), "docs/releases/v1.2.3.md": text}
    api.assets = [dict(id=9, state="uploaded", name="antumi-lark-todo-1.2.3.zip")]
    make_zip(api, manifest)
    return dict(release=api.release, action="published")


HTML = """<!doctype html><html><head><link rel="stylesheet" href="page.css"></head>
<body><main id="app"></main><script src="page.js"></script></body></html>"""


def make_zip(api, manifest, changes=None):
    packaged = deepcopy(manifest)
    packaged["contributes"]["tools"] = []  # SDK defaults need not exist in the tag.
    files = {"manifest.json": json.dumps(packaged), "main.mjs": "main fixture",
             "page/index.html": HTML, "page/page.js": "page fixture", "page/page.css": "body {}",
             "icon.svg": "<svg/>"}
    files.update(changes or {})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, content in files.items():
            if content is not None:
                archive.writestr(path, content)
    api.raw = buf.getvalue()
    api.assets[0].update(size=len(api.raw), digest="sha256:" + hashlib.sha256(api.raw).hexdigest())


class Download(unittest.TestCase):
    def test_no_credentials_on_asset_redirect(self):
        api = GitHub.__new__(GitHub)
        api.token = "fake"
        api.opener = Mock()
        for host in ("example.org", "release-assets.githubusercontent.com"):
            redirect = HTTPError("unused", 302, "", {"Location": f"https://{host}/asset"}, None)
            api.opener.open.side_effect = [redirect, io.BytesIO(b"zip")]
            if host == "example.org":
                with self.assertRaises(ValueError):
                    api.fetch("/releases/assets/9", binary=True)
                api.opener.open.assert_called_once()
            else:
                self.assertEqual(api.fetch("/releases/assets/9", binary=True), b"zip")
                self.assertFalse(api.opener.open.call_args.args[0].has_header("Authorization"))


class Published(unittest.TestCase):
    def rejected_zip(self, changes=None, alter=None):
        api = Fake()
        data = fixture(api)
        manifest = json.loads(api.files["manifest.json"])
        if alter:
            alter(manifest)
        make_zip(api, manifest, changes)
        with self.assertRaises(ValueError):
            release.publish(api, data, "abc")
        self.assertFalse(api.writes)

    def test_required_files_before_any_writes(self):
        # The old two-file fixture must no longer authorize closing issues.
        self.rejected_zip(dict.fromkeys(["page/index.html", "page/page.js", "page/page.css", "icon.svg"]))
        for path in ("main.mjs", "page/index.html", "page/page.js", "page/page.css", "icon.svg"):
            for content in (None, "", " \n"):
                with self.subTest(path=path, content=content):
                    self.rejected_zip({path: content})

    def test_manifest_mismatch_before_any_writes(self):
        for field, alter in {
            "main": lambda m: m["entry"].update(main="page/page.js"),
            "runtime": lambda m: m["entry"].update(runtime="other"),
            "page id": lambda m: m["contributes"]["pages"][0].update(id="other"),
            "page entry": lambda m: m["contributes"]["pages"][0].update(entry="page/page.js"),
            "no pages": lambda m: m["contributes"].clear(),
            "icon": lambda m: m["icon"].update(file="page/page.css"),
            "access": lambda m: m["access"]["files"][0].update(mode="write"),
            "env": lambda m: m["env"].append("EXTRA"),
        }.items():
            with self.subTest(field=field):
                self.rejected_zip(alter=alter)

    def test_html_references_before_any_writes(self):
        for html in ("<html></html>", HTML.replace("page.js", "missing.js"),
                     HTML.replace("page.css", "missing.css"),
                     HTML + '<script src="./other.js?v=1"></script>',
                     HTML + '<link href="other.css" rel="stylesheet">',
                     HTML + '<script src="../main.mjs"></script>',
                     HTML + '<script src="../main.mjs" src="page.js"></script>',
                     HTML + '<base href="https://example.org/">'):
            with self.subTest(html=html):
                self.rejected_zip({"page/index.html": html})

    def test_additional_local_assets(self):
        api = Fake()
        data = fixture(api)
        html = HTML.replace("</head>", '<link rel="stylesheet" href="./styles/extra.css?v=2"></head>')
        html = html.replace("</body>", '<script src="./extra.js#v2"></script></body>')
        make_zip(api, json.loads(api.files["manifest.json"]), {
            "page/index.html": html, "page/styles/extra.css": "body {}", "page/extra.js": "fixture",
        })
        release.publish(api, data, "abc")
        self.assertEqual(api.issues[1]["state"], "closed")

    def test_unsafe_zip_before_any_writes(self):
        link = zipfile.ZipInfo("link")
        link.external_attr = 0o120777 << 16
        for path in ("../file", "page/../file", "/file", "C:/file", "page\\file",
                     "page//file", "page/./file", "MAIN.mjs", "aux.txt", link):
            with self.subTest(path=path):
                self.rejected_zip({path: "unsafe"})

    def test_moved_tag(self):
        api = Fake()
        data = fixture(api)
        with self.assertRaises(ValueError):
            release.publish(api, data, "other")
        self.assertFalse(api.writes)

    def test_release_and_replay(self):
        api = Fake()
        data = fixture(api)
        release.publish(api, data, "abc")
        first = list(api.writes)
        release.publish(api, dict(data, action="released"), "abc")
        self.assertEqual(first, api.writes)
        for n in (1, 2):
            self.assertEqual(api.issues[n]["state"], "closed")
            self.assertEqual(status(api.issues[n]), "已发布")
            self.assertEqual(len(api.comments[n]), 1)
            self.assertIn("/releases/tag/v1.2.3", api.comments[n][0]["body"])
        self.assertEqual(api.issues[3], item(3))

    def test_draft_preview_then_promotion(self):
        api = Fake()
        data = fixture(api)
        for key in ("draft", "prerelease"):
            release.publish(api, dict(data, release=dict(api.release, **{key: True})), "abc")
        for action in ("edited", "created", "prereleased", "closed", "push"):
            release.publish(api, dict(data, action=action), "abc")
        self.assertFalse(api.writes)
        release.publish(api, dict(data, action="released"), "abc")
        self.assertEqual(api.issues[1]["state"], "closed")

    def test_partial_retry_and_closed_history(self):
        api = Fake()
        data = fixture(api)
        api.issues[2]["state"] = "closed"
        api.note(1, "<!-- published:v1.2.3 -->", "already posted")
        release.publish(api, data, "abc")
        self.assertEqual(len(api.comments[1]), 1)
        self.assertEqual(api.issues[1]["state"], "closed")
        self.assertFalse(api.comments[2])

    def test_invalid_before_any_writes(self):
        for change in (
            lambda a: a.issues[2].update(pull_request={}),
            lambda a: a.release.update(tag_name="v1.2.3-beta.1"),
            lambda a: a.release.update(name="1.2.4 · 改进页面"),
            lambda a: a.release.update(body=a.release["body"] + "extra"),
            lambda a: a.files.update({"package.json": '{"version":"1.2.4","name":"antumi-lark-todo"}'}),
            lambda a: a.assets.clear(),
            lambda a: a.assets.append(a.assets[0]),
            lambda a: a.assets[0].update(name="antumi-lark-todo-1.2.4.zip"),
            lambda a: a.assets[0].update(digest="wrong"),
            lambda a: make_zip(a, dict(json.loads(a.files["manifest.json"]), version="1.2.4")),
        ):
            api = Fake()
            data = fixture(api)
            change(api)
            with self.assertRaises(ValueError):
                release.publish(api, data, "abc")
            self.assertFalse(api.writes)

    def test_exact_list_only(self):
        api = Fake()
        data = fixture(api)
        for value in ("org/repo#1", "[#1](https://example.org)", "#1, #2 示例", "#0", "#01", "1"):
            text = api.files["docs/releases/v1.2.3.md"].replace("#1, #2, #1", value)
            api.files["docs/releases/v1.2.3.md"] = api.release["body"] = text
            with self.assertRaises(ValueError):
                release.publish(api, data, "abc")
            data = fixture(api)
        for prefix in ("示例\n", "```\n", release.HEADER):
            api.files["docs/releases/v1.2.3.md"] = api.release["body"] = prefix + api.files["docs/releases/v1.2.3.md"]
            with self.assertRaises(ValueError):
                release.publish(api, data, "abc")
            data = fixture(api)
        text = api.files["docs/releases/v1.2.3.md"].replace("#1, #2, #1", "none")
        api.files["docs/releases/v1.2.3.md"] = api.release["body"] = text
        release.publish(api, data, "abc")
        self.assertFalse(api.writes)
