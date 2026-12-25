# antumi-lark-todo

Antumi 插件：领取和推进飞书任务里的待办，会话名随进度更新。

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
    "清单名": { "guid": "清单 GUID", "folder": "项目文件夹名", "sections": { "分组名": "分组 GUID" } },
    "其他任务": { "guid": "清单 GUID", "folder": null, "sections": {} }
  }
}
```

「其他任务」是兜底清单，在每个项目里都会列出。

## 本地构建

运行 `npm ci`、`npm run check`（类型、测试、打包），产物在 `dist/`。测试全部使用合成数据，不连接飞书。

版本说明使用 [Release Notes 模板](.github/RELEASE_TEMPLATE.md)，存档在 `docs/releases/`，每个 Release 附上对应版本的 ZIP。
