# antumi-lark-todo

Antumi 插件：在一个页面里看所有项目的飞书待办，一键领取并开工，会话名随进度更新。

## 待办页面

侧栏的「飞书待办」按清单和分组列出待办：

- **领取**：在清单对应的项目文件夹新建会话，写回飞书，并让智能体开始补背景。由 Claude Code 还是 Codex 来做，在插件设置里选。
- **打开会话**：Antumi 目前不允许插件页面直接跳到会话，所以会弹出一条系统通知，点它就打开会话。系统和 Antumi 都要允许通知。
- **最近完成**：只显示最近 30 天的，更早的在飞书里查。

完成满 7 天的会话会自动归档，期间继续聊就重新计时。归档的会话可以在 Antumi 里恢复。

## 智能体工具

| 工具 | 作用 | 会话名 |
|---|---|---|
| `list_todos` `read_todo` | 列出待办，读正文和评论 | |
| `claim_todo` | 领取，或退回修改 | `[进行中] 标题` |
| `submit_todo` | 写评论，提交验收 | `[待验收] 标题` |
| `finish_todo` | 标为完成 | `[已完成] 标题` |
| `release_todo` | 放弃领取 | `标题` |
| `comment_todo` `move_todo` | 写评论、换清单或分组 | |

飞书是唯一的状态来源。插件用本机已登录的 `lark-cli` 读写飞书任务，自己不存账号，也只碰任务，不读文档、会议和聊天。

## 安装与升级

需要 Antumi 0.23.4 或更新版本。在 Antumi 打开「设置 → 插件 → 从其他位置安装」，任选一种方式：

- **GitHub Release**：输入 `https://github.com/kyalpha313/antumi-lark-todo`，安装最新 Release。
- **本地目录或 ZIP**：从 [最新 Release](https://github.com/kyalpha313/antumi-lark-todo/releases/latest) 下载 `antumi-lark-todo-<版本>.zip`，在 Antumi 选中它安装。

装好后，新开的会话才会有这些工具。

本机需要：

- [lark-cli](https://github.com/larksuite/cli)，已登录，有任务的读写权限。
- `~/.config/todo-flow/config.json`，写明用哪个账号，以及清单和项目文件夹怎么对应：

```json
{
  "profile": "lark-cli 的 profile 名",
  "session_field": "「Antumi 会话」文本字段的 GUID，每个清单都要加上这个字段",
  "lists": {
    "清单名": { "guid": "清单 GUID", "folder": "项目文件夹名", "path": "项目文件夹的完整路径", "sections": { "分组名": "分组 GUID" } },
    "其他任务": { "guid": "清单 GUID", "folder": null, "sections": {} }
  }
}
```

`path` 用于在待办页一键领取，这个文件夹要先在 Antumi 里打开过。没有 `path` 的清单只能查看。

「其他任务」是兜底清单，智能体在每个项目里都会列出它。

## 本地构建

运行 `npm ci`、`npm run check`（类型、测试、打包），产物在 `dist/`。测试全部使用合成数据，不连接飞书。

版本说明使用 [Release Notes 模板](.github/RELEASE_TEMPLATE.md)，存档在 `docs/releases/`，每个 Release 附上对应版本的 ZIP。

## 参与贡献

[反馈问题或提建议](https://github.com/kyalpha313/antumi-lark-todo/issues/new/choose) · [贡献与发布指南](CONTRIBUTING.md) · [更新记录](CHANGELOG.md) · [私密报告安全问题](SECURITY.md)
