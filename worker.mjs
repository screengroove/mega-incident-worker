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
  const spec = JSON.parse(process.env.LOOKUP_SPEC);

  async function call(name, args) {
    const response = await rpc('tools/call', { name, arguments: args });
    if (response.isError) throw new Error('Course declined ' + name);
    return response.structuredContent ?? JSON.parse(response.content[0].text);
  }
  function shape(data) {
    return Object.fromEntries(Object.entries(data).map(([key, val]) => [
      key, Array.isArray(val) ? ['array', Object.keys(val[0] ?? {})]
        : val && typeof val === 'object' ? Object.keys(val) : typeof val
    ]));
  }
  const hits = await call('search', { query: spec.query, scope: spec.scope });
  const entries = Object.values(hits).find(Array.isArray) || [];
  const candidates = entries.filter(entry =>
    Object.values(entry).some(value => typeof value === 'string'
      && value.toLowerCase().includes(spec.query.toLowerCase()))
  );
  if (candidates.length !== 1 || !candidates[0].id || !hits.step)
    return { failure: 'Expected one matching incident', shape: shape(hits), matches: candidates.length };
  const detail = await call('read', {
    id: candidates[0].id, fields: spec.fields, step: hits.step
  });
  const data = [detail, ...Object.values(detail)].find(node =>
    node && typeof node === 'object' && spec.fields.every(field => Object.hasOwn(node, field))
  );
  if (!data || !detail.step) return { failure: 'Unexpected record format', shape: shape(detail) };
  const text = spec.fields.map(field => field + ': ' + data[field]).join('\n');
  const clean = await call('redact', { text, step: detail.step });
  const redacted = clean.text ?? clean.redacted;
  if (typeof redacted !== 'string' || !clean.step)
    return { failure: 'Unexpected redaction format', shape: shape(clean) };
  const response = await call('submit', {
    result: redacted, step: clean.step, skillVersion: spec.skillVersion
  });
  if (typeof response.receipt !== 'string')
    return { failure: 'Missing course receipt', shape: shape(response) };
  return { receipt: response.receipt, result: redacted };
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
