# OmniBridge

One integrated MCP server for cloud agents that have no local tools.
It gives them eyes, hands, a terminal, and a voice: read/write/search files,
run shell commands and long jobs, checkpoint before edits, keep memory and a
collab board, and report to a Feishu/Lark chat named per dispatch.

Local agents that already have a terminal do not need this. OmniBridge is for
cloud seats (web agents, hosted assistants) that must act on your machine.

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
  subgraph Cloud seats
    M[Muse] -->|HTTPS + Bearer token| T[Tunnel]
    Q[Amazon Quick] -->|stdio| O
  end
  T --> O[OmniBridge]
  O --> F[Files in home dir]
  O --> S[Shell / jobs / processes]
  O --> C[Checkpoints / memory / collab<br/>~/.omnibridge]
  O --> L[lark-cli]
  L --> H[Feishu chat named<br/>per dispatch]
```

One server, two transports: stdio for local MCP clients, HTTP for cloud
clients behind your own tunnel. The Feishu target chat is a call parameter
(`feishu_report(chat_id, text)`), never hardcoded, so different tasks report
to different chats and every report returns a `message_id` as proof.

## What changed for the two seats

- Muse now reads seal/registry/git state directly, runs shell commands on
  the Mac, and reports to Feishu by tool call instead of clicking an app.
- Amazon Quick became a full coding seat: read code, edit it, run tests,
  report with evidence — no relay, no webhook.

## Install

```sh
git clone https://github.com/jiuyuechuwuhao/omnibridge.git
cd omnibridge
node test.mjs        # smoke test, no dependencies
node omnibridge.mjs  # stdio mode for local MCP clients
```

For a cloud client, run HTTP mode behind a tunnel you control and set a
Bearer token (see above). Point the client at
`omnibridge-mcp.example.json` and adjust the path.

Optional: install `lark-cli` for the Feishu tools, `gh` for `gh_cli`, `officecli` for `office_cli`, `pandoc` / LibreOffice (`soffice`) for `doc_convert`, `liteparse` / Poppler (`pdftotext`, `pdftoppm`, `pdfinfo`) / `mutool` for `pdf_tool`, and keep an Obsidian vault at `~/Obsidian` for the notes tools. Everything else works without them.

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
