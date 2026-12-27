---
title: 빠른 시작 (5분)
description: Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex, OpenCode에 Fusion Bridge를 설정합니다.
---

## 1. 오프라인 안전 점검

```bash
npx -y fusion-bridge@latest doctor --offline
```

출력 상단에 `ok=true | PASS`가 표시되는지 확인하세요.

## 2. MCP 호스트에 등록

- **Antigravity (`mcp_config.json`), Cursor (Grok Build) (`~/.cursor/mcp.json`, `.mcp.json`, `~/.grok/config.toml`), Windsurf (`~/.codeium/windsurf/mcp_config.json`):**

```json
{
  "mcpServers": {
    "fusion-bridge": {
      "command": "npx",
      "args": ["-y", "fusion-bridge@latest"]
    }
  }
}
```

- **Claude Code:** `claude mcp add fusion-bridge -- npx -y fusion-bridge@latest`
- **Codex (`~/.codex/config.toml`):** `[mcp_servers.fusion-bridge]` 아래에 `command = "npx"` 및 `args = ["-y", "fusion-bridge@latest"]`를 추가합니다.
- **OpenCode (`~/.config/opencode/opencode.jsonc`):** `npx -y fusion-bridge@latest init --host opencode`를 실행합니다. `--dry-run`을 붙이면 저장하지 않고 변경 내용을 볼 수 있습니다.
