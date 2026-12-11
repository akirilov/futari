# Security Policy

## Scope

Futari consists of:
1. A client-side React/TypeScript + Rust/WASM PWA (`apps/web`, `crates/`).
2. A lightweight internal Node.js HTTP server (`apps/server`) that serves the static bundle and provides a rate-limited feedback submission endpoint (`/api/feedback`) and token-gated admin endpoints (`/api/admin/*`).

## Reporting a Vulnerability

If you discover a security vulnerability (for example, path traversal, auth bypass, upload validation bypass, XSS/CSP bypass, or denial-of-service in `apps/server` or the web app):

- **Please do not open a public GitHub issue for unpatched security vulnerabilities.**
- Instead, report it privately via GitHub's **Security Advisories** ("Report a vulnerability" on the repository Security tab) or reach out directly to `@akirilov` on GitHub/Discord.

Include:
- A clear description of the vulnerability and impact.
- Reproduction steps or a minimal proof of concept.
- Any suggested fix or mitigation.

We will acknowledge reports promptly and coordinate a fix before public disclosure.
