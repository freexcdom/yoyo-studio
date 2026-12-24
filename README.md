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
  <a href="https://github.com/freexcdom/yoyo-studio/releases/latest"><strong>Latest Release / 最新下载</strong></a> ·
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

| Area                                    | Upstream T3 Code                                                      | Yoyo Studio                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Multi-Agent Collaboration**           | Independent single-thread chats; manual copy-paste between models     | Project/department **Group Chat Rooms**, auto-relay routing, side-by-side **multi-model race compare**, and **immersive full-screen + standalone Electron pop-out window** with Always-on-Top pin                                                                                                                                                                               |
| **Multi-Task Oversight**                | Hard to track 10+ concurrent threads across projects                  | Floating **Agent Island**, **Project Rail** badges, sticky **All / Unread / Running** sidebar filter, high-contrast unread & 2-min **Just finished** indicators, non-destructive **10-min Silent / Suspected-Stuck alert & automatic parent check-in reminder**, and one-click cross-project **ding jump banner** with global hotkeys (`Alt+Z` / `Alt+G`) and Light/Dark toggle |
| **Visual UI & File Workflow**           | Switch to an external browser or Explorer for previews and files      | Built-in **Web Preview with Pin-to-Edit** (auto-crop DOM pins, screenshot doodles, Markdown table copy), **chat file preview dialog** (preserves right panel), **save-conflict guard**, and **one-click OS default app open** for PDF/Office/archives with confirmation prompts for executables                                                                                 |
| **Workflow, Compute Routing & Skills**  | Manual prompt repetition and fixed per-thread model switching         | Visual drag-and-drop **Workflow Graph Canvas**, **Global 3-Mode Compute Switch** (`Mixed` / `Google Only` / `Codex Only`) with per-slot model & reasoning effort customization, persistent `SOUL.md` & `MEMORY.md`, 7 specialist templates, and lazy-start **Skills & MCP** governance                                                                                          |
| **Quota & Privacy Guardrails**          | Limited balance visibility; sensitive details exposed on screen share | Live official **Codex / ChatGPT credit balance** in sidebar, Usage page, and composer; 3-tier speed guardrails; one-click **Broadcast Privacy Mode**; inline **pasted API key encrypted capsules**                                                                                                                                                                              |
| **Heavy Multi-Thread & Windows Polish** | Long threads bog down; network switches or GPU crashes interrupt runs | One-click & idle **Auto-Lighten**, 50-minute ACP keep-alive & empty-reply retry guard, Claude & Codex **lazy-start MCP**, **VPN/Wi-Fi reconnect recovery**, Desktop **GPU crash survival**, Windows safe project removal & display restore, and **Claude Opus 5.6 / Sonnet 5.6** support                                                                                        |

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
- **Agent Island, Ding Jump & Unread Filter**: Monitor every active, waiting, approval-blocked, suspected-stuck (silent ≥10 min with automatic gentle parent check-in for hung delegated subagents), and unread task from the top floating dock, vertical project rail, and sticky **All / Unread / Running** filter bar; jump straight to the latest dinged conversation across projects with one click.
- **Native File Open, Preview Dialog & Pin-to-Edit**: Open local PDF, Office, and archive links directly in your OS default app (with safety confirmation for `.exe`/`.msi`/macro files and in-app preview preserved), inspect code links in a modal dialog without replacing your right Diff/terminal panel, guard edits against concurrent agent writes, and drop Pin-to-Edit annotations directly on web previews.
- **Global Compute Routing, Workflow Canvas & Persistent Roles**: Switch globally between **Mixed**, **Google Only**, and **Codex Only** with customizable per-slot models and reasoning effort, sketch multi-agent pipelines like a mind map (with 40-step undo/redo), maintain per-role `SOUL.md` / `MEMORY.md`, and keep memory lean with per-project Skills toggles and lazy-start Claude/Codex MCP servers.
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

| 维度                     | 原版 T3 Code                                   | Yoyo Studio                                                                                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **多 AI 协作**           | 各自独立的单线程窗口，跨模型接力靠手动复制粘贴 | 内置项目/部门 **多 Agent 群聊室**、消息自动接力、**多模型同题并行比拼**，支持 **满屏沉浸聊天** 与桌面端 **独立弹出窗口 + 一键置顶**                                                                                                           |
| **多任务掌控**           | 同时挂十来个任务容易漏看谁在等确认、谁已交卷   | 顶部 **灵动任务岛** + 左侧 **项目竖轨角标** + 侧栏吸顶 **全部 / 未读 / 进行中** 筛选条、未读强对比与「刚完成」标识、**10 分钟静默疑似卡住提醒与委托子任务自动提醒父会话排查**、**跨项目叮咚一键直达条**，支持全局快捷键召唤与一键明暗主题切换 |
| **可视改稿与文件协同**   | 切到外部浏览器截图或切资源管理器找文件         | 右侧 **内置预览钉图钉改稿**（自动裁图、涂鸦批注、表格复制）、聊天文件 **弹窗预览**（不顶掉右侧 Diff/终端）、**文件保存防覆盖保护**，以及 **PDF / 办公文档一键调系统默认软件打开**（`.exe`/安装包/含宏文档带安全确认）                         |
| **算力路由、流程与技能** | 每次新开会话重复交代分工、手动切模型与思考强度 | **全局三档算力开关**（混搭 / 纯谷歌 / 纯 Codex，支持自定义各槽位模型与思考档位）、思维导图式 **流程画布**、角色 `SOUL.md` / `MEMORY.md`、7 套内置专员模板与 **Skills / MCP 按项目按需懒启动**                                                 |
| **额度与隐私保护**       | 不易随时查看剩余额度，录屏演示容易泄露敏感信息 | 边栏、用量页与输入框实时显示 **官方 Codex / ChatGPT 剩余额度**；三档速度防误烧保护；**录屏一键隐私打码**；粘贴 API Key 自动收成 **安全加密胶囊**                                                                                              |
| **长对话与重度多开**     | 超长对话变慢、切网易卡死、桌面崩溃连带停任务   | 手动/闲置 **一键轻装瘦身**、50 分钟 ACP 续命与空回复保护、Claude/Codex **MCP 首次使用懒启动**、**切 VPN/Wi-Fi 自动恢复**、Desktop **GPU 崩溃后台任务保活**、Windows 防误删与副屏恢复、支持 **Claude Opus 5.6 / Sonnet 5.6**                   |

### 核心亮点

1. **多 Agent 群聊与独立桌面小窗（`Alt+G`）**：按项目组建自己的 AI 小队，支持 `@成员` / `@所有人` 派活、双旗舰同题对比；进入群聊自动隐藏写代码侧栏呈现纯聊天界面，桌面端右上角支持一键「↗ 独立窗口」弹出与「📌 置顶」，自动记住上次窗口大小与位置，随时「↙ 收回主窗」。
2. **顶部任务岛、叮咚直达、疑似卡住提醒与未读筛选**：侧栏吸顶提供「全部 / 未读 / 进行中」筛选条与一键全部标已读，未读与刚完成会话具备清晰视觉对比；后台任务叮咚完成后支持跨项目一键直达，单项目视角未读自动浮顶，运行中任务静默超 10 分钟（且无实时命令输出）自动在侧栏与顶部浮窗高亮「疑似卡住」并温和提醒父会话排查卡死的委托子任务（绝不盲杀），顶部浮窗内置一键「切浅色 / 切深色」。
3. **文件一键系统打开、弹窗预览与钉图钉改稿**：本机点击聊天或文件面板中的 PDF、Excel、Word、PPT、压缩包可直接调用系统默认软件打开（右键保留应用内预览），`.exe`/安装包/含宏文档自动弹出路径确认框防误点；代码链接弹窗预览不顶掉右侧 Diff/终端，编辑保存防覆盖 Agent 改动；内置网页预览支持直接钉图钉提意见。
4. **全局算力模式、流程画布与技能治理**：支持「混搭 / 纯谷歌 / 纯 Codex」三档算力一键切换与各槽位自定义模型/思考档位；拖拽排好「研发 → 审核 → 合入」流水线，维护角色长期记忆，并结合按项目 Skills 开关与 Claude/Codex MCP 按需懒启动显著降低内存与首响延迟。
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
