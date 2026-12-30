# 更新记录

## 未发布

<!-- 用户可见的变化按「新功能」「改进」「修复」分组，每条说明使用效果并链接原单。发布时移入对应版本说明。 -->

### 改进

- 页头刷新和设置中刷新清单每次在前台最多请求飞书两次。剩余分页和暂时失败的读取在后台继续，期间保留可用内容。按 ID 查询已知任务，展开清单时按需读取分组。[#29](https://github.com/kyalpha313/antumi-lark-todo/issues/29)

### 修复

- 唯一已知关联任务确认完成后，及时更新会话名。完成时清理旧版叠加的「待同步」「挂起」前缀，保留手改正文。暂时读不全关联时不再把「待同步」写进会话名。[#28](https://github.com/kyalpha313/antumi-lark-todo/issues/28)

## 已发布

- [0.4.6 · 通过链接打开关联会话](docs/releases/v0.4.6.md) · [#26](https://github.com/kyalpha313/antumi-lark-todo/issues/26) · 需要 Antumi 桌面版 2026.12.0 或更新版本。

- [0.4.5 · 自动更新会话名，保留已确认的待办状态](docs/releases/v0.4.5.md) · [#22](https://github.com/kyalpha313/antumi-lark-todo/issues/22) · [#24](https://github.com/kyalpha313/antumi-lark-todo/issues/24)

- [0.4.4 · 后台同步与收件箱预览](docs/releases/v0.4.4.md) · [#19](https://github.com/kyalpha313/antumi-lark-todo/issues/19) · [#20](https://github.com/kyalpha313/antumi-lark-todo/issues/20)

- [0.4.3 · 恢复待办状态与直接领取](docs/releases/v0.4.3.md) · [#17](https://github.com/kyalpha313/antumi-lark-todo/issues/17)

- [0.4.2 · 恢复待办领取与列表分批同步](docs/releases/v0.4.2.md) · [#15](https://github.com/kyalpha313/antumi-lark-todo/issues/15)

- [0.4.1 · 加快待办加载、精简设置与恢复升级后写入](docs/releases/v0.4.1.md) · [#8](https://github.com/kyalpha313/antumi-lark-todo/issues/8) · [#9](https://github.com/kyalpha313/antumi-lark-todo/issues/9) · [#10](https://github.com/kyalpha313/antumi-lark-todo/issues/10) · [#11](https://github.com/kyalpha313/antumi-lark-todo/issues/11) · [#12](https://github.com/kyalpha313/antumi-lark-todo/issues/12) · [#13](https://github.com/kyalpha313/antumi-lark-todo/issues/13)

- [0.4.0 · 首次设置、任务协作与升级兼容](docs/releases/v0.4.0.md) · [协作流程 #3](https://github.com/kyalpha313/antumi-lark-todo/issues/3) · [插件功能 #4](https://github.com/kyalpha313/antumi-lark-todo/issues/4)

历史版本见 [版本说明存档](docs/releases/) 和 [GitHub Releases](https://github.com/kyalpha313/antumi-lark-todo/releases)。
