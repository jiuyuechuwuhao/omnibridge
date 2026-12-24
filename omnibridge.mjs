#!/usr/bin/env node
// OmniBridge: one integrated MCP for cloud agents without local tools.
// Self-implemented native tools + feishu_report (chat named per dispatch,
// never hardcoded) + DSH read-only status tools. No GemBridge dependency.
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { NATIVE_TOOLS, NATIVE_NAMES, nativeCall, EXEC_ENV, resolveBin } from './native.mjs';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, chmodSync, existsSync, readdirSync, statSync, appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const VERSION = '2.8.1';
const STARTED_AT = Date.now();
let activeRequests = 0;
let draining = false;
const UPSTREAM = process.env.OMNIBRIDGE_UPSTREAM || 'http://127.0.0.1:8788/mcp';
const DEFAULT_FEISHU_CHAT_ID = process.env.OMNIBRIDGE_DEFAULT_FEISHU_CHAT_ID || '';
const LARK_CLI = resolveBin('lark-cli', 'OMNIBRIDGE_LARK_CLI');

function loadToken() {
  if (process.env.OMNIBRIDGE_TOKEN) return process.env.OMNIBRIDGE_TOKEN;
  if (process.env.TASK_GATEWAY_TOKEN) return process.env.TASK_GATEWAY_TOKEN;
  const candidates = [
    process.env.OMNIBRIDGE_GATEWAY_ENV,
    join(homedir(), '.local-agent-gateway', 'gateway.env'),
    join(homedir(), '.config', 'gembridge', 'gateway.env'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?TASK_GATEWAY_TOKEN\s*=\s*(.+?)\s*$/);
        if (m) return m[1].replace(/^['"]|['"]$/g, '');
      }
    } catch { /* keep looking */ }
  }
  return '';
}
const TOKEN = loadToken();
const TOKENS = new Set([TOKEN].filter(Boolean));
try { const t = readFileSync(join(homedir(), '.omnibridge', 'token'), 'utf8').trim(); if (t) TOKENS.add(t); } catch {}
const OAUTH_TOKENS_FILE = process.env.OMNIBRIDGE_OAUTH_TOKENS_FILE || join(homedir(), '.omnibridge', 'oauth_tokens.json');
function loadOAuthStore() {
  try {
    if (!existsSync(OAUTH_TOKENS_FILE)) return { access: {}, refresh: {} };
    const d = JSON.parse(readFileSync(OAUTH_TOKENS_FILE, 'utf8'));
    const now = Date.now();
    const access = {};
    const refresh = {};
    for (const [k, v] of Object.entries(d?.access || {})) {
      if (v && (!v.expires_at || v.expires_at > now)) access[k] = v;
    }
    for (const [k, v] of Object.entries(d?.refresh || {})) {
      if (v && (!v.expires_at || v.expires_at > now)) refresh[k] = v;
    }
    return { access, refresh };
  } catch {
    return { access: {}, refresh: {} };
  }
}
const OAUTH_STORE = loadOAuthStore();
function saveOAuthStore() {
  try {
    mkdirSync(join(homedir(), '.omnibridge'), { recursive: true });
    writeFileSync(OAUTH_TOKENS_FILE, JSON.stringify(OAUTH_STORE, null, 2));
    chmodSync(OAUTH_TOKENS_FILE, 0o600);
  } catch {}
}
function hasValidOAuthToken(bearer) {
  if (!bearer) return false;
  const entry = OAUTH_STORE.access[bearer];
  if (!entry) return false;
  if (entry.expires_at && entry.expires_at <= Date.now()) {
    delete OAUTH_STORE.access[bearer];
    saveOAuthStore();
    return false;
  }
  return true;
}
const AUTH_CODES = new Map();
function loadOAuthClient() {
  const p = process.env.OMNIBRIDGE_OAUTH_CLIENT_FILE || join(homedir(), '.omnibridge', 'oauth_client.json');
  try {
    if (!existsSync(p)) return null;
    const d = JSON.parse(readFileSync(p, 'utf8'));
    if (d?.client_id && d?.client_secret) return { client_id: String(d.client_id), client_secret: String(d.client_secret) };
  } catch {}
  return null;
}
function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a || '')).digest();
  const hb = createHash('sha256').update(String(b || '')).digest();
  return timingSafeEqual(ha, hb);
}
function isAllowedRedirectUri(uri) {
  try {
    const u = new URL(String(uri || ''));
    const h = u.hostname;
    return u.protocol === 'https:' && (
      h === 'quick.aws.com' || h.endsWith('.aws.com')
      || h === 'chatgpt.com' || h.endsWith('.chatgpt.com')
      || h === 'openai.com' || h.endsWith('.openai.com')
    );
  } catch {
    return false;
  }
}
function oauthIssuer(req, url) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:8790');
  const proto = String(req.headers['x-forwarded-proto'] || (host.includes('.ts.net') ? 'https' : 'http'));
  const prefix = url.pathname.startsWith('/omnibridge') || host.includes('.ts.net') ? '/omnibridge' : '';
  return `${proto}://${host}${prefix}`;
}
function escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function parseParams(body, contentType = '') {
  if (String(contentType).includes('application/json')) {
    try { return JSON.parse(body || '{}'); } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(body || ''));
}
let sessionId = '';

const FEISHU_TOOL = {
  name: 'feishu_report',
  description: 'Send a report to a Feishu conversation named by chat_id at dispatch time and return the message_id. The target chat is a call parameter, never hardcoded; different tasks may report to different chats. Use at start, midpoint, and completion of every task. The text must begin with the three-part header: instance, reporter with current time, and subject.',
  inputSchema: {
    type: 'object',
    properties: {
      chat_id: { type: 'string', description: 'Target Feishu conversation ID (oc_...) given in the dispatch. Required unless a default is configured in the environment.' },
      text: { type: 'string', description: 'Full report text, beginning with the three-part header.' },
      as: { type: 'string', enum: ['user', 'bot'], description: 'Optional identity override (user|bot).' },
      markdown: { type: 'boolean', description: 'Send as markdown post instead of plain text.' },
    },
    required: ['chat_id', 'text'],
    additionalProperties: false,
  },
  annotations: { title: 'Feishu Report', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

const LOCAL_TOOLS = [
  FEISHU_TOOL,
  { name: 'git_status', description: 'Read-only git snapshot of a repo: branch, HEAD, dirty file count and list, last 5 commits.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'Path to the git repo (home-relative or absolute).' } }, required: ['repo'], additionalProperties: false },
    annotations: { title: 'Git Status', readOnlyHint: true } },
  { name: 'git_diff', description: 'Read-only git diff of a repo.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' }, stat: { type: 'boolean' }, ref: { type: 'string' }, path: { type: 'string' } }, required: ['repo'], additionalProperties: false },
    annotations: { title: 'Git Diff', readOnlyHint: true } },
  { name: 'git_log', description: 'Read-only git log of a repo.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' }, limit: { type: 'integer' }, oneline: { type: 'boolean' } }, required: ['repo'], additionalProperties: false },
    annotations: { title: 'Git Log', readOnlyHint: true } },
  { name: 'selftest', description: 'Run internal concurrent stress test and Feishu scope check.',
    inputSchema: { type: 'object', properties: { concurrency: { type: 'integer', description: 'Concurrent requests, default 8.' } }, additionalProperties: false },
    annotations: { title: 'Self Test', readOnlyHint: true } },
  { name: 'audit_log', description: 'Read recent OmniBridge tool call audit records (client, tool, elapsed_ms, ok, error summary) from ~/.omnibridge/audit.jsonl.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: 'Max rows, default 20.' }, tool: { type: 'string', description: 'Optional tool name filter.' } }, additionalProperties: false },
    annotations: { title: 'Audit Log', readOnlyHint: true } },
  { name: 'feishu_read', description: 'Read recent messages from a Feishu conversation named by chat_id via lark-cli im +chat-messages-list. Read-only companion to feishu_report.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Target Feishu chat ID (oc_...).' },
        limit: { type: 'number', description: 'Max messages (1-50), default 20.' },
        page_size: { type: 'number', description: 'Alias of limit (1-50).' },
        as: { type: 'string', enum: ['user', 'bot'], description: 'Identity type, default user.' },
        order: { type: 'string', enum: ['desc', 'asc'], description: 'Sort order, default desc (newest first).' },
        page_token: { type: 'string', description: 'Pagination token from previous response.' },
      },
      required: ['chat_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Feishu Read', readOnlyHint: true, openWorldHint: true } },
  { name: 'dispatch_registry', description: 'Read the DSH dispatch registry: updatedAt, claim count and claims. Read-only.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Registry path, default ~/.dsh/dispatch-registry.json' } }, additionalProperties: false },
    annotations: { title: 'Dispatch Registry', readOnlyHint: true } },
  { name: 'seal_status', description: 'Read the DSH seal ledger: total sealed rows, last rows with SHA. Read-only north-star reading.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Seal ledger path, default ~/.dsh/seal-batches.jsonl' }, tail: { type: 'number', description: 'Last N rows, default 5.' } }, additionalProperties: false },
    annotations: { title: 'Seal Status', readOnlyHint: true } },
  { name: 'gate_report', description: 'Read the highest-round validation.json under a job rework-rounds directory. Read-only gate verdict.',
    inputSchema: { type: 'object', properties: { job_dir: { type: 'string', description: 'Job directory containing rework-rounds/round-N/validation.json' } }, required: ['job_dir'], additionalProperties: false },
    annotations: { title: 'Gate Report', readOnlyHint: true } },
  { name: 'batch_call', description: 'Execute up to 20 tool calls in a single MCP request (serial by default, or parallel: true) to avoid per-call round-trip latency.',
    inputSchema: {
      type: 'object',
      properties: {
        calls: {
          type: 'array',
          description: 'Array of { name, arguments } tool calls (max 20; nested batch_call is forbidden).',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              arguments: { type: 'object' },
            },
            required: ['name'],
          },
        },
        parallel: { type: 'boolean', description: 'Run all calls concurrently via Promise.all.' },
        stop_on_error: { type: 'boolean', description: 'Stop serial execution on first error.' },
      },
      required: ['calls'],
      additionalProperties: false,
    },
    annotations: { title: 'Batch Call', readOnlyHint: false } },
];
const LOCAL_NAMES = new Set(LOCAL_TOOLS.map((t) => t.name));
const TOOL_COUNT = NATIVE_TOOLS.length + LOCAL_TOOLS.length;

function run(cmd, args, cwd) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, env: EXEC_ENV, timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout || ''}`.trim(), err: `${stderr || ''}`.trim() }));
  });
}

function resolveHomePath(p) {
  const s = String(p || '.');
  return s.startsWith('~/') ? resolve(homedir(), s.slice(2)) : resolve(homedir(), s);
}
async function dispatchTool(name, args = {}, client = 'stdio') {
  const t0 = Date.now();
  let r;
  try {
    if (LOCAL_NAMES.has(name)) {
      r = await localCall(name, args);
    } else if (NATIVE_NAMES.has(name)) {
      r = await nativeCall(name, args);
      if (name === 'workspace_spec' && Array.isArray(r.tools)) {
        r.tools = [...NATIVE_NAMES, ...LOCAL_NAMES];
      }
    } else {
      r = { ok: false, error: `unknown tool ${name}` };
    }
    const errSummary = r?.ok === false ? String(r?.error || r?.stderr || 'failed').slice(0, 200) : undefined;
    audit(name, r?.ok !== false, { client, elapsed_ms: Date.now() - t0, error: errSummary });
    return r;
  } catch (e) {
    audit(name, false, { client, elapsed_ms: Date.now() - t0, error: String(e?.message || e).slice(0, 200) });
    throw e;
  }
}

const FEISHU_QUEUE_FILE = join(homedir(), '.omnibridge', 'feishu_queue.jsonl');
function enqueueFeishu(item) {
  try {
    mkdirSync(join(homedir(), '.omnibridge'), { recursive: true });
    appendFileSync(FEISHU_QUEUE_FILE, JSON.stringify({ ...item, queued_at: new Date().toISOString() }) + '\n');
  } catch {}
}
async function flushFeishuQueue() {
  if (!existsSync(FEISHU_QUEUE_FILE)) return { flushed: 0, remaining: 0 };
  let lines = [];
  try { lines = readFileSync(FEISHU_QUEUE_FILE, 'utf8').split('\n').filter(Boolean); } catch { return { flushed: 0, remaining: 0 }; }
  if (!lines.length) return { flushed: 0, remaining: 0 };
  const keep = [];
  let flushed = 0;
  for (const l of lines) {
    try {
      const it = JSON.parse(l);
      const r = await feishuReportRaw(it.chat_id, it.text, it.opts || {});
      if (r.ok) flushed++; else keep.push(l);
    } catch {}
  }
  try { writeFileSync(FEISHU_QUEUE_FILE, keep.length ? keep.join('\n') + '\n' : ''); } catch {}
  return { flushed, remaining: keep.length };
}

async function localCall(name, args) {
  if (name === 'feishu_report') {
    const chatId = String(args?.chat_id || DEFAULT_FEISHU_CHAT_ID || '').trim();
    const text = String(args?.text || '').trim();
    if (!chatId) return { ok: false, error: 'chat_id is required: name the target Feishu conversation in the dispatch' };
    if (!text) return { ok: false, error: 'text is required' };
    const r = await feishuReportRaw(chatId, text, { as: args?.as, markdown: args?.markdown });
    if (!r.ok) {
      enqueueFeishu({ chat_id: chatId, text, opts: { as: args?.as, markdown: args?.markdown } });
      return { ...r, queued: true };
    }
    const q = await flushFeishuQueue();
    return { ...r, queue_flushed: q.flushed };
  }
  if (name === 'git_diff') {
    const repo = resolveHomePath(args?.repo || '.');
    const gitArgs = ['diff', ...(args?.stat ? ['--stat'] : []), ...(args?.ref ? [String(args.ref)] : []), ...(args?.path ? ['--', String(args.path)] : [])];
    const r = await run('git', gitArgs, repo);
    return { ok: r.ok, repo, diff: r.out.slice(0, 12000), stderr: r.err || undefined };
  }
  if (name === 'git_log') {
    const repo = resolveHomePath(args?.repo || '.');
    const lim = Math.min(Math.max(Number(args?.limit) || 10, 1), 50);
    const gitArgs = ['log', args?.oneline !== false ? '--oneline' : '--stat', `-${lim}`];
    const r = await run('git', gitArgs, repo);
    return { ok: r.ok, repo, commits: r.out.split('\n').filter(Boolean) };
  }
  if (name === 'selftest') {
    const n = Math.min(Math.max(Number(args?.concurrency) || 8, 2), 24);
    const t0 = Date.now();
    const checks = await Promise.all(Array.from({ length: n }, (_, i) =>
      dispatchTool('shell_exec', { command: `echo selftest_${i}` }).then((res) => ({ i, ok: res.ok && res.stdout.includes(`selftest_${i}`) }))
    ));
    const mismatches = checks.filter((c) => !c.ok).length;
    const scopeRes = await run(LARK_CLI, ['im', '+messages-search', '--as', 'user', '--query', 'ping', '--page-size', '1']);
    const hasSearchScope = scopeRes.ok || !`${scopeRes.out}${scopeRes.err}`.includes('missing_scope');
    return { ok: mismatches === 0, concurrency: n, mismatches, elapsed_ms: Date.now() - t0, feishu_search_scope: hasSearchScope };
  }
  if (name === 'audit_log') {
    const p = join(homedir(), '.omnibridge', 'audit.jsonl');
    const lim = Math.min(Math.max(Number(args?.limit) || 20, 1), 100);
    const toolFilter = String(args?.tool || '').trim();
    try {
      if (!existsSync(p)) return { ok: true, count: 0, records: [] };
      let rows = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (toolFilter) rows = rows.filter((r) => r.tool === toolFilter);
      const slice = rows.slice(-lim);
      return { ok: true, path: '~/.omnibridge/audit.jsonl', total: rows.length, count: slice.length, records: slice };
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  }
  if (name === 'git_status') {
    const repo = resolveHomePath(args?.repo || '.');
    const [branch, head, status, log] = await Promise.all([
      run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repo),
      run('git', ['rev-parse', '--short', 'HEAD'], repo),
      run('git', ['status', '--porcelain'], repo),
      run('git', ['log', '--oneline', '-5'], repo),
    ]);
    const dirty = status.out ? status.out.split('\n') : [];
    return { ok: head.ok, repo, branch: branch.out, head: head.out, dirty_count: dirty.length, dirty: dirty.slice(0, 50), last_commits: log.out.split('\n').filter(Boolean), error: head.err || undefined };
  }
  if (name === 'feishu_read') {
    const chatId = String(args?.chat_id || '').trim();
    if (!chatId) return { ok: false, error: 'chat_id is required' };
    const pageSize = String(Math.min(Math.max(Number(args?.limit ?? args?.page_size) || 20, 1), 50));
    const asId = args?.as === 'bot' ? 'bot' : 'user';
    const order = args?.order === 'asc' ? 'asc' : 'desc';
    const cliArgs = ['im', '+chat-messages-list', '--as', asId, '--chat-id', chatId, '--page-size', pageSize, '--order', order, '--no-reactions'];
    if (args?.page_token) cliArgs.push('--page-token', String(args.page_token));
    const r = await run(LARK_CLI, cliArgs);
    try {
      const parsed = JSON.parse(r.out);
      if (parsed && parsed.ok !== false) {
        const allMsgs = Array.isArray(parsed.data?.messages) ? parsed.data.messages : [];
        const messages = [];
        let budget = 12000;
        for (const m of allMsgs) {
          const s = JSON.stringify(m);
          if (messages.length > 0 && budget - s.length < 0) break;
          messages.push(m);
          budget -= s.length;
        }
        return {
          ok: true,
          chat_id: chatId,
          identity: parsed.identity || asId,
          count: messages.length,
          has_more: Boolean(parsed.data?.has_more) || messages.length < allMsgs.length,
          page_token: parsed.data?.page_token || null,
          messages,
        };
      }
      return { ok: false, error: parsed?.error || r.err || r.out.slice(0, 2000) };
    } catch {
      return { ok: false, error: (r.err || r.out || 'failed to parse lark-cli output').slice(0, 2000) };
    }
  }
  if (name === 'dispatch_registry') {
    const path = String(args?.path || join(homedir(), '.dsh', 'dispatch-registry.json'));
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'));
      const claims = data.claims || data.tickets || [];
      const history = Array.isArray(data.history) ? data.history : [];
      return {
        ok: true,
        path,
        updatedAt: data.updatedAt || null,
        claim_count: Array.isArray(claims) ? claims.length : Object.keys(claims).length,
        claims,
        history_count: history.length,
        recent_history: history.slice(-5),
      };
    } catch (e) { return { ok: false, path, error: String(e?.message || e) }; }
  }
  if (name === 'seal_status') {
    const path = String(args?.path || join(homedir(), '.dsh', 'seal-batches.jsonl'));
    const tail = Math.min(Math.max(Number(args?.tail) || 5, 1), 50);
    try {
      const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim());
      return { ok: true, path, total_rows: lines.length, last: lines.slice(-tail).map((l) => { try { return JSON.parse(l); } catch { return l; } }) };
    } catch (e) { return { ok: false, path, error: String(e?.message || e) }; }
  }
  if (name === 'gate_report') {
    const base = join(resolveHomePath(args?.job_dir || ''), 'rework-rounds');
    try {
      const rounds = readdirSync(base).filter((d) => /^round-\d+$/.test(d))
        .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
      if (!rounds.length) return { ok: false, error: `no round-N under ${base}` };
      const top = rounds[rounds.length - 1];
      const file = join(base, top, 'validation.json');
      return { ok: true, round: top, file, mtime: statSync(file).mtime.toISOString(), validation: JSON.parse(readFileSync(file, 'utf8')) };
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  }
  if (name === 'batch_call') {
    const calls = Array.isArray(args?.calls) ? args.calls : [];
    if (!calls.length) return { ok: false, error: 'calls array is required and non-empty' };
    if (calls.length > 20) return { ok: false, error: 'batch_call supports at most 20 calls per batch' };
    for (const c of calls) {
      if (c?.name === 'batch_call') return { ok: false, error: 'nested batch_call is forbidden' };
    }
    const runOne = async (c, index) => {
      const t0 = Date.now();
      try {
        const res = await dispatchTool(String(c?.name || ''), c?.arguments || {});
        return { index, name: c?.name, ok: res?.ok !== false, elapsed_ms: Date.now() - t0, result: res };
      } catch (e) {
        return { index, name: c?.name, ok: false, elapsed_ms: Date.now() - t0, result: { ok: false, error: String(e?.message || e) } };
      }
    };
    let results;
    if (args?.parallel) {
      results = await Promise.all(calls.map((c, i) => runOne(c, i)));
    } else {
      results = [];
      for (let i = 0; i < calls.length; i++) {
        const item = await runOne(calls[i], i);
        results.push(item);
        if (args?.stop_on_error && !item.ok) break;
      }
    }
    const failed = results.filter((r) => !r.ok).length;
    return { ok: failed === 0, count: results.length, failed, results };
  }
  return { ok: false, error: `unknown local tool ${name}` };
}

function stdoutReply(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function sendResult(reply, id, value) { reply({ jsonrpc: '2.0', id, result: value }); }
function sendRpcError(reply, id, code, message) { reply({ jsonrpc: '2.0', id, error: { code, message } }); }
function sendToolText(reply, id, text, isError = false) {
  sendResult(reply, id, { content: [{ type: 'text', text }], isError });
}

async function upstream(msg) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const res = await fetch(UPSTREAM, { method: 'POST', headers, body: JSON.stringify(msg) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  const body = await res.text();
  if (!body.trim()) return null;
  // Accept plain JSON or SSE-framed JSON.
  try { return JSON.parse(body); } catch { /* fall through */ }
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      try { return JSON.parse(line.slice(5).trim()); } catch { /* keep scanning */ }
    }
  }
  throw new Error(`Upstream returned unparseable body (HTTP ${res.status})`);
}

function feishuReportRaw(chatId, text, opts = {}) {
  return new Promise((resolve) => {
    const cliArgs = ['im', '+messages-send'];
    if (opts.as === 'user' || opts.as === 'bot') cliArgs.push('--as', opts.as);
    cliArgs.push('--chat-id', chatId, opts.markdown ? '--markdown' : '--text', text);
    execFile(LARK_CLI, cliArgs,
      { env: EXEC_ENV, timeout: 30000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = `${stdout || ''}\n${stderr || ''}`.trim();
        if (err) return resolve({ ok: false, error: out || String(err) });
        let messageId = '';
        try {
          const parsed = JSON.parse(stdout);
          messageId = parsed?.data?.message_id || parsed?.message_id || parsed?.data?.messageId || '';
        } catch { /* raw output below */ }
        if (!messageId) {
          const m = out.match(/om_[A-Za-z0-9]+/);
          if (m) messageId = m[0];
        }
        resolve({ ok: true, chat_id: chatId, message_id: messageId, raw: out.slice(0, 2000) });
      });
  });
}

function audit(tool, ok, meta = {}) {
  try {
    const dir = join(homedir(), '.omnibridge'); mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool, ok, ...meta }) + '\n');
  } catch {}
}
async function handle(msg, reply = stdoutReply, client = 'stdio') {
  const { id, method, params } = msg;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  try {
    if (method === 'ping') { if (hasId) sendResult(reply, id, {}); return; }
    if (typeof method === 'string' && method.startsWith('notifications/')) {
      upstream(msg).catch(() => {});
      return;
    }
    if (method === 'tools/call' && (LOCAL_NAMES.has(params?.name) || NATIVE_NAMES.has(params?.name))) {
      const r = await dispatchTool(params.name, params?.arguments || {}, client);
      return sendToolText(reply, id, JSON.stringify(r), r.ok === false);
    }
    if (method === 'initialize') {
      return sendResult(reply, id, {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'omnibridge', version: VERSION },
        instructions: `OmniBridge native v${VERSION} (${TOOL_COUNT} tools): files/CLI paths are home-relative (obsidian_* are vault-relative under ~/Obsidian); shell_exec supports up to 300s and inherits macOS proxy (use job_submit for >300s tasks); batch_call merges up to 20 calls; feishu_report(chat_id, text) target chat is named per dispatch, never hardcoded.`,
      });
    }
    if (method === 'tools/list') {
      return sendResult(reply, id, { tools: [...NATIVE_TOOLS, ...LOCAL_TOOLS] });
    }
    const resp = await upstream(msg);
    if (!hasId) return;
    if (!resp) return sendRpcError(reply, id, -32603, 'Empty upstream response');
    if (method === 'initialize' && resp.result) {
      resp.result.serverInfo = { name: 'omnibridge', version: '1.0.0' };
      resp.result.instructions = `${resp.result.instructions || ''}\nOmniBridge adds feishu_report(chat_id, text): the target Feishu conversation is named in each dispatch, never hardcoded. Report at start, midpoint, and completion of every task, and cite the returned message_id.`.trim();
    }
    if (method === 'tools/list' && resp.result?.tools) {
      const have = new Set(resp.result.tools.map((t) => t.name));
      resp.result.tools = [...resp.result.tools, ...LOCAL_TOOLS.filter((t) => !have.has(t.name))];
    }
    reply(resp);
  } catch (e) {
    if (hasId) sendRpcError(reply, id, -32603, `OmniBridge error: ${e?.message || e}`);
  }
}

const rl = process.argv.includes('--http') ? null : createInterface({ input: process.stdin, crlfDelay: Infinity });
rl?.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (Array.isArray(msg)) { for (const m of msg) handle(m); return; }
  handle(msg);
});


if (process.argv.includes('--http')) {
  const port = Number(process.env.OMNIBRIDGE_HTTP_PORT) || 8790;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = url.pathname.replace(/^\/omnibridge(?=\/|$)/, '') || '/';
    const issuer = oauthIssuer(req, url);

    if (req.method === 'GET' && route.endsWith('/health')) {
      let queueLen = 0;
      try { if (existsSync(FEISHU_QUEUE_FILE)) queueLen = readFileSync(FEISHU_QUEUE_FILE, 'utf8').split('\n').filter(Boolean).length; } catch {}
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        name: 'omnibridge',
        version: VERSION,
        tool_count: TOOL_COUNT,
        uptime_sec: Math.round((Date.now() - STARTED_AT) / 1000),
        active_requests: activeRequests,
        draining,
        feishu_queue_len: queueLen,
      }));
    }

    if (req.method === 'GET' && (route === '/.well-known/oauth-authorization-server' || route === '/.well-known/oauth-protected-resource')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({
        issuer,
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      }));
    }

    if (route === '/oauth/authorize' && (req.method === 'GET' || req.method === 'POST')) {
      const client = loadOAuthClient();
      if (!client) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'oauth_not_configured' }));
      }
      let body = '';
      if (req.method === 'POST') {
        await new Promise((r) => { req.on('data', (c) => { body += c; }); req.on('end', r); });
      }
      const p = req.method === 'GET' ? Object.fromEntries(url.searchParams) : parseParams(body, req.headers['content-type']);
      const responseType = String(p.response_type || '');
      const clientId = String(p.client_id || '');
      const redirectUri = String(p.redirect_uri || '');
      const state = String(p.state || '');
      const codeChallenge = String(p.code_challenge || '');
      const codeChallengeMethod = String(p.code_challenge_method || '');

      if (responseType !== 'code' || !safeEqual(clientId, client.client_id) || !isAllowedRedirectUri(redirectUri) || codeChallengeMethod !== 'S256' || !codeChallenge) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid_request' }));
      }

      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>OmniBridge OAuth</title></head><body style="font-family:system-ui;max-width:420px;margin:48px auto;padding:0 16px"><h2>OmniBridge Authorization</h2><p>Enter your OmniBridge Bearer token to authorize <code>${escHtml(new URL(redirectUri).hostname)}</code>.</p><form method="POST" action="${escHtml(issuer)}/oauth/authorize"><input type="hidden" name="response_type" value="code"><input type="hidden" name="client_id" value="${escHtml(clientId)}"><input type="hidden" name="redirect_uri" value="${escHtml(redirectUri)}"><input type="hidden" name="state" value="${escHtml(state)}"><input type="hidden" name="code_challenge" value="${escHtml(codeChallenge)}"><input type="hidden" name="code_challenge_method" value="S256"><label>OmniBridge Token<br><input type="password" name="token" required style="width:100%;padding:8px;margin:8px 0 16px"></label><button type="submit" style="padding:8px 16px">Authorize</button></form></body></html>`);
      }

      const suppliedToken = String(p.token || '').trim();
      const tokenValid = suppliedToken && [...TOKENS].some((t) => safeEqual(suppliedToken, t));
      if (!tokenValid) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'access_denied', error_description: 'invalid OmniBridge token' }));
      }

      const now = Date.now();
      for (const [k, v] of AUTH_CODES) { if (v.expires_at < now) AUTH_CODES.delete(k); }
      const code = randomBytes(24).toString('hex');
      AUTH_CODES.set(code, { client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, expires_at: now + 300_000 });
      const loc = new URL(redirectUri);
      loc.searchParams.set('code', code);
      if (state) loc.searchParams.set('state', state);
      res.writeHead(302, { location: loc.toString(), 'cache-control': 'no-store' });
      return res.end();
    }

    if (route === '/oauth/token' && req.method === 'POST') {
      const client = loadOAuthClient();
      if (!client) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'oauth_not_configured' }));
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      return req.on('end', () => {
        const p = parseParams(body, req.headers['content-type']);
        let clientId = String(p.client_id || '');
        let clientSecret = String(p.client_secret || '');
        const authHdr = String(req.headers.authorization || '');
        if (authHdr.startsWith('Basic ')) {
          try {
            const dec = Buffer.from(authHdr.slice(6), 'base64').toString('utf8');
            const idx = dec.indexOf(':');
            if (idx >= 0) { clientId = dec.slice(0, idx); clientSecret = dec.slice(idx + 1); }
          } catch {}
        }
        if (!safeEqual(clientId, client.client_id) || !safeEqual(clientSecret, client.client_secret)) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_client' }));
        }
        if (p.grant_type === 'refresh_token') {
          const rt = String(p.refresh_token || '');
          const rEntry = OAUTH_STORE.refresh[rt];
          if (!rEntry || (rEntry.expires_at && rEntry.expires_at <= Date.now()) || !safeEqual(rEntry.client_id, clientId)) {
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: 'invalid_grant' }));
          }
          delete OAUTH_STORE.refresh[rt];
          const accessToken = randomBytes(32).toString('hex');
          const refreshToken = randomBytes(32).toString('hex');
          OAUTH_STORE.access[accessToken] = { client_id: clientId, expires_at: null };
          OAUTH_STORE.refresh[refreshToken] = { client_id: clientId, expires_at: null };
          saveOAuthStore();
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer' }));
        }
        if (p.grant_type !== 'authorization_code') {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
        }
        const entry = AUTH_CODES.get(String(p.code || ''));
        AUTH_CODES.delete(String(p.code || ''));
        if (!entry || entry.expires_at < Date.now() || entry.redirect_uri !== String(p.redirect_uri || '') || !safeEqual(entry.client_id, clientId)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant' }));
        }
        const verifier = String(p.code_verifier || '');
        const computed = createHash('sha256').update(verifier).digest('base64url');
        if (!verifier || !safeEqual(computed, entry.code_challenge)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE verification failed' }));
        }
        const accessToken = randomBytes(32).toString('hex');
        const refreshToken = randomBytes(32).toString('hex');
        OAUTH_STORE.access[accessToken] = { client_id: clientId, expires_at: null };
        OAUTH_STORE.refresh[refreshToken] = { client_id: clientId, expires_at: null };
        saveOAuthStore();
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer' }));
      });
    }

    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const authed = (!TOKENS.size && !Object.keys(OAUTH_STORE.access).length) || TOKENS.has(bearer) || hasValidOAuthToken(bearer);
    if (!authed) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-authorization-server"`,
      });
      return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      if (draining) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'server_draining' })); }
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
      activeRequests++;
      const out = [];
      const reply = (obj) => out.push(obj);
      const client = String(req.headers['x-omnibridge-client'] || req.headers['user-agent'] || 'http').slice(0, 80);
      try {
        for (const m of Array.isArray(msg) ? msg : [msg]) await handle(m, reply, client);
      } finally {
        activeRequests--;
      }
      if (!out.length) { res.writeHead(202); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.length === 1 ? out[0] : out));
    });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 360_000;
  server.listen(port, '127.0.0.1', () => console.error(`omnibridge http on 127.0.0.1:${port}`));
  const shutdown = () => {
    draining = true;
    server.close(() => process.exit(0));
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (activeRequests <= 0 || Date.now() - t0 > 15000) { clearInterval(iv); process.exit(0); }
    }, 100);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
