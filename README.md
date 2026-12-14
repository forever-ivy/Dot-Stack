# Dot-Stack

把 `chatgpt-dot-bridge`（ChatGPT Dot / `codex-aeon`）的**云端多子代理委派能力**封装成开箱即用的独立工程：

- **异步 MCP 服务（`:14327/mcp`）**：对接 ChatGPT 官方 App（自定义连接器）或任意 MCP 客户端，告别同步阻塞超时；
- **本地可视化控制面板（`:14328`）**：纯本机端口（不进公网 Funnel），专注「**一键控参（支持 `面板控参` 强制接管宿主参数）+ 自动跟随实时查看每个子代理的独立回复**」，内置 Antigravity / ChatGPT 接入配置与「只传话」提示词一键复制；
- **本机编码辅助 CLI（`bin/dot-cli.js`）**：一键打包本机文件或 `git diff` 提交、终端追踪进度、哈希防冲突安全 `apply` 写回工作区；
- **零外部依赖**：基于 Node.js >= 20 原生模块，无需 `npm install` 即可直接运行与测试。

---

## 1. 架构总览

```text
ChatGPT 官方 App / 远程 MCP 客户端
  ↓ Tailscale Funnel (仅映射 :14327)
127.0.0.1:14327   ── MCP 异步代理（仅放行 POST /mcp，5 件套工具）
127.0.0.1:14328   ── 本地 Web 控制面板（同进程双端口隔离，仅限本机访问）
  ↑
本机浏览器 / bin/dot-cli.js（本地文件打包、watch、安全 apply）
  ↓
127.0.0.1:14326   ── chatgpt-dot-bridge（POST /api/ui/delegate NDJSON 实时流）
  ↓
codex-cloud-backend.chatgpt.com/grpc
```

## 2. 快速开始

### 前置条件
1. 本机已安装 **Node.js >= 20**；
2. 本机已启动 `chatgpt-dot-bridge`（默认监听 `127.0.0.1:14326`，例如通过 magpie 的 `codex-aeon` 插件）并完成上游账号登录；
3. （可选，如需在手机 / ChatGPT 官方 App 远程调用）已安装并登录 **Tailscale**。

### 启动服务

```bash
# 1) 直接前台启动（零依赖，无需 npm install）
npm start

# 2) 或在 macOS 上安装为常驻 LaunchAgent（开机自启 + 崩溃自动拉起）
bash scripts/install-launchd.sh

# 3) 查看全部组件状态
bash scripts/status.sh
```

启动后打开浏览器访问本地控制面板：
- **本地控制面板**：`http://127.0.0.1:14328/`
- **本机 MCP 入口**：`http://127.0.0.1:14327/mcp`

### 接入 ChatGPT 官方 App（可选）

```bash
# 仅把 14327 端口通过 Tailscale Funnel 暴露为公网 HTTPS（切勿暴露 14328）
bash scripts/start-funnel.sh
```

拿到输出里的 `https://<your-host>.<your-tailnet>.ts.net` 后，在 ChatGPT App：
1. 设置 → 连接器 → 新增自定义连接器
2. URL 填 `https://<your-host>.<your-tailnet>.ts.net/mcp`
3. 认证选 `No authentication`

---

## 3. MCP 工具 5 件套

| 工具 | 作用 |
|---|---|
| `dot_delegate_async` | 异步派发 1–4 个云端子代理，立即返回 `job_id`；支持 `followup` 多轮续接、单次 `effort` 覆盖与 `workspace_write` |
| `dot_job` | 查询任务详情：运行中实时返回主线程 `progress`、各子代理状态与 `last_event_seconds_ago`；完成后返回 `subagent_replies`、`consolidated_summary`、`followup` 及 `diffs[]`（Unified Diff） |
| `dot_jobs` | 列出最近任务、当前并发占用与状态摘要 |
| `dot_cancel` | 立即取消运行中的任务并中断上游云端流 |
| `dot_config` | 运行时查看或修改全局参数（`default_effort`、`max_effort` 上限锁、`default_count`、`max_concurrency`、超时等），立即持久化生效无需重启 |

---

## 4. `effort` 控制与日常编码 CLI

### 三层 `effort` 控制
1. **单次覆盖**：在 ChatGPT 对话里直接说“用 `ultra` / `medium` 跑”，或 CLI 传 `-e high`；
2. **运行时全局切换（无需重启）**：在本地面板 `http://127.0.0.1:14328` 点选默认档位和 `max_effort` 上限锁，或在 ChatGPT 里调 `dot_config`，或在终端运行：
   ```bash
   node bin/dot-cli.js config --default-effort high --max-effort xhigh
   ```
3. **环境变量兜底**：复制 `.env.example` 为 `.env` 配置初始默认值。

### 本机编码工作流（`bin/dot-cli.js`）

```bash
# 1) 打包本地文件（或 --git-diff 自动收集已修改文件）提交并实时追踪
node bin/dot-cli.js submit -p "审查并发安全并给出修复" -f src/a.js src/b.js -m workspace_write -e high --watch

# 2) 基于返回的 followup ID 继续追问（免重交冷启动上下文）
node bin/dot-cli.js submit -p "把修复里的超时也抽成常量" --followup dot_xxxx -f src/a.js -m workspace_write --watch

# 3) 预览并安全写回本机文件（自动校验提交后未被本地修改，防误覆盖）
node bin/dot-cli.js apply <job_id> --dry-run
node bin/dot-cli.js apply <job_id>
```

---

## 5. 目录结构

| 路径 | 内容 |
|---|---|
| `bin/dot-mcp-server.js` | 双端口服务入口（`:14327/mcp` + `:14328` Web Panel） |
| `bin/dot-cli.js` | 本机编码辅助 CLI（打包文件 / watch / apply / config / cancel） |
| `src/` | 零依赖核心模块（配置、流式桥接、Diff 引擎、子代理回复解析、原子存储、调度器、MCP & UI 服务） |
| `ui/` | 本地控制面板前端（原生 HTML/CSS/JS，离线零依赖） |
| `launchd/dot-mcp.plist.template` | 跨机器 macOS LaunchAgent 模板 |
| `scripts/` | `install-launchd.sh`、`uninstall-launchd.sh`、`status.sh`、`start-funnel.sh`、`test-count2.sh` |
| `test/` | 基于 `node:test` 的零依赖单元测试与集成测试（`npm test`） |
| `docs/` | 架构说明、使用手册、[传话提示词与 Antigravity/ChatGPT 接入](docs/06-传话提示词与接入.md)、故障复盘、版本考证与配额测算 |

## 6. 故障速查

> 多子代理卡在 1 条 `agent` 事件后静默 / `529` / `socket connection was closed unexpectedly`
> → 面板会显示 `距上次事件 Xs`，超过 `idle_timeout_ms`（默认 180s）自动中止并报错；**先怀疑上游账号风控或过载，换登录验证**，再查本地代码。

详见 [docs/03-结论与故障史.md](docs/03-结论与故障史.md)。
