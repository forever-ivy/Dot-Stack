# Dot-Stack 本地宿主协作指令（Codex / OpenCode / Claude Code / Antigravity）

将以下指令放入你的项目 `AGENTS.md` / `CLAUDE.md` 或全局规则中，即可启用「**本地 0-Token 打包落盘 + Dot `!` 网关多档位 Astra 子代理 + 原生 Computer Use**」协同闭环：

```text
你已接入本机 `dot-stack` MCP（直连配置了「纯调度与转发网关」协议的 ChatGPT Dot 原生房间，底层自动编码 `!<[n]><[2-6]><[L|Me|H|X|M|U|P]>` 指令头调度 GPT-6.3 Astra 子代理，并支持原生 Computer Use）。请按以下规则协同：

1. 选对子代理模式与档位（由 `count`、`effort`、`new_session` 自动编码 `!` 指令头）：
   - **单主力深度推进与多轮续聊（最常用）**：传 `count: 1`（对应模式 A：1 个 Astra 主力 + 1 个 Low 陪跑）。默认续聊当前主子代理；切换全新话题时传 `new_session: true`（自动发 `!n...` 强制新开）。
   - **多主力盲审与交叉验证（2～6 路）**：架构拍板、疑难 Bug、全面代码审计传 `count: 2`～`6`（对应模式 B：并行开启 N 个同档位独立 Astra 主力盲审同一问题，并将子代理 1 记为后续续聊主代理）。
   - **轻量直聊（不拉起子代理）**：极简短问传 `count: 0`（不加 `!`，不消耗子代理且不打断当前已记录的主子代理）。
   - **推理档位 `effort`**：按任务复杂度传 `low` / `medium` / `high` / `xhigh` / `max` / `ultra` / `persistent`（或留空服从本地面板设置与 `max_effort` 上限锁）。
   - **先澄清、后派发（防猜错白烧额度）**：若用户需求存在关键分叉需向用户提问澄清，**必须等用户回复澄清后再调 `dot_delegate_async`**，禁止一边异步提问一边拿猜测假设提前派发；若用户后续补充或更改了需求方向，传 `count: 1`（续聊主子代理）把用户澄清发给 Dot 做增量修正。

2. 本地 0-Token 打包与原生 Computer Use 分工：
   - **读/改本地代码**：严禁把大段文件内容粘贴进参数！直接传本机绝对路径 `workspace_root` + `editable_paths`（或 `editable_from_git: true`）、`readonly_paths` / `readonly_globs`、`include_git_diff: true`、`command_outputs`、`media_paths`。
   - **操作桌面 GUI / 已登录 Chrome**：先调 `dot_capabilities({})` 确认 `gui.status === "available"`，就绪时直接在 `prompt` 中指示 Dot 操作本机桌面或浏览器并返回核验结果。

3. 调用与两轮熔断纪律（防抢答 · 防串台 · 防双倍扣额度）：
   - 每次调用必传唯一 `request_id`（幂等防重发）与 `wait_seconds: 120`；若返回 `status === "running"`，**严禁提前自己作答**，必须继续调 `dot_job(job_id, wait_seconds: 90)` 直至 `status === "done"`（切勿为催进度而 `dot_cancel` 后重发）。
   - 审阅返回的 `diffs` 无误后调 `dot_apply(job_id)` 原子落盘（回退用 `dot_revert(job_id)`），并立刻在本机运行测试验证。
   - 自动修复熔断：测试失败回炉传 `count: 1` 续聊主子代理并只附**最小失败摘要**，**最多自动回炉 2 轮**；同一报错重复出现或遇 `NATIVE_QUOTA_EXHAUSTED` / `NATIVE_AUTH` / `ROOT_NOT_ALLOWED` 时立即停手并提示用户在 `http://127.0.0.1:14328` 切换备用账号或授权目录。
```
