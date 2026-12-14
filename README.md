# OmniBridge

One integrated MCP server for cloud agents that have no local tools.
It gives them eyes, hands, a terminal, and a voice: read/write/search files,
run shell commands and long jobs, checkpoint before edits, keep memory and a
collab board, and report to a Feishu/Lark chat named per dispatch.

Local agents that already have a terminal do not need this. OmniBridge is for
cloud seats (web agents, hosted assistants) that must act on your machine.

## Tools (33)

- Files: `workspace_spec`, `files_list`, `files_glob`, `files_search`,
  `files_search_batch`, `files_outline`, `files_read`, `files_read_batch`,
  `files_read_image`, `files_patch`, `files_write`, `files_move`, `files_delete`
- Terminal: `shell_exec`, `exec_tool`, `job_submit`, `job_status`, `job_list`,
  `job_cancel`, `proc_manage`, `local_http_check`
- State: `checkpoints_manage`, `memory_manage`, `collab_board`
  (stored under `~/.omnibridge/`)
- Feishu/Lark: `feishu_report(chat_id, text)`, `feishu_read`, `feishu_search`
  (via the `lark-cli` command; target chat is a call parameter, never hardcoded)
- Notes: `obsidian_search`, `obsidian_read`
- Project status (read-only): `git_status`, `dispatch_registry`,
  `seal_status`, `gate_report`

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
