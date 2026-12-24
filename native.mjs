// OmniBridge native tools: self-implemented replacements for the 24
// GemBridge-passthrough tools. Same names, compatible parameters.
import { spawn, execFile, execFileSync } from 'node:child_process';
import {
  readFileSync, writeFileSync, existsSync, readdirSync, statSync,
  mkdirSync, renameSync, rmSync, rmdirSync, copyFileSync, appendFileSync,
} from 'node:fs';
import { homedir, platform, arch } from 'node:os';
import { join, resolve, relative, dirname, basename, extname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const HOME = homedir();
const STATE = join(HOME, '.omnibridge');
const EXTRA_BIN_DIRS = [
  join(HOME, '.local', 'bin'),
  join(HOME, '.npm-global', 'bin'),
  join(HOME, '.kimi-code', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
];
const DEFAULT_NO_PROXY = [
  'localhost', '127.0.0.1', '::1', '.local',
  'feishu.cn', 'open.feishu.cn', 'accounts.feishu.cn',
];
function detectMacProxyEnv() {
  const out = {};
  const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  const mergedNoProxy = [...new Set([...existingNoProxy.split(',').map((s) => s.trim()).filter(Boolean), ...DEFAULT_NO_PROXY])].join(',');
  out.NO_PROXY = mergedNoProxy;
  out.no_proxy = mergedNoProxy;
  if (platform() !== 'darwin') return out;
  const hasExplicit = process.env.http_proxy || process.env.https_proxy || process.env.HTTP_PROXY || process.env.HTTPS_PROXY;
  if (hasExplicit) return out;
  try {
    const raw = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 });
    const val = (k) => raw.match(new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, 'm'))?.[1]?.trim() || '';
    if (val('HTTPEnable') === '1' && val('HTTPProxy') && val('HTTPPort')) {
      const u = `http://${val('HTTPProxy')}:${val('HTTPPort')}`;
      out.http_proxy = u; out.HTTP_PROXY = u;
    }
    if (val('HTTPSEnable') === '1' && val('HTTPSProxy') && val('HTTPSPort')) {
      const u = `http://${val('HTTPSProxy')}:${val('HTTPSPort')}`;
      out.https_proxy = u; out.HTTPS_PROXY = u;
    }
    if (val('SOCKSEnable') === '1' && val('SOCKSProxy') && val('SOCKSPort')) {
      const u = `socks5://${val('SOCKSProxy')}:${val('SOCKSPort')}`;
      out.all_proxy = u; out.ALL_PROXY = u;
    }
  } catch {}
  return out;
}
export const EXEC_ENV = {
  ...process.env,
  ...detectMacProxyEnv(),
  PATH: [...new Set([...EXTRA_BIN_DIRS, ...(process.env.PATH || '').split(':')].filter(Boolean))].join(':'),
};
export function resolveBin(name, envKey) {
  if (envKey && process.env[envKey]) return process.env[envKey];
  for (const dir of EXTRA_BIN_DIRS) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return name;
}
const SKIP = new Set(['.git', 'node_modules', '.cache', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next']);
const SECRET_RE = /(^|\/)(\.env[^/]*|.*\.pem|.*\.key|id_rsa[^/]*|credentials[^/]*|.*secret[^/]*)$/i;

function jail(p) {
  let s = String(p || '.');
  if (s.startsWith('@mount/')) s = s.slice(7);
  if (s.startsWith('~/')) s = join(HOME, s.slice(2));
  const abs = resolve(HOME, s);
  if (abs !== HOME && !abs.startsWith(HOME + '/')) throw new Error(`path outside home: ${p}`);
  return abs;
}
function rel(abs) { return relative(HOME, abs) || '.'; }
function ensureState() { mkdirSync(STATE, { recursive: true }); }
function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
function writeJson(path, data) {
  ensureState(); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
}
function run(cmd, args, cwd, timeoutSec = 20) {
  return new Promise((res) => {
    execFile(cmd, args, { cwd, env: EXEC_ENV, timeout: timeoutSec * 1000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => res({
        ok: !err, exit_code: typeof err?.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''), stderr: String(stderr || ''),
      }));
  });
}
function shellRun(command, cwd, timeoutSec = 30) {
  return new Promise((res) => {
    const t0 = Date.now();
    execFile('/bin/zsh', ['-lc', command], { cwd, env: EXEC_ENV, timeout: timeoutSec * 1000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => res({
        ok: !err, exit_code: typeof err?.code === 'number' ? err.code : (err ? 1 : 0),
        elapsed_sec: Math.round((Date.now() - t0) / 10) / 100,
        timeout_sec: timeoutSec,
        timed_out: Boolean(err?.killed),
        stdout: String(stdout || ''), stderr: String(stderr || ''),
      }));
  });
}

// ---------- checkpoints ----------
function checkpoint(paths, label) {
  ensureState();
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const dir = join(STATE, 'checkpoints', id);
  mkdirSync(dir, { recursive: true });
  const saved = [];
  for (const p of paths) {
    const abs = jail(p);
    if (existsSync(abs) && statSync(abs).isFile()) {
      const dest = join(dir, rel(abs));
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(abs, dest);
      saved.push(rel(abs));
    }
  }
  writeJson(join(dir, 'meta.json'), { id, label: label || '', at: new Date().toISOString(), files: saved });
  try {
    const all = readdirSync(join(STATE, 'checkpoints')).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 50))) rmSync(join(STATE, 'checkpoints', old), { recursive: true, force: true });
  } catch {}
  return id;
}

// ---------- file walking ----------
function walk(dir, depth, out = [], withMeta = false) {
  if (depth < 0) return out;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const abs = join(dir, e.name);
    const item = { path: rel(abs), type: e.isDirectory() ? 'dir' : 'file' };
    if (withMeta) {
      try {
        const st = statSync(abs);
        item.size = e.isDirectory() ? null : st.size;
        item.mtime = st.mtime.toISOString();
      } catch {
        item.size = null;
        item.mtime = null;
      }
    }
    out.push(item);
    if (e.isDirectory() && depth > 0) walk(abs, depth - 1, out, withMeta);
    if (out.length > 5000) return out;
  }
  return out;
}
function resolveObsidianPath(p) {
  const vault = join(HOME, 'Obsidian');
  let s = String(p || '').replace(/^~\//, '');
  if (s.startsWith('Obsidian/')) s = s.slice('Obsidian/'.length);
  const abs = resolve(vault, s);
  if (abs !== vault && !abs.startsWith(vault + '/')) throw new Error(`obsidian path outside vault: ${p}`);
  if (SECRET_RE.test(abs)) throw new Error('secret-like file refused');
  return { vault, abs };
}
function fileMeta(abs) {
  const buf = readFileSync(abs);
  const st = statSync(abs);
  return {
    bytes: st.size,
    mtime: st.mtime.toISOString(),
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}
function globToRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      const parts = glob.slice(i + 1, end).split(',').map((p) => p.replace(/[.+^$()|[\]\\]/g, '\\$&'));
      re += `(?:${parts.join('|')})`; i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
function outlineOf(abs) {
  const lines = readFileSync(abs, 'utf8').split('\n');
  const out = [];
  const pats = [
    /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)/, /^\s*class\s+(\w+)/,
    /^\s*(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(/, /^\s*def\s+(\w+)/,
    /^(#{1,6})\s+(.+)/, /^\s*(\w+)\s*[:=]\s*(?:async\s*)?function/,
  ];
  lines.forEach((line, i) => {
    for (const p of pats) {
      const m = line.match(p);
      if (m) { out.push({ line: i + 1, name: (m[2] || m[1] || '').trim(), text: line.trim().slice(0, 120) }); break; }
    }
  });
  return out;
}
function readSlice(abs, start = 1, end = 200, lineNumbers = false) {
  if (SECRET_RE.test(abs)) return { ok: false, error: 'secret-like file refused' };
  const lines = readFileSync(abs, 'utf8').split('\n');
  const slice = lines.slice(start - 1, Math.min(end, start + 799));
  return {
    ok: true, path: rel(abs), total_lines: lines.length,
    content: slice.map((l, i) => (lineNumbers ? `L${start + i}: ${l}` : l)).join('\n'),
  };
}

// ---------- jobs & procs ----------
const jobs = new Map();
function persistJobs() {
  try { writeJson(join(STATE, 'jobs.json'), [...jobs.values()].map(({ child, ...j }) => j)); } catch {}
}
try {
  for (const j of readJson(join(STATE, 'jobs.json'), [])) {
    if (j.status === 'running') j.status = 'interrupted';
    jobs.set(j.id, j);
  }
} catch {}
const procs = new Map();
function spawnJob(command, cwd, timeoutSec) {
  const id = randomUUID().slice(0, 8);
  const child = spawn('/bin/zsh', ['-lc', command], { cwd, env: EXEC_ENV });
  const job = { id, command, cwd, status: 'running', started: new Date().toISOString(), stdout: '', stderr: '', exit_code: null };
  jobs.set(id, job);
  child.stdout.on('data', (d) => { job.stdout += d; });
  child.stderr.on('data', (d) => { job.stderr += d; });
  const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} job.status = 'timeout'; }, timeoutSec * 1000);
  child.on('close', (code) => {
    clearTimeout(timer);
    if (job.status === 'running') job.status = code === 0 ? 'done' : 'failed';
    job.exit_code = code; job.ended = new Date().toISOString(); persistJobs();
  });
  job.child = child;
  persistJobs();
  return job;
}
const TOOL_CMD = {
  git: ['git'], rg: ['rg'], pytest: ['python3', '-m', 'pytest'],
  python_check: ['python3', '-m', 'py_compile'], npm_test: ['npm', 'test'],
  bun_test: ['bun', 'test'], go_test: ['go', 'test'], cargo_check: ['cargo', 'check'],
  session_sync: ['true'], wt: ['git', 'worktree'],
};
function toolCommand(tool, args) {
  if (tool === 'shell') return (args || []).join(' ');
  const base = TOOL_CMD[tool];
  if (!base) throw new Error(`tool not allowlisted: ${tool}`);
  return [...base, ...(args || [])].map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
}

// ---------- tool definitions ----------
const T = (name, description, properties, required = [], readOnly = false) => ({
  name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: true },
  annotations: { title: name, readOnlyHint: readOnly },
});
export const NATIVE_TOOLS = [
  T('workspace_spec', 'Workspace root, OS, shell, tools and limits.', { include: { type: 'array' }, tree_max_entries: { type: 'integer' }, project: { type: 'string' } }, [], true),
  T('files_list', 'List files/dirs under a home-relative path.', { path: { type: 'string' }, depth: { type: 'integer' } }, [], true),
  T('files_glob', 'Glob match paths under home.', { pattern: { type: 'string' }, path: { type: 'string' }, max_results: { type: 'integer' } }, ['pattern'], true),
  T('files_search', 'Regex search text files.', { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, max_results: { type: 'integer' }, case_sensitive: { type: 'boolean' }, output_mode: { type: 'string' }, context_lines: { type: 'integer' } }, ['pattern'], true),
  T('files_search_batch', 'Batch search/glob/outline queries.', { queries: { type: 'array' }, max_total_chars: { type: 'integer' } }, ['queries'], true),
  T('files_outline', 'Outline symbols/headings with line numbers.', { path: { type: 'string' }, max_symbols: { type: 'integer' } }, ['path'], true),
  T('files_read', 'Read a text file slice (supports start_line/end_line or offset/limit, plus symbol).', { path: { type: 'string' }, symbol: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' }, offset: { type: 'integer' }, limit: { type: 'integer' }, line_numbers: { type: 'boolean' } }, ['path'], true),
  T('files_read_batch', 'Read up to 10 file slices.', { items: { type: 'array' }, line_numbers: { type: 'boolean' } }, ['items'], true),
  T('files_read_image', 'Read an image as base64 content.', { path: { type: 'string' }, question: { type: 'string' }, ocr: { type: 'boolean' } }, ['path'], true),
  T('files_patch', 'Exact surgical edits, checkpointed.', { path: { type: 'string' }, edits: { type: 'array' }, files: { type: 'array' }, verify: {}, rollback_on_fail: { type: 'boolean' } }),
  T('files_write', 'Create/overwrite a UTF-8 file, checkpointed.', { path: { type: 'string' }, content: { type: 'string' }, overwrite: { type: 'boolean' } }, ['path', 'content']),
  T('files_move', 'Move/rename inside home.', { src: { type: 'string' }, dst: { type: 'string' }, overwrite: { type: 'boolean' } }, ['src', 'dst']),
  T('files_delete', 'Delete file/dir, checkpointed for files.', { path: { type: 'string' }, allow_empty_dir: { type: 'boolean' }, recursive: { type: 'boolean' } }, ['path']),
  T('local_http_check', 'Probe a localhost HTTP server.', { port: { type: 'integer' }, path: { type: 'string' }, method: { type: 'string' }, headers: { type: 'object' }, body: {}, timeout_sec: { type: 'integer' } }, ['port']),
  T('exec_tool', 'Run a short allowlisted tool.', { tool: { type: 'string' }, args: { type: 'array' }, cwd: { type: 'string' }, timeout_sec: { type: 'integer' } }, ['tool']),
  T('job_submit', 'Submit async long-running job (timeout default 300s, max 1800s). Allowed tools: shell, git, rg, pytest, python_check, npm_test, bun_test, go_test, cargo_check, wt. Example: { tool: "shell", args: ["yt-dlp ..."], timeout_sec: 600, wait_sec: 2 } or pass command="..." directly; poll via job_status(job_id) and view history via job_list().', { tool: { type: 'string' }, args: { type: 'array' }, command: { type: 'string' }, cwd: { type: 'string' }, timeout_sec: { type: 'integer' }, wait_sec: { type: 'number' } }, []),
  T('job_status', 'Poll async job.', { job_id: { type: 'string' }, tail_chars: { type: 'integer' }, wait_sec: { type: 'number' } }, ['job_id'], true),
  T('job_list', 'List async jobs.', { limit: { type: 'integer' } }, [], true),
  T('job_cancel', 'Cancel async job.', { job_id: { type: 'string' } }, ['job_id']),
  T('checkpoints_manage', 'List/diff/restore checkpoints.', { action: { type: 'string' }, cp_id: { type: 'string' }, limit: { type: 'integer' } }, ['action']),
  T('memory_manage', 'Persistent local memory.', { action: { type: 'string' }, query: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' }, scope: { type: 'string' }, kind: { type: 'string' }, tags: { type: 'array' }, id: { type: 'string' }, limit: { type: 'integer' } }, ['action']),
  T('collab_board', 'Multi-agent collab board posts.', { action: { type: 'string' }, body: { type: 'string' }, scope: { type: 'string' }, kind: { type: 'string' }, limit: { type: 'integer' } }, ['action']),
  T('shell_exec', 'Run a shell command in home (timeout_sec default 30, max 300; use job_submit for >300s tasks; inherits macOS system proxy).', { command: { type: 'string' }, cwd: { type: 'string' }, timeout_sec: { type: 'integer' } }, ['command']),
  T('feishu_search', 'Search Feishu messages via lark-cli (requires search:message scope; if missing scope and chat_id is given, auto-falls back to filtering latest 50 messages in that chat).', { query: { type: 'string' }, chat_id: { type: 'string' } }, ['query'], true),
  T('obsidian_search', 'Search Obsidian vault notes.', { query: { type: 'string' }, max_results: { type: 'integer' } }, ['query'], true),
  T('obsidian_read', 'Read an Obsidian note by vault-relative path, returning content plus bytes, mtime, sha256, and slice metadata.', { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' }, line_numbers: { type: 'boolean' } }, ['path'], true),
  T('obsidian_write', 'Create, overwrite, or append an Obsidian note by vault-relative path (checkpointed; returns bytes, mtime, sha256).', { path: { type: 'string' }, content: { type: 'string' }, overwrite: { type: 'boolean' }, append: { type: 'boolean' } }, ['path', 'content']),
  T('obsidian_patch', 'Surgical edits on an Obsidian note by vault-relative path (checkpointed; auto-rolls back on miss; returns bytes, mtime, sha256).', { path: { type: 'string' }, edits: { type: 'array' } }, ['path', 'edits']),
  T('obsidian_cli', 'Run Obsidian CLI: read/search/create/append/property/backlinks/tasks/tags and dev:screenshot/dev:dom/dev:errors for render verification. Requires Obsidian open.', { command: { type: 'string' }, args: { type: 'array' } }, ['command']),
  T('feishu_cli', 'Run lark-cli across Feishu/Lark domains (docs, wiki, drive, base, task, calendar, markdown, sheets, slides, minutes, note, im, schema, contact).', { domain: { type: 'string' }, args: { type: 'array' }, as_user: { type: 'boolean' }, timeout_sec: { type: 'integer' } }, ['domain']),
  T('gh_cli', 'Run GitHub CLI (gh) for repo, PR, issue, release, workflow, and status operations.', { command: { type: 'string' }, args: { type: 'array' }, cwd: { type: 'string' }, timeout_sec: { type: 'integer' } }, ['command']),
  T('office_cli', 'Create, inspect, query, validate, and edit .pptx/.docx/.xlsx via officecli. Writes are checkpointed.', { command: { type: 'string' }, file: { type: 'string' }, args: { type: 'array' }, json: { type: 'boolean' }, timeout_sec: { type: 'integer' } }, ['command']),
  T('doc_convert', 'Convert documents via pandoc (Markdown/DOCX/PPTX/HTML/LaTeX) or soffice_pdf (headless LibreOffice to PDF).', { engine: { type: 'string', enum: ['pandoc', 'soffice_pdf'] }, input: { type: 'string' }, output: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, args: { type: 'array' }, timeout_sec: { type: 'integer' } }, ['engine', 'input']),
  T('pdf_tool', 'Extract text/metadata/images or render pages from PDF/documents via liteparse, pdftotext, pdftoppm, pdfinfo, or mutool.', { action: { type: 'string', enum: ['liteparse_parse', 'liteparse_screenshot', 'pdftotext', 'pdftoppm', 'pdfinfo', 'mutool'] }, file: { type: 'string' }, output: { type: 'string' }, args: { type: 'array' }, timeout_sec: { type: 'integer' } }, ['action', 'file']),
  T('browser_verify', 'Drive Chrome via Playwright to open a URL (or serve a local directory), run optional actions, capture screenshot, accessibility snapshot, and console/page errors.', { url: { type: 'string' }, serve_dir: { type: 'string' }, out: { type: 'string' }, actions: { type: 'array' }, viewport: { type: 'object' }, accessibility: { type: 'boolean' }, wait_until: { type: 'string', enum: ['networkidle', 'load', 'domcontentloaded'] }, timeout_ms: { type: 'integer' } }, []),
  T('desktop_control', 'macOS desktop Computer Use: screenshot, click, move, type, key, hotkey, window_list via screencapture/cliclick/osascript.', { action: { type: 'string', enum: ['screenshot', 'click', 'move', 'type', 'key', 'hotkey', 'window_list'] }, path: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', enum: ['left', 'right', 'double'] }, text: { type: 'string' }, key: { type: 'string' }, keys: { type: 'array' } }, ['action']),
  T('web_read', 'Fetch a web page (with WeChat Official Account mp.weixin.qq.com dedicated parser & direct bypass of proxy) and convert to clean Markdown, returning structured failure reasons.', { url: { type: 'string' }, max_chars: { type: 'integer' }, timeout_sec: { type: 'integer' } }, ['url'], true),
  T('search_content', 'Structured regex/text search via rg (auto-falls back to grep if rg is missing).', { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, case_sensitive: { type: 'boolean' }, max_results: { type: 'integer' } }, ['pattern'], true),
  T('search_files', 'Structured file finder via fd (auto-falls back to find if fd is missing).', { pattern: { type: 'string' }, path: { type: 'string' }, type: { type: 'string', enum: ['f', 'd'] }, max_depth: { type: 'integer' }, max_results: { type: 'integer' } }, [], true),
  T('obsidian_audit', 'Audit an Obsidian note for broken ![[embeds]], broken markdown tables, forbidden words, and unescaped dimension symbols (×/*).', { path: { type: 'string' }, forbidden_words: { type: 'array' } }, ['path'], true),
  T('clipboard_read', 'Read macOS clipboard text via pbpaste. ONLY use when explicitly requested by the user.', {}, [], true),
  T('clipboard_write', 'Write text to macOS clipboard via pbcopy.', { text: { type: 'string' } }, ['text']),
  T('notify', 'Send a macOS desktop notification via osascript.', { title: { type: 'string' }, message: { type: 'string' }, subtitle: { type: 'string' } }, ['message']),
  T('process_list', 'List running processes (optionally filtered by filter or pattern).', { filter: { type: 'string' }, pattern: { type: 'string' }, limit: { type: 'integer' } }, [], true),
  T('port_check', 'Check listening TCP ports (optionally filtered by port number).', { port: { type: 'integer' } }, [], true),
  T('screenshot', 'Capture macOS screen or front window, optionally resize with sips, and return path + base64.', { path: { type: 'string' }, max_dim: { type: 'integer' }, window_only: { type: 'boolean' }, return_base64: { type: 'boolean' } }, [], true),
  T('media_probe', 'Probe audio/video metadata (duration, streams, resolution, fps) via ffprobe.', { file: { type: 'string' } }, ['file'], true),
  T('video_frames', 'Extract frames from a video via ffmpeg at given fps.', { file: { type: 'string' }, out_dir: { type: 'string' }, fps: { type: 'number' }, max_frames: { type: 'integer' } }, ['file']),
  T('ocr_image', 'Extract text from an image via mac-ocr (or tesseract fallback).', { file: { type: 'string' }, lang: { type: 'string' } }, ['file'], true),
  T('doc_read', 'Extract plain text from .docx/.doc/.rtf/.pdf/.html via textutil/pdftotext/pandoc.', { file: { type: 'string' }, max_chars: { type: 'integer' } }, ['file'], true),
  T('notes_read', 'Read Apple Notes (list recent or read by title/query).', { query: { type: 'string' }, limit: { type: 'integer' } }, [], true),
  T('notes_append', 'Append text to an Apple Note (or create if missing).', { title: { type: 'string' }, body: { type: 'string' } }, ['title', 'body']),
  T('cli_registry', 'List installed/allowlisted local CLI tools and their availability.', {}, [], true),
  T('cli_run', 'Run an allowlisted read-only/safe local CLI tool.', { cli: { type: 'string' }, args: { type: 'array' }, cwd: { type: 'string' } }, ['cli']),
  T('fframes_render', 'Render fframes + Bob courseware animation via ~/Tools/fframes-test/res-render.sh.', { form: { type: 'string', enum: ['orbit', 'walk', 'dollyzoom', 'axis', 'lighting', 'transition'] }, res_mode: { type: 'string', enum: ['draft', 'formal'] }, output: { type: 'string' }, timeout_sec: { type: 'integer' } }, ['form']),
  T('shortcuts_list', 'List macOS Shortcuts via shortcuts list.', {}, [], true),
  T('window_manage', 'Manage macOS app windows via osascript: list, focus, move, resize, tile (left/right/full).', { action: { type: 'string', enum: ['list', 'focus', 'move', 'resize', 'tile'] }, app: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' }, side: { type: 'string', enum: ['left', 'right', 'full'] } }, ['action']),
  T('image_convert', 'Convert image format (jpeg/png/webp/heic/tiff/bmp) via macOS sips.', { file: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' } }, ['file', 'format']),
  T('image_resize', 'Resize or crop image via macOS sips.', { file: { type: 'string' }, max_dim: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' }, out: { type: 'string' } }, ['file']),
  T('system_status', 'macOS system status snapshot: CPU, memory, disk, battery (top/vm_stat/df/pmset).', {}, [], true),
  T('net_diag', 'Network & proxy diagnostics: scutil --proxy, DNS, and optional host:port TCP/HTTP check.', { host: { type: 'string' }, port: { type: 'integer' } }, [], true),
  T('ax_snapshot', 'Capture Accessibility (AX) tree JSON snapshot of an app window (default frontmost app): role, title, value, pos, size, actions.', { app: { type: 'string' }, max_nodes: { type: 'integer' } }, [], true),
  T('ax_click', 'Click/press an Accessibility element by role and title/name in an app (background AXPress without stealing focus).', { app: { type: 'string' }, role: { type: 'string' }, title: { type: 'string' }, index: { type: 'integer' } }, []),
  T('ax_set_value', 'Set AXValue on an Accessibility element by role and title/name in an app.', { app: { type: 'string' }, role: { type: 'string' }, title: { type: 'string' }, value: { type: 'string' }, index: { type: 'integer' } }, ['value']),
  T('proc_manage', 'Manage long-lived background processes.', { action: { type: 'string' }, command: { type: 'string' }, cwd: { type: 'string' }, label: { type: 'string' }, proc_id: { type: 'string' }, input: { type: 'string' }, cursor: { type: 'integer' }, max_chars: { type: 'integer' } }, ['action']),
];
export const NATIVE_NAMES = new Set(NATIVE_TOOLS.map((t) => t.name));

// ---------- handlers ----------
export async function nativeCall(name, args = {}) {
  switch (name) {
    case 'workspace_spec': {
      const out = {
        ok: true, root: HOME, os: platform(), arch: arch(), shell: '/bin/zsh',
        mode: 'power', engine: 'omnibridge-native', tools: [...NATIVE_NAMES],
        path_conventions: {
          files_and_cli: 'home-relative or ~/... (jailed to HOME)',
          obsidian: 'vault-relative under ~/Obsidian (e.g. "科研与教学/note.md"; also accepts "Obsidian/..." or "~/Obsidian/...")',
          shell_exec: 'cwd home-relative (default HOME); commands run in zsh with macOS system proxy inherited',
        },
      };
      if ((args.include || []).includes('tree')) out.tree = walk(HOME, 1).slice(0, args.tree_max_entries || 60);
      if ((args.include || []).includes('ports')) out.ports = (await shellRun("lsof -nP -iTCP -sTCP:LISTEN | head -30", HOME)).stdout;
      return out;
    }
    case 'ax_snapshot': {
      const appName = String(args.app || '').trim();
      const maxNodes = Math.min(Math.max(Number(args.max_nodes) || 80, 5), 250);
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const maxN = ${maxNodes};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
if (!proc || !proc.exists()) { JSON.stringify({ ok: false, error: "process not found" }); }
else if (proc.windows.length === 0) { JSON.stringify({ ok: false, error: "no open windows for " + proc.name() }); }
else {
  const win = proc.windows[0];
  const all = win.entireContents();
  const nodes = [];
  for (let i = 0; i < all.length && nodes.length < maxN; i++) {
    const e = all[i];
    let role = "", title = "", val = null, pos = null, size = null, acts = [];
    try { role = e.role(); } catch {}
    try { title = e.title() || e.name() || e.description() || ""; } catch {}
    try { val = e.value(); } catch {}
    try { pos = e.position(); } catch {}
    try { size = e.size(); } catch {}
    try { acts = e.actions().map(a => a.name()); } catch {}
    if (role || title) nodes.push({ index: i, role, title: String(title).slice(0, 120), value: val != null ? String(val).slice(0, 120) : null, pos, size, actions: acts });
  }
  JSON.stringify({ ok: true, app: proc.name(), window: win.name(), total_scanned: all.length, count: nodes.length, nodes });
}`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 20);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_snapshot failed' };
    }
    case 'ax_click': {
      const appName = String(args.app || '').trim();
      const role = String(args.role || '').trim();
      const title = String(args.title || '').trim();
      const idx = args.index != null ? Number(args.index) : null;
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const role = ${JSON.stringify(role)};
const title = ${JSON.stringify(title)};
const idx = ${idx === null ? 'null' : idx};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
const win = proc.windows[0];
const all = win.entireContents();
let target = null;
if (idx !== null && all[idx]) { target = all[idx]; }
else {
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    let r = "", t = "";
    try { r = e.role(); } catch {}
    try { t = String(e.title() || e.name() || e.description() || ""); } catch {}
    if ((!role || r === role) && (!title || t.includes(title))) { target = e; break; }
  }
}
if (!target) { JSON.stringify({ ok: false, error: "element not found" }); }
else {
  try { target.actions.byName("AXPress").perform(); JSON.stringify({ ok: true, action: "AXPress" }); }
  catch (err) { target.click(); JSON.stringify({ ok: true, action: "click" }); }
}`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 15);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_click failed' };
    }
    case 'ax_set_value': {
      const appName = String(args.app || '').trim();
      const role = String(args.role || '').trim();
      const title = String(args.title || '').trim();
      const idx = args.index != null ? Number(args.index) : null;
      const val = String(args.value ?? '');
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const role = ${JSON.stringify(role)};
const title = ${JSON.stringify(title)};
const idx = ${idx === null ? 'null' : idx};
const val = ${JSON.stringify(val)};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
const win = proc.windows[0];
const all = win.entireContents();
let target = null;
if (idx !== null && all[idx]) { target = all[idx]; }
else {
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    let r = "", t = "";
    try { r = e.role(); } catch {}
    try { t = String(e.title() || e.name() || e.description() || ""); } catch {}
    if ((!role || r === role) && (!title || t.includes(title))) { target = e; break; }
  }
}
if (!target) { JSON.stringify({ ok: false, error: "element not found" }); }
else { target.value = val; JSON.stringify({ ok: true, value_set: val }); }`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 15);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_set_value failed' };
    }
    case 'files_list': {
      const abs = jail(args.path || '.');
      return { ok: true, path: rel(abs), entries: walk(abs, Math.min(args.depth ?? 2, 4), [], true) };
    }
    case 'files_glob': {
      const base = jail(args.path || '.');
      const re = globToRe(args.pattern);
      const hits = walk(base, 8).filter((e) => {
        const relToBase = relative(base, join(HOME, e.path));
        return re.test(relToBase) || re.test(e.path);
      });
      return { ok: true, matches: hits.slice(0, args.max_results || 200).map((e) => e.path) };
    }
    case 'files_search': return searchOne(args);
    case 'files_search_batch': {
      const results = [];
      for (const q of (args.queries || []).slice(0, 8)) {
        if (q.type === 'glob') results.push(await nativeCall('files_glob', q));
        else if (q.type === 'outline') results.push(await nativeCall('files_outline', q));
        else results.push(await searchOne(q));
      }
      return { ok: true, results };
    }
    case 'files_outline': {
      const abs = jail(args.path);
      return { ok: true, path: rel(abs), symbols: outlineOf(abs).slice(0, args.max_symbols || 200) };
    }
    case 'files_read': {
      const abs = jail(args.path);
      if (!existsSync(abs)) return { ok: false, error: `file not found: ${args.path}` };
      if (statSync(abs).isDirectory()) return { ok: false, error: `path is a directory: ${args.path}` };
      let start = Math.max(Number(args.start_line ?? args.offset) || 1, 1);
      let end = args.end_line != null
        ? Number(args.end_line)
        : (args.limit != null ? start + Math.max(Number(args.limit), 1) - 1 : start + 199);
      if (args.symbol) {
        const sym = outlineOf(abs).find((s) => s.name === args.symbol || s.text.includes(args.symbol));
        if (!sym) return { ok: false, error: `symbol not found: ${args.symbol}` };
        start = sym.line;
        end = args.end_line != null ? Number(args.end_line) : (start + 120);
      }
      return readSlice(abs, start, end, !!args.line_numbers);
    }
    case 'files_read_batch': {
      const items = (args.items || []).slice(0, 10).map((it) => {
        const s = Math.max(Number(it.start_line ?? it.offset) || 1, 1);
        const e = it.end_line != null ? Number(it.end_line) : (it.limit != null ? s + Math.max(Number(it.limit), 1) - 1 : s + 119);
        return readSlice(jail(it.path), s, e, !!(it.line_numbers ?? args.line_numbers));
      });
      return { ok: true, items };
    }
    case 'files_read_image': {
      const abs = jail(args.path);
      if (SECRET_RE.test(abs)) return { ok: false, error: 'secret-like file refused' };
      if (!existsSync(abs)) return { ok: false, error: `image not found: ${args.path}` };
      const buf = readFileSync(abs);
      if (buf.length > 4 * 1024 * 1024) return { ok: false, error: 'image over 4MiB' };
      const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[extname(abs).toLowerCase()] || 'application/octet-stream';
      return { ok: true, path: rel(abs), bytes: buf.length, mime, base64: buf.toString('base64') };
    }
    case 'files_write': {
      const abs = jail(args.path);
      if (existsSync(abs) && !args.overwrite) return { ok: false, error: 'exists; set overwrite=true' };
      const cp = checkpoint([args.path], 'files_write');
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, String(args.content ?? ''));
      return { ok: true, path: rel(abs), bytes: Buffer.byteLength(String(args.content ?? '')), checkpoint: cp };
    }
    case 'files_patch': {
      const batches = Array.isArray(args.files) && args.files.length ? args.files : [{ path: args.path, edits: args.edits }];
      if (!batches.length || batches.some((b) => !b?.path || !Array.isArray(b.edits) || b.edits.length === 0)) {
        return { ok: false, error: 'files_patch requires non-empty edits array' };
      }
      const cp = checkpoint(batches.map((b) => b.path), 'files_patch');
      const done = [];
      let appliedEdits = 0;
      for (const b of batches) {
        const abs = jail(b.path);
        if (!existsSync(abs)) {
          checkpoints({ action: 'restore', cp_id: cp });
          return { ok: false, error: `file not found: ${b.path}`, rolled_back: true, checkpoint: cp };
        }
        let text = readFileSync(abs, 'utf8');
        for (const e of b.edits) {
          const target = e?.target ?? e?.old_string ?? e?.oldText ?? e?.search;
          const replacement = e?.replacement ?? e?.new_string ?? e?.newText ?? e?.replace;
          if (typeof target !== 'string' || !target.length || typeof replacement !== 'string') {
            checkpoints({ action: 'restore', cp_id: cp });
            return { ok: false, error: `invalid edit in ${b.path}: target and replacement strings required`, rolled_back: true, checkpoint: cp };
          }
          if (!text.includes(target)) {
            checkpoints({ action: 'restore', cp_id: cp });
            return { ok: false, error: `target not found in ${b.path}`, rolled_back: true, checkpoint: cp };
          }
          text = e.replace_all ? text.split(target).join(replacement) : text.replace(target, replacement);
          appliedEdits++;
        }
        writeFileSync(abs, text);
        done.push(rel(abs));
      }
      if (appliedEdits === 0) {
        checkpoints({ action: 'restore', cp_id: cp });
        return { ok: false, error: 'no edits applied', rolled_back: true, checkpoint: cp };
      }
      if (args.verify) {
        const vCmd = typeof args.verify === 'string' ? args.verify : String(args.verify.command || '');
        const vCwd = jail((typeof args.verify === 'object' && args.verify?.cwd) || '.');
        if (vCmd) {
          const vr = await shellRun(vCmd, vCwd, 30);
          if (!vr.ok) {
            let rolledBack = false;
            if (args.rollback_on_fail !== false) {
              checkpoints({ action: 'restore', cp_id: cp });
              rolledBack = true;
            }
            return { ok: false, verify_failed: true, rolled_back: rolledBack, verify: vr, checkpoint: cp };
          }
        }
      }
      return { ok: true, patched: done, checkpoint: cp };
    }
    case 'files_move': {
      const src = jail(args.src); const dst = jail(args.dst);
      if (existsSync(dst) && !args.overwrite) return { ok: false, error: 'dst exists' };
      mkdirSync(dirname(dst), { recursive: true });
      renameSync(src, dst);
      return { ok: true, src: rel(src), dst: rel(dst) };
    }
    case 'files_delete': {
      const abs = jail(args.path);
      if (!existsSync(abs)) return { ok: false, error: `path not found: ${args.path}` };
      const cp = checkpoint([args.path], 'files_delete');
      if (statSync(abs).isDirectory() && args.allow_empty_dir && !args.recursive) {
        rmdirSync(abs);
      } else {
        rmSync(abs, { recursive: !!args.recursive, force: false });
      }
      return { ok: true, deleted: rel(abs), checkpoint: cp };
    }
    case 'local_http_check': {
      const url = `http://127.0.0.1:${args.port}${args.path || '/'}`;
      try {
        const res = await fetch(url, { method: args.method || 'GET', headers: args.headers || {}, redirect: 'manual', signal: AbortSignal.timeout((args.timeout_sec || 5) * 1000) });
        return { ok: true, url, status: res.status, body: (await res.text()).slice(0, 4000) };
      } catch (e) { return { ok: false, url, error: String(e?.message || e) }; }
    }
    case 'shell_exec': {
      const cwd = jail(args.cwd || '.');
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 30, 1), 300);
      const r = await shellRun(String(args.command || ''), cwd, timeoutSec);
      return { ...r, cwd: rel(cwd) };
    }
    case 'exec_tool': {
      const cwd = jail(args.cwd || '.');
      if (args.tool !== 'shell' && !TOOL_CMD[args.tool]) {
        return { ok: false, error: `tool not allowlisted: ${args.tool}`, allowed: ['shell', ...Object.keys(TOOL_CMD)] };
      }
      return shellRun(toolCommand(args.tool, args.args), cwd, Math.min(Math.max(Number(args.timeout_sec) || 30, 1), 300));
    }
    case 'job_submit': {
      const cwd = jail(args.cwd || '.');
      const tool = args.command && !args.tool ? 'shell' : args.tool;
      const toolArgs = args.command && !args.tool ? [String(args.command)] : args.args;
      if (tool !== 'shell' && !TOOL_CMD[tool]) {
        return { ok: false, error: `tool not allowlisted: ${tool}`, allowed: ['shell', ...Object.keys(TOOL_CMD)] };
      }
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 300, 1), 1800);
      const job = spawnJob(toolCommand(tool, toolArgs), cwd, timeoutSec);
      if (args.wait_sec) await new Promise((r) => setTimeout(r, Math.min(args.wait_sec, 25) * 1000));
      return jobView(job);
    }
    case 'job_status': {
      const job = jobs.get(args.job_id);
      if (!job) return { ok: false, error: 'unknown job_id' };
      if (args.wait_sec && job.status === 'running') await new Promise((r) => setTimeout(r, Math.min(args.wait_sec, 15) * 1000));
      return jobView(job, args.tail_chars);
    }
    case 'job_list': return { ok: true, jobs: [...jobs.values()].slice(-(args.limit || 20)).map((j) => jobView(j, 500)) };
    case 'job_cancel': {
      const job = jobs.get(args.job_id);
      if (!job) return { ok: false, error: 'unknown job_id' };
      try { job.child.kill('SIGTERM'); } catch {}
      job.status = 'cancelled';
      return { ok: true, job_id: job.id, status: job.status };
    }
    case 'checkpoints_manage': return checkpoints(args);
    case 'memory_manage': return memory(args);
    case 'collab_board': return collab(args);
    case 'feishu_search': {
      const larkBin = resolveBin('lark-cli', 'OMNIBRIDGE_LARK_CLI');
      const query = String(args.query || '');
      const chatId = String(args.chat_id || '').trim();
      const searchArgs = ['im', '+messages-search', '--as', 'user', '--no-reactions', '--page-size', '20', '--query', query];
      if (chatId) searchArgs.push('--chat-id', chatId);
      const r = await run(larkBin, searchArgs, HOME, 25);
      if (r.ok) {
        return { ok: true, stdout: r.stdout.slice(0, 6000), stderr: r.stderr.slice(0, 1000) };
      }
      const errText = `${r.stdout}\n${r.stderr}`;
      if (errText.includes('missing_scope') && chatId) {
        const maxPages = Math.min(Math.max(Number(args.max_pages) || 5, 1), 10);
        let pageToken = '';
        let pagesScanned = 0;
        let scannedMessages = 0;
        const allMsgs = [];
        for (let p = 0; p < maxPages; p++) {
          const listArgs = ['im', '+chat-messages-list', '--as', 'user', '--chat-id', chatId, '--page-size', '50', '--order', 'desc', '--no-reactions'];
          if (pageToken) listArgs.push('--page-token', pageToken);
          const fb = await run(larkBin, listArgs, HOME, 25);
          if (!fb.ok) break;
          try {
            const parsed = JSON.parse(fb.stdout);
            const msgs = Array.isArray(parsed?.data?.messages) ? parsed.data.messages : [];
            pagesScanned++;
            scannedMessages += msgs.length;
            allMsgs.push(...msgs);
            if (!parsed?.data?.has_more || !parsed?.data?.page_token) break;
            pageToken = parsed.data.page_token;
          } catch { break; }
        }
        const qLower = query.toLowerCase();
        const matches = allMsgs.filter((m) => !qLower || JSON.stringify(m).toLowerCase().includes(qLower)).slice(0, 20);
        return {
          ok: true,
          fallback: 'chat_messages_list_paginated_filter',
          note: `missing search:message OAuth scope; scanned ${scannedMessages} messages across ${pagesScanned} pages`,
          chat_id: chatId,
          query,
          pages_scanned: pagesScanned,
          scanned_messages: scannedMessages,
          count: matches.length,
          matches,
        };
      }
      return { ok: false, stdout: r.stdout.slice(0, 6000), stderr: r.stderr.slice(0, 1000) };
    }
    case 'obsidian_search': {
      const vault = join(HOME, 'Obsidian');
      const r = await run(resolveBin('rg'), ['-n', '-i', '--max-count', '5', '-g', '*.md', '--', String(args.query || ''), vault], HOME, 25);
      const lines = r.stdout.split('\n').filter(Boolean).slice(0, args.max_results || 50).map((l) => l.replace(vault + '/', ''));
      return { ok: true, matches: lines, count: lines.length };
    }
    case 'web_read': {
      const url = String(args.url || '').trim();
      if (!/^https?:\/\//i.test(url)) return { ok: false, reason: 'invalid_url', error: 'url must start with http:// or https://' };
      const isWechat = /mp\.weixin\.qq\.com/i.test(url);
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 20, 3), 60);
      const curlArgs = ['-fsSL', '--max-time', String(timeoutSec), '-A', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'];
      if (isWechat) curlArgs.push('--noproxy', '*');
      curlArgs.push(url);
      const r = await run('/usr/bin/curl', curlArgs, HOME, timeoutSec + 5);
      if (!r.ok) {
        const reason = r.stderr.includes('28') || r.stderr.includes('timed out') ? 'timeout'
          : r.stderr.includes('403') ? 'forbidden_403'
          : r.stderr.includes('404') ? 'not_found_404'
          : 'fetch_failed';
        return { ok: false, reason, url, is_wechat: isWechat, error: r.stderr.slice(0, 1000) };
      }
      const html = r.stdout;
      let title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
      let bodyHtml = html;
      if (isWechat) {
        const wt = html.match(/id="activity-name"[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
        if (wt) title = wt.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        const wc = html.match(/id="js_content"[^>]*>([\s\S]*?)<\/div>\s*<script/i)?.[1] || html.match(/id="js_content"[^>]*>([\s\S]*?)<\/div>/i)?.[1];
        if (wc) bodyHtml = wc;
      }
      const md = bodyHtml
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n${'#'.repeat(Number(n))} ${t.replace(/<[^>]+>/g, '').trim()}\n`)
        .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => `\n- ${t.replace(/<[^>]+>/g, '').trim()}`)
        .replace(/<(?:p|div|br|tr)[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      const maxChars = Math.min(Math.max(Number(args.max_chars) || 12000, 500), 40000);
      return { ok: true, url, is_wechat: isWechat, title, chars: md.length, truncated: md.length > maxChars, markdown: md.slice(0, maxChars) };
    }
    case 'search_content': {
      const base = jail(args.path || '.');
      const maxR = Math.min(Math.max(Number(args.max_results) || 50, 1), 200);
      const rgBin = resolveBin('rg');
      const useRg = existsSync(rgBin);
      const cmdArgs = useRg
        ? ['--json', ...(args.case_sensitive ? [] : ['-i']), ...(args.glob ? ['-g', String(args.glob)] : []), '--', String(args.pattern || ''), base]
        : ['-rn', ...(args.case_sensitive ? [] : ['-i']), '--', String(args.pattern || ''), base];
      const r = await run(useRg ? rgBin : '/usr/bin/grep', cmdArgs, HOME, 25);
      const matches = [];
      for (const line of r.stdout.split('\n')) {
        if (!line) continue;
        if (useRg) {
          try {
            const obj = JSON.parse(line);
            if (obj.type === 'match') {
              const p = obj.data.path.text.replace(HOME + '/', '');
              if (!SECRET_RE.test(p)) matches.push({ path: p, line: obj.data.line_number, text: obj.data.lines.text.trimEnd().slice(0, 300) });
            }
          } catch {}
        } else {
          const idx1 = line.indexOf(':'), idx2 = line.indexOf(':', idx1 + 1);
          if (idx1 > 0 && idx2 > idx1) {
            const p = line.slice(0, idx1).replace(HOME + '/', '');
            if (!SECRET_RE.test(p)) matches.push({ path: p, line: Number(line.slice(idx1 + 1, idx2)), text: line.slice(idx2 + 1).slice(0, 300) });
          }
        }
        if (matches.length >= maxR) break;
      }
      return { ok: true, backend: useRg ? 'rg' : 'grep', count: matches.length, matches };
    }
    case 'search_files': {
      const base = jail(args.path || '.');
      const maxR = Math.min(Math.max(Number(args.max_results) || 100, 1), 500);
      const fdBin = resolveBin('fd');
      const useFd = existsSync(fdBin);
      const cmdArgs = useFd
        ? ['--color', 'never', ...(args.type ? ['--type', args.type] : []), ...(args.max_depth ? ['--max-depth', String(args.max_depth)] : []), String(args.pattern || '.'), base]
        : [base, ...(args.max_depth ? ['-maxdepth', String(args.max_depth)] : []), ...(args.type ? ['-type', args.type] : []), ...(args.pattern ? ['-name', `*${args.pattern}*`] : [])];
      const r = await run(useFd ? fdBin : '/usr/bin/find', cmdArgs, HOME, 25);
      const files = r.stdout.split('\n').filter(Boolean).slice(0, maxR).map((p) => p.replace(HOME + '/', '')).filter((p) => !SECRET_RE.test(p));
      return { ok: true, backend: useFd ? 'fd' : 'find', count: files.length, files };
    }
    case 'obsidian_audit': {
      let vault, abs;
      try { ({ vault, abs } = resolveObsidianPath(args.path)); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
      if (!existsSync(abs)) return { ok: false, error: `note not found: ${args.path}` };
      const text = readFileSync(abs, 'utf8');
      const lines = text.split('\n');
      const issues = [];
      const embeds = [...text.matchAll(/!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map((m) => m[1].trim());
      for (const emb of embeds) {
        const found = existsSync(join(dirname(abs), emb)) || existsSync(join(vault, emb));
        if (!found) issues.push({ type: 'missing_embed', target: emb });
      }
      lines.forEach((l, i) => {
        if (/^\|.*\|$/.test(l.trim()) && l.includes('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1].trim())) {
          const c1 = l.trim().split('|').length;
          const c2 = lines[i + 1].trim().split('|').length;
          if (c1 !== c2) issues.push({ type: 'broken_table', line: i + 1, cols_header: c1, cols_sep: c2 });
        }
        if (/\d+\s*[×*]\s*\d+/.test(l) && !/```/.test(l)) {
          issues.push({ type: 'unescaped_dimension', line: i + 1, sample: l.trim().slice(0, 80) });
        }
      });
      for (const w of (Array.isArray(args.forbidden_words) ? args.forbidden_words : [])) {
        if (w && text.includes(String(w))) issues.push({ type: 'forbidden_word', word: String(w) });
      }
      return { ok: issues.length === 0, path: relative(vault, abs), issue_count: issues.length, issues };
    }
    case 'clipboard_read': {
      const r = await new Promise((res) => {
        execFile('/usr/bin/pbpaste', [], { env: { ...EXEC_ENV, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
          (err, stdout, stderr) => res({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
      });
      return { ok: r.ok, text: r.stdout.slice(0, 12000), bytes: Buffer.byteLength(r.stdout), stderr: r.stderr || undefined };
    }
    case 'clipboard_write': {
      const txt = String(args.text ?? '');
      const r = await new Promise((res) => {
        const c = spawn('/usr/bin/pbcopy', [], { env: { ...EXEC_ENV, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } });
        let errOut = '';
        c.stderr.on('data', (d) => { errOut += d; });
        c.on('close', (code) => res({ ok: code === 0, stderr: errOut }));
        c.stdin.end(txt, 'utf8');
      });
      return { ok: r.ok, bytes: Buffer.byteLength(txt), stderr: r.stderr || undefined };
    }
    case 'notify': {
      const title = String(args.title || 'OmniBridge').replace(/"/g, '\\"');
      const msg = String(args.message || '').replace(/"/g, '\\"');
      const sub = args.subtitle ? ` subtitle "${String(args.subtitle).replace(/"/g, '\\"')}"` : '';
      const r = await run('/usr/bin/osascript', ['-e', `display notification "${msg}" with title "${title}"${sub}`], HOME, 5);
      return { ok: r.ok, title: args.title || 'OmniBridge', stderr: r.stderr };
    }
    case 'process_list': {
      const pat = String(args.filter ?? args.pattern ?? '').toLowerCase();
      const lim = Math.min(Math.max(Number(args.limit) || 40, 1), 200);
      const r = await run('/bin/ps', ['-axo', 'pid,ppid,%cpu,%mem,command'], HOME, 10);
      const lines = r.stdout.split('\n').slice(1).filter((l) => l.trim() && (!pat || l.toLowerCase().includes(pat))).slice(0, lim);
      return { ok: r.ok, count: lines.length, processes: lines };
    }
    case 'port_check': {
      const port = args.port ? Number(args.port) : null;
      const lsofArgs = port ? ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'] : ['-nP', '-iTCP', '-sTCP:LISTEN'];
      const r = await run('/usr/sbin/lsof', lsofArgs, HOME, 10);
      const lines = r.stdout.split('\n').filter(Boolean);
      return { ok: true, listening: lines.length > 1, count: Math.max(0, lines.length - 1), lines: lines.slice(0, 60) };
    }
    case 'screenshot': {
      const abs = jail(args.path || '.omnibridge/screenshot.png');
      mkdirSync(dirname(abs), { recursive: true });
      const scArgs = ['-x', ...(args.window_only ? ['-l', '0'] : []), abs];
      const r = await run('/usr/sbin/screencapture', scArgs, HOME, 15);
      if (!r.ok || !existsSync(abs)) return { ok: false, error: r.stderr || 'screencapture failed' };
      const maxDim = Number(args.max_dim) || 1280;
      if (maxDim > 0) await run('/usr/bin/sips', ['-Z', String(maxDim), abs], HOME, 10);
      const buf = readFileSync(abs);
      const out = { ok: true, path: rel(abs), bytes: buf.length };
      if (args.return_base64 !== false && buf.length <= 4 * 1024 * 1024) out.base64 = buf.toString('base64');
      return out;
    }
    case 'ax_snapshot': {
      const appName = String(args.app || '').trim();
      const maxNodes = Math.min(Math.max(Number(args.max_nodes) || 80, 5), 250);
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const maxN = ${maxNodes};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
if (!proc || !proc.exists()) { JSON.stringify({ ok: false, error: "process not found" }); }
else if (proc.windows.length === 0) { JSON.stringify({ ok: false, error: "no open windows for " + proc.name() }); }
else {
  const win = proc.windows[0];
  const all = win.entireContents();
  const nodes = [];
  for (let i = 0; i < all.length && nodes.length < maxN; i++) {
    const e = all[i];
    let role = "", title = "", val = null, pos = null, size = null, acts = [];
    try { role = e.role(); } catch {}
    try { title = e.title() || e.name() || e.description() || ""; } catch {}
    try { val = e.value(); } catch {}
    try { pos = e.position(); } catch {}
    try { size = e.size(); } catch {}
    try { acts = e.actions().map(a => a.name()); } catch {}
    if (role || title) nodes.push({ index: i, role, title: String(title).slice(0, 120), value: val != null ? String(val).slice(0, 120) : null, pos, size, actions: acts });
  }
  JSON.stringify({ ok: true, app: proc.name(), window: win.name(), total_scanned: all.length, count: nodes.length, nodes });
}`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 20);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_snapshot failed' };
    }
    case 'ax_click': {
      const appName = String(args.app || '').trim();
      const role = String(args.role || '').trim();
      const title = String(args.title || '').trim();
      const idx = args.index != null ? Number(args.index) : null;
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const role = ${JSON.stringify(role)};
const title = ${JSON.stringify(title)};
const idx = ${idx === null ? 'null' : idx};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
const win = proc.windows[0];
const all = win.entireContents();
let target = null;
if (idx !== null && all[idx]) { target = all[idx]; }
else {
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    let r = "", t = "";
    try { r = e.role(); } catch {}
    try { t = String(e.title() || e.name() || e.description() || ""); } catch {}
    if ((!role || r === role) && (!title || t.includes(title))) { target = e; break; }
  }
}
if (!target) { JSON.stringify({ ok: false, error: "element not found" }); }
else {
  try { target.actions.byName("AXPress").perform(); JSON.stringify({ ok: true, action: "AXPress" }); }
  catch (err) { target.click(); JSON.stringify({ ok: true, action: "click" }); }
}`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 15);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_click failed' };
    }
    case 'ax_set_value': {
      const appName = String(args.app || '').trim();
      const role = String(args.role || '').trim();
      const title = String(args.title || '').trim();
      const idx = args.index != null ? Number(args.index) : null;
      const val = String(args.value ?? '');
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const role = ${JSON.stringify(role)};
const title = ${JSON.stringify(title)};
const idx = ${idx === null ? 'null' : idx};
const val = ${JSON.stringify(val)};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
const win = proc.windows[0];
const all = win.entireContents();
let target = null;
if (idx !== null && all[idx]) { target = all[idx]; }
else {
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    let r = "", t = "";
    try { r = e.role(); } catch {}
    try { t = String(e.title() || e.name() || e.description() || ""); } catch {}
    if ((!role || r === role) && (!title || t.includes(title))) { target = e; break; }
  }
}
if (!target) { JSON.stringify({ ok: false, error: "element not found" }); }
else { target.value = val; JSON.stringify({ ok: true, value_set: val }); }`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 15);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_set_value failed' };
    }
    case 'media_probe': {
      const abs = jail(args.file);
      if (!existsSync(abs)) return { ok: false, error: `file not found: ${args.file}` };
      const r = await run(resolveBin('ffprobe'), ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', abs], dirname(abs), 20);
      if (!r.ok) return { ok: false, error: r.stderr || 'ffprobe failed' };
      try { return { ok: true, file: rel(abs), ...JSON.parse(r.stdout) }; } catch { return { ok: false, error: 'invalid ffprobe json' }; }
    }
    case 'video_frames': {
      const abs = jail(args.file);
      if (!existsSync(abs)) return { ok: false, error: `file not found: ${args.file}` };
      const outDir = jail(args.out_dir || '.omnibridge/frames');
      mkdirSync(outDir, { recursive: true });
      const fps = Number(args.fps) || 1;
      const maxF = Math.min(Math.max(Number(args.max_frames) || 10, 1), 60);
      const pat = join(outDir, 'frame_%04d.jpg');
      const r = await run(resolveBin('ffmpeg'), ['-y', '-i', abs, '-vf', `fps=${fps}`, '-frames:v', String(maxF), pat], dirname(abs), 60);
      const frames = readdirSync(outDir).filter((f) => f.endsWith('.jpg')).sort().map((f) => rel(join(outDir, f)));
      return { ok: r.ok, file: rel(abs), out_dir: rel(outDir), count: frames.length, frames, stderr: r.ok ? undefined : r.stderr.slice(0, 1000) };
    }
    case 'ocr_image': {
      const abs = jail(args.file);
      if (!existsSync(abs)) return { ok: false, error: `file not found: ${args.file}` };
      const macOcr = resolveBin('mac-ocr');
      if (existsSync(macOcr)) {
        const r = await run(macOcr, [abs], HOME, 30);
        return { ok: r.ok, backend: 'mac-ocr', file: rel(abs), text: r.stdout.slice(0, 12000), stderr: r.stderr };
      }
      const tess = resolveBin('tesseract');
      if (existsSync(tess)) {
        const r = await run(tess, [abs, 'stdout', '-l', String(args.lang || 'chi_sim+eng')], HOME, 30);
        return { ok: r.ok, backend: 'tesseract', file: rel(abs), text: r.stdout.slice(0, 12000), stderr: r.stderr };
      }
      return { ok: false, reason: 'missing_ocr_backend', error: 'neither mac-ocr nor tesseract found' };
    }
    case 'doc_read': {
      const abs = jail(args.file);
      if (!existsSync(abs)) return { ok: false, error: `file not found: ${args.file}` };
      const ext = extname(abs).toLowerCase();
      const maxC = Math.min(Math.max(Number(args.max_chars) || 16000, 500), 50000);
      let r; let backend = 'textutil';
      if (ext === '.pdf') {
        backend = 'pdftotext';
        r = await run(resolveBin('pdftotext'), [abs, '-'], HOME, 30);
      } else if (['.doc', '.docx', '.rtf', '.rtfd', '.html', '.htm'].includes(ext)) {
        r = await run('/usr/bin/textutil', ['-convert', 'txt', '-stdout', abs], HOME, 30);
      } else {
        backend = 'pandoc';
        r = await run(resolveBin('pandoc'), [abs, '-t', 'plain'], HOME, 30);
      }
      return { ok: r.ok, backend, file: rel(abs), chars: r.stdout.length, truncated: r.stdout.length > maxC, text: r.stdout.slice(0, maxC), stderr: r.ok ? undefined : r.stderr.slice(0, 1000) };
    }
    case 'notes_read': {
      const q = String(args.query || '').replace(/"/g, '\\"');
      const lim = Math.min(Math.max(Number(args.limit) || 10, 1), 30);
      const script = q
        ? `tell application "Notes" to get {name, plaintext} of (notes whose name contains "${q}" or plaintext contains "${q}")`
        : `tell application "Notes" to get name of notes 1 thru (min of ${lim} and (count of notes))`;
      const r = await run('/usr/bin/osascript', ['-e', script], HOME, 15);
      return { ok: r.ok, stdout: r.stdout.slice(0, 12000), stderr: r.stderr };
    }
    case 'notes_append': {
      const title = String(args.title || '').replace(/"/g, '\\"');
      const body = String(args.body || '').replace(/"/g, '\\"');
      const script = `tell application "Notes"
        set matched to (notes whose name is "${title}")
        if (count of matched) > 0 then
          set n to item 1 of matched
          set body of n to (body of n) & "<br>" & "${body}"
        else
          make new note at folder "Notes" with properties {body:"<h1>${title}</h1><p>${body}</p>"}
        end if
      end tell`;
      const r = await run('/usr/bin/osascript', ['-e', script], HOME, 15);
      return { ok: r.ok, title: args.title, stderr: r.stderr };
    }
    case 'cli_registry': {
      const clis = ['rg', 'fd', 'gh', 'lark-cli', 'officecli', 'pandoc', 'soffice', 'liteparse', 'pdftotext', 'pdfinfo', 'ffmpeg', 'ffprobe', 'tesseract', 'mac-ocr', 'cliclick', 'sips'];
      const items = clis.map((c) => { const p = resolveBin(c); return { name: c, available: existsSync(p), path: existsSync(p) ? p : null }; });
      return { ok: true, count: items.length, clis: items };
    }
    case 'cli_run': {
      const allowed = ['rg', 'fd', 'jq', 'sips', 'pdfinfo', 'pdftotext', 'ffprobe', 'tesseract'];
      const cli = String(args.cli || '');
      if (!allowed.includes(cli)) return { ok: false, error: `cli not allowlisted: ${cli}`, allowed };
      const cwd = jail(args.cwd || '.');
      const r = await run(resolveBin(cli), (args.args || []).map(String), cwd, 30);
      return { ok: r.ok, cli, exit_code: r.exit_code, stdout: r.stdout.slice(0, 12000), stderr: r.stderr.slice(0, 2000) };
    }
    case 'fframes_render': {
      const allowedForms = ['orbit', 'walk', 'dollyzoom', 'axis', 'lighting', 'transition'];
      const form = String(args.form || '');
      if (!allowedForms.includes(form)) return { ok: false, error: `invalid form: ${form}`, allowed: allowedForms };
      const resMode = args.res_mode === 'formal' ? 'formal' : 'draft';
      const script = join(HOME, 'Tools', 'fframes-test', 'res-render.sh');
      if (!existsSync(script)) return { ok: false, error: 'res-render.sh not found under ~/Tools/fframes-test/' };
      const outAbs = jail(args.output || `Downloads/fframes-${form}-${resMode}.mp4`);
      mkdirSync(dirname(outAbs), { recursive: true });
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 240, 30), 600);
      const t0 = Date.now();
      const r = await new Promise((res) => {
        execFile('/bin/bash', [script, form, outAbs], {
          cwd: dirname(script),
          env: { ...EXEC_ENV, RES_MODE: resMode },
          timeout: timeoutSec * 1000,
          maxBuffer: 8 * 1024 * 1024,
        }, (err, stdout, stderr) => res({
          ok: !err,
          exit_code: typeof err?.code === 'number' ? err.code : (err ? 1 : 0),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        }));
      });
      const bytes = existsSync(outAbs) ? statSync(outAbs).size : 0;
      return {
        ok: r.ok && bytes > 0,
        form,
        res_mode: resMode,
        output: rel(outAbs),
        bytes,
        elapsed_sec: Math.round((Date.now() - t0) / 10) / 100,
        stdout: r.stdout.slice(0, 4000),
        stderr: r.ok ? undefined : r.stderr.slice(0, 2000),
      };
    }
    case 'shortcuts_list': {
      const r = await run('/usr/bin/shortcuts', ['list'], HOME, 15);
      const shortcuts = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
      return { ok: r.ok, count: shortcuts.length, shortcuts, stderr: r.stderr || undefined };
    }
    case 'window_manage': {
      const act = String(args.action || '');
      const app = String(args.app || '').replace(/"/g, '\\"');
      let script = '';
      if (act === 'list') {
        script = 'tell application "System Events" to get name of every application process whose visible is true';
      } else if (act === 'focus') {
        if (!app) return { ok: false, error: 'app is required' };
        script = `tell application "${app}" to activate`;
      } else if (act === 'move') {
        if (!app) return { ok: false, error: 'app is required' };
        script = `tell application "System Events" to tell process "${app}" to set position of window 1 to {${Number(args.x) || 0}, ${Number(args.y) || 0}}`;
      } else if (act === 'resize') {
        if (!app) return { ok: false, error: 'app is required' };
        script = `tell application "System Events" to tell process "${app}" to set size of window 1 to {${Number(args.width) || 1200}, ${Number(args.height) || 800}}`;
      } else if (act === 'tile') {
        if (!app) return { ok: false, error: 'app is required' };
        const side = args.side || 'left';
        const rect = side === 'right' ? '{720, 25, 720, 875}' : side === 'full' ? '{0, 25, 1440, 875}' : '{0, 25, 720, 875}';
        script = `tell application "System Events" to tell process "${app}"
          set position of window 1 to {item 1 of ${rect}, item 2 of ${rect}}
          set size of window 1 to {item 3 of ${rect}, item 4 of ${rect}}
        end tell`;
      } else {
        return { ok: false, error: `unsupported window_manage action: ${act}` };
      }
      const r = await run('/usr/bin/osascript', ['-e', script], HOME, 10);
      return act === 'list'
        ? { ok: r.ok, windows: r.stdout.split(',').map((s) => s.trim()).filter(Boolean), stderr: r.stderr || undefined }
        : { ok: r.ok, action: act, app: args.app, stderr: r.stderr || undefined };
    }
    case 'image_convert': {
      const abs = jail(args.file);
      if (!existsSync(abs)) return { ok: false, error: `file not found: ${args.file}` };
      const rawFmt = String(args.format || 'jpeg').toLowerCase();
      const sipsFmt = { jpg: 'jpeg', tif: 'tiff' }[rawFmt] || rawFmt;
      const extOut = sipsFmt === 'jpeg' ? 'jpg' : sipsFmt;
      const outAbs = jail(args.out || `${abs.replace(/\.[^.]+$/, '')}.${extOut}`);
      mkdirSync(dirname(outAbs), { recursive: true });
      const r = await run('/usr/bin/sips', ['-s', 'format', sipsFmt, abs, '--out', outAbs], HOME, 20);
      return r.ok ? { ok: true, format: sipsFmt, out: rel(outAbs), bytes: statSync(outAbs).size } : { ok: false, error: r.stderr || r.stdout };
    }
    case 'image_resize': {
      const abs = jail(args.file);
      if (!existsSync(abs)) return { ok: false, error: `file not found: ${args.file}` };
      const ext = extname(abs);
      const defaultOut = `${abs.slice(0, abs.length - ext.length)}_resized${ext}`;
      const outAbs = jail(args.out || defaultOut);
      mkdirSync(dirname(outAbs), { recursive: true });
      const sipsArgs = args.max_dim
        ? ['-Z', String(Number(args.max_dim)), abs, '--out', outAbs]
        : ['-z', String(Number(args.height) || 800), String(Number(args.width) || 800), abs, '--out', outAbs];
      const r = await run('/usr/bin/sips', sipsArgs, HOME, 20);
      return r.ok ? { ok: true, out: rel(outAbs), bytes: statSync(outAbs).size } : { ok: false, error: r.stderr || r.stdout };
    }
    case 'system_status': {
      const [cpu, vm, disk, batt] = await Promise.all([
        run('/usr/bin/top', ['-l', '1', '-n', '0'], HOME, 10),
        run('/usr/bin/vm_stat', [], HOME, 5),
        run('/bin/df', ['-h', '/'], HOME, 5),
        run('/usr/bin/pmset', ['-g', 'batt'], HOME, 5),
      ]);
      const cpuLine = cpu.stdout.split('\n').find((l) => l.includes('CPU usage')) || '';
      const diskLine = disk.stdout.split('\n')[1] || '';
      return { ok: true, cpu: cpuLine.trim(), disk: diskLine.trim(), battery: batt.stdout.trim(), vm_stat_head: vm.stdout.split('\n').slice(0, 6).join(' | ') };
    }
    case 'net_diag': {
      const proxy = await run('/usr/sbin/scutil', ['--proxy'], HOME, 5);
      const out = { ok: true, proxy_enabled: proxy.stdout.includes('HTTPEnable : 1') || proxy.stdout.includes('HTTPSEnable : 1'), no_proxy: EXEC_ENV.NO_PROXY };
      if (args.host) {
        const port = Number(args.port) || 443;
        const r = await run('/usr/bin/nc', ['-z', '-G', '3', String(args.host), String(port)], HOME, 6);
        out.probe = { host: args.host, port, reachable: r.ok };
      }
      return out;
    }
    case 'ax_snapshot': {
      const appName = String(args.app || '').trim();
      const maxNodes = Math.min(Math.max(Number(args.max_nodes) || 80, 5), 250);
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const maxN = ${maxNodes};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
if (!proc || !proc.exists()) { JSON.stringify({ ok: false, error: "process not found" }); }
else if (proc.windows.length === 0) { JSON.stringify({ ok: false, error: "no open windows for " + proc.name() }); }
else {
  const win = proc.windows[0];
  const all = win.entireContents();
  const nodes = [];
  for (let i = 0; i < all.length && nodes.length < maxN; i++) {
    const e = all[i];
    let role = "", title = "", val = null, pos = null, size = null, acts = [];
    try { role = e.role(); } catch {}
    try { title = e.title() || e.name() || e.description() || ""; } catch {}
    try { val = e.value(); } catch {}
    try { pos = e.position(); } catch {}
    try { size = e.size(); } catch {}
    try { acts = e.actions().map(a => a.name()); } catch {}
    if (role || title) nodes.push({ index: i, role, title: String(title).slice(0, 120), value: val != null ? String(val).slice(0, 120) : null, pos, size, actions: acts });
  }
  JSON.stringify({ ok: true, app: proc.name(), window: win.name(), total_scanned: all.length, count: nodes.length, nodes });
}`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 20);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_snapshot failed' };
    }
    case 'ax_click': {
      const appName = String(args.app || '').trim();
      const role = String(args.role || '').trim();
      const title = String(args.title || '').trim();
      const idx = args.index != null ? Number(args.index) : null;
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const role = ${JSON.stringify(role)};
const title = ${JSON.stringify(title)};
const idx = ${idx === null ? 'null' : idx};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
const win = proc.windows[0];
const all = win.entireContents();
let target = null;
if (idx !== null && all[idx]) { target = all[idx]; }
else {
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    let r = "", t = "";
    try { r = e.role(); } catch {}
    try { t = String(e.title() || e.name() || e.description() || ""); } catch {}
    if ((!role || r === role) && (!title || t.includes(title))) { target = e; break; }
  }
}
if (!target) { JSON.stringify({ ok: false, error: "element not found" }); }
else {
  try { target.actions.byName("AXPress").perform(); JSON.stringify({ ok: true, action: "AXPress" }); }
  catch (err) { target.click(); JSON.stringify({ ok: true, action: "click" }); }
}`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 15);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_click failed' };
    }
    case 'ax_set_value': {
      const appName = String(args.app || '').trim();
      const role = String(args.role || '').trim();
      const title = String(args.title || '').trim();
      const idx = args.index != null ? Number(args.index) : null;
      const val = String(args.value ?? '');
      const jxa = `
const se = Application("System Events");
const appName = ${JSON.stringify(appName)};
const role = ${JSON.stringify(role)};
const title = ${JSON.stringify(title)};
const idx = ${idx === null ? 'null' : idx};
const val = ${JSON.stringify(val)};
const proc = appName ? se.processes.byName(appName) : se.processes.whose({ frontmost: true })[0];
const win = proc.windows[0];
const all = win.entireContents();
let target = null;
if (idx !== null && all[idx]) { target = all[idx]; }
else {
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    let r = "", t = "";
    try { r = e.role(); } catch {}
    try { t = String(e.title() || e.name() || e.description() || ""); } catch {}
    if ((!role || r === role) && (!title || t.includes(title))) { target = e; break; }
  }
}
if (!target) { JSON.stringify({ ok: false, error: "element not found" }); }
else { target.value = val; JSON.stringify({ ok: true, value_set: val }); }`;
      const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], HOME, 15);
      if (r.ok) { try { return JSON.parse(r.stdout); } catch {} }
      return { ok: false, error: r.stderr || r.stdout || 'ax_set_value failed' };
    }
    case 'obsidian_read': {
      let vault, abs;
      try { ({ vault, abs } = resolveObsidianPath(args.path)); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
      if (!existsSync(abs)) return { ok: false, error: `note not found: ${args.path}` };
      const start = Math.max(Number(args.start_line) || 1, 1);
      const end = Math.max(Number(args.end_line) || (start + 399), start);
      const slice = readSlice(abs, start, end, !!args.line_numbers);
      if (!slice.ok) return slice;
      const actualEnd = Math.min(end, start + 799, slice.total_lines);
      return {
        ...slice,
        path: relative(vault, abs),
        start_line: start,
        end_line: actualEnd,
        truncated: actualEnd < slice.total_lines,
        ...fileMeta(abs),
      };
    }
    case 'obsidian_write': {
      let vault, abs;
      try { ({ vault, abs } = resolveObsidianPath(args.path)); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
      const exists = existsSync(abs);
      if (exists && !args.overwrite && !args.append) {
        return { ok: false, error: 'exists; set overwrite=true or append=true' };
      }
      const cp = checkpoint([rel(abs)], 'obsidian_write');
      mkdirSync(dirname(abs), { recursive: true });
      if (exists && args.append) {
        appendFileSync(abs, String(args.content ?? ''));
      } else {
        writeFileSync(abs, String(args.content ?? ''));
      }
      return { ok: true, path: relative(vault, abs), ...fileMeta(abs), checkpoint: cp };
    }
    case 'obsidian_patch': {
      let vault, abs;
      try { ({ vault, abs } = resolveObsidianPath(args.path)); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
      if (!existsSync(abs)) return { ok: false, error: `note not found: ${args.path}` };
      const cp = checkpoint([rel(abs)], 'obsidian_patch');
      let text = readFileSync(abs, 'utf8');
      for (const e of args.edits || []) {
        if (!text.includes(e.target)) {
          checkpoints({ action: 'restore', cp_id: cp });
          return { ok: false, error: `target not found in ${args.path}`, rolled_back: true, checkpoint: cp };
        }
        text = e.replace_all ? text.split(e.target).join(e.replacement) : text.replace(e.target, e.replacement);
      }
      writeFileSync(abs, text);
      return { ok: true, path: relative(vault, abs), ...fileMeta(abs), checkpoint: cp };
    }
    case 'obsidian_cli': {
      const allowed = ['read','search','create','append','property:set','property:read','backlinks','tasks','tags','aliases','daily:read','daily:append','dev:screenshot','dev:dom','dev:errors','open','outline'];
      const cmd = String(args.command || '');
      if (!allowed.includes(cmd)) return { ok: false, error: `obsidian_cli command not allowed: ${cmd}`, allowed };
      const cliArgs = [cmd, ...(args.args || []).map(String)];
      const r = await run('/Applications/Obsidian.app/Contents/MacOS/obsidian-cli', cliArgs, HOME, 30);
      return { ok: r.ok, stdout: r.stdout.slice(0, 8000), stderr: r.stderr.slice(0, 1000) };
    }
    case 'feishu_cli': {
      const allowed = ['docs', 'wiki', 'drive', 'base', 'task', 'calendar', 'markdown', 'sheets', 'slides', 'minutes', 'note', 'im', 'schema', 'contact'];
      const domain = String(args.domain || '');
      if (!allowed.includes(domain)) return { ok: false, error: `feishu_cli domain not allowed: ${domain}`, allowed };
      const extraArgs = (args.args || []).map(String);
      if (args.as_user === true && !extraArgs.includes('--as')) extraArgs.push('--as', 'user');
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 30, 1), 90);
      const r = await run(resolveBin('lark-cli', 'OMNIBRIDGE_LARK_CLI'), [domain, ...extraArgs], HOME, timeoutSec);
      return { ok: r.ok, exit_code: r.exit_code, stdout: r.stdout.slice(0, 12000), stderr: r.stderr.slice(0, 2000) };
    }
    case 'gh_cli': {
      const allowed = ['repo', 'pr', 'issue', 'release', 'run', 'workflow', 'api', 'status', 'search', 'auth'];
      const cmd = String(args.command || '');
      if (!allowed.includes(cmd)) return { ok: false, error: `gh_cli command not allowed: ${cmd}`, allowed };
      const cliArgs = (args.args || []).map(String);
      if (cmd === 'auth' && cliArgs[0] !== 'status') return { ok: false, error: 'gh_cli auth only allows status' };
      if (cmd === 'repo' && cliArgs[0] === 'delete') return { ok: false, error: 'gh_cli repo delete is forbidden' };
      const cwd = jail(args.cwd || '.');
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 30, 1), 90);
      const r = await run(resolveBin('gh'), [cmd, ...cliArgs], cwd, timeoutSec);
      return { ok: r.ok, exit_code: r.exit_code, cwd: rel(cwd), stdout: r.stdout.slice(0, 12000), stderr: r.stderr.slice(0, 2000) };
    }
    case 'office_cli': {
      const allowed = ['create', 'open', 'close', 'save', 'view', 'get', 'query', 'set', 'add', 'remove', 'move', 'swap', 'validate', 'batch', 'dump', 'import', 'raw', 'raw-set', 'add-part', 'help'];
      const writeCmds = new Set(['set', 'add', 'remove', 'move', 'swap', 'batch', 'import', 'raw-set', 'add-part', 'save']);
      const cmd = String(args.command || '');
      if (!allowed.includes(cmd)) return { ok: false, error: `office_cli command not allowed: ${cmd}`, allowed };
      let absFile = null;
      let cp = null;
      if (args.file) {
        absFile = jail(args.file);
        if (SECRET_RE.test(absFile)) return { ok: false, error: 'secret-like file refused' };
        if (writeCmds.has(cmd) && existsSync(absFile)) cp = checkpoint([args.file], 'office_cli');
      }
      const extraArgs = (args.args || []).map(String);
      const cliArgs = [cmd, ...(absFile ? [absFile] : []), ...extraArgs];
      if (cmd !== 'help' && args.json !== false && !extraArgs.includes('--json')) cliArgs.push('--json');
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 1), 120);
      const r = await run(resolveBin('officecli'), cliArgs, absFile ? dirname(absFile) : HOME, timeoutSec);
      return { ok: r.ok, exit_code: r.exit_code, ...(cp ? { checkpoint: cp } : {}), stdout: r.stdout.slice(0, 12000), stderr: r.stderr.slice(0, 2000) };
    }
    case 'doc_convert': {
      const engine = String(args.engine || '');
      if (!['pandoc', 'soffice_pdf'].includes(engine)) return { ok: false, error: `unsupported doc_convert engine: ${engine}` };
      const absInput = jail(args.input);
      if (!existsSync(absInput)) return { ok: false, error: `input not found: ${args.input}` };
      if (SECRET_RE.test(absInput)) return { ok: false, error: 'secret-like file refused' };
      const extraArgs = (args.args || []).map(String);
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 60, 1), 180);
      if (engine === 'pandoc') {
        const absOut = args.output ? jail(args.output) : null;
        if (absOut) {
          if (SECRET_RE.test(absOut)) return { ok: false, error: 'secret-like file refused' };
          mkdirSync(dirname(absOut), { recursive: true });
        }
        const cliArgs = [
          absInput,
          ...(args.from ? ['-f', String(args.from)] : []),
          ...(args.to ? ['-t', String(args.to)] : []),
          ...(absOut ? ['-o', absOut] : []),
          ...extraArgs,
        ];
        const r = await run(resolveBin('pandoc'), cliArgs, dirname(absInput), timeoutSec);
        return { ok: r.ok, exit_code: r.exit_code, engine, input: rel(absInput), output: absOut ? rel(absOut) : null, stdout: r.stdout.slice(0, 12000), stderr: r.stderr.slice(0, 2000) };
      }
      const outDir = args.output ? jail(args.output) : dirname(absInput);
      mkdirSync(outDir, { recursive: true });
      const r = await run(resolveBin('soffice'), ['--headless', '--convert-to', 'pdf', '--outdir', outDir, absInput], dirname(absInput), timeoutSec);
      const outPdf = join(outDir, basename(absInput, extname(absInput)) + '.pdf');
      return { ok: r.ok, exit_code: r.exit_code, engine, input: rel(absInput), output: rel(outPdf), stdout: r.stdout.slice(0, 12000), stderr: r.stderr.slice(0, 2000) };
    }
    case 'pdf_tool': {
      const allowed = ['liteparse_parse', 'liteparse_screenshot', 'pdftotext', 'pdftoppm', 'pdfinfo', 'mutool'];
      const action = String(args.action || '');
      if (!allowed.includes(action)) return { ok: false, error: `pdf_tool action not allowed: ${action}`, allowed };
      const absFile = jail(args.file);
      if (!existsSync(absFile)) return { ok: false, error: `file not found: ${args.file}` };
      if (SECRET_RE.test(absFile)) return { ok: false, error: 'secret-like file refused' };
      const absOut = args.output ? jail(args.output) : null;
      if (absOut && SECRET_RE.test(absOut)) return { ok: false, error: 'secret-like file refused' };
      const extraArgs = (args.args || []).map(String);
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 60, 1), 180);
      let r;
      if (action === 'liteparse_parse') {
        r = await run(resolveBin('liteparse'), ['parse', ...extraArgs, absFile], dirname(absFile), timeoutSec);
      } else if (action === 'liteparse_screenshot') {
        if (absOut) mkdirSync(absOut, { recursive: true });
        r = await run(resolveBin('liteparse'), ['screenshot', ...extraArgs, ...(absOut ? ['-o', absOut] : []), absFile], dirname(absFile), timeoutSec);
      } else if (action === 'pdftotext') {
        if (absOut) mkdirSync(dirname(absOut), { recursive: true });
        r = await run(resolveBin('pdftotext'), [...extraArgs, absFile, absOut || '-'], dirname(absFile), timeoutSec);
      } else if (action === 'pdftoppm') {
        if (!absOut) return { ok: false, error: 'pdftoppm requires output prefix' };
        mkdirSync(dirname(absOut), { recursive: true });
        r = await run(resolveBin('pdftoppm'), [...extraArgs, absFile, absOut], dirname(absFile), timeoutSec);
      } else if (action === 'pdfinfo') {
        r = await run(resolveBin('pdfinfo'), [...extraArgs, absFile], dirname(absFile), timeoutSec);
      } else {
        const sub = extraArgs[0];
        if (!['info', 'draw', 'extract', 'show', 'pages'].includes(sub)) {
          return { ok: false, error: `mutool subcommand not allowed: ${sub}` };
        }
        r = await run(resolveBin('mutool'), [...extraArgs, absFile], dirname(absFile), timeoutSec);
      }
      return { ok: r.ok, exit_code: r.exit_code, action, file: rel(absFile), output: absOut ? rel(absOut) : null, stdout: r.stdout.slice(0, 12000), stderr: r.stderr.slice(0, 2000) };
    }
    case 'browser_verify': {
      const serveDir = args.serve_dir ? jail(args.serve_dir) : null;
      let url = String(args.url || '').trim();
      if (!serveDir && !/^https?:\/\//i.test(url)) return { ok: false, error: 'url must start with http:// or https:// (or pass serve_dir)' };
      const outAbs = jail(args.out || '.omnibridge/browser_verify.png');
      mkdirSync(dirname(outAbs), { recursive: true });
      const pyBin = existsSync(join(HOME, '.browser-use-env', 'bin', 'python3'))
        ? join(HOME, '.browser-use-env', 'bin', 'python3')
        : resolveBin('python3');
      const cfg = {
        url: url || '/',
        serve_dir: serveDir,
        out: outAbs,
        actions: Array.isArray(args.actions) ? args.actions : [],
        viewport: args.viewport || { width: 1440, height: 900 },
        accessibility: !!args.accessibility,
        wait_until: args.wait_until || 'networkidle',
        timeout_ms: Math.min(Math.max(Number(args.timeout_ms) || 45000, 1000), 120000),
      };
      const pyScript = `
import json, os, threading, functools, http.server
from playwright.sync_api import sync_playwright
cfg = json.loads(os.environ['OMNIBRIDGE_BROWSER_CFG'])
srv = None
target_url = cfg['url']
if cfg.get('serve_dir'):
  handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=cfg['serve_dir'])
  srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
  port = srv.server_address[1]
  threading.Thread(target=srv.serve_forever, daemon=True).start()
  path = target_url if target_url.startswith('/') else '/' + target_url
  target_url = f"http://127.0.0.1:{port}{path}"
msgs, errs = [], []
try:
  with sync_playwright() as p:
    b = p.chromium.launch(channel='chrome')
    pg = b.new_page(viewport=cfg['viewport'])
    pg.on('console', lambda m: msgs.append(f"{m.type}:{m.text}"))
    pg.on('pageerror', lambda e: errs.append(str(e)))
    r = pg.goto(target_url, wait_until=cfg['wait_until'], timeout=cfg['timeout_ms'])
    for a in cfg['actions']:
      t = a.get('type')
      if t == 'click': pg.click(a['selector'], timeout=15000)
      elif t == 'fill': pg.fill(a['selector'], str(a.get('text', '')), timeout=15000)
      elif t == 'press': pg.press(a['selector'], str(a.get('key', 'Enter')), timeout=15000)
      elif t == 'wait': pg.wait_for_timeout(int(a.get('ms', 500)))
      elif t == 'eval': pg.evaluate(str(a.get('script', '')))
    pg.screenshot(path=cfg['out'])
    a11y = pg.accessibility.snapshot() if cfg.get('accessibility') else None
    print(json.dumps({'ok': True, 'status': r.status if r else None, 'title': pg.title(), 'url': pg.url, 'shot': cfg['out'], 'console': msgs[:100], 'page_errors': errs[:50], 'accessibility': a11y}, ensure_ascii=False))
    b.close()
finally:
  if srv: srv.shutdown()
`;
      const r = await new Promise((res) => {
        execFile(pyBin, ['-c', pyScript], {
          cwd: HOME,
          env: { ...EXEC_ENV, OMNIBRIDGE_BROWSER_CFG: JSON.stringify(cfg) },
          timeout: Math.ceil(cfg.timeout_ms / 1000) + 30_000,
          maxBuffer: 8 * 1024 * 1024,
        }, (err, stdout, stderr) => res({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
      });
      if (r.ok) {
        try {
          const parsed = JSON.parse(r.stdout.trim());
          return { ...parsed, shot: rel(outAbs) };
        } catch {}
      }
      return { ok: false, stdout: r.stdout.slice(0, 4000), stderr: r.stderr.slice(0, 2000) };
    }
    case 'desktop_control': {
      const action = String(args.action || '');
      if (action === 'screenshot') {
        const abs = jail(args.path || '.omnibridge/desktop_shot.png');
        mkdirSync(dirname(abs), { recursive: true });
        const r = await run('/usr/sbin/screencapture', ['-x', abs], HOME, 15);
        return r.ok ? { ok: true, path: rel(abs), bytes: statSync(abs).size } : { ok: false, error: r.stderr || r.stdout };
      }
      const cliclick = resolveBin('cliclick');
      if (action === 'click') {
        const x = Number(args.x), y = Number(args.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'x and y numbers required' };
        const prefix = args.button === 'right' ? 'rc' : args.button === 'double' ? 'dc' : 'c';
        const r = await run(cliclick, [`${prefix}:${Math.round(x)},${Math.round(y)}`], HOME, 10);
        return { ok: r.ok, action, x: Math.round(x), y: Math.round(y), stderr: r.stderr };
      }
      if (action === 'move') {
        const x = Number(args.x), y = Number(args.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'x and y numbers required' };
        const r = await run(cliclick, [`m:${Math.round(x)},${Math.round(y)}`], HOME, 10);
        return { ok: r.ok, action, x: Math.round(x), y: Math.round(y), stderr: r.stderr };
      }
      if (action === 'type') {
        const r = await run(cliclick, [`t:${String(args.text || '')}`], HOME, 15);
        return { ok: r.ok, action, stderr: r.stderr };
      }
      if (action === 'key') {
        const r = await run(cliclick, [`kp:${String(args.key || '')}`], HOME, 10);
        return { ok: r.ok, action, stderr: r.stderr };
      }
      if (action === 'hotkey') {
        const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
        if (!keys.length) return { ok: false, error: 'keys array required' };
        const mainKey = keys[keys.length - 1];
        const mods = keys.slice(0, -1).map((m) => `${m} down`).join(', ');
        const script = mods
          ? `tell application "System Events" to keystroke "${mainKey.replace(/"/g, '\\"')}" using {${mods}}`
          : `tell application "System Events" to keystroke "${mainKey.replace(/"/g, '\\"')}"`;
        const r = await run('/usr/bin/osascript', ['-e', script], HOME, 10);
        return { ok: r.ok, action, keys, stderr: r.stderr };
      }
      if (action === 'window_list') {
        const r = await run('/usr/bin/osascript', ['-e', 'tell application "System Events" to get name of every application process whose visible is true'], HOME, 10);
        return { ok: r.ok, windows: r.stdout.split(',').map((s) => s.trim()).filter(Boolean), stderr: r.stderr };
      }
      return { ok: false, error: `unsupported desktop_control action: ${action}` };
    }
    case 'proc_manage': return proc(args);
    default: return { ok: false, error: `unknown native tool ${name}` };
  }
}
function jobView(job, tail = 8000) {
  return {
    ok: true, job_id: job.id, status: job.status, exit_code: job.exit_code,
    started: job.started, ended: job.ended || null,
    stdout: job.stdout.slice(-tail), stderr: job.stderr.slice(-tail),
  };
}
async function searchOne(args) {
  const base = jail(args.path || '.');
  const rgArgs = [];
  const mode = args.output_mode || 'content';
  if (mode === 'files_with_matches') rgArgs.push('-l');
  else if (mode === 'count') rgArgs.push('-c');
  else {
    rgArgs.push('-n', '--max-count', '5');
    if (args.context_lines > 0) rgArgs.push('-C', String(Math.min(Number(args.context_lines) || 0, 10)));
  }
  if (!args.case_sensitive) rgArgs.push('-i');
  if (args.glob) rgArgs.push('-g', args.glob);
  rgArgs.push('--', String(args.pattern), base);
  const r = await run(resolveBin('rg'), rgArgs, HOME, 25);
  const lines = r.stdout.split('\n').filter(Boolean)
    .filter((l) => !SECRET_RE.test(l.split(':')[0]))
    .slice(0, args.max_results || 50)
    .map((l) => l.replace(HOME + '/', ''));
  return { ok: true, pattern: args.pattern, output_mode: mode, matches: lines, count: lines.length };
}
function checkpoints(args) {
  const base = join(STATE, 'checkpoints');
  if (args.action === 'list') {
    let ids = [];
    try { ids = readdirSync(base).sort().reverse().slice(0, args.limit || 20); } catch {}
    return { ok: true, checkpoints: ids.map((id) => readJson(join(base, id, 'meta.json'), { id })) };
  }
  const dir = join(base, String(args.cp_id || ''));
  const meta = readJson(join(dir, 'meta.json'), null);
  if (!meta) return { ok: false, error: 'unknown cp_id' };
  if (args.action === 'diff') {
    return { ok: true, cp_id: meta.id, files: meta.files.map((f) => {
      const cur = existsSync(join(HOME, f)) ? readFileSync(join(HOME, f), 'utf8') : null;
      const old = readFileSync(join(dir, f), 'utf8');
      return { file: f, changed: cur !== old };
    }) };
  }
  if (args.action === 'restore') {
    for (const f of meta.files) {
      const dest = join(HOME, f);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(dir, f), dest);
    }
    return { ok: true, restored: meta.files };
  }
  return { ok: false, error: `unknown action ${args.action}` };
}
function memory(args) {
  const path = join(STATE, 'memory.json');
  const data = readJson(path, { items: [] });
  if (args.action === 'save') {
    const item = { id: randomUUID().slice(0, 8), title: args.title || '', content: args.content || '', scope: args.scope || 'global', kind: args.kind || 'fact', tags: args.tags || [], at: new Date().toISOString() };
    data.items.push(item); writeJson(path, data);
    return { ok: true, item };
  }
  if (args.action === 'search' || args.action === 'get') {
    const q = String(args.query || '').toLowerCase();
    const hits = data.items.filter((i) => !q || JSON.stringify(i).toLowerCase().includes(q));
    return { ok: true, items: hits.slice(-(args.limit || 20)) };
  }
  if (args.action === 'delete') {
    data.items = data.items.filter((i) => i.id !== args.id); writeJson(path, data);
    return { ok: true, deleted: args.id };
  }
  if (args.action === 'stats') return { ok: true, count: data.items.length };
  return { ok: false, error: `unknown action ${args.action}` };
}
function collab(args) {
  const path = join(STATE, 'collab.jsonl');
  ensureState();
  if (args.action === 'post') {
    const post = { id: randomUUID().slice(0, 8), body: args.body || '', scope: args.scope || 'global', kind: args.kind || 'finding', at: new Date().toISOString() };
    appendFileSync(path, JSON.stringify(post) + '\n');
    return { ok: true, post };
  }
  if (['read', 'resume', 'threads', 'blockers', 'leases'].includes(args.action)) {
    let lines = [];
    try { lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch {}
    if (args.action === 'blockers') lines = lines.filter((l) => l.kind === 'blocked');
    return { ok: true, posts: lines.slice(-(args.limit || 30)) };
  }
  return { ok: true, action: args.action, note: 'lease actions are advisory in native mode' };
}
function proc(args) {
  if (args.action === 'start') {
    const id = randomUUID().slice(0, 8);
    const child = spawn('/bin/zsh', ['-lc', String(args.command || '')], { cwd: jail(args.cwd || '.'), env: EXEC_ENV });
    const p = { id, label: args.label || '', command: args.command, status: 'running', out: '', child };
    child.stdout.on('data', (d) => { p.out += d; });
    child.stderr.on('data', (d) => { p.out += d; });
    child.on('close', (code) => { p.status = `exited:${code}`; });
    procs.set(id, p);
    return { ok: true, proc_id: id, status: p.status };
  }
  if (args.action === 'list') return { ok: true, procs: [...procs.values()].map((p) => ({ proc_id: p.id, label: p.label, status: p.status })) };
  const p = procs.get(args.proc_id);
  if (!p) return { ok: false, error: 'unknown proc_id' };
  if (args.action === 'read') {
    const from = args.cursor || 0;
    const text = p.out.slice(from, from + (args.max_chars || 16000));
    return { ok: true, proc_id: p.id, status: p.status, text, cursor: from + text.length };
  }
  if (args.action === 'write') { p.child.stdin.write(String(args.input || '')); return { ok: true, proc_id: p.id }; }
  if (args.action === 'stop') { try { p.child.kill('SIGTERM'); } catch {} p.status = 'stopped'; return { ok: true, proc_id: p.id, status: p.status }; }
  return { ok: false, error: `unknown action ${args.action}` };
}
