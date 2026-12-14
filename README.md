# OmniBridge

**Cloud agents have brains, not hands.** OmniBridge is a zero-dependency Model Context Protocol (MCP) server that gives cloud-hosted AI assistants—such as **Muse** and **Amazon Quick (AWS Quick)**—direct, guarded access to your Mac's files, terminal, background jobs, checkpoints, memory, and Feishu/Lark reporting.

[![Version](https://img.shields.io/badge/version-v2.1.0-blue.svg)](https://github.com/jiuyuechuwuhao/omnibridge/releases/tag/v2.1.0)
[![Tools](https://img.shields.io/badge/MCP_Tools-33-brightgreen.svg)](#all-33-tools-at-a-glance)
[![Node](https://img.shields.io/badge/node-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](#quick-start--installation)
[![Platform](https://img.shields.io/badge/platform-macOS--first-lightgrey.svg)](#security-guardrails--caveats)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **Who does NOT need OmniBridge?**  
> Local coding agents that already own a terminal (**Codex**, **Claude Code**, **Antigravity**, **WorkBuddy**, etc.) do **not** need OmniBridge. OmniBridge is built exclusively for **cloud seats** (web agents and hosted assistants) that lack native local tools and must act on your machine.

---

## Table of Contents

- [The Problem](#the-problem)
- [How It Works (Architecture)](#how-it-works-architecture)
- [Before & After: Dual Cloud-Seat Validation](#before--after-dual-cloud-seat-validation)
- [All 33 Tools at a Glance](#all-33-tools-at-a-glance)
- [Quick Start & Installation](#quick-start--installation)
- [Security, Guardrails & Caveats](#security-guardrails--caveats)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

---

## The Problem

Cloud AI assistants are strong at reasoning, planning, and auditing—but they are **handless** on your local workstation:

1. **No Local Filesystem or Terminal**: They cannot inspect your working tree, apply surgical patches, run test suites, or monitor long-running jobs.
2. **Fragile Reporting Loops**: Without a direct messaging tool, cloud agents either rely on brittle desktop GUI automation (computer-use clicks that break on unsent drafts or window focus changes) or depend on human/local-agent relays to report progress.
3. **No Shared State Across Turns**: Hosted sandboxes reset or stay isolated from your local `~/.omnibridge/` checkpoints, memory, and multi-agent collaboration board.

OmniBridge solves this with **one integrated, zero-dependency MCP server** (`omnibridge.mjs` + `native.mjs`) exposing **33 self-contained tools** over both `stdio` and `HTTP`.

---

## How It Works (Architecture)

```mermaid
flowchart LR
  subgraph Cloud["Cloud Seats (No Local Terminal)"]
    M["Muse (Web / Cloud Assistant)"]
    Q["Amazon Quick (AWS Quick)"]
  end

  M -->|"HTTPS + Bearer Token"| T["User-Controlled Tunnel"]
  T -->|"POST /mcp (127.0.0.1:8790)"| O["OmniBridge MCP Server<br/>33 Tools · Zero Deps"]
  Q -->|"stdio (JSON-RPC 2.0)"| O

  subgraph Local["Guarded Local Capabilities (macOS)"]
    F["Files & Code (13)<br/>Home-Dir Jailed + Checkpointed"]
    S["Terminal / Jobs / Procs (8)<br/>shell_exec · async jobs · HTTP probe"]
    C["State & Collab (3)<br/>~/.omnibridge/ checkpoints · memory · board"]
    L["Feishu / Lark (3)<br/>lark-cli · chat_id per dispatch"]
    N["Obsidian Vault (2)<br/>~/Obsidian search & read"]
    D["Read-Only Status (4)<br/>git · dispatch · seal · gate"]
  end

  O --> F
  O --> S
  O --> C
  O --> L
  O --> N
  O --> D
  L --> H["Target Feishu Chat<br/>Returns message_id Proof"]
```

### Key Design Choices

- **Dual Transport, Single Server**: Run `stdio` for local/CLI MCP bridges or `--http` (bound to `127.0.0.1`) behind your own tunnel with Bearer token authentication.
- **Per-Dispatch Feishu Routing**: `feishu_report(chat_id, text)` takes `chat_id` as a call parameter—**never hardcoded**—so different tasks report to different chats and return a verifiable `message_id`.
- **Zero Upstream Dependency**: All 33 tools run directly on Node `>= 18` built-ins (plus optional `lark-cli` for Feishu and `~/Obsidian` for notes).

---

## Before & After: Dual Cloud-Seat Validation

Verified in production across two real cloud-agent seats:

| Cloud Seat | Before OmniBridge | After OmniBridge |
| :--- | :--- | :--- |
| **Muse** (Cloud Assistant) | Could plan and audit, but had no Mac terminal, could not read the working tree, and reported progress by driving the Feishu desktop app via computer-use clicks (slow, fragile, broke when the input box held a draft). | Reads `git_status`, `dispatch_registry`, `seal_status`, and `gate_report` directly; executes shell commands on the Mac; reports to Feishu via `feishu_report` with returned `message_id` proof. |
| **Amazon Quick** (AWS Quick) | Had folders and a browser, but no native shell—could only write documents and ask another agent or human to relay reports. Strictly a design seat, never a coding seat. | Upgraded to a full coding seat: reads code slices, applies checkpointed `files_patch` edits, runs tests via `shell_exec` / `job_submit`, and reports directly with command evidence—no relay, no webhook. |

---

## All 33 Tools at a Glance

OmniBridge exposes **33 tools** (27 native tools in `native.mjs` + 6 local/status tools in `omnibridge.mjs`):

### 1. Files & Code Navigation (13)

| Tool | Description |
| :--- | :--- |
| `workspace_spec` | Inspect workspace root, OS, shell, available tools, and safety limits. |
| `files_list` | List files and directories under a home-relative path. |
| `files_glob` | Match paths under the home directory using glob patterns. |
| `files_search` | Regex search across text files. |
| `files_search_batch` | Run batched search, glob, and outline queries in one call. |
| `files_outline` | Extract symbol/heading outlines with line numbers. |
| `files_read` | Read a line-bounded slice of a text file. |
| `files_read_batch` | Read up to 10 file slices in a single request. |
| `files_read_image` | Read an image as base64 MCP content. |
| `files_patch` | Apply exact surgical edits (auto-checkpointed). |
| `files_write` | Create or overwrite a UTF-8 file (auto-checkpointed). |
| `files_move` | Move or rename files/directories inside home. |
| `files_delete` | Delete a file or directory (files are auto-checkpointed first). |

### 2. Terminal, Jobs & Processes (8)

| Tool | Description |
| :--- | :--- |
| `shell_exec` | Run a short shell command in the home directory. |
| `exec_tool` | Run a short allowlisted CLI tool directly without shell interpolation. |
| `job_submit` | Submit a long-running asynchronous command. |
| `job_status` | Poll status and output of an async job. |
| `job_list` | List tracked async jobs. |
| `job_cancel` | Cancel a running async job. |
| `proc_manage` | Manage long-lived background processes. |
| `local_http_check` | Probe a `localhost` HTTP server endpoint. |

### 3. State, Checkpoints & Collaboration (3)

| Tool | Description |
| :--- | :--- |
| `checkpoints_manage` | List, diff, or restore pre-edit file checkpoints (latest 50 kept under `~/.omnibridge/`). |
| `memory_manage` | Read/write persistent local memory entries under `~/.omnibridge/`. |
| `collab_board` | Post and read updates on the local multi-agent collaboration board. |

### 4. Feishu / Lark Reporting & Search (3)

| Tool | Description |
| :--- | :--- |
| `feishu_report` | Send a report to a dispatch-specified `chat_id` via `lark-cli` and return `message_id`. |
| `feishu_read` | Read recent messages from a Feishu conversation (read-only). |
| `feishu_search` | Search Feishu messages via `lark-cli` (read-only). |

### 5. Obsidian Knowledge Base (2)

| Tool | Description |
| :--- | :--- |
| `obsidian_search` | Search notes inside your `~/Obsidian` vault. |
| `obsidian_read` | Read an Obsidian note by vault-relative path. |

### 6. Read-Only Project & DSH Status (4)

| Tool | Description |
| :--- | :--- |
| `git_status` | Read-only git snapshot: branch, `HEAD`, dirty files, and last 5 commits. |
| `dispatch_registry` | Read the DSH dispatch registry (`~/.dsh/dispatch-registry.json`). |
| `seal_status` | Read the DSH seal ledger (`~/.dsh/seal-batches.jsonl`). |
| `gate_report` | Read the highest-round `validation.json` under a job's `rework-rounds/` directory. |

---

## Quick Start & Installation

### 1. Clone & Verify

```sh
git clone https://github.com/jiuyuechuwuhao/omnibridge.git
cd omnibridge
node test.mjs
```

Expected output:

```text
ALL TESTS PASS 33 tools
```

### 2. Run in Stdio Mode (Local MCP Clients / Amazon Quick)

```sh
node omnibridge.mjs
```

Point your MCP client at `omnibridge-mcp.example.json` and update the script path:

```json
{
  "mcpServers": {
    "omnibridge": {
      "command": "node",
      "args": ["/absolute/path/to/omnibridge/omnibridge.mjs"]
    }
  }
}
```

### 3. Run in HTTP Mode (Cloud Clients / Muse Behind a Tunnel)

Generate a Bearer token first (resolution order: `OMNIBRIDGE_TOKEN` env → `TASK_GATEWAY_TOKEN` env → `~/.omnibridge/token` → legacy gateway env files):

```sh
mkdir -p ~/.omnibridge
openssl rand -hex 32 > ~/.omnibridge/token
chmod 600 ~/.omnibridge/token
```

Start the HTTP server (binds `127.0.0.1` only) and verify health:

```sh
OMNIBRIDGE_HTTP_PORT=8790 node omnibridge.mjs --http
curl -s http://127.0.0.1:8790/health
```

Expose `http://127.0.0.1:8790/mcp` through a tunnel you control (e.g., Cloudflare Tunnel or Tailscale Funnel) and configure your cloud client with `Authorization: Bearer <token>`.

### Optional Integrations

- **Feishu / Lark tools**: Install and authenticate [`lark-cli`](https://github.com/larksuite/cli) (default path `/opt/homebrew/bin/lark-cli`, override via `OMNIBRIDGE_LARK_CLI`).
- **Obsidian tools**: Keep your vault under `~/Obsidian`.

---

## Security, Guardrails & Caveats

- **Pre-Edit Checkpoints**: `files_patch`, `files_write`, and file `files_delete` automatically snapshot the prior file under `~/.omnibridge/` (retaining the latest 50 checkpoints).
- **Secret Refusal**: Reads and writes targeting secret-like files (`.env*`, `*.pem`, `*.key`, credentials) are refused.
- **Home-Directory Jail**: File operations are strictly confined to the user's home directory (`~`).
- **Audit Trail**: Every tool invocation is logged with timestamp, tool name, and status to `~/.omnibridge/audit.jsonl`.
- **Loopback-Only HTTP**: `--http` listens exclusively on `127.0.0.1` and requires a valid Bearer token (`401` on unauthorized `POST /mcp`). Never expose it without TLS/tunnel protection.
- **Platform Scope**: Designed **macOS-first** (`zsh`, Homebrew paths) on **Node >= 18** with **zero npm dependencies**.

---

## Roadmap

- [x] 27 native tools + 6 local/status tools = 33 integrated tools, zero upstream dependency
- [x] Feishu report/read/search (`chat_id` per dispatch) and Obsidian search/read
- [x] Pre-edit checkpoints with 50-item retention, `audit.jsonl` logging, and async job persistence
- [ ] Per-client Bearer tokens and granular tool scopes
- [ ] Linux / Windows shell support
- [ ] Additional CLI aggregations by demand (weekly-use bar)

---

## Contributing

Issues and pull requests are welcome. When reporting a bug, please include:

1. The MCP client you used (e.g., Muse, Amazon Quick) and transport (`stdio` or `--http`).
2. The tool name and arguments that misbehaved.
3. The relevant line(s) from `~/.omnibridge/audit.jsonl` if available.

New tools follow our internal bar: **used weekly, or it does not go in.**

---

## License

[MIT](LICENSE)
