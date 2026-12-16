# Dot-Stack

专为本机 **Codex / Antigravity** 打造的零外部依赖 **ChatGPT Dot 原生房间多子代理协作引擎**（内嵌 Calpico 原生房间通道，彻底脱离 Magpie / 14326 外部插件）：

- **内嵌 Calpico 原生房间通道（零 Magpie 依赖）**：直连 `chatgpt.com/backend-api/messaging/rooms`，原生支持 `!N` 拉起并行 `GPT-6.3 Astra` 子代理，修复两阶段等待早退丢结果与跨账号房间 404 问题，内置同账号房间串行防串台互斥锁与大文件 `CalpicoFile` 附件上传；
- **自动账号识别与 Web 多账号配额中心**：实时监测 `~/.codex/auth.json` 换号自动跟随并归档至本地 `0600` 多账号池，在 Web 端查看各号实时 **5h / 7d 官方额度条与重置倒计时**、一键切换/固定账号或手动导入备用凭据；
- **原生 Computer Use 状态联动**：自动检测本机 `ChatGPT.app` 远程执行隧道（`exec-server`）与 `SkyComputerUseService` 及账号对齐状态，桌面 GUI 交互走官方前台 TCC 权限，批量代码读写走本地沙箱打包落盘；
- **纯本机 MCP 服务（`127.0.0.1:14327/mcp`，8 个工具）**：支持 `workspace_root` 本机 0-Token 直读打包、`media_paths` `ffmpeg` 音画探针、`request_id` 幂等防双扣、精简 Unified Diff 回传以及带 `allowed_roots` + `sha256` 锁的 `dot_apply` / `dot_revert` 原子落盘回滚；
- **React + shadcn/ui 控制面板（`http://127.0.0.1:14328/`）**：任务实时分栏卡片、账号与实时额度中心、`allowed_roots` 目录白名单管理与 Token 统计看板。

---

## 1. 架构总览

```text
本机 Codex / Antigravity / bin/dot-cli.js
  ↓
127.0.0.1:14327   ── MCP 异步服务（仅放行 POST /mcp，8 个工具，request_id 幂等 + 本地 0-Token 打包）
127.0.0.1:14328   ── 本地 Web 控制面板（任务流 / 多账号与 5h·7d 实时配额 / allowed_roots / Token 统计）
  ↓ 内嵌 CalpicoClient + AccountManager（自动监听 ~/.codex/auth.json）
chatgpt.com/backend-api/messaging/rooms + wham/usage
  ↺ （桌面 ChatGPT.app 在线且同号时）原生连通 SkyComputerUseService 桌面控制
```

## 2. 快速开始

### 前置条件
1. 本机已安装 **Node.js >= 20**；
2. 本机已在 Codex CLI 或 ChatGPT 客户端登录（存在 `~/.codex/auth.json`），或启动后在 `http://127.0.0.1:14328`「账号」页粘贴凭据导入（**无需安装 Magpie**）。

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

## 3. MCP 工具（7 个核心 + 1 个能力探测）

| 工具 | 作用 |
|---|---|
| `dot_delegate_async` | 异步派发 1–4 个子代理；支持本机 `workspace_root` 直读打包、`media_paths` 音画探针、`preset` 角色预设、`subagents[]` 独立分档与自动原对话续接 |
| `dot_job` | 长轮询（`wait_seconds=20`）查询进度与结果：返回各子代理独立回复、汇总、Unified Diff、打包报告与 `followup` ID（带本地映射时默认省略大文件全文以省宿主上下文） |
| `dot_apply` | 带 `workspace_root` 与 `allowed_roots` 沙箱边界校验、`sha256` 冲突保护，将已完成任务的代码改动原子写回本机 `editable_paths`（支持 `dry_run` 预览） |
| `dot_revert` | 回滚已应用的改动：按任务快照还原文件（新增文件删除、原有文件恢复），同样受 `allowed_roots` 写范围约束 |
| `dot_jobs` | 列出最近任务、当前并发占用与状态摘要 |
| `dot_cancel` | 立即取消运行中的任务并中断上游云端流 |
| `dot_config` | 运行时查看/修改全局参数（含 `default_effort`、`default_preset`、`default_strategy`、`allowed_roots` 写范围白名单）并列出可用预设 |
| `dot_capabilities` | 探测并返回三态能力矩阵（`cloud` / `local` / `gui`）：云端通道健康、本机读写权限、GUI 权限（默认 `unknown`，需用户在场探测） |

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

## 7. 计费实测（2026-12-15）

> **`codex` 配额每 1% ≈ 2.5 万有效 token（不是 6,160），所以 1% 整数读数区分不出任何 <1.5 万 token 的单次请求；重复 payload 不命中缓存（`cachedInputTokens=0`，不解单），`/v1` 每次冷启 ~31k token ≈ 1 点，而 `delegate` 每次固定 ~11.3k token（≈0.4 点）+ `followup` 续接不重发上下文。** 六个面里只测死了“缓存免单”一条，其余五个面全部落在取整分辨率内。

完整原始数字、9 点预算的去向与异常记录见 **[docs/06-计费缝隙实测.md](docs/06-计费缝隙实测.md)**（探针脚本 `scripts/fee_probe.py`，证据 `evidence/fee-probe.jsonl`）。
