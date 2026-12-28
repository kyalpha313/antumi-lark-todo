"""Issue commands, reminders and review status."""

import os
import re
from datetime import datetime, timedelta, timezone

from github_api import BOT, REPO, GitHub, event, require, status


def refs(body):
    return {int(number) for number in re.findall(
        r"^Refs #([1-9][0-9]{0,9})[ \t]*$", (body or "").replace("\r", ""), re.MULTILINE)}


def classify(title):
    if title.startswith(("[缺陷]", "fix:", "fix(")):
        return {"bug"}
    if title.startswith(("[建议]", "feat:", "feat(")):
        return {"enhancement"}
    if title.startswith(("文档", "docs:", "docs(")):
        return {"documentation"}
    return set()


def update_issue(api, issue, review=None, merged=False):
    if issue["state"] != "open" or status(issue) == "已发布":
        return
    state = "进行中" if issue["assignees"] else "待评估"
    if merged or status(issue) == "待发布":
        state = "待发布"
    elif review or (review is None and status(issue) == "待评审"):
        state = "待评审"
    api.labels(issue, state, classify(issue["title"]))


def reviewable(pr, issue):
    return (pr["user"]["id"] in {a["id"] for a in issue["assignees"]} or
            pr["author_association"] in {"OWNER", "MEMBER", "COLLABORATOR"})


def main_pr(pr, state):
    return (pr["state"] == state and pr["base"]["ref"] == "main"
            and pr["base"]["repo"]["full_name"] == REPO)


def merged_refs(api, now):
    # Replay recent merges to recover from delayed API indexing or coalesced push runs.
    cutoff = (now - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    merged = {}
    for pr in api.pages("/pulls", state="closed", base="main", sort="updated", direction="desc"):
        if pr["updated_at"] < cutoff:
            break
        if not main_pr(pr, "closed") or not pr["merged_at"] or pr["merged_at"] < cutoff:
            continue
        sha = pr["merge_commit_sha"]
        require(re.fullmatch(r"[0-9a-f]{40}", sha or ""), "合并提交标识无效")
        commit = api.fetch(f"/git/commits/{sha}")
        require(commit["sha"] == sha, "合并提交不匹配")
        for n in refs(commit["message"]):
            merged[n] = max(merged.get(n, ""), pr["merged_at"])
    return merged


def sync_prs(api, now):
    # Use current repository state only. Neither event text nor a PR artifact is evidence.
    merged = merged_refs(api, now)
    reviews = {}
    for pr in api.pages("/pulls", state="open", base="main"):
        if not main_pr(pr, "open"):
            continue
        categories = classify(pr["title"])
        if pr["user"]["login"] == "dependabot[bot]":
            categories.add("dependencies")
            if pr["head"]["ref"].startswith("dependabot/github_actions/"):
                categories.add("github_actions")
        missing = categories - {label["name"] for label in pr["labels"]}
        if missing:
            api.fetch(f"/issues/{pr['number']}/labels", "POST", {"labels": sorted(missing)})
        for n in refs(pr["body"]):
            reviews.setdefault(n, []).append(pr)

    # Enumerating issues prevents arbitrary PR references from causing lookups or writes to PRs.
    for issue in api.pages("/issues", state="open"):
        n = issue["number"]
        if "pull_request" in issue or status(issue) in {"已发布", "待发布"}:
            continue
        delivered = n in merged and issue["created_at"] <= merged[n]
        active = any(reviewable(pr, issue) for pr in reviews.get(n, ()))
        if delivered or active or status(issue) == "待评审":
            update_issue(api, issue, review=active, merged=delivered)


def assignments(api, number):
    return [e for e in api.pages(f"/issues/{number}/events")
            if e["event"] in ("assigned", "unassigned")]


def bot_assignment(issue, history):
    if len(issue["assignees"]) != 1 or not history:
        return None
    last = history[-1]
    if (last["event"] == "assigned" and (last.get("actor") or {}).get("id") == BOT
            and last["assignee"]["id"] == issue["assignees"][0]["id"]):
        return last
    return None


def command(api, data):
    comment = data["comment"]
    cmd = comment["body"].strip()
    user = comment["user"]
    if ("pull_request" in data["issue"] or cmd not in ("/take", "/release")
            or user["type"] != "User" or data["sender"]["id"] != user["id"]):
        return
    number = data["issue"]["number"]
    issue = api.issue(number)
    if issue["state"] != "open" or status(issue) in {"待评审", "待发布", "已发布"}:
        return
    history = assignments(api, number)
    # Ignore delayed deliveries and reruns after a newer assignment or release.
    if history and history[-1]["created_at"] >= comment["created_at"]:
        return
    if cmd == "/take":
        if issue["assignees"]:
            return
        method = "POST"
    else:
        record = bot_assignment(issue, history)
        if not record or record["assignee"]["id"] != user["id"]:
            return
        method = "DELETE"
    updated = api.fetch(f"/issues/{number}/assignees", method, {"assignees": [user["login"]]})
    require(any(a["id"] == user["id"] for a in updated["assignees"]) == (cmd == "/take"),
            "GitHub 未完成指派变更，请检查可指派权限")
    update_issue(api, updated)


def remind(api, now):
    for item in api.pages("/issues", state="open", labels="进行中"):
        if "pull_request" in item or status(item) != "进行中":
            continue
        number = item["number"]
        record = bot_assignment(item, assignments(api, number))
        if not record or now - datetime.fromisoformat(record["created_at"].replace("Z", "+00:00")) < timedelta(days=7):
            continue
        live = api.issue(number)
        if (live["state"] == "open" and status(live) == "进行中"
                and bot_assignment(live, assignments(api, number)) == record):
            api.note(number, f"<!-- claim-reminder:{record['id']} -->",
                     f"@{record['assignee']['login']} 认领已满 7 天，请更新进度、提交关联 PR，或评论 `/release` 释放。")


def main(api, data, trigger, now=None):
    if trigger == "issues":
        update_issue(api, api.issue(data["issue"]["number"]))
    elif trigger == "issue_comment":
        command(api, data)
    elif trigger in ("push", "workflow_dispatch", "schedule"):
        if trigger != "schedule" and data.get("ref") not in ("main", "refs/heads/main"):
            return
        now = now or datetime.now(timezone.utc)
        sync_prs(api, now)
        if trigger == "schedule" and data["schedule"] == "17 3 * * *":
            remind(api, now)
    else:
        raise ValueError("不支持的触发器")


if __name__ == "__main__":
    main(GitHub(), event(), os.environ["GITHUB_EVENT_NAME"])
