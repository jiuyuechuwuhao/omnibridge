# OmniBridge

One integrated MCP server for cloud agents that have no local tools.
It gives them eyes, hands, a terminal, and a voice: read/write/search files,
run shell commands and long jobs, checkpoint before edits, keep memory and a
collab board, and report to a Feishu/Lark chat named per dispatch.

Local agents that already have a terminal do not need this. OmniBridge is for
cloud seats (web agents, hosted assistants) that must act on your machine.

## Quick Decision Tree: Which Setup Do You Need?

```text
Which seat are you using?
├── Cloud agent (e.g. Muse) ──► Must install Tailscale (or equivalent HTTPS tunnel) FIRST, then OmniBridge (--http)
└── Local / stdio client (e.g. AWS Quick, local MCP host) ──► stdio direct connection, NO Tailscale needed
```

**Why does a cloud agent need a tunnel?**  
Think of OmniBridge as a **butler inside your Mac house**, listening behind a locked local door (`127.0.0.1:8790`).
- **Local / `stdio` seats** sit inside the house — they talk to the butler directly.
- **Cloud seats (Muse)** live outside on the internet and cannot reach `127.0.0.1` on your Mac. You must open a secure HTTPS window on the wall using **Tailscale Funnel** (or an equivalent tunnel).
- **OmniBridge itself does NOT depend on Tailscale** — it only depends on having a reachable channel. Everything Muse does through OmniBridge (reading/writing files, editing Obsidian notes, or calling `lark-cli` to send Feishu reports) enters through that tunnel window and executes locally on your Mac.

## Tools

Query `tools/list` or `workspace_spec` at runtime for the authoritative list and schemas.

- Files: `workspace_spec`, `files_list` (with `size` & `mtime`), `files_glob`, `files_search`,
  `files_search_batch`, `files_outline`, `files_read`, `files_read_batch`,
  `files_read_image`, `files_patch`, `files_write`, `files_move`, `files_delete`
- Terminal & Batching: `shell_exec` (default 30s, max 300s; inherits macOS system proxy),
  `exec_tool`, `job_submit`, `job_status`, `job_list`, `job_cancel`, `proc_manage`,
  `local_http_check`, `batch_call` (merge up to 20 tool calls in one request)
- State: `checkpoints_manage`, `memory_manage`, `collab_board`
  (stored under `~/.omnibridge/`)
- Feishu/Lark: `feishu_report(chat_id, text)`, `feishu_read`, `feishu_search`
  (auto-falls back to filtering latest 50 chat messages if `search:message` scope is missing and `chat_id` is given),
  `feishu_cli` (docs, wiki, drive, base, task, calendar, markdown, sheets, slides, minutes, note, im)
- GitHub: `gh_cli` (repo, pr, issue, release, run, workflow, api, status, search, auth status)
- Office & Docs: `office_cli` (`.pptx`/`.docx`/`.xlsx` create/query/edit/batch/validate, checkpointed),
  `doc_convert` (`pandoc` + headless LibreOffice `soffice` to PDF)
- PDF: `pdf_tool` (`liteparse_parse`, `liteparse_screenshot`, `pdftotext`, `pdftoppm`, `pdfinfo`, `mutool`)
- Browser & Desktop (Computer Use): `browser_verify` (Playwright Chrome: goto, click/fill/press/wait/eval, screenshot, console/page errors), `desktop_control` (macOS `screencapture` / `cliclick` / `osascript`: screenshot, click, move, type, key, hotkey, window_list)
- Notes: `obsidian_search`, `obsidian_read` (returns `bytes`, `mtime`, `sha256`, slice metadata),
  `obsidian_write`, `obsidian_patch` (checkpointed; returns `bytes`, `mtime`, `sha256`),
  `obsidian_cli` (write/property/render screenshot+DOM verification)
- Project status (read-only): `git_status`, `dispatch_registry`,
  `seal_status`, `gate_report`

## Path Conventions

| Tool family | Path base | Accepted formats & notes |
| :--- | :--- | :--- |
| `files_*`, `office_cli`, `doc_convert`, `pdf_tool`, `git_status`, `gate_report` | `$HOME` | Home-relative (`Downloads/a.md`), `~/...`, or absolute inside `$HOME` |
| `obsidian_read`, `obsidian_write`, `obsidian_patch` | `$HOME/Obsidian` | Vault-relative (`科研与教学/note.md`); also accepts `Obsidian/...` or `~/Obsidian/...` |
| `shell_exec`, `job_submit`, `exec_tool` | `cwd` (default `$HOME`) | `cwd` is home-relative; commands run in `zsh -lc` with macOS system proxy (`scutil --proxy`) inherited and `NO_PROXY` protecting `feishu.cn` / `localhost` |

## Long-running Jobs (`job_submit`)

Use `shell_exec` for commands up to **300s**. For longer downloads, builds, or conversions (up to **1800s**), submit via `job_submit` (accepts either `tool` + `args` or shorthand `command`):

```json
{ "tool": "shell", "args": ["yt-dlp -o ~/Downloads/video.mp4 https://..."], "timeout_sec": 600, "wait_sec": 2 }
```

Allowed `tool` values: `shell`, `git`, `rg`, `pytest`, `python_check`, `npm_test`, `bun_test`, `go_test`, `cargo_check`, `wt`. Poll progress with `job_status({ "job_id": "..." })` and inspect history with `job_list({})`.

## Feishu Search Scope

`feishu_search` uses `lark-cli im +messages-search` which requires the `search:message` user OAuth scope. If that scope is not granted and `chat_id` is provided, OmniBridge automatically falls back to filtering the latest 50 messages in that chat. To enable full cross-chat search, run once on the host:

```sh
lark-cli auth login --scope "search:message"
```

Writes are checkpointed first (latest 50 kept). Secret-like files
(`.env*`, `*.pem`, `*.key`, credentials) are refused. Paths are jailed to the
home directory. Every call is audit-logged to `~/.omnibridge/audit.jsonl`.

## Run

Stdio (local MCP clients):

```sh
node omnibridge.mjs
```

HTTP (cloud clients, put it behind your own tunnel):

```sh
OMNIBRIDGE_HTTP_PORT=8790 node omnibridge.mjs --http
```

HTTP requires a Bearer token. Resolution order: `OMNIBRIDGE_TOKEN` env,
`~/.omnibridge/token` file, then a legacy gateway env file. Generate one:

```sh
mkdir -p ~/.omnibridge && openssl rand -hex 32 > ~/.omnibridge/token && chmod 600 ~/.omnibridge/token
```

Example client config: see `omnibridge-mcp.example.json`.

## Test

```sh
node test.mjs
```

## Platform

macOS-first (zsh, Homebrew paths). Node >= 18, no dependencies.

## License

MIT

## The problem

Cloud agents are smart but handless. Two real examples from our own setup:

- **Muse (cloud assistant)** could plan and audit, but had no terminal on the
  user's Mac, could not read the working tree, and reported progress by
  driving the Feishu desktop app with computer-use clicks — slow, fragile,
  and it broke whenever the input box held a draft.
- **Amazon Quick (AWS Quick)** had folders and a browser, but no native
  shell, so it could only write documents and ask someone else to relay its
  reports. It was a design seat, never a coding seat.

Local agents (Codex, Claude Code, Antigravity, WorkBuddy) do not have this
problem — they already own a terminal. OmniBridge exists only for the cloud
seats.

## How it works

```mermaid
flowchart LR
  subgraph Cloud & Local Seats
    M[Muse (Cloud)] -->|HTTPS + Bearer token| T[Tailscale Funnel<br/>or equivalent tunnel<br/>/omnibridge]
    Q[AWS Quick (Local stdio)] -->|stdio| O
  end
  T -->|http://127.0.0.1:8790| O[OmniBridge]
  O --> F[Files in home dir]
  O --> S[Shell / jobs / processes]
  O --> C[Checkpoints / memory / collab<br/>~/.omnibridge]
  O --> L[lark-cli]
  L --> H[Feishu chat named<br/>per dispatch]
```

> **Path split (`/omnibridge` vs `/`)**: When sharing one Tailscale Funnel host with other local services (e.g. a web app on `/`), mount OmniBridge on `/omnibridge` (`--set-path=/omnibridge`) so it never collides with `/`.

One server, two transports: stdio for local MCP clients, HTTP for cloud
clients behind your own tunnel. The Feishu target chat is a call parameter
(`feishu_report(chat_id, text)`), never hardcoded, so different tasks report
to different chats and every report returns a `message_id` as proof.

## What changed for the two seats

- Muse now reads seal/registry/git state directly, runs shell commands on
  the Mac, and reports to Feishu by tool call instead of clicking an app.
- Amazon Quick became a full coding seat: read code, edit it, run tests,
  report with evidence — no relay, no webhook.

## Install & Setup

First clone and run the smoke test:

```sh
git clone https://github.com/jiuyuechuwuhao/omnibridge.git
cd omnibridge
node test.mjs        # smoke test, no dependencies
```

### Route A: Cloud Seat (e.g. Muse via Tailscale Funnel)

1. **Install & sign in to Tailscale**: Install the macOS Tailscale App and sign in to your tailnet.
2. **Enable Tailscale auto-start**: Add Tailscale to **System Settings → General → Login Items** so it starts automatically after reboot.
3. **Generate a Bearer token**:
   ```sh
   mkdir -p ~/.omnibridge && openssl rand -hex 32 > ~/.omnibridge/token && chmod 600 ~/.omnibridge/token
   ```
4. **Start OmniBridge in HTTP mode**:
   ```sh
   OMNIBRIDGE_HTTP_PORT=8790 node omnibridge.mjs --http
   ```
5. **Expose `/omnibridge` via Tailscale Funnel**:
   ```sh
   tailscale funnel --bg --set-path=/omnibridge http://127.0.0.1:8790
   ```
6. **Configure Muse connector**: Set the MCP URL to `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/mcp` and paste the Bearer token from `~/.omnibridge/token`.
7. **Verify from outside**:
   ```sh
   curl -fsS https://<your-mac>.<your-tailnet>.ts.net/omnibridge/health
   # Expected: {"ok":true,"name":"omnibridge","version":"...","tool_count":...}
   ```

### Route B: Local / `stdio` Seat (e.g. AWS Quick Desktop)

No Tailscale or tunnel is needed. Point your MCP client at `omnibridge-mcp.example.json` (adjusting the absolute path to `omnibridge.mjs`):

```json
{
  "mcpServers": {
    "omnibridge": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/path/to/omnibridge/omnibridge.mjs"]
    }
  }
}
```

### Route C: Cloud Web Seat with Custom OAuth (e.g. AWS Quick Web)

For hosted web clients that require **OAuth 2.0 Authorization Code + PKCE (S256)** instead of static Bearer headers:

1. Complete **Route A** steps 1–5 so `https://<your-mac>.<your-tailnet>.ts.net/omnibridge` is exposed via Tailscale Funnel.
2. Create `~/.omnibridge/oauth_client.json` (`chmod 600`) with a static `client_id` and `client_secret`:
   ```sh
   node -e 'const c=require("crypto"); console.log(JSON.stringify({client_id:"omnibridge-quick-"+c.randomBytes(6).toString("hex"),client_secret:c.randomBytes(24).toString("hex")},null,2))' > ~/.omnibridge/oauth_client.json && chmod 600 ~/.omnibridge/oauth_client.json
   ```
3. In the AWS Quick Web **Custom OAuth App** form, fill in:
   - **MCP URL**: `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/mcp`
   - **Client ID**: `client_id` from `~/.omnibridge/oauth_client.json`
   - **Client Secret**: `client_secret` from `~/.omnibridge/oauth_client.json`
   - **Authorization URL**: `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/oauth/authorize`
   - **Token URL**: `https://<your-mac>.<your-tailnet>.ts.net/omnibridge/oauth/token`
4. During the OAuth popup, enter your existing OmniBridge Bearer token (`~/.omnibridge/token`) to approve the authorization code. Only `https://quick.aws.com` and `https://*.aws.com` `redirect_uri` targets are allowed.

### Auto-Start on macOS Reboot (LaunchAgent + Login Items)

For unattended cloud access after a Mac reboot, **both** pieces must auto-start:
1. **Tailscale App** in macOS **Login Items**.
2. **OmniBridge HTTP LaunchAgent** at `~/Library/LaunchAgents/com.omnibridge.http.plist` with `RunAtLoad` + `KeepAlive`, then load it once with:
   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.omnibridge.http.plist
   ```

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.omnibridge.http</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/omnibridge/omnibridge.mjs</string>
    <string>--http</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/Users/you/.local/bin:/Users/you/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>OMNIBRIDGE_HTTP_PORT</key><string>8790</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

### Troubleshooting (`empty reply` from Cloud Seat)

If a cloud seat suddenly gets `empty reply` (especially after a Mac reboot):
1. **Check Tailscale App**: Confirm the Tailscale macOS App is actually running and in **Login Items** (do not rely solely on `tailscale status` text output).
2. **Check Funnel route**: Run `tailscale funnel status` and verify `/omnibridge` maps to `http://127.0.0.1:8790`.
3. **Check local OmniBridge**: Run `curl -fsS http://127.0.0.1:8790/health` on the Mac to confirm the local HTTP server is alive.

Optional: install `lark-cli` for the Feishu tools, `gh` for `gh_cli`, `officecli` for `office_cli`, `pandoc` / LibreOffice (`soffice`) for `doc_convert`, `liteparse` / Poppler (`pdftotext`, `pdftoppm`, `pdfinfo`) / `mutool` for `pdf_tool`, and keep an Obsidian vault at `~/Obsidian` for the notes tools. Everything else works without them.

## Known Issues (v2.6.0)

1. **Cloud round-trip latency (~6.5–8.5s per call)**: HTTP `keepAlive` does not eliminate per-call overhead for cloud clients that spawn a new request/process per tool call. Use `batch_call` to merge small calls; do not use local `5ms` benchmarks to represent cloud latency.
2. **`feishu_search` OAuth scope**: Full cross-chat search requires the `search:message` user scope (`lark-cli auth login --scope "search:message"`). Without it, OmniBridge falls back to filtering the latest 50 messages when `chat_id` is provided.
3. **Startup-only proxy detection**: `detectMacProxyEnv()` reads `scutil --proxy` once at process startup; changing Clash/system proxy mid-run requires restarting OmniBridge, and some setups only populate `https_proxy`.
4. **AWS Quick reload timing**: Local `stdio` clients (such as AWS Quick) must be restarted between tasks to pick up new versions.

## Sync Local & GitHub

Run tests, push to `origin/main`, and reload the macOS LaunchAgent in one step:

```sh
npm run sync -- "chore: sync update"
```

## Roadmap

- [x] 24 self-implemented tools, no upstream dependency
- [x] Feishu report/read/search, Obsidian search/read
- [x] Checkpoints with retention, audit log, job persistence
- [ ] Per-client tokens and scopes
- [ ] Linux/Windows shell support
- [ ] More CLI aggregations, by demand (weekly use or it stays out)

## Contributing

Issues and pull requests are welcome. Please include the client you used,
the tool that misbehaved, and the audit-log line from
`~/.omnibridge/audit.jsonl` if you have it. New tools should clear the same
bar we use internally: used weekly, or it does not go in.
