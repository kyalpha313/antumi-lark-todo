# 贡献约定

- 先读 [贡献指南](CONTRIBUTING.md) 和 [安全说明](SECURITY.md)。Issue、PR 用中文，提交和 PR 用 `Refs #编号`，合并只到「待发布」。
- 改动限于当前问题，保留插件 ID 和已有设置。说明兼容性、迁移、权限与回退风险。用户可见的变化写入 CHANGELOG「未发布」。
- 验证只用合成数据。插件检查用 `npm run check`，协作逻辑用 `python3 -B -m unittest discover -s .github/scripts`。列出实际执行结果和未验证项。
- 不提交真实任务、账号、路径、标识或凭据。不从带写权限的工作流执行 PR 代码或事件文本。
- 正式发布前须经维护者确认。仅正式发布流程按存档清单关闭 Issue。后续问题用新 PR 引用原单或另开 Issue，不重开旧单。
