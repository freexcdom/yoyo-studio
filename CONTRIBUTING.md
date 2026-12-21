# Contributing to Yoyo Studio / 参与贡献

Thanks for checking out **Yoyo Studio**! Yoyo Studio is an open-source multi-agent AI coding and workflow workspace built on top of [T3 Code](https://github.com/pingdotgg/t3code) (MIT).

感谢关注 **Yoyo Studio**！本项目是基于 [T3 Code](https://github.com/pingdotgg/t3code)（MIT）深度增强的多模型协作与研发工作台，欢迎各种务实、清晰的反馈与改进建议。

---

## Ways to Help / 参与方式

1. **Report a Bug / 反馈问题**
   - Open an [Issue](https://github.com/freexcdom/yoyo-studio/issues/new/choose) with reproduction steps, OS/platform info (Windows / macOS / Linux / Web), and screenshots or error logs (please redact any secrets, tokens, or local personal paths).
   - 发现 Bug、报错或交互卡顿，直接去 [Issues](https://github.com/freexcdom/yoyo-studio/issues/new/choose) 发帖说明复现步骤和系统环境即可（提交前请打码隐藏个人密钥与敏感路径）。

2. **Suggest an Idea / 功能建议**
   - Have a practical workflow improvement in mind? Open a Feature Request issue and describe the real daily pain point it solves.
   - 有好用的提效点子，直接提一个功能建议 Issue，讲清楚你平时遇到的真实痛点即可。

3. **Submit a Pull Request / 提交代码**
   - Small, focused bug fixes, Windows/desktop polish, documentation updates, and i18n improvements are very welcome.
   - For larger features or architectural changes, please open an Issue first so we can align on scope before you spend time coding.
   - 小范围 Bug 修复、桌面体验优化、文档与多语言润色欢迎直接提 PR；涉及大功能或架构调整，建议先开 Issue 对齐方向再动手，避免白费功夫。

---

## Development Quick Start / 本地开发

```bash
# Install dependencies / 安装依赖
pnpm install

# Start desktop & web dev mode / 启动开发模式
pnpm dev

# Run checks before opening a PR / 提交前基础检查
pnpm typecheck
pnpm lint
pnpm i18n:check
```

## Guidelines / 提交约定

- Keep changes focused on one clear topic per PR.
- Never commit secrets, API keys, `.env` files, personal paths, or internal workspace notes.
- Include brief verification notes (tests run or screenshots for UI changes) in your PR description.
- Respect the upstream [MIT License](./LICENSE).
