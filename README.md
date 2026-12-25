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

## 开发

- `npm ci && npm run check`：类型、测试、打包到 `dist/plugin/`。
- 改了 `remote/tasks.py`，要同时部署到主机。
- 安装：Antumi“设置 → 插件”从本地目录安装 `dist/plugin/`，再填 SSH 主机。

## 下一阶段

待办页面：按清单和分组查看、一键领取并开会话、打开已有会话、“最近完成”只留 30 天、完成满 7 天自动归档会话。
