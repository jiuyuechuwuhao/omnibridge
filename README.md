# OmniBridge

**Give any cloud AI agent (Muse, AWS Quick, ChatGPT Web) a real pair of hands on your Mac — one zero-dependency MCP server.**

> **v2.8.1 · 76 Tools · Zero Node Dependencies**  
> **Supported Seats**: `Muse (HTTP + Bearer)` · `AWS Quick (Web OAuth / Desktop stdio)` · `ChatGPT Web (Custom MCP + OAuth)`

---

## Why OmniBridge?

Cloud agents are smart, but they live on remote servers and cannot touch your Mac. OmniBridge bridges that gap with a single Node.js (`>= 18`) MCP server exposing **76 self-implemented tools** behind your own Tailscale Funnel (for cloud seats) or `stdio` (for local seats).

### Highlights

- **Three Cloud & Local Seats, One Server**: Muse, AWS Quick (Web & Desktop), and **ChatGPT Web** share the exact same 76-tool surface.
- **Permanent OAuth 2.0 + PKCE (S256)**: Non-expiring, disk-persisted tokens (`~/.omnibridge/oauth_tokens.json`, `chmod 600`) so restarts never force re-authorization. Strict `redirect_uri` allowlist (`chatgpt.com`, `*.chatgpt.com`, `openai.com`, `*.openai.com`, `quick.aws.com`, `*.aws.com`).
- **macOS Accessibility (AX) Trio**: Zero-dependency `ax_snapshot`, `ax_click`, and `ax_set_value` via `osascript` JXA — operate any app window by element role/title without stealing focus.
- **Feishu/Lark Native Integration**: `feishu_report` (with automatic offline queue & retry), `feishu_read`, `feishu_search` (auto-paginated fallback up to 250 messages), and `feishu_cli` across Docs/Wiki/Drive/Base/Task/Calendar.
- **WeChat & Web to Markdown**: `web_read` includes a dedicated `mp.weixin.qq.com` parser with direct proxy bypass (`--noproxy *`).
- **Observability & Concurrency**: Per-request isolated HTTP capture (zero cross-talk under concurrent load), graceful `SIGTERM` drainage, `selftest`, and `audit_log` (`client`, `tool`, `elapsed_ms`, `ok`, `error`).

---

## Architecture

```mermaid
flowchart LR
  subgraph Cloud & Local Seats
    M[Muse<br/>HTTP + Bearer] -->|HTTPS| T[Tailscale Funnel<br/>/omnibridge]
    Q[AWS Quick Web<br/>OAuth 2.0 + PKCE] -->|HTTPS| T
    C[ChatGPT Web<br/>OAuth 2.0 + PKCE] -->|HTTPS| T
    D[AWS Quick Desktop / Local<br/>stdio] -->|stdio| O
  end
  T -->|http://127.0.0.1:8790| O[OmniBridge<br/>v2.8.1 · 76 Tools]
  O --> F[Files & Search<br/>rg / fd / pandoc / officecli]
  O --> N[Obsidian Vault<br/>read / write / patch / audit]
  O --> A[macOS AX & Desktop<br/>ax_* / screenshot / window_manage]
  O --> L[Feishu / GitHub<br/>lark-cli / gh]
```

> **Path split (`/omnibridge` vs `/`)**: Mount OmniBridge at `/omnibridge` (`tailscale funnel --bg --set-path=/omnibridge http://127.0.0.1:8790`) so `/` stays free for other local web apps.

---

## Quick Start

```sh
git clone https://github.com/jiuyuechuwuhao/omnibridge.git
cd omnibridge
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

- **Files & Search**: `workspace_spec`, `files_list` (`size` & `mtime`), `files_glob`, `files_search`, `files_search_batch`, `files_outline`, `files_read` (`start_line`/`end_line`/`offset`/`limit`/`symbol`), `files_read_batch`, `files_read_image`, `files_patch` (checkpointed + auto-rollback), `files_write`, `files_move`, `files_delete`, `search_content` (`rg`/`grep`), `search_files` (`fd`/`find`)
- **Terminal, Jobs & Batch**: `shell_exec` (max 300s, inherits macOS proxy), `exec_tool`, `job_submit` (max 1800s), `job_status`, `job_list`, `job_cancel`, `proc_manage`, `local_http_check`, `batch_call` (up to 20 calls/request), `selftest`, `audit_log`
- **Obsidian**: `obsidian_search`, `obsidian_read` (`bytes`/`mtime`/`sha256`), `obsidian_write`, `obsidian_patch`, `obsidian_audit`, `obsidian_cli`
- **Feishu / GitHub**: `feishu_report` (with offline queue), `feishu_read`, `feishu_search` (auto-paginated fallback), `feishu_cli`, `gh_cli`, `git_status`, `git_diff`, `git_log`
- **Office, Docs, PDF & Web**: `office_cli`, `doc_convert` (`pandoc`/`soffice`), `doc_read` (`textutil`/`pdftotext`/`pandoc`), `pdf_tool` (`liteparse`/`pdftotext`/`pdftoppm`/`pdfinfo`/`mutool`), `web_read` (WeChat + Markdown), `browser_verify` (Playwright Chrome + static server + accessibility)
- **macOS AX, Desktop, Media & System**: `ax_snapshot`, `ax_click`, `ax_set_value`, `desktop_control`, `window_manage`, `screenshot`, `image_convert`, `image_resize`, `ocr_image` (`mac-ocr`/`tesseract`), `media_probe`, `video_frames`, `fframes_render` (`fframes + Bob`), `clipboard_read`, `clipboard_write`, `notify`, `notes_read`, `notes_append`, `shortcuts_list`, `system_status`, `net_diag`, `cli_registry`, `cli_run`
- **State & DSH**: `checkpoints_manage`, `memory_manage`, `collab_board`, `dispatch_registry`, `seal_status`, `gate_report`

---

## Security

- **Home Jail & Secret Guard**: All file paths are jailed to `$HOME`; `.env*`, `*.pem`, `*.key`, and credential files are refused.
- **Checkpoints**: Every write/patch/delete creates a snapshot under `~/.omnibridge/checkpoints/` (latest 50 kept).
- **OAuth Allowlist**: Only `https://` callbacks on `chatgpt.com`, `*.chatgpt.com`, `openai.com`, `*.openai.com`, `quick.aws.com`, and `*.aws.com` are permitted.
- **Audit Log**: Every tool call logs `{ at, client, tool, elapsed_ms, ok, error }` to `~/.omnibridge/audit.jsonl` (no sensitive arguments recorded).

## License

MIT
