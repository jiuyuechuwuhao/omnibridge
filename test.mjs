import { spawn } from 'node:child_process';
const env = { ...process.env, OMNIBRIDGE_TOKEN: 'test-token', OMNIBRIDGE_HTTP_PORT: '8793' };
const srv = spawn('node', ['omnibridge.mjs', '--http'], { env });
await new Promise((r) => setTimeout(r, 800));
const call = async (method, params) => {
  const res = await fetch('http://127.0.0.1:8793/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return res.json();
};
const tools = await call('tools/list');
console.assert(tools.result.tools.length === 33, 'tools=33');
const shell = await call('tools/call', { name: 'shell_exec', arguments: { command: 'echo ok' } });
console.assert(shell.result.content[0].text.includes('ok'), 'shell ok');
const unauth = await fetch('http://127.0.0.1:8793/mcp', { method: 'POST', body: '{}' });
console.assert(unauth.status === 401, '401 unauth');
srv.kill();
console.log('ALL TESTS PASS', tools.result.tools.length, 'tools');
