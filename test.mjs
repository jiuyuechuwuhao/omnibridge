import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const env = { ...process.env, OMNIBRIDGE_TOKEN: 'test-token', OMNIBRIDGE_HTTP_PORT: '8793' };
const srv = spawn('node', ['omnibridge.mjs', '--http'], { env });
const tmpDir = join(homedir(), '.omnibridge', '_test_tmp');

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
  assert.equal(health.version, '2.3.0');
  assert.equal(health.tool_count, 39);

  const tools = await call('tools/list');
  const names = new Set(tools.result.tools.map((t) => t.name));
  assert.equal(tools.result.tools.length, 39, `expected 39 tools, got ${tools.result.tools.length}`);
  for (const req of ['feishu_cli', 'gh_cli', 'office_cli', 'doc_convert', 'pdf_tool']) {
    assert.ok(names.has(req), `missing tool ${req}`);
  }

  const shell = await call('tools/call', { name: 'shell_exec', arguments: { command: 'echo ok' } });
  assert.ok(shell.result.content[0].text.includes('ok'), 'shell ok');

  const unauth = await fetch('http://127.0.0.1:8793/mcp', { method: 'POST', body: '{}' });
  assert.equal(unauth.status, 401, '401 unauth');

  // Negative security checks
  const negs = [
    ['gh_cli', { command: 'auth', args: ['token'] }],
    ['feishu_cli', { domain: 'evil_domain' }],
    ['office_cli', { command: 'rm_rf' }],
    ['doc_convert', { engine: 'pandoc', input: '/etc/passwd' }],
    ['pdf_tool', { action: 'evil_action', file: '~/.omnibridge/token' }],
  ];
  for (const [name, args] of negs) {
    const r = await call('tools/call', { name, arguments: args });
    assert.ok(r.result?.isError === true || Boolean(r.error), `expected negative block for ${name}`);
  }

  // Positive real CLI checks
  mkdirSync(tmpDir, { recursive: true });
  const mdPath = join(tmpDir, 'sample.md');
  const docxPath = join(tmpDir, 'sample.docx');
  writeFileSync(mdPath, '# OmniBridge Smoke\n\nHello P0 tools.\n');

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

  console.log('ALL TESTS PASS', tools.result.tools.length, 'tools');
} finally {
  srv.kill();
  rmSync(tmpDir, { recursive: true, force: true });
}
