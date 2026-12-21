<p align="center">
  <a href="https://luoshi.cc/yoyo-studio/">
    <img src="./apps/web/public/icon-192x192.png" width="84" height="84" alt="Yoyo Studio logo" />
  </a>
</p>

<h1 align="center">Yoyo Studio</h1>

<p align="center">
  <strong>Multi-Agent AI Coding &amp; Workflow Workspace</strong><br />
  AI 多模型小队协作与研发工作台 · Built on <a href="https://github.com/pingdotgg/t3code">T3 Code</a> (MIT)
</p>

<p align="center">
  <a href="https://luoshi.cc/yoyo-studio/"><strong>Project Page / 项目专题</strong></a> ·
  <a href="#english">English</a> ·
  <a href="#简体中文">简体中文</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

---

## English

**Yoyo Studio** is an open-source multi-agent desktop, web, and mobile workspace forked from [pingdotgg/t3code](https://github.com/pingdotgg/t3code). It brings your existing official coding-agent subscriptions — **Codex, Claude Code, Gemini (Antigravity), Cursor, OpenCode, Grok Build, Kiro, Pi, Muse Code, fx**, and any [ACP](./docs/user/providers-acp.md) agent — into one fast, local-first studio built for running an entire AI engineering squad in parallel.

> **BYO Official Subscriptions Only:** Yoyo Studio never resells tokens or uses unofficial gray proxies. It drives the official agent CLIs and runtimes you are already signed in to.

### Why Yoyo Studio? (vs. Upstream T3 Code)

| Area                                    | Upstream T3 Code                                                      | Yoyo Studio                                                                                                                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Multi-Agent Collaboration**           | Independent single-thread chats; manual copy-paste between models     | Project/department **Group Chat Rooms**, auto-relay routing, side-by-side **multi-model race compare**, and **immersive full-screen + standalone Electron pop-out window** with Always-on-Top pin                           |
| **Multi-Task Oversight**                | Hard to track 10+ concurrent threads across projects                  | Floating **Agent Island** + **Project Rail** status badges distinguishing Running, Waiting on Subagents, Pending Approval, and Unread Done — with global summon hotkeys (`Alt+Z` / `Alt+G`) and one-click Light/Dark toggle |
| **Visual UI Iteration**                 | Switch to an external browser, screenshot, annotate, paste back       | Built-in **Web Preview with Pin-to-Edit** — drop pins directly on page elements, write a note, auto-crop and route straight to the agent, plus image doodle annotation and Markdown table copy                              |
| **Workflow, Roles & Skills**            | Manual prompt repetition in every new thread                          | Visual drag-and-drop **Workflow Graph Canvas** with automatic cross-model reviewer pairing, persistent per-role `SOUL.md` & `MEMORY.md`, 7 built-in specialist templates, and per-project **Skills & MCP** switches         |
| **Quota & Privacy Guardrails**          | Limited balance visibility; sensitive details exposed on screen share | Live official **Codex / ChatGPT credit balance** in sidebar, Usage page, and composer; 3-tier speed guardrails; one-click **Broadcast Privacy Mode**; inline **pasted API key encrypted capsules**                          |
| **Heavy Multi-Thread & Windows Polish** | Long threads bog down or stall after idle timeouts                    | One-click & idle **Auto-Lighten** for ultra-long threads, 50-minute idle ACP keep-alive & silent empty-reply retry guard, Windows self-update self-healing, virtualized sidebar, and aggressive re-render pruning           |

### Multi-Agent Workflow at a Glance

```mermaid
flowchart LR
  User["You (Single Studio / Standalone Chat Window)"] --> Room["Project Group Chat & Workflow Canvas"]
  Room --> Spec["Planner / PM Agent"]
  Room --> Impl["Implementation Agent (e.g. Codex / Gemini)"]
  Impl --> Review["Independent Cross-Model Reviewer"]
  Review -->|Approved| Merge["Git Diff, Commit & Remote Sync"]
  Review -->|Changes Requested| Impl
```

### Core Capabilities

- **Group Chat & Standalone IM Window (`Alt+G`)**: Organize agents into project squads with `@mention`, `@all`, race-compare mode, immersive full-screen chat view, and a desktop **pop-out standalone window** featuring Always-on-Top pinning, saved window bounds, dual-window theme/privacy sync, and one-click dock-back.
- **Agent Island & Project Rail**: Monitor every active, waiting, approval-blocked, and completed task from the top floating dock and vertical project rail; jump straight to the next urgent item with one keypress.
- **Built-in Preview Pin-to-Edit**: Inspect local web apps side-by-side, pin feedback directly onto DOM coordinates with automatic cropped captures, doodle on screenshots, and copy structured Markdown tables.
- **Visual Workflow Canvas & Persistent Roles**: Sketch multi-agent pipelines like a mind map (with 40-step undo/redo and cross-model review conflict checks), give persistent agents their own `SOUL.md` / `MEMORY.md`, and toggle Skills & MCP servers per project so unused tools never bloat context.
- **Official Quota Visibility & Privacy Controls**: Surface official Codex/ChatGPT extra credit balances across Codex and non-Codex threads, redact sensitive details and standalone window titles during screen sharing, and convert pasted API keys into encrypted inline capsules before saving.
- **Long-Session Resilience & Remote Access**: Lighten ultra-long threads in place while preserving context, keep idle ACP sessions healthy, and control your local machine remotely over LAN, Tailscale, or [T3 Connect](./docs/user/remote-access.md) from web or mobile.

### Quick Start (Build & Run from Source)

#### Prerequisites

- **Node.js** `26.13.1` (see `engines.node` in [package.json](./package.json))
- **pnpm** `12.14.0` / **Vite+** (`vp`)
- At least one signed-in coding agent CLI on your machine (for example [Codex CLI](https://developers.openai.com/codex/cli), [Claude Code](https://claude.com/product/claude-code), or any [ACP](./docs/user/providers-acp.md) provider)

#### 1. Install Dependencies

```bash
git clone https://github.com/freexcdom/yoyo-studio.git
cd yoyo-studio
vp i
```

#### 2. Run in Development Mode

```bash
# Start server + web UI (single-origin Vite dev server)
vp run dev

# Start the Electron desktop app in dev mode
vp run dev:desktop

# Optional: share your local dev server with mobile/remote devices
vp run dev:share
```

#### 3. Build Production Artifacts

```bash
# Build server, web, and desktop bundles
vp run build

# Package desktop installers
vp run dist:desktop:win:x64      # Windows x64 NSIS installer
vp run dist:desktop:dmg:arm64    # macOS Apple Silicon DMG
vp run dist:desktop:linux        # Linux x64 AppImage
```

> For detailed setup, isolated test databases, and contributor checks (`vp run typecheck`, `vp run check:changed`), see [docs/operations/00_development.md](./docs/operations/00_development.md) and [docs/README.md](./docs/README.md).

---

## 简体中文

**Yoyo Studio** 是一款基于 [pingdotgg/t3code](https://github.com/pingdotgg/t3code)（MIT）二次开发的开源多 Agent 协作与研发工作台，支持桌面端、Web 端与移动端远程协同。它把你电脑上已登录的官方 AI 编程助手——**Codex、Claude Code、Gemini（Antigravity）、Cursor、OpenCode、Grok Build、Kiro、Pi、Muse Code、fx** 以及任意 [ACP](./docs/user/providers-acp.md) 协议助手——装进同一间工作台，让你像带一支真实团队一样指挥多个模型分工协作。

> **合规原则（自带官方订阅）**：Yoyo Studio 不卖额度、不走灰产号池或非官方代理，所有能力均通过本机官方 CLI / 协议驱动你自己的官方订阅。

### 相比原版 T3 Code，Yoyo Studio 增强了什么？

| 维度                 | 原版 T3 Code                                   | Yoyo Studio                                                                                                                                         |
| -------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **多 AI 协作**       | 各自独立的单线程窗口，跨模型接力靠手动复制粘贴 | 内置项目/部门 **多 Agent 群聊室**、消息自动接力、**多模型同题并行比拼**，支持 **满屏沉浸聊天** 与桌面端 **独立弹出窗口 + 一键置顶**                 |
| **多任务掌控**       | 同时挂十来个任务容易漏看谁在等确认、谁已交卷   | 顶部 **灵动任务岛（Agent Island）** + 左侧 **项目竖轨角标**，清晰区分运行中 / 等子任务 / 待审批 / 未读完成；支持全局快捷键召唤与一键明暗主题切换    |
| **页面可视改稿**     | 切到外部浏览器截图、画圈标注再贴回对话框       | 右侧 **内置预览直接钉图钉写意见**，自动裁剪局部画面直派 AI 修改并原地刷新；支持图片涂鸦批注与 Markdown 表格复制                                     |
| **流程、角色与技能** | 每次新开会话都要重新交代项目规矩与分工         | 思维导图式 **可视化流程画布**（自动为研发配对异模型审核官）、角色持久化 `SOUL.md` / `MEMORY.md`、7 套内置专员模板、按项目独立开关 **Skills 与 MCP** |
| **额度与隐私保护**   | 不易随时查看剩余额度，录屏演示容易泄露敏感信息 | 边栏、用量页与输入框实时显示 **官方 Codex / ChatGPT 剩余额度**；三档速度防误烧保护；**录屏一键隐私打码**；粘贴 API Key 自动收成 **安全加密胶囊**    |
| **长对话与重度多开** | 超长对话变慢发烫、闲置久了易无响应             | 支持手动与闲置 **一键轻装瘦身**、空闲 50 分钟 ACP 无感续命与静默空回复单次重试保护、Windows 运行时自更新自愈、虚拟滚动与多轮去重绘优化              |

### 核心亮点

1. **多 Agent 群聊与独立桌面小窗（`Alt+G`）**：按项目组建自己的 AI 小队，支持 `@成员` / `@所有人` 派活、双旗舰同题对比；进入群聊自动隐藏写代码侧栏呈现纯聊天界面，桌面端右上角支持一键「↗ 独立窗口」弹出与「📌 置顶」，自动记住上次窗口大小与位置，随时「↙ 收回主窗」。
2. **顶部任务岛 + 左侧项目竖轨**：所有后台任务状态与未读角标实时汇总，快捷键一键直达下一件待办，顶部浮窗内置一键「切浅色 / 切深色」模式切换。
3. **内置网页预览钉图钉改稿**：在工作台右侧预览页面上直接点选位置钉图钉提意见，系统自动截取对应区域派给 AI 修改，改完直接看效果。
4. **流程图画布、角色记忆与技能治理**：拖拽连线排好「研发 → 审核 → 打回/合入」流水线；为常驻角色维护专属人格与长期记忆；按项目开关 Skills 与 MCP，减少每轮无谓上下文开销。
5. **额度透明、录屏打码与密钥胶囊**：跨模型页面也能随时查看官方 ChatGPT/Codex 剩余额度；开启屏幕共享隐私模式自动遮挡敏感信息与独立窗口真实标题；往输入框粘贴 API Key 自动转为待确认安全胶囊，保存后仅写入文件引用。
6. **长对话轻装与多端远程协同**：超长会话可一键瘦身继续推进；家里电脑常驻执行任务，出门用手机或 Web 端通过局域网、Tailscale 或 [T3 Connect](./docs/user/remote-access.md) 随时查看进度与审批。

> 更多图文介绍与持续更新日志，欢迎访问项目专题页：**[https://luoshi.cc/yoyo-studio/](https://luoshi.cc/yoyo-studio/)**

### 本地开发与构建

#### 环境要求

- **Node.js** `26.13.1`（见 [package.json](./package.json)）
- **pnpm** `12.14.0` 与 **Vite+**（`vp`）
- 本机至少安装并登录一个官方编程 Agent CLI（如 [Codex CLI](https://developers.openai.com/codex/cli)、[Claude Code](https://claude.com/product/claude-code) 或任意 [ACP](./docs/user/providers-acp.md) 助手）

#### 1. 克隆并安装依赖

```bash
git clone https://github.com/freexcdom/yoyo-studio.git
cd yoyo-studio
vp i
```

#### 2. 启动本地开发

```bash
# 同时启动本地服务与 Web 界面
vp run dev

# 启动 Electron 桌面端开发模式
vp run dev:desktop

# 可选：开启共享模式供手机 / 局域网远程连接
vp run dev:share
```

#### 3. 生产构建与桌面端打包

```bash
# 构建服务端、Web 与桌面端产物
vp run build

# 构建各平台桌面安装包
vp run dist:desktop:win:x64      # Windows x64 NSIS 安装包
vp run dist:desktop:dmg:arm64    # macOS Apple Silicon DMG
vp run dist:desktop:linux        # Linux x64 AppImage
```

更多开发与架构文档请参阅 [docs/operations/00_development.md](./docs/operations/00_development.md) 与 [docs/README.md](./docs/README.md)。

---

## Acknowledgements & License / 致谢与开源协议

- **Upstream Project**: Yoyo Studio is built upon and deeply grateful to [**pingdotgg/t3code**](https://github.com/pingdotgg/t3code) by T3 Tools Inc., licensed under the **MIT License**.
- **License**: This repository preserves the original [MIT License](./LICENSE).
