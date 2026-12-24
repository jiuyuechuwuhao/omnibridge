# OmniBridge MCP

[![Version](https://img.shields.io/badge/version-v2.8.1-blue)](https://github.com/jiuyuechuwuhao/omnibridge-mcp/releases/tag/v2.8.1)
[![Tools](https://img.shields.io/badge/tools-76-brightgreen)](#tools-76)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Node%20%3E%3D18-lightgrey)](#quick-start)
[![License](https://img.shields.io/badge/license-MIT-green)](#license)

**A zero-dependency Model Context Protocol (MCP) server that gives cloud AI agents (Muse, AWS Quick, ChatGPT Web) a real pair of hands on your Mac.**

---

## Why OmniBridge MCP?

Cloud agents live on remote servers and cannot touch your local Mac. OmniBridge MCP bridges that gap with a single Node.js (`>= 18`) MCP server exposing **76 self-implemented tools** behind your own Tailscale Funnel (for cloud seats) or `stdio` (for local seats).

### Highlights

- **Three Seats, One MCP Server**: Muse (HTTP + Bearer), AWS Quick (Web OAuth / Desktop `stdio`), and **ChatGPT Web** (Custom MCP + OAuth) share the exact same 76-tool surface.
- **`fframes_render` Courseware Animation (`v2.8.1`)**: Render `fframes + Bob` 3D/vector animations (`orbit`/`walk`/`dollyzoom`/`axis`/`lighting`/`transition`) in `draft` or `formal` resolution directly from any cloud seat.
- **Permanent OAuth 2.0 + PKCE (S256)**: Non-expiring, disk-persisted tokens (`~/.omnibridge/oauth_tokens.json`, `chmod 600`) so restarts never force re-authorization. Strict `redirect_uri` allowlist (`chatgpt.com`, `*.chatgpt.com`, `openai.com`, `*.openai.com`, `quick.aws.com`, `*.aws.com`).
- **macOS Accessibility (AX) Trio**: Zero-dependency `ax_snapshot`, `ax_click`, and `ax_set_value` via `osascript` JXA — operate any app window by element role/title without stealing focus.
- **Feishu/Lark & WeChat Native**: `feishu_report` (with automatic offline queue), `feishu_read`, `feishu_search` (auto-paginated up to 250 messages), `feishu_cli`, and `web_read` (`mp.weixin.qq.com` dedicated parser + direct proxy bypass).
- **Observability & Concurrency**: Per-request isolated HTTP capture (zero cross-talk), graceful `SIGTERM` drainage, `selftest`, and `audit_log` (`{ at, client, tool, elapsed_ms, ok, error }`).

---

## Architecture

```mermaid
flowchart TB
  subgraph S["Three Supported Seats"]
    M["Muse (HTTP + Bearer)"]
    Q["AWS Quick (Web OAuth / Desktop stdio)"]
    C["ChatGPT Web (Custom MCP + OAuth)"]
  end

  M -->|HTTPS| T["Tailscale Funnel (/omnibridge)"]
  C -->|HTTPS| T
  Q -->|HTTPS or stdio| T
  T -->|http://127.0.0.1:8790| O["OmniBridge MCP (v2.8.1 · 76 Tools)"]

  subgraph D["Local Mac Capabilities"]
    direction TB
    subgraph R1[" "]
      direction LR
      D1["Files & Search<br/>(rg / fd)"]
      D2["Obsidian<br/>(read/write/patch/audit)"]
      D3["Feishu & GitHub<br/>(lark-cli / gh)"]
      D4["Office / Docs<br/>(PDF / Web)"]
    end
    subgraph R2[" "]
      direction LR
      D5["Media<br/>(fframes_render / ffmpeg / ocr)"]
      D6["macOS AX & Desktop<br/>(ax_* / window_manage)"]
      D7["State, DSH<br/>& audit_log"]
    end
  end

  O --> R1
  R1 ~~~ R2
```

> **Path split (`/omnibridge` vs `/`)**: Mount OmniBridge MCP at `/omnibridge` (`tailscale funnel --bg --set-path=/omnibridge http://127.0.0.1:8790`) so `/` stays free for other local web apps.

---

## Quick Start

```sh
git clone https://github.com/jiuyuechuwuhao/omnibridge-mcp.git
cd omnibridge-mcp
node test.mjs
```

### 1. Muse (Cloud HTTP + Bearer)

1. Install Tailscale App on macOS, sign in, and add it to **System Settings → General → Login Items**.
2. Generate a Bearer token:
   ```sh
   mkdir -p ~/.omnibridge && openssl rand -hex 32 > ~/.omnibridge/token && chmod 600 ~/.omnibridge/token
   ```
3. Start OmniBridge HTTP (`OMNIBRIDGE_HTTP_PORT=8790 node omnibridge.mjs --http`) and expose `/omnibridge`:
   ```sh
   tailscale funnel --bg --set-path=/omnibridge http://127.0.0.1:8790
   ```
4. Set Muse MCP URL to `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/mcp` with the Bearer token.

### 2. ChatGPT Web (Custom MCP + OAuth)

1. Complete steps 1–3 above and generate `~/.omnibridge/oauth_client.json` (`chmod 600`):
   ```sh
   node -e 'const c=require("crypto"); console.log(JSON.stringify({client_id:"omnibridge-quick-"+c.randomBytes(6).toString("hex"),client_secret:c.randomBytes(24).toString("hex")},null,2))' > ~/.omnibridge/oauth_client.json && chmod 600 ~/.omnibridge/oauth_client.json
   ```
2. In ChatGPT Web → **Add custom MCP server**:
   - **MCP Server URL**: `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/mcp`
   - **Authentication**: `OAuth` (Advanced OAuth settings)
   - **Client ID / Client Secret**: from `~/.omnibridge/oauth_client.json`
   - **Authorization URL**: `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/oauth/authorize`
   - **Token URL**: `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/oauth/token`
3. In the OAuth popup, enter `~/.omnibridge/token` to approve.

### 3. AWS Quick (Web OAuth or Desktop `stdio`)

- **AWS Quick Web**: Use the exact same OAuth URLs and `oauth_client.json` as ChatGPT Web above.
- **AWS Quick Desktop (`stdio`)**: No Tailscale needed — point your config at `omnibridge-mcp.example.json`:
  ```json
  { "mcpServers": { "omnibridge": { "command": "/opt/homebrew/bin/node", "args": ["/path/to/omnibridge/omnibridge.mjs"] } } }
  ```

---

## Tools (76)

Query `tools/list` or `workspace_spec` at runtime for the authoritative list and schemas.

- **Files & Search (15)**: `workspace_spec`, `files_list` (`size` & `mtime`), `files_glob`, `files_search`, `files_search_batch`, `files_outline`, `files_read` (`start_line`/`end_line`/`offset`/`limit`/`symbol`), `files_read_batch`, `files_read_image`, `files_patch` (checkpointed + auto-rollback), `files_write`, `files_move`, `files_delete`, `search_content` (`rg`/`grep`), `search_files` (`fd`/`find`)
- **Terminal, Jobs, System & Batch (13)**: `shell_exec` (max 300s, inherits macOS proxy), `exec_tool`, `job_submit` (max 1800s), `job_status`, `job_list`, `job_cancel`, `proc_manage`, `process_list`, `port_check`, `local_http_check`, `batch_call` (up to 20 calls/request), `selftest`, `audit_log`
- **Obsidian (6)**: `obsidian_search`, `obsidian_read` (`bytes`/`mtime`/`sha256`), `obsidian_write`, `obsidian_patch`, `obsidian_audit`, `obsidian_cli`
- **Feishu & GitHub (8)**: `feishu_report` (with offline queue), `feishu_read`, `feishu_search` (auto-paginated fallback), `feishu_cli`, `gh_cli`, `git_status`, `git_diff`, `git_log`
- **Office, Docs, PDF & Web (6)**: `office_cli`, `doc_convert` (`pandoc`/`soffice`), `doc_read` (`textutil`/`pdftotext`/`pandoc`), `pdf_tool` (`liteparse`/`pdftotext`/`pdftoppm`/`pdfinfo`/`mutool`), `web_read` (WeChat + Markdown), `browser_verify` (Playwright Chrome + static server + accessibility)
- **macOS AX, Desktop, Media & Utilities (22)**: `ax_snapshot`, `ax_click`, `ax_set_value`, `desktop_control`, `window_manage`, `screenshot`, `image_convert`, `image_resize`, `ocr_image` (`mac-ocr`/`tesseract`), `media_probe`, `video_frames`, `fframes_render` (`fframes + Bob`), `clipboard_read`, `clipboard_write`, `notify`, `notes_read`, `notes_append`, `shortcuts_list`, `system_status`, `net_diag`, `cli_registry`, `cli_run`
- **State & DSH (6)**: `checkpoints_manage`, `memory_manage`, `collab_board`, `dispatch_registry`, `seal_status`, `gate_report`

*(15 + 13 + 6 + 8 + 6 + 22 + 6 = 76)*

---

## Security

- **Home Jail & Secret Guard**: All file paths are jailed to `$HOME`; `.env*`, `*.pem`, `*.key`, and credential files are refused.
- **Checkpoints**: Every write/patch/delete creates a snapshot under `~/.omnibridge/checkpoints/` (latest 50 kept).
- **OAuth Allowlist**: Only `https://` callbacks on `chatgpt.com`, `*.chatgpt.com`, `openai.com`, `*.openai.com`, `quick.aws.com`, and `*.aws.com` are permitted.
- **Audit Log**: Every tool call logs `{ at, client, tool, elapsed_ms, ok, error }` to `~/.omnibridge/audit.jsonl` (no sensitive arguments recorded).

## License

MIT
