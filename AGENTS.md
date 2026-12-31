# 本项目的插件更新约定

- 修改本项目插件并通过相关测试后，一并通过 DSH 插件管理器安装或重新加载，除非用户本次另有要求。
- 先核对安装来源。若已链接到当前仓库，依次对 `include:auto-handoff-relay` 和 `include:preset-auto-handoff` 执行 `set_plugin`（`enabled: true`），无需卸载重装。若尚未安装，使用仓库根目录安装插件包。
- 复查两个条目的启用和运行状态，并验证本次变更。若管理器提示 `restart-required`，告知用户原因，由用户手动重启 Desktop；不要自行重启，也不要仅凭 `active` 判断新版已生效。
