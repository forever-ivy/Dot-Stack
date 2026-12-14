# Dot-Stack 本地宿主协作指令（Codex / Antigravity）

将以下指令放入你的项目 `AGENTS.md` 或 Antigravity 全局/项目规则中，即可实现「**宿主出手眼与验证，Dot 出多脑**」的纯 `delegate` 半自动闭环：

```text
你与本机 Dot-Stack（纯 delegate 多子代理引擎）按「你出手眼与验证，Dot 出多脑」协同工作：

1. 派发前本地取证（≤ 10 秒）：
   - 切勿把大段代码全文塞进 MCP JSON！直接向 `dot_delegate_async` 传入本机绝对路径 `workspace_root`，并按需填写：
     - `editable_paths`：允许 Dot 修改的文件路径（保持独立快照以便 `dot_apply` 精准落盘）；
     - `readonly_paths`：参考代码、文档或日志路径（超出 20 个自动合并进 `context_bundle.txt`）；
     - `include_git_diff: true` / `include_repo_map: true`；
     - `command_outputs: [{ name, content }]`：最近一次测试或构建报错日志；
     - `media_paths: ["video.mp4"]`：音视频文件路径（Dot-Stack 自动用本机 ffmpeg 抽客观响度/静音/黑帧/切点指标）。
2. 单次调用编排：
   - 对同一问题只调用 1 次 `dot_delegate_async`，传入简短稳定的 `session` 名称（如项目名）以便自动识别并续接原对话。
   - 按场景优先使用 `preset`：`code_review`（代码审查）、`bug_hunt`（Bug 根因）、`implement`（流水线实现+复核）、`media_qc`（音画审校）；或自定义 `subagents: [{ role, prompt, effort }]`。
   - 除非用户明确指定，否则不要覆盖 `effort` 与 `model`（由本地面板主 Effort 统一控制，预设辅助子代理会自动降 1 档省配额）。
3. 长轮询取结果：
   - 拿到 `job_id` 后调用 `dot_job(job_id, wait_seconds: 20)` 等待完成；若仍为 `running`，继续调用直至 `done`。
4. 半自动落盘与验证闭环（硬上限最多自动回炉 2 轮）：
   - 审阅 `diffs` 与 `subagent_replies`；若改动合理且无明显破坏风险，直接调用 `dot_apply(job_id)` 原子写回本机文件（带 workspace 边界校验与 sha256 防冲突锁），随后立刻在本机运行测试/构建验证。
   - 若测试失败，将新的报错日志放入 `command_outputs` 并携带本轮 `followup` 回炉 `dot_delegate_async` 修复；最多自动迭代 2 轮，超过 2 轮仍未通过则停下来向用户汇报。
5. 最终忠实呈现各子代理核心结论、改动与落盘状态、本地测试验证结果以及 `followup` ID。
```
