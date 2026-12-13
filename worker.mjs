import { spawnSync } from 'node:child_process';

const endpoint = process.env.COURSE_JOB_URL;
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
let nextId = 0;
async function rpc(method, params, notify = false) {
  const body = { jsonrpc: '2.0', method, params };
  if (!notify) body.id = ++nextId;
  const response = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'error'
  });
  const session = response.headers.get('mcp-session-id');
  if (session) headers['mcp-session-id'] = session;
  if (!response.ok) throw new Error('HTTP ' + response.status + ' during ' + method);
  if (notify) return;
  const wire = await response.text();
  const isStream = response.headers.get('content-type')?.includes('text/event-stream');
  const frames = isStream ? wire.split(/\r?\n/).filter(s => s.startsWith('data:')).map(s => s.slice(5)) : [wire];
  const frame = frames.map(JSON.parse).find(r => r.id === body.id);
  if (!frame || frame.error) throw new Error('RPC failure during ' + method);
  return frame.result;
}

async function run() {
  const negotiated = await rpc('initialize', {
    protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'incident-lookup-worker', version: '1.0' }
  });
  headers['mcp-protocol-version'] = negotiated.protocolVersion;
  await rpc('notifications/initialized', {}, true);
  const catalog = await rpc('tools/list', {});
  if (process.env.OPERATION === 'discover') return catalog.tools.map(t => ({
    name: t.name, inputSchema: t.inputSchema, description: t.description
  }));
  throw new Error('Solver is not configured.');
}

let result;
try {
  result = await run();
} catch (e) {
  // The course URL and responses are private, so diagnostics also go to the recipient only.
  result = { failure: e.message };
}
const sealed = spawnSync('openssl', [
  'cms', '-encrypt', '-aes-256-cbc', '-binary', '-outform', 'DER',
  '-out', 'sealed-result.bin', 'recipient.pem'
], { input: JSON.stringify(result) });
if (sealed.status !== 0) process.exit(1);
