export default {
  "zh-CN": {
    title: "团队讨论", short: "团队", enabled: "已开启", disabled: "已关闭", pending: "待触发",
    hint: "允许 Agent 按任务创建团队并讨论；角色不会获得额外权限",
    nextRun: "本轮保持原设置，修改从下一轮生效；已有讨论和结果保留",
    waiting: "Agent 会在需要多方判断时自行组建团队并讨论",
    loadFailed: "团队记录加载失败：{error}",
    cliUnavailable: "当前外部 CLI 不支持 Vela 的团队讨论；切回 API 模型后可开启",
  },
  "en-US": {
    title: "Team discussion", short: "Team", enabled: "On", disabled: "Off", pending: "Pending",
    hint: "Let the agent create a task-specific team and discuss; roles gain no extra permissions",
    nextRun: "Changes apply next turn; ongoing discussions and results remain available",
    waiting: "The agent will assemble a team when a task needs multiple perspectives",
    loadFailed: "Could not load teams: {error}",
    cliUnavailable: "This external CLI does not support Vela team discussions; switch to an API model to enable them",
  },
};
