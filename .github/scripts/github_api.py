"""GitHub REST client scoped to this repository. Never follow API redirects with credentials."""

import json
import os
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

REPO = "kyalpha313/antumi-lark-todo"
BOT = 41898282  # github-actions[bot]
STATES = ("待评估", "进行中", "待评审", "待发布", "已发布")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def event():
    data = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    require(os.environ["GITHUB_REPOSITORY"] == REPO, "仓库不匹配")
    if os.environ["GITHUB_EVENT_NAME"] != "schedule":
        require(data["repository"]["full_name"] == REPO, "事件仓库不匹配")
    return data


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def read(response, limit):
    with response:
        result = response.read(limit + 1)
        require(len(result) <= limit, "响应过大")
        return result


class GitHub:
    def __init__(self):
        self.opener = build_opener(NoRedirect())
        self.token = os.environ["GH_TOKEN"]

    def fetch(self, path, method="GET", body=None, binary=False):
        require(path.startswith("/") and ".." not in path, "无效路径")
        headers = {"Authorization": "Bearer " + self.token,
                   "Accept": "application/octet-stream" if binary else "application/vnd.github+json",
                   "Content-Type": "application/json"}
        data = None if body is None else json.dumps(body).encode()
        request = Request(f"https://api.github.com/repos/{REPO}{path}", data, headers, method=method)
        try:
            response = self.opener.open(request, timeout=30)
        except HTTPError as error:
            if not binary or error.code != 302:
                raise
            # Only public asset bytes may leave api.github.com. Start a fresh, anonymous request.
            location = error.headers["Location"]
            target = urlsplit(location)
            require(target.scheme == "https" and target.netloc in
                    {"release-assets.githubusercontent.com", "objects.githubusercontent.com"},
                    "不允许的附件地址")
            response = self.opener.open(Request(location), timeout=30)
        raw = read(response, 16 * 1024 * 1024)
        return raw if binary else json.loads(raw) if raw else None

    def pages(self, path, **query):
        page = 1
        while True:
            items = self.fetch(path + "?" + urlencode(dict(query, page=page, per_page=100)))
            yield from items
            if len(items) < 100:
                return
            page += 1

    def issue(self, number):
        require(type(number) is int and number > 0, "无效编号")
        item = self.fetch(f"/issues/{number}")
        require(item["number"] == number and "pull_request" not in item, f"#{number} 不是 Issue")
        return item

    def note(self, number, marker, text):
        path = f"/issues/{number}/comments"
        if not any(c["user"]["id"] == BOT and c["body"].startswith(marker + "\n")
                   for c in self.pages(path)):
            self.fetch(path, "POST", {"body": marker + "\n" + text})

    def labels(self, item, state, extra=()):
        path = f"/issues/{item['number']}/labels"
        current = {label["name"] for label in item["labels"]}
        add = (set(extra) | {state}) - current
        if add:
            self.fetch(path, "POST", {"labels": sorted(add)})
        for old in current.intersection(STATES) - {state}:
            try:
                self.fetch(path + "/" + quote(old, safe=""), "DELETE")
            except HTTPError as error:
                if error.code != 404:
                    raise


def status(item):
    return next((state for state in reversed(STATES)
                 if any(label["name"] == state for label in item["labels"])), None)
