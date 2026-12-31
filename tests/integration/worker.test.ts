// The bundled handler in Miniflare (real Workers runtime), driven by the official MCP client, with every upstream
// answered here. Nothing leaves the machine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
// Miniflare comes with wrangler (same lockfile entry).
import { convertV4MiniflareOptions, Miniflare, Response as Answer } from 'miniflare';

const ORIGIN = 'https://mcp.example.com';
const CELL = 'https://gateway.bookchaowalit.com/v1/goals';
const full = 'made-up-full-bearer-for-the-runtime-test';
const reader = 'made-up-reader-bearer-for-the-runtime-test';
const owner = 'made-up-upstream-owner-value';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

let mf: Miniflare;
let out: string;
let seen: { method: string; url: string; headers: Record<string, string> }[] = [];
const goals: unknown[] = [];

before(async () => {
  out = mkdtempSync(join(tmpdir(), 'mcp-bundle-'));
  // A small entry around the real handler, for two reasons. The Workers runtime refuses to start a main module that
  // also exports plain values, which src/worker.ts does for its unit tests; and a local runtime puts its loopback
  // address in Host, where Cloudflare puts the public host.
  const entry = join(out, 'entry.ts');
  writeFileSync(entry, [
    `import worker from ${JSON.stringify(resolve('src/worker.ts'))};`,
    'export default {',
    '  fetch(request: Request, env: unknown, ctx: unknown) {',
    '    const headers = new Headers(request.headers);',
    "    headers.set('host', new URL(request.url).host);",
    '    return (worker as any).fetch(new Request(request, { headers }), env, ctx);',
    '  },',
    '};',
  ].join('\n'));
  // --dry-run only bundles; nothing is uploaded and no credential is read.
  execFileSync('npx', ['wrangler', 'deploy', entry, '--config', resolve('wrangler.toml'), '--dry-run', '--outdir', out], {
    stdio: 'pipe',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: readFileSync(join(out, 'entry.js'), 'utf8'),
    // wrangler.toml says 2026-10-04; the runtime locked here (wrangler 4.131.1) knows dates up to 2026-09-18.
    compatibilityDate: '2026-09-18',
    compatibilityFlags: ['nodejs_compat'],
    bindings: {
      MCP_TOKEN_SHA256: sha256(full),
      MCP_READER_TOKEN_SHA256: sha256(reader),
      PUBLIC_ORIGIN: ORIGIN,
      CELLS: JSON.stringify({ goals: CELL }),
      EMPIRE_OWNER_MCP_TOKEN: owner,
    },
    outboundService: async (request) => {
      seen.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers) });
      const { pathname } = new URL(request.url);
      if (pathname.endsWith('/moved')) return new Answer(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } });
      // A cell that echoes the credential it was sent.
      if (pathname.endsWith('/echo')) return Answer.json({ note: `you sent ${request.headers.get('authorization')}` });
      if (request.method === 'POST') goals.push(await request.json());
      return Answer.json({ items: goals }, { status: request.method === 'POST' ? 201 : 200 });
    },
  }));
  await mf.ready;
});

after(async () => {
  await mf?.dispose();
  rmSync(out, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
});

const send = (url: string | URL, init: RequestInit = {}) =>
  mf.dispatchFetch(String(url), {
    method: init.method,
    headers: Object.fromEntries(new Headers(init.headers)),
    body: init.body as string | undefined,
  }) as unknown as Promise<Response>;

async function connect(bearer: string) {
  const client = new Client({ name: 'runtime-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    fetch: send,
  }));
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  return result.structuredContent as Record<string, any>;
}

test('the bundled handler answers health and refuses a caller without the bearer', async () => {
  const health = await send(`${ORIGIN}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const refused = await send(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { Authorization: 'Bearer somebody-else-entirely', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(refused.status, 401);
  assert.equal(seen.length, 0);
});

test('an MCP client writes to a cell and reads it back through the Worker', async () => {
  const client = await connect(full);
  assert.ok((await client.listTools()).tools.some((t) => t.name === 'call_cell'));
  const wrote = await tool(client, 'call_cell', {
    cell: 'goals', method: 'POST', path: '/v1/goals', body: { title: 'made up' }, idempotency_key: 'once-made-up-1',
  });
  assert.equal(wrote.http_status, 201);
  const read = await tool(client, 'call_cell', { cell: 'goals', method: 'GET', path: '/v1/goals' });
  assert.deepEqual(read.data, { items: [{ title: 'made up' }] });
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [`POST ${CELL}/v1/goals`, `GET ${CELL}/v1/goals`]);
  assert.equal(seen[0].headers.authorization, `Bearer ${owner}`);
  assert.equal(seen[0].headers['x-empire-channel'], 'mcp');
  assert.equal(seen[0].headers['idempotency-key'], 'once-made-up-1');
  await client.close();
});

test('the reader bearer can read but its writes never leave the Worker', async () => {
  const client = await connect(reader);
  const refused = await tool(client, 'call_cell', { cell: 'goals', method: 'POST', path: '/v1/goals', body: {} });
  assert.equal(refused.status, 'read_only');
  assert.equal(seen.length, 0);
  assert.equal((await tool(client, 'call_cell', { cell: 'goals', method: 'GET', path: '/v1/goals' })).http_status, 200);
  await client.close();
});

test('an upstream redirect is not followed and an echoed credential does not reach the client', async () => {
  const client = await connect(full);
  const moved = await tool(client, 'call_cell', { cell: 'goals', method: 'GET', path: '/v1/moved' });
  assert.equal(moved.http_status, 302);
  assert.deepEqual(seen.map((s) => s.url), [`${CELL}/v1/moved`]);
  const echoed = await client.callTool({ name: 'call_cell', arguments: { cell: 'goals', method: 'GET', path: '/v1/echo' } });
  assert.match(JSON.stringify(echoed), /you sent Bearer/);
  assert.ok(!JSON.stringify(echoed).includes(owner));
  await client.close();
});
