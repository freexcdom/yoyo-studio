# Security Policy / 安全策略

## Reporting a Vulnerability / 报告安全漏洞

If you discover a security vulnerability in **Yoyo Studio**, please **do not** disclose it in a public Issue. Instead, report it privately via GitHub Security Advisories:

- **Private Advisory**: https://github.com/freexcdom/yoyo-studio/security/advisories/new

如果你在 **Yoyo Studio** 中发现安全漏洞，请**不要**直接在公开 Issue 里披露，请通过上方的 GitHub 私密安全通告入口提交（包含影响范围与复现方式），我们会尽快核实并修复。

> **Note on Upstream Components**: Yoyo Studio is built on [T3 Code](https://github.com/pingdotgg/t3code). If a vulnerability also affects upstream T3 Code core components, please consider reporting it responsibly to upstream maintainers as well.

---

## Security Model Overview / 安全模型说明

Yoyo Studio runs local coding agents on your own machine using your own authenticated CLI subscriptions:

- **Local-First Execution**: The server executes agents and terminals with the current OS user's permissions — treat paired full-access sessions with the same care as local terminal access.
- **No Token Reselling / No Gray Proxies**: Yoyo Studio never resells API keys or routes traffic through unofficial third-party proxies.
- **Built-In Privacy Guardrails**: Includes Broadcast Privacy Mode for screen sharing and inline encrypted capsules for pasted API keys.
- **Keep Secrets Out of Git**: Never commit `.env` files, personal tokens, cookies, or private keys to public branches or issue reports.
