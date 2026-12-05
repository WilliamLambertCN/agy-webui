# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch (`0.1.x`).

## Security Design & Deployment Boundaries

AGY WebUI controls a local coding agent (`agy`) on your workstation and enforces the following defaults:

- **Loopback by default**: Listens on `127.0.0.1:3080` unless explicitly configured otherwise.
- **Mandatory authentication & CSRF protection**: Generates a high-entropy random token (`.agy-webui.token`, `0o600`) if `AUTH_TOKEN` is unset, signs per-device `v3` session cookies with a fresh per-startup 256-bit random HMAC key (so no cookie survives restarts even if logout disk writes fail), supports both single-device session revocation (`scope: 'current'`) and global epoch/key revocation (`scope: 'all'`) on logout, enforces per-IPv4 / IPv6 `/64` plus global authentication rate limiting, and validates trusted `Origin`/`Referer`/`Sec-Fetch-Site` on all Cookie-authenticated HTTP write routes (blocking same-site cross-origin CSRF while leaving `Authorization: Bearer` clients unaffected).
- **Workspace & command isolation**: Enforces live `trustedWorkspaces` validation (including background stream/ACP request revocation), blocks sensitive/cross-workspace file reads and Git diffs (fail-closed), evaluates `settings.json` `permissions` fail-closed, executes subprocesses with `shell: false`, and restricts update requests strictly to allowlisted GitHub HTTPS (`:443`) hosts.
- **Personal single-user scope**: Do **not** expose AGY WebUI directly to the public Internet via port forwarding or share one host/account across multiple users. Always place remote access behind Tailscale/ZeroTier or Cloudflare Tunnel + Access.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities in public GitHub Issues.

Instead, use GitHub's **Private Vulnerability Reporting** (**Security** tab → **Report a vulnerability**) on this repository and include reproduction steps, affected versions, and impact details.
