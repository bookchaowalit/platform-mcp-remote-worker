import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFileSync } from 'node:fs';
import { CELL_HOSTS, GATEWAY_ORIGIN, IDENTITY_ORIGIN, KNOWLEDGE_HOSTS, PLATFORM_CELLS, cellBase, documentPage, cellPath, cellUrl, handleRequest, resetPlatformTokens, type Env } from '../src/worker.js';

const token = 'local-test-bearer-with-sufficient-entropy';
const url = 'https://mcp.example.com/mcp';
const env: Env = { MCP_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'), PUBLIC_ORIGIN: 'https://mcp.example.com' };
const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
function request(body: unknown = rpc, headers: Record<string, string> = {}, target = url): Request {
  return new Request(target, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}
const unavailable: typeof fetch = async () => { throw new Error('private upstream error that must not escape'); };
async function clientFor(config: Env = env, upstream: typeof fetch = unavailable) {
  const calls: Request[] = [];
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      const response = await handleRequest(req, { ...config }, upstream);
      assert.equal(response.headers.has('mcp-session-id'), false);
      assert.equal(response.headers.has('access-control-allow-origin'), false);
      return response;
    },
  });
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport, calls };
}
type ToolOutput = { isError?: boolean; structuredContent?: Record<string, unknown>; content?: unknown };
async function call(name: string, config: Env = env, upstream: typeof fetch = unavailable, args: Record<string, unknown> = {}) {
  const { client } = await clientFor(config, upstream);
  try { return await client.callTool({ name, arguments: args }) as ToolOutput; }
  finally { await client.close(); }
}

test('health discloses only readiness of authentication configuration', async () => {
  const health = new Request('https://mcp.example.com/healthz');
  assert.equal((await handleRequest(health, {})).status, 503);
  assert.equal((await handleRequest(health, { ...env, PUBLIC_ORIGIN: undefined })).status, 503);
  const response = await handleRequest(health, env);
  assert.deepEqual(await response.json(), { status: 'ok' });
});

test('auth fails closed and uses fixed errors', async () => {
  assert.equal((await handleRequest(request(), {})).status, 503);
  assert.equal((await handleRequest(request(), { ...env, PUBLIC_ORIGIN: undefined })).status, 503);
  for (const authorization of ['', 'Bearer incorrect-test-token', 'Basic abc']) {
    const result = await handleRequest(request(rpc, { Authorization: authorization }), env);
    assert.equal(result.status, 401);
    assert.deepEqual(await result.json(), { error: 'unauthorized' });
  }
});

test('host and browser origin are validated before SDK routing', async () => {
  assert.equal((await handleRequest(request(rpc, {}, 'https://evil.example.com/mcp'), env)).status, 403);
  assert.equal((await handleRequest(request(rpc, { Host: 'evil.example.com' }), env)).status, 403);
  assert.equal((await handleRequest(request(rpc, { Origin: 'https://app.example.com' }), env)).status, 403);
  const allowed = { ...env, ALLOWED_ORIGINS: 'https://app.example.com' };
  assert.equal((await handleRequest(request(rpc, { Origin: 'https://app.example.com' }), allowed)).status, 200);
  assert.equal((await handleRequest(request(rpc, { Origin: 'null' }), allowed)).status, 403);
  assert.equal((await handleRequest(request(rpc, { Origin: 'https://app.example.com/evil' }), allowed)).status, 403);
});

test('rejects malformed JSON, SDK protocol errors, unsupported content and streamed oversized input', async () => {
  const malformed = await handleRequest(request('{'), env);
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'invalid_json' });
  assert.equal((await handleRequest(request('null'), env)).status, 400);
  assert.equal((await handleRequest(request(rpc, { 'Content-Type': 'text/plain' }), env)).status, 415);
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode(' '.repeat(32768)));
    controller.enqueue(new TextEncoder().encode(' '.repeat(32769)));
    controller.close();
  } });
  const init: RequestInit & { duplex: string } = { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: stream, duplex: 'half' };
  assert.equal((await handleRequest(new Request(url, init), env)).status, 413);
});

test('real SDK initializes, lists the five read-only tools plus the cell hub, and calls across fresh transports', async () => {
  for (let index = 0; index < 2; index++) {
    const { client, transport, calls } = await clientFor();
    try {
      assert.equal(transport.sessionId, undefined);
      const result = await client.listTools();
      assert.deepEqual(result.tools.map(tool => tool.name).sort(), ['list_remote_services', 'check_remote_services', 'get_ai_status', 'get_agency_workspace', 'get_income_workspace', 'list_cells', 'describe_cell', 'call_cell', 'ask_ai_answer', 'knowledge_search', 'knowledge_list', 'knowledge_get', 'knowledge_note'].sort());
      for (const tool of result.tools) {
        assert.equal(tool.annotations?.readOnlyHint, tool.name !== 'call_cell' && tool.name !== 'ask_ai_answer' && tool.name !== 'knowledge_note');
        assert.equal(tool.annotations?.destructiveHint, tool.name === 'call_cell');
      }
      const method = (result.tools.find(tool => tool.name === 'call_cell')?.inputSchema.properties as Record<string, { enum?: string[] }>).method;
      assert.deepEqual(method.enum, ['GET', 'POST', 'PATCH', 'PUT']);
      const listed = await client.callTool({ name: 'list_remote_services', arguments: {} });
      const services = (listed.structuredContent as { services: Record<string, unknown>[] }).services;
      assert.equal(services.length, 3);
      assert.equal(services[0].availability, 'not_checked');
      assert.equal(services[0].read_token_configured, false);
      assert.ok(calls.length >= 4);
      assert.ok(calls.every(req => !req.headers.has('mcp-session-id')));
    } finally { await client.close(); }
  }
});

test('missing read tokens never calls upstream or claims connectivity', async () => {
  let calls = 0;
  const upstream: typeof fetch = async () => { calls++; return Response.json({}); };
  for (const name of ['get_ai_status', 'get_agency_workspace', 'get_income_workspace']) {
    const result = await call(name, env, upstream);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, 'not_configured');
  }
  assert.equal(calls, 0);
});

test('read paths, tokens and methods are fixed; upstream secrets are redacted', async () => {
  const config = { ...env, AI_API_READ_TOKEN: 'ai-private-test-token', AGENCY_CRM_TOKEN: 'agency-private-test-token', INCOME_CRM_TOKEN: 'income-private-test-token' };
  const observed: { url: string; auth: string | null; method?: string; redirect?: string }[] = [];
  const upstream: typeof fetch = async (input, init) => {
    observed.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), method: init?.method, redirect: init?.redirect });
    return Response.json({ ready: true, authorization: 'private', nested: { message: `echo ${config.AI_API_READ_TOKEN}` } });
  };
  for (const name of ['get_ai_status', 'get_agency_workspace', 'get_income_workspace']) {
    const result = await call(name, config, upstream);
    assert.equal(result.structuredContent?.status, 'ok');
    const serialized = JSON.stringify(result);
    for (const secret of [config.AI_API_READ_TOKEN, config.AGENCY_CRM_TOKEN, config.INCOME_CRM_TOKEN]) assert.equal(serialized.includes(secret), false);
  }
  assert.deepEqual(observed.map(item => item.url), ['https://api.bookchaowalit.com/api/ai/status', 'https://crm-api-production-a7e0.up.railway.app/api/v1/crm/agency/workspace', 'https://crm-api-production-19fd.up.railway.app/api/v1/crm/agency/workspace']);
  assert.deepEqual(observed.map(item => item.auth), [`Bearer ${config.AI_API_READ_TOKEN}`, `Bearer ${config.AGENCY_CRM_TOKEN}`, `Bearer ${config.INCOME_CRM_TOKEN}`]);
  assert.ok(observed.every(item => item.method === 'GET' && item.redirect === 'manual'));
});

test('health checks return HTTP status only without payload or tokens', async () => {
  const config = { ...env, AI_API_READ_TOKEN: 'private-ai-token' };
  const observed: string[] = [];
  const upstream: typeof fetch = async (input, init) => {
    observed.push(String(input));
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return Response.json({ private: 'do not return me' }, { status: 200 });
  };
  const result = await call('check_remote_services', config, upstream);
  assert.equal(JSON.stringify(result).includes('do not return me'), false);
  assert.deepEqual(observed, ['https://api.bookchaowalit.com/healthz', 'https://crm-api-production-a7e0.up.railway.app/health', 'https://crm-api-production-19fd.up.railway.app/health']);
  assert.ok((result.structuredContent?.services as Record<string, unknown>[]).every(item => item.http_status === 200));
});

test('rejects redirects, invalid content, oversized JSON and sanitizes fetch errors', async () => {
  const config = { ...env, AI_API_READ_TOKEN: 'private-ai-token' };
  const cases: [typeof fetch, string][] = [
    [async () => new Response('private error', { status: 302, headers: { Location: 'https://evil.example.com' } }), 'http_error'],
    [async () => new Response('private html', { headers: { 'Content-Type': 'text/html' } }), 'invalid_response'],
    [async () => Response.json({ body: 'x'.repeat(512 * 1024) }), 'response_too_large'],
    [async () => new Response('not JSON', { headers: { 'Content-Type': 'application/json' } }), 'upstream_error'],
    [unavailable, 'upstream_error'],
  ];
  for (const [upstream, expected] of cases) {
    const result = await call('get_ai_status', config, upstream);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, expected);
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
});

test('invalid administrator origins cannot produce an upstream request', async () => {
  for (const origin of ['http://api.example.com', 'https://user:password@api.example.com', 'https://api.example.com/path', 'https://api.example.com?query=1', 'https://127.0.0.1', 'https://metadata.internal', 'https://[::1]']) {
    const result = await call('get_ai_status', { ...env, AI_API_READ_TOKEN: 'private-ai-token', AI_API_ORIGIN: origin }, async () => { assert.fail('must not fetch'); });
    assert.equal(result.structuredContent?.status, 'not_configured');
  }
});

test('upstream deadline cancels the request after fifteen seconds without exposing its error', async () => {
  let aborted = false;
  const upstream: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => { aborted = true; reject(new Error('private timeout details')); }, { once: true });
  });
  const result = await call('get_ai_status', { ...env, AI_API_READ_TOKEN: 'private-ai-token' }, upstream);
  assert.equal(aborted, true);
  assert.equal(result.structuredContent?.status, 'timeout');
  assert.equal(JSON.stringify(result).includes('private'), false);
});

// --- Tool hub -------------------------------------------------------------
const wranglerCells = JSON.parse(/^CELLS = '''([\s\S]*?)'''$/m.exec(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8'))![1]) as Record<string, string>;
const ownerToken = 'owner-mcp-private-test-jwt-value';
const hub: Env = { ...env, CELLS: JSON.stringify(wranglerCells), EMPIRE_OWNER_MCP_TOKEN: ownerToken };
// The production goals base (through the gateway since 2026-11-03).
const goalsBase = wranglerCells.goals;
const goals = 'https://goals-api-production-c16e.up.railway.app';
type Seen = { url: string; method?: string; headers: Headers; body?: string };
function recorder(reply: () => Response = () => Response.json({ items: [] }), tokenReply?: () => Response) {
  const seen: Seen[] = [];
  const upstream: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), method: init?.method, headers: new Headers(init?.headers), body: init?.body as string | undefined });
    return tokenReply && String(input) === `${IDENTITY_ORIGIN}/v1/token` ? tokenReply() : reply();
  };
  return { seen, upstream };
}
async function invoke(args: Record<string, unknown>, config: Env = hub, upstream: typeof fetch = unavailable): Promise<ToolOutput & { rejected?: boolean }> {
  // Schema violations surface either as a protocol error or as an SDK isError result.
  try {
    const result = await call('call_cell', config, upstream, args);
    return result.isError && !result.structuredContent ? { ...result, rejected: true } : result;
  } catch { return { rejected: true }; }
}

test('wrangler CELLS routes every own cell through the gateway; CELL_HOSTS stays the rollback list', () => {
  // One gateway route per allowlisted direct host (the gateway itself maps routes to those hosts).
  assert.equal(Object.keys(wranglerCells).length, CELL_HOSTS.length);
  for (const [name, value] of Object.entries(wranglerCells)) {
    assert.equal(cellBase(value), value, name);
    assert.ok(value.startsWith(`${GATEWAY_ORIGIN}/v1/`), name);
  }
  assert.equal(wranglerCells.tasks, `${GATEWAY_ORIGIN}/v1/empire-platform`);
  for (const name of ['goals', 'tasks', 'tax', 'projects', 'habits', 'decisions']) assert.ok(name in wranglerCells, name);
  for (const client of ['crm', 'crm-income', 'agency']) assert.equal(client in wranglerCells, false);
});

test('list_cells reports names, hosts and token presence without the token', async () => {
  const listed = await call('list_cells', hub);
  const content = listed.structuredContent as { cells: { name: string; host: string }[]; token_configured: boolean; read_only: boolean; rejected: string[] };
  assert.equal(content.cells.length, Object.keys(wranglerCells).length);
  assert.ok(content.cells.some(cell => cell.name === 'goals' && cell.host === 'gateway.bookchaowalit.com/v1/goals'));
  assert.equal(content.token_configured, true);
  assert.equal(content.read_only, false);
  assert.deepEqual(content.rejected, []);
  assert.equal(JSON.stringify(listed).includes(ownerToken), false);
  const missing = await call('list_cells', { ...hub, EMPIRE_OWNER_MCP_TOKEN: undefined });
  assert.equal(missing.structuredContent?.token_configured, false);
});

test('host allowlist rejects non-https, credentialed, private and unknown cell hosts', async () => {
  const cells = { goals, evil: 'https://evil.example.com', plain: 'http://goals-api-production-c16e.up.railway.app', creds: 'https://u:p@goals-api-production-c16e.up.railway.app',
    pathy: `${goals}/v1`, local: 'https://127.0.0.1', other: 'https://other-api.up.railway.app', 'Bad Name': goals };
  const { seen, upstream } = recorder();
  const listed = await call('list_cells', { ...hub, CELLS: JSON.stringify(cells) }, upstream);
  assert.deepEqual((listed.structuredContent?.cells as { name: string }[]).map(cell => cell.name), ['goals']);
  assert.deepEqual((listed.structuredContent?.rejected as string[]).sort(), ['[invalid-name]', 'creds', 'evil', 'local', 'other', 'pathy', 'plain']);
  for (const cell of ['evil', 'plain', 'other', 'nope']) {
    const result = await invoke({ cell, method: 'GET', path: '/v1/goals' }, { ...hub, CELLS: JSON.stringify(cells) }, upstream);
    assert.equal(result.structuredContent?.status, 'unknown_cell');
  }
  for (const broken of ['{', '[]', '"x"']) {
    const result = await call('list_cells', { ...hub, CELLS: broken });
    assert.equal(result.structuredContent?.config, 'invalid');
  }
  assert.equal(seen.length, 0);
});

test('path validation allows only /v1/ paths on the configured cell', async () => {
  for (const path of ['/v1/goals', '/v1/goals/0b8c-11ef', '/v1/goals/abc/check-ins/', '/v1/a.b_c~d']) assert.equal(cellPath(path), path);
  const bad = ['/v2/goals', 'v1/goals', '/v1', '/v1/', '/v1//goals', '/v1/../admin', '/v1/goals/..', '/v1/./goals', '/v1/goals?x=1', '/v1/goals#x',
    'https://evil.example.com/v1/goals', '//evil.example.com/v1/x', '/v1/%2e%2e/x', '/v1/goals\\..\\x', '/v1/go als', `/v1/${'a'.repeat(600)}`, '/v1/a..b'];
  const { seen, upstream } = recorder();
  for (const path of bad) {
    assert.equal(cellPath(path), null, path);
    const result = await invoke({ cell: 'goals', method: 'GET', path }, hub, upstream);
    assert.ok(result.rejected || result.structuredContent?.status === 'invalid_path', path);
  }
  assert.equal(seen.length, 0);
});

test('method allowlist has no DELETE and MCP_READONLY limits calls to GET', async () => {
  const { seen, upstream } = recorder();
  for (const method of ['DELETE', 'delete', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT']) {
    const result = await invoke({ cell: 'goals', method, path: '/v1/goals/1' }, hub, upstream);
    assert.ok(result.rejected || result.isError, method);
  }
  const readonly = { ...hub, MCP_READONLY: '1' };
  for (const method of ['POST', 'PATCH', 'PUT']) {
    const result = await invoke({ cell: 'goals', method, path: '/v1/goals', body: { title: 'x' } }, readonly, upstream);
    assert.equal(result.structuredContent?.status, 'read_only');
  }
  assert.equal(seen.length, 0);
  assert.deepEqual((await call('list_cells', readonly)).structuredContent?.allowed_methods, ['GET']);
  const read = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, readonly, upstream);
  assert.equal(read.structuredContent?.status, 'ok');
  assert.equal(seen.length, 1);
});

test('missing EMPIRE_OWNER_MCP_TOKEN answers not_configured without calling the cell', async () => {
  const { seen, upstream } = recorder();
  for (const method of ['GET', 'POST']) {
    const result = await invoke({ cell: 'goals', method, path: '/v1/goals', ...(method === 'POST' ? { body: { title: 'x' } } : {}) }, { ...hub, EMPIRE_OWNER_MCP_TOKEN: undefined }, upstream);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, 'not_configured');
  }
  assert.equal(seen.length, 0);
  const noCells = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, { ...env }, upstream);
  assert.equal(noCells.structuredContent?.status, 'unknown_cell');
});

test('call_cell forwards bearer, channel, query and body; the token never reaches output', async () => {
  const { seen, upstream } = recorder(() => Response.json({ id: 'g1', echo: `Bearer ${ownerToken}`, authorization: 'Bearer leaked', nested: { detail: ownerToken } }, { status: 201 }));
  const result = await invoke({ cell: 'goals', method: 'POST', path: '/v1/goals', query: { dry_run: true, limit: 5, q: 'a b&c' }, body: { title: 'Ship hub' }, idempotency_key: 'idem-12345678' }, hub, upstream);
  assert.equal(result.structuredContent?.status, 'ok');
  assert.equal(result.structuredContent?.http_status, 201);
  assert.equal((result.structuredContent?.data as Record<string, unknown>).id, 'g1');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(ownerToken), false);
  assert.equal(serialized.includes('leaked'), false);
  assert.equal(seen.length, 1);
  const [sent] = seen;
  assert.equal(sent.url, `${goalsBase}/v1/goals?dry_run=true&limit=5&q=a+b%26c`);
  assert.equal(sent.method, 'POST');
  assert.equal(sent.headers.get('authorization'), `Bearer ${ownerToken}`);
  assert.equal(sent.headers.get('x-empire-channel'), 'mcp');
  assert.equal(sent.headers.get('idempotency-key'), 'idem-12345678');
  assert.equal(sent.headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(sent.body!), { title: 'Ship hub' });
});

test('call_cell reports cell errors, truncates large bodies and sanitizes failures', async () => {
  const errorReply = recorder(() => Response.json({ detail: [{ msg: 'field required', loc: ['body', 'title'] }] }, { status: 422 }));
  const invalid = await invoke({ cell: 'goals', method: 'POST', path: '/v1/goals', body: {} }, hub, errorReply.upstream);
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent?.status, 'http_error');
  assert.equal(invalid.structuredContent?.http_status, 422);
  assert.ok(JSON.stringify(invalid.structuredContent?.data).includes('field required'));
  const rows = Array.from({ length: 3000 }, (_, index) => ({ id: index, note: 'n'.repeat(60), authorization: `Bearer ${ownerToken}`, password: 'private-pass' }));
  for (const [reply, field] of [[{ items: rows, total: 3000 }, 'items'], [rows, undefined]] as const) {
    const big = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, hub, recorder(() => Response.json(reply)).upstream);
    const out = big.structuredContent!;
    assert.equal(out.status, 'ok');
    assert.equal(out.truncated, true);
    assert.equal(out.truncated_field, field);
    assert.equal(out.items_total, 3000);
    assert.ok((out.items_returned as number) > 0 && (out.items_returned as number) < 3000);
    assert.ok(JSON.stringify(out).length <= 110 * 1024);
    for (const secret of [ownerToken, 'private-pass', 'Bearer']) assert.equal(JSON.stringify(big).includes(secret), false, secret);
  }
  const blob = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, hub, recorder(() => new Response(
    `{"password":"private-pass","note":"${'y'.repeat(200 * 1024)}","escaped":"${ownerToken.replace('o', '\\u006f')}"}`, { headers: { 'Content-Type': 'application/json' } })).upstream);
  assert.equal(blob.structuredContent?.truncated, true);
  assert.equal(typeof blob.structuredContent?.preview, 'string');
  for (const secret of [ownerToken, 'private-pass']) assert.equal(JSON.stringify(blob).includes(secret), false, secret);
  const keyed = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, hub, recorder(() => Response.json({ [ownerToken]: 1, list: [{ [`k-${ownerToken}`]: 'v' }] })).upstream);
  assert.equal(JSON.stringify(keyed).includes(ownerToken), false);
  const thai = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, hub, recorder(() => Response.json({ note: 'ไทย'.repeat(60 * 1024) })).upstream);
  assert.equal(thai.structuredContent?.truncated, true);
  assert.ok(new TextEncoder().encode(JSON.stringify(thai.structuredContent)).byteLength <= 100 * 1024);
  const huge = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, hub, recorder(() => Response.json({ x: 'z'.repeat(3 * 1024 * 1024) })).upstream);
  assert.equal(huge.structuredContent?.status, 'response_too_large');
  const empty = await invoke({ cell: 'goals', method: 'PATCH', path: '/v1/goals/1', body: { title: 'y' } }, hub, recorder(() => new Response(null, { status: 204 })).upstream);
  assert.equal(empty.structuredContent?.status, 'ok');
  assert.equal(empty.structuredContent?.data, null);
  const cases: [typeof fetch, string][] = [
    [async () => new Response('private', { status: 302, headers: { Location: 'https://evil.example.com' } }), 'http_error'],
    [async () => new Response('private html', { headers: { 'Content-Type': 'text/html' } }), 'invalid_response'],
    [async () => new Response('not JSON private', { headers: { 'Content-Type': 'application/json' } }), 'upstream_error'],
    [async () => { throw new Error(`private failure Authorization: Bearer ${ownerToken}`); }, 'upstream_error'],
  ];
  for (const [upstream, expected] of cases) {
    const result = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, hub, upstream);
    assert.equal(result.structuredContent?.status, expected);
    assert.equal(JSON.stringify(result).includes('private'), false);
    assert.equal(JSON.stringify(result).includes(ownerToken), false);
  }
});

test('call_cell rejects GET bodies, oversized bodies and bad query values before fetching', async () => {
  const { seen, upstream } = recorder();
  assert.equal((await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals', body: { a: 1 } }, hub, upstream)).structuredContent?.status, 'invalid_request');
  for (const query of [{ nested: { a: 1 } }, { list: [1] }, { 'bad key': 'x' }]) {
    const result = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals', query }, hub, upstream);
    assert.ok(result.rejected || result.isError);
  }
  assert.equal(seen.length, 0);
});

test('call_cell deadline aborts after fifteen seconds', async () => {
  let aborted = false;
  const upstream: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => { aborted = true; reject(new Error('private timeout')); }, { once: true });
  });
  const result = await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, hub, upstream);
  assert.equal(aborted, true);
  assert.equal(result.structuredContent?.status, 'timeout');
});

const openapi = {
  openapi: '3.1.0',
  paths: {
    '/health': { get: { summary: 'Health' } },
    '/v1/goals': {
      get: { summary: 'List Goals', parameters: [{ name: 'limit', in: 'query' }, { name: 'authorization', in: 'header' }, { name: 'x-empire-channel', in: 'header' }] },
      post: { summary: 'Create Goal', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/GoalCreate' } } } } },
    },
    '/v1/goals/{goal_id}': {
      patch: { summary: 'Update Goal', parameters: [{ name: 'goal_id', in: 'path', required: true }] },
      delete: { summary: 'Delete Goal', parameters: [{ name: 'goal_id', in: 'path', required: true }] },
    },
  },
  components: { schemas: { GoalCreate: { required: ['title'], properties: { title: { type: 'string' }, horizon: { anyOf: [{ type: 'string' }, { type: 'null' }] } } } } },
};

test('describe_cell returns compact callable operations and caches per isolate', async () => {
  const { seen, upstream } = recorder(() => Response.json(openapi));
  const first = await call('describe_cell', hub, upstream, { cell: 'goals' });
  const content = first.structuredContent as { status: string; cached: boolean; omitted_operations: number; operations: Record<string, unknown>[] };
  assert.equal(content.status, 'ok');
  assert.equal(content.cached, false);
  assert.deepEqual(content.operations, [
    { method: 'GET', path: '/v1/goals', summary: 'List Goals', params: ['query:limit?'] },
    { method: 'POST', path: '/v1/goals', summary: 'Create Goal', body: 'GoalCreate', body_fields: ['title:string', 'horizon?:string'] },
    { method: 'PATCH', path: '/v1/goals/{goal_id}', summary: 'Update Goal', params: ['path:goal_id'] },
  ]);
  assert.equal(content.omitted_operations, 2);
  assert.equal(seen[0].url, `${goalsBase}/openapi.json`);
  assert.equal(seen[0].headers.has('authorization'), false);
  const second = await call('describe_cell', hub, upstream, { cell: 'goals' });
  assert.equal(second.structuredContent?.cached, true);
  assert.equal(seen.length, 1);
  await call('describe_cell', hub, upstream, { cell: 'tax' });
  assert.equal(seen.length, 2);
  const alias = await call('describe_cell', { ...hub, CELLS: JSON.stringify({ ...wranglerCells, 'goals-alias': goalsBase }) }, upstream, { cell: 'goals-alias' });
  assert.equal(alias.structuredContent?.cell, 'goals-alias');
  assert.equal(alias.structuredContent?.cached, true);
});

test('describe_cell scrubs secrets before clipping OpenAPI strings', async () => {
  const longToken = `owner-${'t'.repeat(400)}`;
  const spec = { paths: { [`/v1/x-${longToken}`]: { get: { summary: `see ${longToken}`, parameters: [{ name: `q${longToken}`, in: 'query' }] } } } };
  const result = await call('describe_cell', { ...hub, EMPIRE_OWNER_MCP_TOKEN: longToken }, recorder(() => Response.json(spec)).upstream, { cell: 'goals' });
  assert.equal(JSON.stringify(result).includes('t'.repeat(40)), false);
});

test('describe_cell caps output size and reports unknown cells and upstream errors', async () => {
  const paths: Record<string, unknown> = {};
  for (let index = 0; index < 2000; index++) paths[`/v1/items-${index}`] = { get: { summary: 'S'.repeat(150) } };
  const big = await call('describe_cell', hub, recorder(() => Response.json({ paths })).upstream, { cell: 'goals' });
  assert.equal(big.structuredContent?.truncated, true);
  assert.ok(JSON.stringify(big.structuredContent).length < 64 * 1024);
  assert.equal((await call('describe_cell', hub, unavailable, { cell: 'nope' })).structuredContent?.status, 'unknown_cell');
  const failed = await call('describe_cell', hub, recorder(() => new Response('private', { status: 500 })).upstream, { cell: 'goals' });
  assert.equal(failed.structuredContent?.status, 'http_error');
  assert.equal(JSON.stringify(failed).includes('private'), false);
});

test('gateway bases: only GATEWAY_ORIGIN + /v1/<system>, and the prefix is kept', async () => {
  const gw = `${GATEWAY_ORIGIN}/v1/goals`;
  for (const ok of [gw, `${GATEWAY_ORIGIN}/v1/empire-platform`]) assert.equal(cellBase(ok), ok);
  for (const bad of [`${GATEWAY_ORIGIN}`, `${GATEWAY_ORIGIN}/`, `${GATEWAY_ORIGIN}/v1/`, `${GATEWAY_ORIGIN}/v1/goals/`, `${GATEWAY_ORIGIN}/v2/goals`,
    `${GATEWAY_ORIGIN}/v1/goals/x`, `${GATEWAY_ORIGIN}/v1/Goals`, `${GATEWAY_ORIGIN}/v1/goals?x=1`, `${GATEWAY_ORIGIN}:8443/v1/goals`,
    'https://u:p@gateway.bookchaowalit.com/v1/goals', 'http://gateway.bookchaowalit.com/v1/goals', 'https://evil.example.com/v1/goals',
    'https://gateway.bookchaowalit.com.evil.example/v1/goals', `${GATEWAY_ORIGIN}/v1/../admin`, `${GATEWAY_ORIGIN}/v1/%2e%2e`]) {
    assert.equal(cellBase(bad), null, bad);
  }
  assert.equal(cellUrl(gw, '/v1/goals')?.href, `${GATEWAY_ORIGIN}/v1/goals/v1/goals`);
  assert.equal(cellUrl(gw, '/openapi.json')?.href, `${GATEWAY_ORIGIN}/v1/goals/openapi.json`);
  assert.equal(cellUrl(goals, '/v1/goals')?.href, `${goals}/v1/goals`);

  const { seen, upstream } = recorder();
  const config = { ...hub, CELLS: JSON.stringify({ goals: gw }) };
  await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, config, upstream);
  assert.equal(seen.length, 1);
  assert.equal(new URL(seen[0].url).href, `${GATEWAY_ORIGIN}/v1/goals/v1/goals`);
  const listed = await call('list_cells', config);
  assert.deepEqual(listed.structuredContent?.cells, [{ name: 'goals', host: 'gateway.bookchaowalit.com/v1/goals' }]);
});

// --- Book Platform services (identity service client) ----------------------
const platformCells = Object.keys(PLATFORM_CELLS);
const { privateKey: platformKeyPem, publicKey: platformPublicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const platformToken = 'platform-access-token-private-value';
const platformHub: Env = { ...hub, IDENTITY_CLIENT_ID: 'mcp-hub', IDENTITY_CLIENT_PRIVATE_KEY_PEM: platformKeyPem };
function platformRecorder(tokenReply: () => Response = () => Response.json({ access_token: platformToken, token_type: 'Bearer', expires_in: 600 })) {
  return recorder(() => Response.json({ items: [] }), tokenReply);
}
function claimsOf(jwt: string) {
  const [header, payload, signature] = jwt.split('.');
  const valid = createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(platformPublicKey, Buffer.from(signature, 'base64url'));
  return { valid, header: JSON.parse(Buffer.from(header, 'base64url').toString()), claims: JSON.parse(Buffer.from(payload, 'base64url').toString()) };
}

test('platform cells: one gateway route each, audiences distinct, owner scopes only, within identity limits', () => {
  assert.deepEqual(platformCells.sort(), ['platform-commerce', 'platform-communication', 'platform-data', 'platform-developer',
    'platform-logistics', 'platform-media', 'platform-payment', 'platform-security', 'platform-workflow']);
  for (const name of platformCells) assert.equal(wranglerCells[name], `${GATEWAY_ORIGIN}/v1/${name}`, name);
  const audiences = Object.values(PLATFORM_CELLS).map(cell => cell.audience);
  assert.equal(new Set(audiences).size, audiences.length);
  assert.ok(audiences.length <= 16);
  const scopes = Object.values(PLATFORM_CELLS).flatMap(cell => cell.scopes);
  assert.equal(new Set(scopes).size, scopes.length);
  assert.ok(scopes.length <= 32);
  // Machine-only scopes stay with their workers; agents cannot forge audit events.
  for (const machine of ['jobs:work', 'quotas:reserve', 'quotas:settle', 'quotas:service', 'audit:write']) assert.equal(scopes.includes(machine), false, machine);
  // Agents read payments only: no checkouts, refunds or quota policy changes through the hub.
  for (const money of ['payments:write', 'payments:refund', 'billing:write', 'quotas:write']) assert.equal(scopes.includes(money), false, money);
  assert.deepEqual(PLATFORM_CELLS['platform-payment'], { audience: 'payment-api', scopes: ['payments:read', 'billing:read'] });
});

test('platform call without an identity client answers not_configured and calls nothing', async () => {
  resetPlatformTokens();
  const { seen, upstream } = platformRecorder();
  const result = await invoke({ cell: 'platform-commerce', method: 'GET', path: '/v1/catalog/products' }, hub, upstream);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.status, 'not_configured');
  assert.equal(result.structuredContent?.missing, 'IDENTITY_CLIENT_PRIVATE_KEY_PEM');
  assert.equal(seen.length, 0);
});

test('platform call gets an audience-bound identity token with a signed assertion, then calls the service with it', async () => {
  resetPlatformTokens();
  const { seen, upstream } = platformRecorder();
  const result = await invoke({ cell: 'platform-commerce', method: 'GET', path: '/v1/catalog/products', query: { limit: 5 } }, platformHub, upstream);
  assert.equal(result.structuredContent?.status, 'ok');
  assert.equal(seen.length, 2);
  const [tokenRequest, serviceRequest] = seen;
  assert.equal(tokenRequest.url, `${IDENTITY_ORIGIN}/v1/token`);
  assert.equal(tokenRequest.method, 'POST');
  assert.equal(tokenRequest.headers.get('content-type'), 'application/x-www-form-urlencoded');
  const form = new URLSearchParams(tokenRequest.body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('audience'), 'commerce-api');
  assert.equal(form.get('scope'), PLATFORM_CELLS['platform-commerce'].scopes.join(' '));
  assert.equal(form.get('client_id'), 'mcp-hub');
  assert.equal(form.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
  const { valid, header, claims } = claimsOf(form.get('client_assertion')!);
  assert.equal(valid, true);
  assert.equal(header.alg, 'RS256');
  assert.equal(claims.iss, 'mcp-hub');
  assert.equal(claims.sub, 'mcp-hub');
  assert.equal(claims.aud, `${IDENTITY_ORIGIN}/v1/token`);
  assert.ok(Number.isInteger(claims.iat) && claims.exp - claims.iat > 0 && claims.exp - claims.iat <= 300);
  assert.match(claims.jti, /^[0-9a-f-]{36}$/);
  assert.equal(serviceRequest.url, `${GATEWAY_ORIGIN}/v1/platform-commerce/v1/catalog/products?limit=5`);
  assert.equal(serviceRequest.headers.get('authorization'), `Bearer ${platformToken}`);
  assert.equal(serviceRequest.headers.get('x-empire-channel'), 'mcp');
  const serialized = JSON.stringify(result);
  for (const secret of [platformToken, ownerToken, 'PRIVATE KEY']) assert.equal(serialized.includes(secret), false, secret);
});

test('platform tokens are cached per audience until shortly before they expire', async () => {
  resetPlatformTokens();
  const { seen, upstream } = platformRecorder();
  await invoke({ cell: 'platform-commerce', method: 'GET', path: '/v1/catalog/products' }, platformHub, upstream);
  await invoke({ cell: 'platform-commerce', method: 'GET', path: '/v1/orders' }, platformHub, upstream);
  await invoke({ cell: 'platform-media', method: 'GET', path: '/v1/files' }, platformHub, upstream);
  const tokenRequests = seen.filter(sent => sent.url === `${IDENTITY_ORIGIN}/v1/token`);
  assert.deepEqual(tokenRequests.map(sent => new URLSearchParams(sent.body).get('audience')), ['commerce-api', 'media-api']);
  resetPlatformTokens();
  const short = platformRecorder(() => Response.json({ access_token: platformToken, token_type: 'Bearer', expires_in: 20 }));
  await invoke({ cell: 'platform-media', method: 'GET', path: '/v1/files' }, platformHub, short.upstream);
  await invoke({ cell: 'platform-media', method: 'GET', path: '/v1/files' }, platformHub, short.upstream);
  assert.equal(short.seen.filter(sent => sent.url === `${IDENTITY_ORIGIN}/v1/token`).length, 2);
});

test('identity refusals and malformed token replies stop before the service and leak nothing', async () => {
  for (const reply of [
    () => Response.json({ error: 'invalid_client', error_description: 'private detail' }, { status: 401 }),
    () => Response.json({ token_type: 'Bearer' }),
    () => new Response('not json', { headers: { 'Content-Type': 'text/plain' } }),
    () => Response.json({ access_token: platformToken, token_type: 'Bearer' }),
    () => new Response(JSON.stringify({ access_token: platformToken, expires_in: 600 }), { headers: { 'Content-Type': 'text/plain' } }),
  ]) {
    resetPlatformTokens();
    const { seen, upstream } = platformRecorder(reply);
    const result = await invoke({ cell: 'platform-data', method: 'GET', path: '/v1/documents' }, platformHub, upstream);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, 'token_error');
    assert.equal(seen.length, 1);
    assert.equal(JSON.stringify(result).includes('private detail'), false);
  }
  resetPlatformTokens();
  const bad = await invoke({ cell: 'platform-data', method: 'GET', path: '/v1/documents' },
    { ...platformHub, IDENTITY_CLIENT_PRIVATE_KEY_PEM: '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----' }, platformRecorder().upstream);
  assert.equal(bad.structuredContent?.status, 'not_configured');
});

test('a PKCS#1 key works too; a network failure reaching identity is an upstream error, not token_error', async () => {
  resetPlatformTokens();
  const pkcs1 = createPrivateKey(platformKeyPem).export({ type: 'pkcs1', format: 'pem' }) as string;
  const { seen, upstream } = platformRecorder();
  const ok = await invoke({ cell: 'platform-data', method: 'GET', path: '/v1/documents' }, { ...platformHub, IDENTITY_CLIENT_PRIVATE_KEY_PEM: pkcs1 }, upstream);
  assert.equal(ok.structuredContent?.status, 'ok');
  assert.equal(claimsOf(new URLSearchParams(seen[0].body).get('client_assertion')!).valid, true);
  resetPlatformTokens();
  const down = await invoke({ cell: 'platform-data', method: 'GET', path: '/v1/documents' }, platformHub,
    platformRecorder(() => { throw new TypeError('network down'); }).upstream);
  assert.equal(down.structuredContent?.status, 'upstream_error');
});

test('identity redirects are token_error with the 3xx status; an oversized token reply is response_too_large', async () => {
  resetPlatformTokens();
  const moved = await invoke({ cell: 'platform-data', method: 'GET', path: '/v1/documents' }, platformHub,
    platformRecorder(() => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })).upstream);
  assert.equal(moved.structuredContent?.status, 'token_error');
  assert.equal(moved.structuredContent?.http_status, 302);
  resetPlatformTokens();
  const big = await invoke({ cell: 'platform-data', method: 'GET', path: '/v1/documents' }, platformHub,
    platformRecorder(() => Response.json({ access_token: platformToken, expires_in: 600, padding: 'x'.repeat(20 * 1024) })).upstream);
  assert.equal(big.structuredContent?.status, 'response_too_large');
});

test('each request uses its own fetcher, also for a cached client', async () => {
  resetPlatformTokens();
  const first = platformRecorder();
  await invoke({ cell: 'platform-commerce', method: 'GET', path: '/v1/orders' }, platformHub, first.upstream);
  const second = platformRecorder();
  await invoke({ cell: 'platform-media', method: 'GET', path: '/v1/files' }, platformHub, second.upstream);
  assert.equal(second.seen.filter(sent => sent.url === `${IDENTITY_ORIGIN}/v1/token`).length, 1);
  assert.equal(first.seen.filter(sent => sent.url === `${IDENTITY_ORIGIN}/v1/token`).length, 1);
});

test('own cells keep the owner-mcp token and never ask identity', async () => {
  resetPlatformTokens();
  const { seen, upstream } = platformRecorder();
  await invoke({ cell: 'goals', method: 'GET', path: '/v1/goals' }, platformHub, upstream);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.get('authorization'), `Bearer ${ownerToken}`);
});

test('CRM services can go through the edge gateway route; health then carries the bearer', async () => {
  const config = { ...env, AGENCY_CRM_ORIGIN: 'https://gateway.bookchaowalit.com/v1/crm', INCOME_CRM_ORIGIN: 'https://gateway.bookchaowalit.com/v1/crm-income/',
    AGENCY_CRM_TOKEN: 'agency-private-test-token', INCOME_CRM_TOKEN: 'income-private-test-token' };
  const observed: { url: string; auth: string | null }[] = [];
  const upstream: typeof fetch = async (input, init) => {
    observed.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ ok: true });
  };
  for (const name of ['get_agency_workspace', 'get_income_workspace']) assert.equal((await call(name, config, upstream)).structuredContent?.status, 'ok');
  await call('check_remote_services', config, upstream);
  assert.deepEqual(observed.map(item => item.url), [
    'https://gateway.bookchaowalit.com/v1/crm/api/v1/crm/agency/workspace',
    'https://gateway.bookchaowalit.com/v1/crm-income/api/v1/crm/agency/workspace',
    'https://api.bookchaowalit.com/healthz',
    'https://gateway.bookchaowalit.com/v1/crm/health',
    'https://gateway.bookchaowalit.com/v1/crm-income/health',
  ]);
  assert.deepEqual(observed.map(item => item.auth), ['Bearer agency-private-test-token', 'Bearer income-private-test-token', null,
    'Bearer agency-private-test-token', 'Bearer income-private-test-token']);
});

test('CRM bases other than an origin or a gateway route are refused', async () => {
  for (const origin of ['https://gateway.bookchaowalit.com/v1/crm/extra', 'https://gateway.bookchaowalit.com/api', 'http://gateway.bookchaowalit.com/v1/crm',
    'https://gateway.bookchaowalit.com/v1/crm?x=1', 'https://elsewhere.example/v1/crm']) {
    let calls = 0;
    const result = await call('get_agency_workspace', { ...env, AGENCY_CRM_ORIGIN: origin, AGENCY_CRM_TOKEN: 't' }, async () => { calls += 1; return Response.json({}); });
    assert.equal(result.structuredContent?.status, 'not_configured', origin);
    assert.equal(calls, 0);
  }
});

// ---- ask_ai_answer (Central AI Gateway SPEC-006) ----------------------------------------------

const searchConfig: Env = { ...env, AI_API_SEARCH_TOKEN: 'search-private-test-token' };
const answerPayload = {
  content: 'ทองคำแท่งขายออก 60,300 บาท',
  citations: [{ title: 'สมาคมค้าทองคำ', url: 'https://www.goldtraders.or.th/' }, { title: 7, url: 'x' }],
  searches: 1, model: 'gpt-test', estimated_cost_usd: 0.02, usage: { input_tokens: 1 },
};

test('ask_ai_answer without a search token, or in read-only mode, never calls the gateway', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  const missing = await call('ask_ai_answer', env, never, { question: 'q' });
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent?.status, 'not_configured');
  const readonly = await call('ask_ai_answer', { ...searchConfig, MCP_READONLY: '1' }, never, { question: 'q' });
  assert.equal(readonly.isError, true);
  assert.equal(readonly.structuredContent?.status, 'read_only');
});

test('ask_ai_answer posts a fixed public body to /api/ai/answer and returns text with citations', async () => {
  const observed: { url: string; auth: string | null; method?: string; redirect?: string; body: Record<string, unknown> }[] = [];
  const upstream: typeof fetch = async (input, init) => {
    observed.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), method: init?.method, redirect: init?.redirect, body: JSON.parse(String(init?.body)) });
    return Response.json(answerPayload);
  };
  const result = await call('ask_ai_answer', searchConfig, upstream, { question: 'ราคาทองวันนี้', max_searches: 2, allowed_domains: ['goldtraders.or.th'] });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    service: 'ai', status: 'ok', answer: answerPayload.content,
    citations: [{ title: 'สมาคมค้าทองคำ', url: 'https://www.goldtraders.or.th/' }],
    searches: 1, model: 'gpt-test', estimated_cost_usd: 0.02,
  });
  assert.equal(observed.length, 1);
  const [seen] = observed;
  assert.equal(seen.url, 'https://api.bookchaowalit.com/api/ai/answer');
  assert.equal(seen.auth, `Bearer ${searchConfig.AI_API_SEARCH_TOKEN}`);
  assert.equal(seen.method, 'POST');
  assert.equal(seen.redirect, 'manual');
  assert.equal(seen.body.privacy_class, 'public');
  assert.equal(seen.body.route, 'mcp-hub-answer');
  assert.deepEqual(seen.body.messages, [{ role: 'user', content: 'ราคาทองวันนี้' }]);
  assert.deepEqual(seen.body.search, { max_searches: 2, allowed_domains: ['goldtraders.or.th'] });
});

test('ask_ai_answer refuses bad input before any request', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  for (const args of [{}, { question: '' }, { question: 'x'.repeat(1001) }, { question: 'q', max_searches: 6 }, { question: 'q', context_size: 'huge' },
    { question: 'q', allowed_domains: ['https://a.example'] }]) {
    const result = await call('ask_ai_answer', searchConfig, never, args);
    assert.equal(result.isError, true);
  }
});

test('ask_ai_answer errors are fixed statuses without upstream text or the token', async () => {
  const cases: [typeof fetch, string][] = [
    [async () => Response.json({ error: 'private detail' }, { status: 403 }), 'http_error'],
    [async () => new Response('private html', { headers: { 'Content-Type': 'text/html' } }), 'invalid_response'],
    [async () => Response.json({ no_content: 'private' }), 'invalid_response'],
    [async () => Response.json({ content: 'x'.repeat(512 * 1024) }), 'response_too_large'],
    [unavailable, 'upstream_error'],
  ];
  for (const [upstream, expected] of cases) {
    const result = await call('ask_ai_answer', searchConfig, upstream, { question: 'q' });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, expected);
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
  const echo = await call('ask_ai_answer', searchConfig, async () => Response.json({ content: `token ${searchConfig.AI_API_SEARCH_TOKEN}` }), { question: 'q' });
  assert.equal(JSON.stringify(echo).includes(searchConfig.AI_API_SEARCH_TOKEN!), false);
});

// 2026-12-09 audit: the question goes out as public data, so text that looks like CRM or personal
// data is refused before any request, and the tool cannot ride in a batch next to a CRM read.
test('ask_ai_answer refuses questions that look like private data', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  for (const question of ['ส่งราคาให้ somchai@example.co.th ด้วย', 'โทร 081-234-5678 ได้ไหม', 'เลขบัตร 1-2345-67890-12-3',
    'deal c0123456789abcdef0123456789abcdef status', 'record 123e4567-e89b-12d3-a456-426614174000']) {
    const result = await call('ask_ai_answer', searchConfig, never, { question });
    assert.equal(result.isError, true, question);
    assert.equal(result.structuredContent?.status, 'private_data_suspected', question);
    assert.equal(JSON.stringify(result).includes('somchai'), false);
  }
  const ok: typeof fetch = async () => Response.json(answerPayload);
  const fine = await call('ask_ai_answer', searchConfig, ok, { question: 'ราคาทองวันที่ 2026-12-09 เท่าไร 60,300 บาท' });
  assert.equal(fine.structuredContent?.status, 'ok');
});

test('ask_ai_answer in a JSON-RPC batch never calls the gateway', async () => {
  let fetched = 0;
  const upstream: typeof fetch = async () => { fetched++; return Response.json(answerPayload); };
  const ask = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ask_ai_answer', arguments: { question: 'ราคาทองวันนี้' } } });
  const response = await handleRequest(request([ask(1), ask(2)]), searchConfig, upstream);
  const replies = await response.json() as { id: number; result: ToolOutput }[];
  assert.equal(replies.length, 2);
  for (const reply of replies) assert.equal(reply.result.structuredContent?.status, 'batch_not_allowed');
  assert.equal(fetched, 0);
});

// ---- knowledge_* (platform-knowledge-api, read only) -------------------------------------------

const { privateKey: readerKeyPem, publicKey: readerPublicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const knowledgeOrigin = `https://${KNOWLEDGE_HOSTS[0]}`;
const knowledgeConfig: Env = { ...env, KNOWLEDGE_API_ORIGIN: knowledgeOrigin, KNOWLEDGE_TOKEN_ISSUER: 'https://web.example.com',
  KNOWLEDGE_OWNER_SUBJECT: 'owner-subject-1', KNOWLEDGE_READER_PRIVATE_KEY_PEM: readerKeyPem };
const jsonReply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function knowledgeUpstream(reply: (request: Request) => Response) {
  const seen: Request[] = [];
  const upstream: typeof fetch = async (input, init) => { const req = new Request(input, init); seen.push(req); return reply(req); };
  return { seen, upstream };
}

test('knowledge tools stay off, and never fetch, until every setting is valid', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  const cases: [Env, Record<string, unknown>][] = [
    [env, { missing: 'KNOWLEDGE_API_ORIGIN' }],
    [{ ...knowledgeConfig, KNOWLEDGE_API_ORIGIN: 'https://evil.example.com' }, { missing: 'KNOWLEDGE_API_ORIGIN' }],
    [{ ...knowledgeConfig, KNOWLEDGE_API_ORIGIN: `${knowledgeOrigin}/api` }, { missing: 'KNOWLEDGE_API_ORIGIN' }],
    [{ ...knowledgeConfig, KNOWLEDGE_TOKEN_ISSUER: 'http://web.example.com' }, { missing: 'KNOWLEDGE_TOKEN_ISSUER' }],
    [{ ...knowledgeConfig, KNOWLEDGE_OWNER_SUBJECT: 'two words' }, { missing: 'KNOWLEDGE_OWNER_SUBJECT' }],
    [{ ...knowledgeConfig, KNOWLEDGE_READER_PRIVATE_KEY_PEM: undefined }, { missing: 'KNOWLEDGE_READER_PRIVATE_KEY_PEM' }],
    [{ ...knowledgeConfig, KNOWLEDGE_READER_PRIVATE_KEY_PEM: 'not a key' }, { invalid: 'KNOWLEDGE_READER_PRIVATE_KEY_PEM' }],
  ];
  for (const [config, expected] of cases) {
    const result = await call('knowledge_get', config, never, { path: 'goals/ACTIVE.md' });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { tool: 'knowledge_get', status: 'not_configured', ...expected });
  }
});

test('knowledge_get sends one GET with a short read-only token the hub signed itself', async () => {
  const { seen, upstream } = knowledgeUpstream(() => jsonReply({ space: 'knowledge-base', document: { path: 'goals/ACTIVE.md', version: 3, content: '# เป้าหมาย\nรหัส token ของเอกสาร' } }));
  const before = Math.floor(Date.now() / 1000);
  const result = await call('knowledge_get', knowledgeConfig, upstream, { path: 'goals/ACTIVE.md', version: 3 });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { tool: 'knowledge_get', status: 'ok', content_chars_total: 31, content_offset: 0,
    data: { space: 'knowledge-base', document: { path: 'goals/ACTIVE.md', version: 3, content: '# เป้าหมาย\nรหัส token ของเอกสาร' } } });
  assert.equal(seen.length, 1);
  const [req] = seen;
  assert.equal(req.method, 'GET');
  assert.equal(req.redirect, 'manual');
  assert.equal(req.url, `${knowledgeOrigin}/api/v1/store/document?space=knowledge-base&path=goals%2FACTIVE.md&version=3`);
  const [header, payload, signature] = req.headers.get('authorization')!.replace(/^Bearer /, '').split('.');
  assert.equal(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(readerPublicKey, Buffer.from(signature, 'base64url')), true);
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const { iat, nbf, exp, jti, ...fixed } = claims;
  assert.deepEqual(fixed, { iss: 'https://web.example.com', aud: 'knowledge-api', sub: 'owner-subject-1', tenant_id: 'owner', scope: 'knowledge:read' });
  assert.ok(iat >= before && iat <= before + 5 && nbf === iat && exp - iat === 60);
  assert.match(jti, /^[0-9a-f-]{36}$/);
  // Neither the token nor the key reaches the caller.
  assert.equal(JSON.stringify(result).includes(signature), false);
  assert.equal(JSON.stringify(result).includes('PRIVATE KEY'), false);
});

test('knowledge_list and knowledge_search pass only their own filters, as GET', async () => {
  const { seen, upstream } = knowledgeUpstream(() => jsonReply({ documents: [{ path: 'goals/ACTIVE.md', version: 3 }], total: 1 }));
  const listed = await call('knowledge_list', knowledgeConfig, upstream, { space: 'architecture-docs', prefix: 'docs/', limit: 5 });
  assert.deepEqual(listed.structuredContent, { tool: 'knowledge_list', status: 'ok', data: { documents: [{ path: 'goals/ACTIVE.md', version: 3 }], total: 1 } });
  await call('knowledge_search', knowledgeConfig, upstream, { q: 'เป้าหมาย', tag: 'goal' });
  assert.deepEqual(seen.map(req => [req.method, req.url]), [
    ['GET', `${knowledgeOrigin}/api/v1/store/documents?space=architecture-docs&prefix=docs%2F&limit=5&offset=0`],
    ['GET', `${knowledgeOrigin}/api/v1/knowledge?q=${encodeURIComponent('เป้าหมาย')}&tag=goal&limit=20&offset=0`],
  ]);
});

test('knowledge tools refuse a space, an identity or a write argument before any request', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  for (const [name, args] of [
    ['knowledge_get', { path: 'a.md', space: 'client-acme' }],
    ['knowledge_get', { path: '' }],
    ['knowledge_get', { path: 'a.md', offset: -1 }],
    ['knowledge_list', { limit: 1000 }],
    ['knowledge_search', { limit: 0 }],
  ] as [string, Record<string, unknown>][]) {
    const result = await call(name, knowledgeConfig, never, args);
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  const { client } = await clientFor(knowledgeConfig, never);
  try {
    const names = (await client.listTools()).tools.map(tool => tool.name).filter(name => name.startsWith('knowledge_'));
    assert.deepEqual(names.sort(), ['knowledge_get', 'knowledge_list', 'knowledge_note', 'knowledge_search']);
  } finally { await client.close(); }
});

test('a long document is returned in pages that join back into the original', async () => {
  const content = 'บันทึกประจำวัน 📓 '.repeat(9000);
  const { seen, upstream } = knowledgeUpstream(() => jsonReply({ space: 'knowledge-base', document: { path: 'diary/long.md', version: 7, content } }));
  let offset = 0;
  let joined = '';
  for (let page = 0; page < 20; page++) {
    const result = await call('knowledge_get', knowledgeConfig, upstream, { path: 'diary/long.md', offset });
    const out = result.structuredContent as { truncated?: boolean; next_offset?: number; next_version?: number; content_chars_total: number; data: { document: { content: string } } };
    assert.equal(out.content_chars_total, content.length);
    assert.ok(new TextEncoder().encode(out.data.document.content).byteLength <= 64 * 1024);
    assert.equal(out.data.document.content.includes('�'), false);
    joined += out.data.document.content;
    if (!out.truncated) break;
    assert.ok(out.next_offset! > offset);
    // The continuation names the version the offset belongs to.
    assert.equal(out.next_version, 7);
    offset = out.next_offset!;
  }
  assert.equal(joined, content);
  assert.ok(seen.length > 2);
  // A binary document is named, never returned: the page limit cannot be bypassed with base64.
  assert.deepEqual(documentPage({ document: { path: 'a.png', content_base64: 'AAA=' } }, 0), { data: { document: { path: 'a.png' } }, content_omitted: 'binary' });
  assert.deepEqual(documentPage({ documents: [] }, 0), { data: { documents: [] } });
});

test('pages keep every character: a BOM, U+FFFD and astral characters at the cut', () => {
  const pieces = ['\uFEFF', 'ก'.repeat(21845), '\uFFFD\uFFFD', '😀'.repeat(20000), '\uFEFFท้าย\uFFFD'];
  for (const lead of ['', 'a', 'ab', 'abc']) {
    const content = lead + pieces.join('');
    let offset = 0;
    let joined = '';
    for (let page = 0; page < 10; page++) {
      const out = documentPage({ document: { version: 2, content } }, offset) as { truncated?: boolean; next_offset?: number; data: { document: { content: string } } };
      const part = out.data.document.content;
      assert.ok(new TextEncoder().encode(part).byteLength <= 64 * 1024);
      // No page ends or starts in the middle of a surrogate pair.
      assert.equal(/[\uD800-\uDBFF]$/.test(part) || /^[\uDC00-\uDFFF]/.test(part), false);
      joined += part;
      if (!out.truncated) break;
      assert.ok(out.next_offset! > offset, 'a page always moves forward');
      offset = out.next_offset!;
    }
    assert.equal(joined, content);
  }
});

test('knowledge_get is refused in a batch, and an offset inside a character moves to its start', async () => {
  let fetched = 0;
  const upstream: typeof fetch = async () => { fetched += 1; return jsonReply({ document: { content: 'x' } }); };
  const callOf = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'knowledge_get', arguments: { path: 'goals/ACTIVE.md' } } });
  const response = await handleRequest(request([callOf(1), callOf(2)]), knowledgeConfig, upstream);
  const replies = await response.json() as { id: number; result: ToolOutput }[];
  assert.equal(replies.length, 2);
  for (const reply of replies) assert.deepEqual(reply.result.structuredContent, { tool: 'knowledge_get', status: 'batch_not_allowed' });
  assert.equal(fetched, 0);
  // '😀' is two UTF-16 units: offset 2 is its second half.
  assert.deepEqual(documentPage({ document: { content: 'a😀b' } }, 2), { data: { document: { content: '😀b' } }, content_chars_total: 4, content_offset: 1 });
  assert.deepEqual(documentPage({ document: { content: 'a😀b' } }, 3), { data: { document: { content: 'b' } }, content_chars_total: 4, content_offset: 3 });
  assert.deepEqual(documentPage({ document: { content: 'abc' } }, 10), { data: { document: { content: '' } }, content_chars_total: 3, content_offset: 3 });
});

test('knowledge_get reads a document larger than the 2 MiB cell limit, and search filters use the API limits', async () => {
  const content = 'x'.repeat(3 * 1024 * 1024);
  const { upstream } = knowledgeUpstream(() => jsonReply({ space: 'knowledge-base', document: { path: 'big.md', version: 1, content } }));
  const big = await call('knowledge_get', knowledgeConfig, upstream, { path: 'big.md', offset: content.length - 10 });
  assert.deepEqual(big.structuredContent, { tool: 'knowledge_get', status: 'ok', content_chars_total: content.length, content_offset: content.length - 10,
    data: { space: 'knowledge-base', document: { path: 'big.md', version: 1, content: 'x'.repeat(10) } } });
  // Lists keep the smaller limit.
  const list = await call('knowledge_list', knowledgeConfig, upstream, {});
  assert.deepEqual(list.structuredContent, { tool: 'knowledge_list', status: 'response_too_large' });
  const never: typeof fetch = async () => assert.fail('must not fetch');
  for (const args of [{ tag: 't'.repeat(61) }, { root_area: 'r'.repeat(81) }, { document_type: 'd'.repeat(81) }, { status: 's'.repeat(101) }, { q: 'q'.repeat(121) }]) {
    assert.equal((await call('knowledge_search', knowledgeConfig, never, args)).isError, true, Object.keys(args)[0]);
  }
  const { seen, upstream: ok } = knowledgeUpstream(() => jsonReply({ summary: {} }));
  await call('knowledge_search', knowledgeConfig, ok, { tag: 't'.repeat(60), status: 's'.repeat(100) });
  assert.equal(seen.length, 1);
});

test('knowledge errors are fixed statuses without the upstream text', async () => {
  const cases: [() => Response | Promise<Response>, Record<string, unknown>][] = [
    [() => jsonReply({ error: 'private upstream detail' }, 403), { status: 'http_error', http_status: 403 }],
    [() => new Response('<html>private</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), { status: 'invalid_response', http_status: 200 }],
    [() => new Response('{broken', { status: 200, headers: { 'Content-Type': 'application/json' } }), { status: 'invalid_response' }],
    [() => new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/' } }), { status: 'http_error', http_status: 302 }],
    [() => { throw new Error('private network detail'); }, { status: 'upstream_error' }],
  ];
  for (const [reply, expected] of cases) {
    const upstream: typeof fetch = async () => reply();
    const result = await call('knowledge_get', knowledgeConfig, upstream, { path: 'goals/ACTIVE.md' });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { tool: 'knowledge_get', ...expected });
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
});

// ---- knowledge_note and /gpt/* (inbox: create-only notes; a GPT Action) -------------------------

const { privateKey: inboxKeyPem, publicKey: inboxPublicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const inboxEnv: Env = { ...knowledgeConfig, KNOWLEDGE_INBOX_PRIVATE_KEY_PEM: inboxKeyPem };
const inboxPath = `${knowledgeOrigin}/api/v1/store/inbox`;
const gptToken = 'gpt-action-private-test-bearer-value';
const gptEnv: Env = { ...inboxEnv, PUBLIC_ORIGIN: 'https://mcp.example.com', GPT_TOKEN_SHA256: createHash('sha256').update(gptToken).digest('hex'),
  GPT_READ_PREFIXES: JSON.stringify([{ space: 'knowledge-base', prefix: 'goals/' }]) };
const created = { space: 'knowledge-base', path: 'inbox/claude/2026-12-17/010203-abcdef12.md', version: 1 };
const gptUrl = (path: string) => `https://mcp.example.com${path}`;
const gptPost = (path: string, body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${gptToken}` }) =>
  new Request(gptUrl(path), { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const gptGet = (path: string, headers: Record<string, string> = { Authorization: `Bearer ${gptToken}` }) => new Request(gptUrl(path), { headers });

test('knowledge_note stays off, and never fetches, until its inbox key and the knowledge origin are set', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  const cases: [Env, Record<string, unknown>][] = [
    [env, { missing: 'KNOWLEDGE_API_ORIGIN' }],
    [knowledgeConfig, { missing: 'KNOWLEDGE_INBOX_PRIVATE_KEY_PEM' }],
    [{ ...inboxEnv, KNOWLEDGE_INBOX_PRIVATE_KEY_PEM: 'not a key' }, { invalid: 'KNOWLEDGE_INBOX_PRIVATE_KEY_PEM' }],
    [{ ...inboxEnv, KNOWLEDGE_READER_PRIVATE_KEY_PEM: undefined, KNOWLEDGE_INBOX_PRIVATE_KEY_PEM: undefined }, { missing: 'KNOWLEDGE_INBOX_PRIVATE_KEY_PEM' }],
  ];
  for (const [config, expected] of cases) {
    const result = await call('knowledge_note', config, never, { title: 'Idea', content: 'text' });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { tool: 'knowledge_note', status: 'not_configured', ...expected });
  }
});

test('knowledge_note writes one create-only note with a token signed by the inbox key, never the reader key', async () => {
  const { seen, upstream } = knowledgeUpstream(() => jsonReply({ ...created, extra: 'not passed on' }, 201));
  const result = await call('knowledge_note', inboxEnv, upstream, { title: 'Idea', content: '# Hi\nbody', tags: ['ai-idea'] });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { tool: 'knowledge_note', status: 'ok', ...created });
  assert.equal(seen.length, 1);
  const [req] = seen;
  assert.equal(req.method, 'POST');
  assert.equal(req.redirect, 'manual');
  assert.equal(req.url, inboxPath);
  assert.deepEqual(await req.json(), { source: 'claude', title: 'Idea', content: '# Hi\nbody', tags: ['ai-idea'] });
  const [header, payload, signature] = req.headers.get('authorization')!.replace(/^Bearer /, '').split('.');
  const signed = `${header}.${payload}`;
  assert.equal(createVerify('RSA-SHA256').update(signed).verify(inboxPublicKey, Buffer.from(signature, 'base64url')), true);
  assert.equal(createVerify('RSA-SHA256').update(signed).verify(readerPublicKey, Buffer.from(signature, 'base64url')), false);
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.deepEqual({ ...claims, iat: 0, nbf: 0, exp: 0, jti: '' }, { iss: 'https://web.example.com', aud: 'knowledge-api', sub: 'owner-subject-1', tenant_id: 'owner', scope: 'knowledge:inbox', iat: 0, nbf: 0, exp: 0, jti: '' });
  assert.equal(claims.exp - claims.iat, 60);
  assert.equal(JSON.stringify(result).includes(signature), false);
});

test('knowledge_note is refused in read-only mode and in a JSON-RPC batch, before any request', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  const valid = { title: 'Idea', content: 'text' };
  const readOnly = await call('knowledge_note', { ...inboxEnv, MCP_READONLY: '1' }, never, valid);
  assert.deepEqual(readOnly.structuredContent, { tool: 'knowledge_note', status: 'read_only' });
  const ask = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'knowledge_note', arguments: valid } });
  const replies = await (await handleRequest(request([ask(1), ask(2)]), inboxEnv, never)).json() as { result: ToolOutput }[];
  assert.equal(replies.length, 2);
  for (const reply of replies) assert.equal(reply.result.structuredContent?.status, 'batch_not_allowed');
});

test('knowledge_note refuses a blank title, and a bad tag, before any request', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  const blank = await call('knowledge_note', inboxEnv, never, { title: '   ', content: 'text' });
  assert.deepEqual(blank.structuredContent, { tool: 'knowledge_note', status: 'invalid_request', reason: 'title_invalid' });
  const controlled = await call('knowledge_note', inboxEnv, never, { title: 'two\nlines', content: 'text' });
  assert.equal(controlled.structuredContent?.status, 'invalid_request');
  for (const args of [{ title: 'a', content: 'b', tags: ['Upper'] }, { title: 'a', content: 'b', source: 'chatgpt' }, { title: 'a', content: 'b', path: 'x.md' }]) {
    assert.equal((await call('knowledge_note', inboxEnv, never, args)).isError, true, JSON.stringify(args));
  }
});

test('knowledge_note errors are fixed statuses without the upstream text', async () => {
  const cases: [() => Response, Record<string, unknown>][] = [
    [() => jsonReply({ error: { code: 'version_conflict', message: 'private detail' } }, 409), { status: 'http_error', http_status: 409 }],
    [() => jsonReply({ error: 'private detail' }, 403), { status: 'http_error', http_status: 403 }],
    [() => new Response('{"space":"x"}', { status: 201, headers: { 'Content-Type': 'application/json' } }), { status: 'invalid_response' }],
    [() => new Response('<html>private</html>', { status: 201, headers: { 'Content-Type': 'text/html' } }), { status: 'invalid_response' }],
  ];
  for (const [reply, expected] of cases) {
    const result = await call('knowledge_note', inboxEnv, async () => reply(), { title: 'Idea', content: 'text' });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { tool: 'knowledge_note', ...expected });
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
});

test('/gpt/openapi.json is public and names only the public origin and bearer auth', async () => {
  const response = await handleRequest(gptGet('/gpt/openapi.json', {}), { PUBLIC_ORIGIN: 'https://mcp.example.com' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  const spec = JSON.parse(text) as { openapi: string; servers: { url: string }[]; paths: Record<string, Record<string, { operationId: string }>>; components: { securitySchemes: Record<string, unknown> } };
  assert.equal(spec.openapi, '3.1.0');
  assert.deepEqual(spec.servers, [{ url: 'https://mcp.example.com' }]);
  assert.equal(spec.paths['/gpt/note'].post.operationId, 'saveNote');
  assert.equal(spec.paths['/gpt/search'].get.operationId, 'searchNotes');
  assert.deepEqual(spec.components.securitySchemes, { bearerAuth: { type: 'http', scheme: 'bearer' } });
  assert.equal(text.includes(gptToken), false);
  assert.equal(text.includes('PRIVATE KEY'), false);
  assert.equal((await handleRequest(gptGet('/gpt/openapi.json', {}), {})).status, 503);
});

test('the GPT bearer and the MCP token each open only their own routes', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  const note = { title: 'Idea', content: 'text' };
  assert.equal((await handleRequest(gptPost('/gpt/note', note, { Authorization: `Bearer ${token}` }), gptEnv, never)).status, 401);
  assert.equal((await handleRequest(request(rpc, { Authorization: `Bearer ${gptToken}` }), gptEnv, never)).status, 401);
  assert.equal((await handleRequest(gptGet('/gpt/search?q=goal', { Authorization: `Bearer ${token}` }), gptEnv, never)).status, 401);
  assert.equal((await handleRequest(gptPost('/gpt/note', note), { ...gptEnv, GPT_TOKEN_SHA256: undefined }, never)).status, 503);
  assert.equal((await handleRequest(gptGet('/gpt/search?q=goal'), { ...gptEnv, GPT_TOKEN_SHA256: undefined }, never)).status, 503);
  assert.equal((await handleRequest(gptGet('/gpt/note'), gptEnv, never)).status, 405);
  assert.equal((await handleRequest(gptGet('/gpt/unknown'), gptEnv, never)).status, 404);
});

test('/gpt/note writes one inbox note with source chatgpt and answers only space, path and version', async () => {
  const { seen, upstream } = knowledgeUpstream(() => jsonReply(created, 201));
  const response = await handleRequest(gptPost('/gpt/note', { title: 'Idea', content: 'text', tags: ['gpt-idea'] }), gptEnv, upstream);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', ...created });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, inboxPath);
  assert.deepEqual(await seen[0].json(), { source: 'chatgpt', title: 'Idea', content: 'text', tags: ['gpt-idea'] });
  // Strict body: a caller cannot name the source or the path.
  const never: typeof fetch = async () => assert.fail('must not fetch');
  for (const [raw, status, code] of [
    [{ title: 'a', content: 'b', source: 'claude' }, 400, 'invalid_body'],
    [{ title: 'a', content: 'b', path: 'notes/x.md' }, 400, 'invalid_body'],
    [{ title: 'a' }, 400, 'invalid_body'],
    [{ title: 'a', content: 'b', tags: ['Upper'] }, 400, 'invalid_body'],
    ['not json', 400, 'invalid_json'],
  ] as [unknown, number, string][]) {
    const bad = await handleRequest(gptPost('/gpt/note', raw), gptEnv, never);
    assert.deepEqual([bad.status, (await bad.json() as { error: string }).error], [status, code], JSON.stringify(raw));
  }
  const wrongType = new Request(gptUrl('/gpt/note'), { method: 'POST', headers: { Authorization: `Bearer ${gptToken}`, 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal((await handleRequest(wrongType, gptEnv, never)).status, 415);
  // Off without the inbox key, and refused in read-only mode, both before any request.
  const offResponse = await handleRequest(gptPost('/gpt/note', { title: 'a', content: 'b' }), { ...gptEnv, KNOWLEDGE_INBOX_PRIVATE_KEY_PEM: undefined }, never);
  assert.deepEqual([offResponse.status, await offResponse.json()], [503, { status: 'not_configured', missing: 'KNOWLEDGE_INBOX_PRIVATE_KEY_PEM' }]);
  const readOnly = await handleRequest(gptPost('/gpt/note', { title: 'a', content: 'b' }), { ...gptEnv, MCP_READONLY: '1' }, never);
  assert.equal(readOnly.status, 403);
  // An upstream refusal is a fixed status with no upstream text.
  const refused = await handleRequest(gptPost('/gpt/note', { title: 'a', content: 'b' }), gptEnv, async () => jsonReply({ error: { message: 'private detail' } }, 409));
  assert.deepEqual([refused.status, await refused.json()], [502, { status: 'http_error', http_status: 409 }]);
});

// The search reads its folders through the store list and get routes, each with the reader token.
function gptSearchUpstream(documents: Record<string, string>, listed: { path: string; version?: number }[] = Object.keys(documents).map(path => ({ path, version: 1 }))) {
  return knowledgeUpstream(req => {
    const url = new URL(req.url);
    if (url.pathname === '/api/v1/store/documents') return jsonReply({ documents: listed, total: listed.length });
    const path = url.searchParams.get('path') ?? '';
    if (!(path in documents)) return jsonReply({ error: 'not_found' }, 404);
    return jsonReply({ space: 'knowledge-base', document: { path, version: 1, content: documents[path] } });
  });
}

test('/gpt/search returns path, title and a short snippet from the allowed folder only', async () => {
  const goals = '---\ntitle: "Goals"\nstatus: inbox\n---\n\n# เป้าหมาย\nปีนี้ตั้งเป้า token ใหม่และพักผ่อน';
  const { seen, upstream } = gptSearchUpstream({ 'goals/ACTIVE.md': goals, 'goals/other.md': 'ไม่เกี่ยว' },
    [{ path: 'goals/ACTIVE.md', version: 1 }, { path: 'goals/other.md', version: 1 }, { path: 'other/secret.md', version: 1 }]);
  const response = await handleRequest(gptGet('/gpt/search?q=' + encodeURIComponent('ตั้งเป้า') + '&limit=5'), gptEnv, upstream);
  assert.equal(response.status, 200);
  const body = await response.json() as { status: string; results: Record<string, unknown>[] };
  assert.equal(body.status, 'ok');
  assert.equal(body.results.length, 1);
  assert.deepEqual(Object.keys(body.results[0]).sort(), ['path', 'snippet', 'space', 'title']);
  assert.equal(body.results[0].path, 'goals/ACTIVE.md');
  assert.equal(body.results[0].title, 'Goals');
  assert.match(String(body.results[0].snippet), /ตั้งเป้า/);
  assert.ok(String(body.results[0].snippet).length <= 240);
  assert.equal(JSON.stringify(body).includes('status: inbox'), false);
  // Only the list and the two allowed documents were read, each with a short read-only token.
  assert.deepEqual(seen.map(req => new URL(req.url).pathname + new URL(req.url).search).sort(), [
    '/api/v1/store/document?space=knowledge-base&path=goals%2FACTIVE.md',
    '/api/v1/store/document?space=knowledge-base&path=goals%2Fother.md',
    '/api/v1/store/documents?space=knowledge-base&prefix=goals%2F&limit=200&offset=0',
  ]);
  for (const req of seen) {
    const [, payload] = req.headers.get('authorization')!.replace(/^Bearer /, '').split('.');
    assert.equal(JSON.parse(Buffer.from(payload, 'base64url').toString()).scope, 'knowledge:read');
  }
});

test('/gpt/search is off without GPT_READ_PREFIXES, refuses bad prefixes, and checks its query before any request', async () => {
  const never: typeof fetch = async () => assert.fail('must not fetch');
  const off = await handleRequest(gptGet('/gpt/search?q=goal'), { ...gptEnv, GPT_READ_PREFIXES: '' }, never);
  assert.deepEqual([off.status, await off.json()], [503, { status: 'not_configured', missing: 'GPT_READ_PREFIXES' }]);
  for (const prefixes of [
    [{ space: 'knowledge-base', prefix: 'goals' }],
    [{ space: 'knowledge-base', prefix: '' }],
    [{ space: 'knowledge-base', prefix: '../secret/' }],
    [{ space: 'knowledge-base', prefix: 'a//b/' }],
    [{ space: 'client-acme', prefix: 'goals/' }],
    '{"space":"knowledge-base","prefix":"goals/"}',
    '[{"space":"knowledge-base","prefix":"goals/","extra":1}]',
    [{ space: 'knowledge-base', prefix: 'goals/' }, { space: 'knowledge-base', prefix: 'a/' }, { space: 'knowledge-base', prefix: 'b/' },
      { space: 'knowledge-base', prefix: 'c/' }, { space: 'knowledge-base', prefix: 'd/' }, { space: 'knowledge-base', prefix: 'e/' }],
  ]) {
    const raw = typeof prefixes === 'string' ? prefixes : JSON.stringify(prefixes);
    const response = await handleRequest(gptGet('/gpt/search?q=goal'), { ...gptEnv, GPT_READ_PREFIXES: raw }, never);
    assert.deepEqual([response.status, (await response.json() as { status?: string }).status], [503, 'not_configured'], raw);
  }
  for (const search of ['/gpt/search', '/gpt/search?q=', '/gpt/search?q=a&q=b', `/gpt/search?q=${'x'.repeat(121)}`]) {
    assert.equal((await handleRequest(gptGet(search), gptEnv, never)).status, 400, search);
  }
  for (const limit of ['0', '21', '1&limit=2', 'many']) {
    assert.equal((await handleRequest(gptGet(`/gpt/search?q=goal&limit=${limit}`), gptEnv, never)).status, 400, limit);
  }
});

test('/gpt/search reads at most 30 documents and says when it stopped', async () => {
  const documents: Record<string, string> = {};
  const listed: { path: string; version: number }[] = [];
  for (let index = 0; index < 40; index++) { documents[`goals/n${index}.md`] = `match ${index}`; listed.push({ path: `goals/n${index}.md`, version: 1 }); }
  const { seen, upstream } = gptSearchUpstream(documents, listed);
  const response = await handleRequest(gptGet('/gpt/search?q=match&limit=20'), gptEnv, upstream);
  const body = await response.json() as { results: unknown[]; examined: number; truncated: boolean };
  assert.equal(body.results.length, 20);
  assert.equal(body.examined, 20);
  assert.equal(seen.filter(req => new URL(req.url).pathname === '/api/v1/store/document').length, 20);
  const noMatch = await (await handleRequest(gptGet('/gpt/search?q=absent'), gptEnv, upstream)).json() as { examined: number; truncated: boolean };
  assert.deepEqual([noMatch.examined, noMatch.truncated], [30, true]);
});
