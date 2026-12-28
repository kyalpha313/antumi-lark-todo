"""Validate a published release as data before making any changes to issues."""

import base64
import hashlib
import io
import json
import os
import re
import stat
import zipfile
from html.parser import HTMLParser
from posixpath import dirname, join

from github_api import REPO, GitHub, event, require

PACKAGE = "antumi-lark-todo"
PLUGIN = "kyalpha313.lark-todo"
VERSION = r"(?:0|[1-9][0-9]*)"
HEADER = "<!-- antumi-lark-todo:release "


def notes(body, tag, host, filename):
    require(body.count(HEADER) == 1 and body.startswith(HEADER + tag + "\n")
            and "{{" not in body, "缺少唯一的首行发布声明或模板未填完")
    match = re.match(r"issues: (none|#[1-9][0-9]{0,9}(?:, #[1-9][0-9]{0,9})*)\n-->\n",
                     body.split("\n", 1)[1])
    require(match, "关单清单格式无效")
    numbers = sorted({int(x) for x in re.findall(r"#([0-9]+)", match[1])})
    zh, sep, en = body.partition("<details>\n<summary>English</summary>")
    require(sep and en.rstrip().endswith("</details>") and f"\n## {tag[1:]} · " in en,
            "英文说明缺失或版本不符")
    require(f"适配 Antumi `{host}`" in zh and f"Compatible with Antumi `{host}`" in en,
            "兼容范围不符")
    for part in (zh, en):
        require(f"`{filename}`" in part, "附件说明不符")
        for number in numbers:
            require(f"[#{number}](https://github.com/{REPO}/issues/{number})" in part,
                    f"缺少原单 #{number} 的链接")
    return numbers


def safe_path(path):
    # The build emits regular files with simple, relative POSIX names.
    return all(re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*", part) and not part.endswith(".")
               and not re.match(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)", part)
               for part in path.split("/"))


class PageAssets(HTMLParser):
    def __init__(self, entry):
        super().__init__()
        self.directory = dirname(entry)
        self.scripts = set()
        self.styles = set()

    def handle_starttag(self, tag, attrs):
        if tag in ("link", "script"):
            require(len(dict(attrs)) == len(attrs), "页面资源标签属性重复")
        attrs = dict(attrs)
        require(tag != "base", "页面不得重定向资源基址")
        if tag == "script" and "src" in attrs:
            files, ref = self.scripts, attrs["src"]
        elif tag == "link" and "stylesheet" in (attrs.get("rel") or "").lower().split():
            files, ref = self.styles, attrs.get("href")
        else:
            return
        path = (ref or "").split("#", 1)[0].split("?", 1)[0].removeprefix("./")
        require(safe_path(path), "页面脚本或样式路径不安全")
        files.add(join(self.directory, path))


def pages(manifest):
    return [(page["id"], page["entry"]) for page in manifest.get("contributes", {}).get("pages", [])]


def verify_zip(raw, asset, manifest):
    require(len(raw) == asset["size"], "附件大小不符")
    if asset.get("digest"):
        require(asset["digest"] == "sha256:" + hashlib.sha256(raw).hexdigest(), "附件摘要不符")
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        names = archive.namelist()
        require(len(names) == len({name.casefold() for name in names})
                and "manifest.json" in names, "插件 ZIP 结构不符")
        for info in archive.infolist():
            require(info.orig_filename == info.filename and safe_path(info.filename)
                    and stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG),
                    "ZIP 含不安全路径或特殊文件")
        require(sum(entry.file_size for entry in archive.infolist()) <= 64 * 1024 * 1024
                and archive.getinfo("manifest.json").file_size <= 1024 * 1024
                and archive.testzip() is None, "ZIP 超限或损坏")
        packaged = json.loads(archive.read("manifest.json"))
        # Compare the installation contract, allowing SDK defaults elsewhere in contributes.
        for key in ("id", "version", "engines", "entry", "access", "env"):
            require(key in manifest and packaged.get(key) == manifest[key], f"ZIP 内 {key} 不符")
        icon = manifest["icon"]["file"]
        require(packaged.get("icon", {}).get("file") == icon, "ZIP 图标声明不符")
        expected = pages(manifest)
        require(expected and pages(packaged) == expected, "ZIP 页面标识或入口不符")

        def required(path):
            require(path in names, f"ZIP 缺少 {path}")
            content = archive.read(path)
            require(content.strip(), f"ZIP 文件为空 {path}")
            return content

        required(manifest["entry"]["main"])
        required(icon)
        for _, entry in expected:
            assets = PageAssets(entry)
            assets.feed(required(entry).decode("utf-8"))
            assets.close()
            require("page/page.js" in assets.scripts and "page/page.css" in assets.styles,
                    "页面缺少构建脚本或样式引用")
            for path in assets.scripts | assets.styles:
                required(path)


def validate(api, release, expected_sha):
    tag = release["tag_name"]
    require(re.fullmatch(rf"v{VERSION}\.{VERSION}\.{VERSION}", tag), "请使用正式版本标签 vX.Y.Z")
    version = tag[1:]
    require(re.fullmatch(re.escape(version) + r" · (?=.*[一-鿿]).+", release["name"] or ""),
            "标题应为「版本号 · 中文主题」")
    obj = api.fetch(f"/git/ref/tags/{tag}")["object"]
    if obj["type"] == "tag":
        obj = api.fetch(f"/git/tags/{obj['sha']}")["object"]
    require(obj["type"] == "commit" and obj["sha"] == expected_sha, "标签与发布时的提交不符")

    def file(path):
        data = api.fetch(f"/contents/{path}?ref={obj['sha']}")
        require(data["type"] == "file" and data["encoding"] == "base64", "发布文件无效")
        return base64.b64decode(data["content"]).decode("utf-8")

    package = json.loads(file("package.json"))
    manifest = json.loads(file("manifest.json"))
    require(package["name"] == PACKAGE and manifest["id"] == PLUGIN and
            package["version"] == manifest["version"] == version, "插件或版本不符")
    body = (release["body"] or "").replace("\r\n", "\n").rstrip()
    require(body == file(f"docs/releases/{tag}.md").replace("\r\n", "\n").rstrip(),
            "Release Notes 与标签下的发布存档不一致")
    filename = f"{PACKAGE}-{version}.zip"
    numbers = notes(body, tag, manifest["engines"]["antumi"], filename)
    assets = [a for a in api.pages(f"/releases/{release['id']}/assets")
              if a["name"].lower().endswith(".zip")]
    require(len(assets) == 1 and assets[0]["name"] == filename and assets[0]["state"] == "uploaded",
            "请附上唯一且同版本的插件 ZIP")
    asset = assets[0]
    verify_zip(api.fetch(f"/releases/assets/{asset['id']}", binary=True), asset, manifest)
    return numbers


def publish(api, data, expected_sha):
    if data["action"] not in ("published", "released"):
        return
    snapshot = data["release"]
    if snapshot["draft"] or snapshot["prerelease"]:
        return
    path = f"/releases/{snapshot['id']}"
    release = api.fetch(path)
    require(not release["draft"] and not release["prerelease"] and release["published_at"]
            and release["tag_name"] == snapshot["tag_name"], "当前不是对应的正式发布")
    numbers = validate(api, release, expected_sha)
    # Resolve every target before the first write. Invalid references must fail the whole batch.
    targets = [api.issue(n) for n in numbers]
    tag = release["tag_name"]
    for issue in targets:
        if issue["state"] != "open":
            continue
        n = issue["number"]
        api.note(n, f"<!-- published:{tag} -->",
                 f"已随 [{tag}](https://github.com/{REPO}/releases/tag/{tag}) 正式发布。"
                 "如有后续问题，请另开 Issue 或用新 PR 引用本单。")
        api.labels(issue, "已发布")
        api.fetch(f"/issues/{n}", "PATCH", {"state": "closed", "state_reason": "completed"})


if __name__ == "__main__":
    require(os.environ["GITHUB_EVENT_NAME"] == "release", "仅处理正式发布")
    publish(GitHub(), event(), os.environ["GITHUB_SHA"])
