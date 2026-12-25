# antumi-lark-todo

Antumi 插件：领取和推进飞书任务里的待办，会话名随进度更新。

| 工具 | 作用 | 会话名 |
|---|---|---|
| `list_todos` `read_todo` `read_minutes` | 读待办和妙记 | |
| `claim_todo` | 领取，或退回修改 | `[进行中] 标题` |
| `submit_todo` | 写评论，提交验收 | `[待验收] 标题` |
| `finish_todo` | 标为完成 | `[已完成] 标题` |
| `release_todo` | 放弃领取 | `标题` |
| `comment_todo` `move_todo` | 写评论、换清单或分组 | |

飞书是唯一的状态来源。插件不登录飞书，也不存账号：它用本机的 SSH 密钥连到一台主机，运行那里的 `~/todo-flow/tasks.py`（源码在 `remote/`，清单和字段 ID 在主机的 `~/.config/todo-flow/config.json`）。

## 安装与升级

需要 Antumi 0.23.4 或更新版本。在 Antumi 打开「设置 → 插件 → 从其他位置安装」，任选一种方式：

- **GitHub Release**：输入 `https://github.com/kyalpha313/antumi-lark-todo`，安装最新 Release。
- **本地目录或 ZIP**：从 [最新 Release](https://github.com/kyalpha313/antumi-lark-todo/releases/latest) 下载 `antumi-lark-todo-<版本>.zip`，在 Antumi 选中它安装。

装好后在「设置 → 插件 → 飞书待办 → … → 设置」填写 SSH 主机，格式是 `用户@主机:端口`。本机要能用密钥直接登录。新开的会话才会有这些工具。

主机上需要：

- `~/todo-flow/tasks.py`，即本仓库的 `remote/tasks.py`。它依赖主机上已登录的 `lark-cli` 和 `~/ov-ingest` 里的封装，这两样不在本仓库。
- `~/.config/todo-flow/config.json`：`session_field` 是「Antumi 会话」字段的 GUID；`lists` 按清单名写明 `guid`、对应的项目文件夹 `folder`（没有填 `null`）和 `sections`（分组名到 GUID）。

## 本地构建

运行 `npm ci`、`npm run check`（类型、测试、打包），产物在 `dist/`。测试全部使用合成数据，不连接主机或飞书。改了 `remote/tasks.py` 要同时部署到主机。

版本说明使用 [Release Notes 模板](.github/RELEASE_TEMPLATE.md)，存档在 `docs/releases/`，每个 Release 附上对应版本的 ZIP。
