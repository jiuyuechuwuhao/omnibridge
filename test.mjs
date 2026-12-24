import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const tmpDir = join(homedir(), '.omnibridge', '_test_tmp');
mkdirSync(tmpDir, { recursive: true });
const oauthClientFile = join(tmpDir, 'oauth_client.json');
const oauthTokensFile = join(tmpDir, 'oauth_tokens.json');
const oauthClient = { client_id: 'test-client-id', client_secret: 'test-client-secret' };
writeFileSync(oauthClientFile, JSON.stringify(oauthClient));

const env = { ...process.env, OMNIBRIDGE_TOKEN: 'test-token', OMNIBRIDGE_HTTP_PORT: '8793', OMNIBRIDGE_OAUTH_CLIENT_FILE: oauthClientFile, OMNIBRIDGE_OAUTH_TOKENS_FILE: oauthTokensFile };
let srv = spawn('node', ['omnibridge.mjs', '--http'], { env });

try {
  await new Promise((r) => setTimeout(r, 800));

  const call = async (method, params) => {
    const res = await fetch('http://127.0.0.1:8793/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json();
  };

  const healthRes = await fetch('http://127.0.0.1:8793/health');
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.version, '2.8.1');
  assert.equal(health.tool_count, 76);

  const spec = await call('tools/call', { name: 'workspace_spec', arguments: {} });
  const specData = JSON.parse(spec.result.content[0].text);
  assert.equal(specData.tools.length, 76, `workspace_spec expected 76 tools, got ${specData.tools.length}`);
  assert.ok(specData.path_conventions?.obsidian, 'workspace_spec includes path_conventions');

  const listRes = await call('tools/call', { name: 'files_list', arguments: { path: '.agents/mcp/omnibridge', depth: 1 } });
  const listData = JSON.parse(listRes.result.content[0].text);
  const pkgEntry = listData.entries.find((e) => e.path.endsWith('package.json'));
  assert.ok(pkgEntry && typeof pkgEntry.size === 'number' && typeof pkgEntry.mtime === 'string', 'files_list includes size and mtime');

  const globRes = await call('tools/call', { name: 'files_glob', arguments: { path: '.agents/mcp/omnibridge', pattern: '*.mjs' } });
  const globData = JSON.parse(globRes.result.content[0].text);
  assert.ok(globData.matches.some((m) => m.endsWith('omnibridge.mjs')), 'files_glob matches omnibridge.mjs');

  const symRead = await call('tools/call', { name: 'files_read', arguments: { path: '.agents/mcp/omnibridge/omnibridge.mjs', symbol: 'loadToken', end_line: 30 } });
  const symData = JSON.parse(symRead.result.content[0].text);
  assert.equal(symData.ok, true);
  assert.ok(symData.content.includes('function loadToken'), 'files_read symbol lookup works');

  const offRead = await call('tools/call', { name: 'files_read', arguments: { path: '.agents/mcp/omnibridge/omnibridge.mjs', offset: 13, limit: 3, line_numbers: true } });
  const offData = JSON.parse(offRead.result.content[0].text);
  assert.equal(offData.ok, true);
  assert.ok(offData.content.startsWith('L13:'), `files_read offset=13 should start at L13, got: ${offData.content.slice(0, 20)}`);

  const emptyPatch = await call('tools/call', { name: 'files_patch', arguments: { path: '.agents/mcp/omnibridge/package.json', edits: [] } });
  assert.equal(emptyPatch.result.isError, true, 'files_patch empty edits must fail');
  const missPatch = await call('tools/call', { name: 'files_patch', arguments: { path: '.agents/mcp/omnibridge/package.json', edits: [{ target: '__NO_SUCH_TARGET__', replacement: 'x' }] } });
  assert.equal(missPatch.result.isError, true, 'files_patch missing target must fail');

  const searchFiles = await call('tools/call', { name: 'files_search', arguments: { path: '.agents/mcp/omnibridge', pattern: 'VERSION', output_mode: 'files_with_matches' } });
  const searchFilesData = JSON.parse(searchFiles.result.content[0].text);
  assert.ok(searchFilesData.matches.some((m) => m.endsWith('omnibridge.mjs')), 'files_search files_with_matches works');

  const searchCtx = await call('tools/call', { name: 'files_search', arguments: { path: '.agents/mcp/omnibridge', pattern: 'const VERSION', context_lines: 1 } });
  const searchCtxData = JSON.parse(searchCtx.result.content[0].text);
  assert.ok(searchCtxData.matches.length >= 2, 'files_search context_lines works');

  const tools = await call('tools/list');
  const names = new Set(tools.result.tools.map((t) => t.name));
  assert.equal(tools.result.tools.length, 76, `expected 76 tools, got ${tools.result.tools.length}`);
  for (const req of ['feishu_cli', 'gh_cli', 'office_cli', 'doc_convert', 'pdf_tool', 'obsidian_write', 'obsidian_patch', 'batch_call', 'browser_verify', 'desktop_control', 'web_read', 'search_content', 'search_files', 'obsidian_audit', 'selftest', 'cli_registry', 'shortcuts_list', 'window_manage', 'image_convert', 'system_status', 'net_diag']) {
    assert.ok(names.has(req), `missing tool ${req}`);
  }

  const shell = await call('tools/call', { name: 'shell_exec', arguments: { command: 'echo ok' } });
  assert.ok(shell.result.content[0].text.includes('ok'), 'shell ok');

  const unauth = await fetch('http://127.0.0.1:8793/mcp', { method: 'POST', body: '{}' });
  assert.equal(unauth.status, 401, '401 unauth');
  assert.ok(unauth.headers.get('www-authenticate')?.includes('resource_metadata='), '401 includes WWW-Authenticate resource_metadata');

  // OAuth 2.0 + PKCE S256 full flow
  const metaRes = await fetch('http://127.0.0.1:8793/omnibridge/.well-known/oauth-authorization-server');
  assert.equal(metaRes.status, 200, 'oauth metadata 200');
  const meta = await metaRes.json();
  assert.ok(meta.authorization_endpoint.endsWith('/oauth/authorize'), 'meta authorization_endpoint');
  assert.ok(meta.token_endpoint.endsWith('/oauth/token'), 'meta token_endpoint');

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = 'https://quick.aws.com/oauth/callback';

  // ChatGPT Web OAuth redirect_uri whitelist & evil domain block
  const chatgptRedirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const cgAuthz = await fetch('http://127.0.0.1:8793/omnibridge/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code', client_id: oauthClient.client_id, redirect_uri: chatgptRedirect,
      state: 'cg1', code_challenge: challenge, code_challenge_method: 'S256', token: 'test-token',
    }),
    redirect: 'manual',
  });
  assert.equal(cgAuthz.status, 302, 'ChatGPT redirect_uri allowed');
  const evilAuthz = await fetch('http://127.0.0.1:8793/omnibridge/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code', client_id: oauthClient.client_id, redirect_uri: 'https://evil.com/cb',
      state: 'ev1', code_challenge: challenge, code_challenge_method: 'S256', token: 'test-token',
    }),
    redirect: 'manual',
  });
  assert.equal(evilAuthz.status, 400, 'evil redirect_uri blocked');

  // Negative 1: authorize without valid OmniBridge token must fail (403)
  const badAuthz = await fetch('http://127.0.0.1:8793/omnibridge/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code', client_id: oauthClient.client_id, redirect_uri: redirectUri,
      state: 'st1', code_challenge: challenge, code_challenge_method: 'S256', token: 'wrong-token',
    }),
    redirect: 'manual',
  });
  assert.equal(badAuthz.status, 403, 'authorize rejects wrong token');

  // Valid authorize -> 302 with code
  const goodAuthz = await fetch('http://127.0.0.1:8793/omnibridge/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code', client_id: oauthClient.client_id, redirect_uri: redirectUri,
      state: 'st1', code_challenge: challenge, code_challenge_method: 'S256', token: 'test-token',
    }),
    redirect: 'manual',
  });
  assert.equal(goodAuthz.status, 302, 'authorize redirects with code');
  const code = new URL(goodAuthz.headers.get('location')).searchParams.get('code');
  assert.ok(code, 'authorization code issued');

  // Negative 2: wrong client_secret -> 401
  const badSecret = await fetch('http://127.0.0.1:8793/omnibridge/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: oauthClient.client_id, client_secret: 'wrong-secret', code_verifier: verifier,
    }),
  });
  assert.equal(badSecret.status, 401, 'token rejects wrong client_secret');

  // Re-issue code (previous code was consumed/invalidated or issue fresh for PKCE test)
  const goodAuthz2 = await fetch('http://127.0.0.1:8793/omnibridge/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code', client_id: oauthClient.client_id, redirect_uri: redirectUri,
      state: 'st2', code_challenge: challenge, code_challenge_method: 'S256', token: 'test-token',
    }),
    redirect: 'manual',
  });
  const code2 = new URL(goodAuthz2.headers.get('location')).searchParams.get('code');

  // Negative 3: wrong PKCE code_verifier -> 400
  const badPkce = await fetch('http://127.0.0.1:8793/omnibridge/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: code2, redirect_uri: redirectUri,
      client_id: oauthClient.client_id, client_secret: oauthClient.client_secret, code_verifier: 'wrong-verifier',
    }),
  });
  assert.equal(badPkce.status, 400, 'token rejects wrong PKCE verifier');

  // Valid flow: issue code3 -> exchange for access_token -> call tools/list
  const goodAuthz3 = await fetch('http://127.0.0.1:8793/omnibridge/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code', client_id: oauthClient.client_id, redirect_uri: redirectUri,
      state: 'st3', code_challenge: challenge, code_challenge_method: 'S256', token: 'test-token',
    }),
    redirect: 'manual',
  });
  const code3 = new URL(goodAuthz3.headers.get('location')).searchParams.get('code');
  const tokRes = await fetch('http://127.0.0.1:8793/omnibridge/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: code3, redirect_uri: redirectUri,
      client_id: oauthClient.client_id, client_secret: oauthClient.client_secret, code_verifier: verifier,
    }),
  });
  assert.equal(tokRes.status, 200, 'token exchange 200');
  const tokData = await tokRes.json();
  assert.ok(tokData.access_token, 'access_token issued');
  assert.ok(tokData.refresh_token, 'refresh_token issued');

  // Refresh token flow
  const refRes = await fetch('http://127.0.0.1:8793/omnibridge/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: tokData.refresh_token,
      client_id: oauthClient.client_id, client_secret: oauthClient.client_secret,
    }),
  });
  assert.equal(refRes.status, 200, 'refresh_token exchange 200');
  const refData = await refRes.json();
  assert.ok(refData.access_token && refData.refresh_token, 'refreshed tokens issued');

  const oauthListRes = await fetch('http://127.0.0.1:8793/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${refData.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
  });
  const oauthList = await oauthListRes.json();
  assert.equal(oauthList.result.tools.length, 76, 'OAuth access_token tools/list returns 76');

  // Restart persistence check: kill srv, respawn with same oauthTokensFile, verify token still works
  srv.kill();
  await new Promise((r) => setTimeout(r, 400));
  srv = spawn('node', ['omnibridge.mjs', '--http'], { env });
  await new Promise((r) => setTimeout(r, 800));
  const persistRes = await fetch('http://127.0.0.1:8793/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${refData.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
  });
  const persistList = await persistRes.json();
  assert.equal(persistList.result.tools.length, 76, 'OAuth access_token persists across server restart');

  // v2.7.0 P0-P2 + selftest checks
  const sc = await call('tools/call', { name: 'search_content', arguments: { path: '.agents/mcp/omnibridge', pattern: 'VERSION', max_results: 5 } });
  assert.ok(JSON.parse(sc.result.content[0].text).count > 0, 'search_content works');
  const sf = await call('tools/call', { name: 'search_files', arguments: { path: '.agents/mcp/omnibridge', pattern: 'omnibridge', max_depth: 1 } });
  assert.ok(JSON.parse(sf.result.content[0].text).count > 0, 'search_files works');
  const gl = await call('tools/call', { name: 'git_log', arguments: { repo: '.agents/mcp/omnibridge', limit: 2 } });
  assert.ok(JSON.parse(gl.result.content[0].text).commits.length > 0, 'git_log works');
  const cr = await call('tools/call', { name: 'cli_registry', arguments: {} });
  assert.ok(JSON.parse(cr.result.content[0].text).count > 0, 'cli_registry works');
  const st = await call('tools/call', { name: 'selftest', arguments: { concurrency: 6 } });
  const stData = JSON.parse(st.result.content[0].text);
  assert.equal(stData.ok, true, 'selftest ok');
  assert.equal(stData.mismatches, 0, 'selftest 0 mismatches');

  const sl = await call('tools/call', { name: 'shortcuts_list', arguments: {} });
  assert.equal(sl.result.isError, false, 'shortcuts_list ok');
  const wm = await call('tools/call', { name: 'window_manage', arguments: { action: 'list' } });
  assert.equal(wm.result.isError, false, 'window_manage list ok');
  const ss = await call('tools/call', { name: 'system_status', arguments: {} });
  assert.equal(ss.result.isError, false, 'system_status ok');
  const nd = await call('tools/call', { name: 'net_diag', arguments: { host: '127.0.0.1', port: 8793 } });
  assert.equal(JSON.parse(nd.result.content[0].text).probe.reachable, true, 'net_diag probe ok');
  const pl = await call('tools/call', { name: 'process_list', arguments: { filter: 'omnibridge' } });
  const plData = JSON.parse(pl.result.content[0].text);
  assert.ok(plData.count > 0 && plData.processes.every((p) => p.toLowerCase().includes('omnibridge')), 'process_list filter works');

  // clipboard_write -> clipboard_read
  const cw = await call('tools/call', { name: 'clipboard_write', arguments: { text: 'omnibridge_clip_test_123' } });
  assert.equal(cw.result.isError, false, 'clipboard_write ok');
  const cr2 = await call('tools/call', { name: 'clipboard_read', arguments: {} });
  assert.equal(JSON.parse(cr2.result.content[0].text).text, 'omnibridge_clip_test_123', 'clipboard_read matches clipboard_write');

  // image_convert (jpg -> jpeg) & image_resize (non-destructive default output)
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAADklEQVQI12NgQAX/GRgAAXgBAQ2P5L0AAAAASUVORK5CYII=', 'base64');
  writeFileSync(join(tmpDir, 'tiny.png'), pngBuf);
  const ic = await call('tools/call', { name: 'image_convert', arguments: { file: '.omnibridge/_test_tmp/tiny.png', format: 'jpg' } });
  assert.equal(ic.result.isError, false, 'image_convert jpg ok');
  assert.ok(existsSync(join(tmpDir, 'tiny.jpg')), 'tiny.jpg created');
  const ir = await call('tools/call', { name: 'image_resize', arguments: { file: '.omnibridge/_test_tmp/tiny.png', max_dim: 2 } });
  assert.equal(ir.result.isError, false, 'image_resize ok');
  assert.ok(existsSync(join(tmpDir, 'tiny_resized.png')), 'tiny_resized.png created without overwriting tiny.png');

  const ax = await call('tools/call', { name: 'ax_snapshot', arguments: { app: 'Muse', max_nodes: 10 } });
  const axData = JSON.parse(ax.result.content[0].text);
  assert.equal(axData.ok, true, 'ax_snapshot Muse ok');
  assert.ok(axData.count > 0, 'ax_snapshot returned AX nodes');

  const al = await call('tools/call', { name: 'audit_log', arguments: { limit: 5 } });
  const alData = JSON.parse(al.result.content[0].text);
  assert.equal(alData.ok, true, 'audit_log ok');
  assert.ok(alData.count > 0 && alData.records[0].client && typeof alData.records[0].elapsed_ms === 'number', 'audit_log has client & elapsed_ms');

  // Concurrent HTTP requests isolation check (4 parallel requests with distinct IDs)
  const conc = await Promise.all([101, 102, 103, 104].map((rid) =>
    fetch('http://127.0.0.1:8793/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: rid, method: 'tools/call', params: { name: 'shell_exec', arguments: { command: `sleep 0.1 && echo conc_${rid}` } } }),
    }).then((r) => r.json())
  ));
  for (const [idx, rid] of [101, 102, 103, 104].entries()) {
    assert.equal(conc[idx].id, rid, `concurrent response id mismatch for ${rid}`);
    assert.ok(conc[idx].result.content[0].text.includes(`conc_${rid}`), `concurrent response payload mismatch for ${rid}`);
  }

  // desktop_control window_list smoke check
  const winRes = await call('tools/call', { name: 'desktop_control', arguments: { action: 'window_list' } });
  assert.equal(winRes.result.isError, false, 'desktop_control window_list ok');

  // Negative security checks
  const negs = [
    ['gh_cli', { command: 'auth', args: ['token'] }],
    ['feishu_cli', { domain: 'evil_domain' }],
    ['office_cli', { command: 'rm_rf' }],
    ['doc_convert', { engine: 'pandoc', input: '/etc/passwd' }],
    ['pdf_tool', { action: 'evil_action', file: '~/.omnibridge/token' }],
    ['obsidian_read', { path: '../../.ssh/id_rsa' }],
    ['obsidian_write', { path: '../../.ssh/test.md', content: 'x' }],
    ['batch_call', { calls: [{ name: 'batch_call', arguments: { calls: [] } }] }],
    ['exec_tool', { tool: 'rm_rf' }],
    ['browser_verify', { url: 'file:///etc/passwd' }],
    ['desktop_control', { action: 'evil_action' }],
  ];
  for (const [name, args] of negs) {
    const r = await call('tools/call', { name, arguments: args });
    assert.ok(r.result?.isError === true || Boolean(r.error), `expected negative block for ${name}`);
  }

  // Positive real CLI checks & patch rollback / empty dir delete
  mkdirSync(join(tmpDir, 'empty_sub'), { recursive: true });
  const rDelDir = await call('tools/call', {
    name: 'files_delete',
    arguments: { path: '.omnibridge/_test_tmp/empty_sub', allow_empty_dir: true },
  });
  assert.equal(rDelDir.result.isError, false, 'files_delete allow_empty_dir ok');
  assert.equal(existsSync(join(tmpDir, 'empty_sub')), false, 'empty_sub removed');

  const mdPath = join(tmpDir, 'sample.md');
  const docxPath = join(tmpDir, 'sample.docx');
  writeFileSync(mdPath, '# OmniBridge Smoke\n\nHello P0 tools.\n');

  const rPatchFail = await call('tools/call', {
    name: 'files_patch',
    arguments: {
      path: '.omnibridge/_test_tmp/sample.md',
      edits: [{ target: 'Hello P0 tools.', replacement: 'BROKEN' }],
      verify: 'false',
      rollback_on_fail: true,
    },
  });
  assert.equal(rPatchFail.result.isError, true, 'files_patch verify failure returns error');
  assert.ok(JSON.parse(rPatchFail.result.content[0].text).rolled_back, 'files_patch rolled back');
  const rReadAfter = await call('tools/call', { name: 'files_read', arguments: { path: '.omnibridge/_test_tmp/sample.md' } });
  assert.ok(rReadAfter.result.content[0].text.includes('Hello P0 tools.'), 'rollback restored original text');

  const rPandoc = await call('tools/call', {
    name: 'doc_convert',
    arguments: { engine: 'pandoc', input: '.omnibridge/_test_tmp/sample.md', output: '.omnibridge/_test_tmp/sample.docx' },
  });
  assert.equal(rPandoc.result.isError, false, `pandoc failed: ${rPandoc.result.content[0].text}`);
  assert.ok(existsSync(docxPath), 'sample.docx created');

  const rSoffice = await call('tools/call', {
    name: 'doc_convert',
    arguments: { engine: 'soffice_pdf', input: '.omnibridge/_test_tmp/sample.docx', output: '.omnibridge/_test_tmp' },
  });
  assert.equal(rSoffice.result.isError, false, `soffice_pdf failed: ${rSoffice.result.content[0].text}`);
  const pdfPath = join(tmpDir, 'sample.pdf');
  assert.ok(existsSync(pdfPath), 'sample.pdf created');

  const rPdfInfo = await call('tools/call', {
    name: 'pdf_tool',
    arguments: { action: 'pdfinfo', file: '.omnibridge/_test_tmp/sample.pdf' },
  });
  assert.equal(rPdfInfo.result.isError, false, 'pdfinfo ok');
  assert.ok(rPdfInfo.result.content[0].text.includes('Pages:'), 'pdfinfo has Pages');

  const rLite = await call('tools/call', {
    name: 'pdf_tool',
    arguments: { action: 'liteparse_parse', file: '.omnibridge/_test_tmp/sample.pdf', args: ['--no-ocr', '-q'] },
  });
  assert.equal(rLite.result.isError, false, `liteparse failed: ${rLite.result.content[0].text}`);
  assert.ok(rLite.result.content[0].text.includes('OmniBridge Smoke'), 'liteparse extracted text');

  const rGh = await call('tools/call', { name: 'gh_cli', arguments: { command: 'auth', args: ['status'] } });
  assert.equal(rGh.result.isError, false, `gh_cli failed: ${rGh.result.content[0].text}`);

  const rFeishu = await call('tools/call', { name: 'feishu_cli', arguments: { domain: 'docs', args: ['--help'] } });
  assert.equal(rFeishu.result.isError, false, `feishu_cli failed: ${rFeishu.result.content[0].text}`);

  const rOffice = await call('tools/call', { name: 'office_cli', arguments: { command: 'help' } });
  assert.equal(rOffice.result.isError, false, `office_cli failed: ${rOffice.result.content[0].text}`);

  // Obsidian write -> patch -> read -> cleanup
  const obsRel = '科研与教学/_omnibridge_test_tmp.md';
  const obsAbs = join(homedir(), 'Obsidian', obsRel);
  try {
    const rObsW = await call('tools/call', { name: 'obsidian_write', arguments: { path: obsRel, content: '# Test\n\nline one\n', overwrite: true } });
    assert.equal(rObsW.result.isError, false, 'obsidian_write ok');
    const wData = JSON.parse(rObsW.result.content[0].text);
    assert.ok(wData.bytes > 0 && wData.mtime && wData.sha256, 'obsidian_write metadata ok');

    const rObsP = await call('tools/call', { name: 'obsidian_patch', arguments: { path: obsRel, edits: [{ target: 'line one', replacement: 'line two' }] } });
    assert.equal(rObsP.result.isError, false, 'obsidian_patch ok');
    const pData = JSON.parse(rObsP.result.content[0].text);

    const rObsR = await call('tools/call', { name: 'obsidian_read', arguments: { path: obsRel, start_line: 1, end_line: 20 } });
    assert.equal(rObsR.result.isError, false, 'obsidian_read ok');
    const rData = JSON.parse(rObsR.result.content[0].text);
    assert.ok(rData.content.includes('line two'), 'obsidian_read reflects patch');
    assert.equal(rData.sha256, pData.sha256, 'obsidian_read sha256 matches obsidian_patch');
    assert.equal(rData.bytes, pData.bytes, 'obsidian_read bytes matches obsidian_patch');
  } finally {
    rmSync(obsAbs, { force: true });
  }

  // job_submit -> job_status -> job_list
  const rJob = await call('tools/call', { name: 'job_submit', arguments: { tool: 'shell', args: ['echo job_ok && sleep 1 && echo job_done'], wait_sec: 3 } });
  assert.equal(rJob.result.isError, false, 'job_submit ok');
  const jobId = JSON.parse(rJob.result.content[0].text).job_id;
  const rJobStat = await call('tools/call', { name: 'job_status', arguments: { job_id: jobId } });
  const statData = JSON.parse(rJobStat.result.content[0].text);
  assert.equal(statData.status, 'done', `expected job done, got ${statData.status}`);
  assert.ok(statData.stdout.includes('job_done'), 'job_status stdout has job_done');
  const rJobList = await call('tools/call', { name: 'job_list', arguments: { limit: 5 } });
  assert.ok(JSON.parse(rJobList.result.content[0].text).jobs.some((j) => j.job_id === jobId), 'job_list includes submitted job');

  // batch_call
  const rBatch = await call('tools/call', {
    name: 'batch_call',
    arguments: {
      parallel: true,
      calls: [
        { name: 'files_list', arguments: { path: '.agents/mcp/omnibridge', depth: 1 } },
        { name: 'workspace_spec', arguments: {} },
      ],
    },
  });
  assert.equal(rBatch.result.isError, false, 'batch_call ok');
  const bData = JSON.parse(rBatch.result.content[0].text);
  assert.equal(bData.count, 2);
  assert.equal(bData.failed, 0);

  console.log('ALL TESTS PASS', tools.result.tools.length, 'tools');
} finally {
  srv.kill();
  rmSync(tmpDir, { recursive: true, force: true });
}
