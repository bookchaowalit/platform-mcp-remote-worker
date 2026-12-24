import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import * as Sentry from '@sentry/cloudflare';
import { sentryOptions } from './sentry.js';
import { IdentityError, ServiceTokenClient, importRsaPrivateKey } from '@empire/platform-sdk';

export interface Env {
  MCP_TOKEN_SHA256?: string;
  PUBLIC_ORIGIN?: string;
  ALLOWED_ORIGINS?: string;
  AI_API_ORIGIN?: string;
  AGENCY_CRM_ORIGIN?: string;
  INCOME_CRM_ORIGIN?: string;
  AI_API_READ_TOKEN?: string;
  /** Gateway token with scope ai:search, for ask_ai_answer (POST /api/ai/answer). */
  AI_API_SEARCH_TOKEN?: string;
  AGENCY_CRM_TOKEN?: string;
  INCOME_CRM_TOKEN?: string;
  CELLS?: string | Record<string, unknown>;
  EMPIRE_OWNER_MCP_TOKEN?: string;
  IDENTITY_CLIENT_ID?: string;
  IDENTITY_CLIENT_PRIVATE_KEY_PEM?: string;
  MCP_READONLY?: string;
  /** Read-only knowledge tools: the API origin (a host in KNOWLEDGE_HOSTS) and the token issuer are vars. */
  KNOWLEDGE_API_ORIGIN?: string;
  KNOWLEDGE_TOKEN_ISSUER?: string;
  /** The hub's own reader key and the owner subject it signs for (secrets). */
  KNOWLEDGE_READER_PRIVATE_KEY_PEM?: string;
  KNOWLEDGE_OWNER_SUBJECT?: string;
  /** Inbox writer key (secret, never the reader key): signs knowledge:inbox tokens for knowledge_note and /gpt/note. */
  KNOWLEDGE_INBOX_PRIVATE_KEY_PEM?: string;
  /** SHA-256 (hex) of the GPT Action bearer (secret). /gpt/* answers 503 until it is set. */
  GPT_TOKEN_SHA256?: string;
  /** JSON list of {space, prefix} the GPT search may read (var; empty = search off). */
  GPT_READ_PREFIXES?: string;
  SENTRY_DSN?: string;
}

type ServiceId = 'ai' | 'agency' | 'income';
interface Service { id: ServiceId; origin: string | null; gateway?: boolean; token?: string; healthPath: string; readPath: string }
type Result = Record<string, unknown>;
type Fetcher = typeof fetch;
const INPUT_LIMIT = 64 * 1024;
const OUTPUT_LIMIT = 512 * 1024;
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

// Configuration is administrator-owned; tool callers cannot supply URLs or paths.
function httpsOrigin(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
        url.search || url.hash || url.port || !url.hostname.includes('.') ||
        url.hostname.includes(':') || /^\d+(\.\d+){3}$/.test(url.hostname) ||
        /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(url.hostname)) return null;
    return url.origin;
  } catch { return null; }
}

// A CRM base may be a bare origin or exactly GATEWAY_ORIGIN + "/v1/<route>" (the edge gateway).
// Behind the gateway every path needs the bearer, health included.
const CRM_GATEWAY_ROUTE = /^\/v1\/[a-z][a-z0-9-]{1,62}\/?$/;
function httpsBase(value?: string): { base: string; gateway: boolean } | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.search || url.hash || url.username || url.password) return null;
    const route = url.pathname === '/' ? '' : url.pathname;
    if (route && (!CRM_GATEWAY_ROUTE.test(route) || url.origin !== GATEWAY_ORIGIN)) return null;
    const origin = httpsOrigin(url.origin);
    return origin ? { base: origin + route.replace(/\/$/, ''), gateway: Boolean(route) } : null;
  } catch { return null; }
}

function crm(id: 'agency' | 'income', value: string, token?: string): Service {
  const base = httpsBase(value);
  return { id, origin: base?.base ?? null, gateway: base?.gateway ?? false, token, healthPath: '/health', readPath: '/api/v1/crm/agency/workspace' };
}

function services(env: Env): Service[] {
  return [
    { id: 'ai', origin: httpsOrigin(env.AI_API_ORIGIN ?? 'https://api.bookchaowalit.com'), token: env.AI_API_READ_TOKEN, healthPath: '/healthz', readPath: '/api/ai/status' },
    crm('agency', env.AGENCY_CRM_ORIGIN ?? 'https://crm-api-production-a7e0.up.railway.app', env.AGENCY_CRM_TOKEN),
    crm('income', env.INCOME_CRM_ORIGIN ?? 'https://crm-api-production-19fd.up.railway.app', env.INCOME_CRM_TOKEN),
  ];
}

class BodyLimitError extends Error {}
async function boundedText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new BodyLimitError();
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function scrubText(value: string, secrets: string[]): string {
  for (const secret of secrets) value = value.split(secret).join('[redacted]');
  return value;
}
// Replaces secret values in every string and property name, without key-based redaction.
function scrub(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') return scrubText(value, secrets);
  if (Array.isArray(value)) return value.map(item => scrub(item, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubText(key, secrets), scrub(item, secrets)]));
  return value;
}
function redact(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') return scrubText(value, secrets);
  if (Array.isArray(value)) return value.map(item => redact(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [scrubText(key, secrets), /(?:token|password|secret|authorization|cookie|api[_-]?key|credential)/i.test(key) ? '[redacted]' : redact(item, secrets)]));
  }
  return value;
}

async function upstream(service: Service, read: boolean, fetcher: Fetcher, secrets: string[]): Promise<Result> {
  if (!service.origin || (read && !service.token)) return { service: service.id, status: 'not_configured' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const authorized = read || (service.gateway && service.token);
    const response = await fetcher(new URL(service.origin + (read ? service.readPath : service.healthPath)), {
      method: 'GET', redirect: 'manual', signal: controller.signal,
      headers: authorized ? { Accept: 'application/json', Authorization: `Bearer ${service.token}` } : { Accept: 'application/json' },
    });
    if (!read || !response.ok) {
      await response.body?.cancel();
      return { service: service.id, status: response.ok ? 'ok' : 'http_error', http_status: response.status };
    }
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json' && !contentType?.endsWith('+json')) {
      await response.body?.cancel();
      return { service: service.id, status: 'invalid_response' };
    }
    const data: unknown = JSON.parse(await boundedText(response.body, OUTPUT_LIMIT));
    return { service: service.id, status: 'ok', data: redact(data, secrets) };
  } catch (error) {
    return { service: service.id, status: error instanceof BodyLimitError ? 'response_too_large' : controller.signal.aborted ? 'timeout' : 'upstream_error' };
  } finally { clearTimeout(timeout); }
}

// --- Tool hub: Solo Empire cell APIs -------------------------------------
// CELLS (wrangler [vars]) maps a cell name to its base URL. Every entry must be
// an HTTPS origin whose host is in this fixed allowlist, so a configuration
// change alone can never turn the hub into a proxy for arbitrary hosts.
export const CELL_HOSTS: readonly string[] = [
  'accounts-api-production-cfee.up.railway.app', 'automation-api-production-af8e.up.railway.app',
  'budgets-api-production-690e.up.railway.app', 'business-assets-api-production.up.railway.app',
  'cash-flow-api-production.up.railway.app', 'content-api-production-bca7.up.railway.app',
  'decisions-api-production-1ef5.up.railway.app', 'diary-api-production-2db8.up.railway.app',
  'finance-accounts-api-production.up.railway.app', 'goals-api-production-c16e.up.railway.app',
  'habits-api-production-e516.up.railway.app', 'health-api-production-c72f.up.railway.app',
  'intake-api-production.up.railway.app', 'investments-api-production.up.railway.app',
  'learning-api-production-3cee.up.railway.app', 'liabilities-api-production.up.railway.app',
  'notifications-api-production-c9d8.up.railway.app', 'offers-api-production.up.railway.app',
  'operating-api-production.up.railway.app',
  'opportunities-api-production.up.railway.app', 'projects-api-production-f4eb.up.railway.app',
  'radar-api-production-7fe7.up.railway.app', 'reconciliations-api-production.up.railway.app',
  'roles-skills-api-production.up.railway.app', 'subscriptions-api-production-b1d4.up.railway.app',
  'tasks-api-production-4785.up.railway.app', 'tax-api-production-57f6.up.railway.app',
  'time-api-production-2050.up.railway.app', 'transactions-api-production-4078.up.railway.app',
  // Book Platform services (bookchaowalit-backend/platform-<svc>, live 2026-10-29 / security 2026-11-02).
  'commerce-api-production-9b24.up.railway.app', 'communication-api-production.up.railway.app',
  'data-api-production-bf8a.up.railway.app', 'developer-api-production-2fad.up.railway.app',
  'logistics-api-production-d3bb.up.railway.app', 'media-api-production-91a5.up.railway.app',
  'security-api-production-f817.up.railway.app', 'workflow-api-production-63de.up.railway.app',
  'payment-api-production-3a91.up.railway.app',
];
// Book Platform services trust only platform-identity tokens bound to their own audience
// (owner-mcp tokens get 401). The hub is an identity service client (client_credentials with a
// private_key_jwt assertion, platform-identity docs/SERVICE-CLIENTS.md) and asks, per audience,
// for that service's owner scopes only. Machine scopes (jobs:work, quotas:reserve/settle) stay
// with their workers, audit:write with posture-monitor (agents cannot forge audit events), and
// quota policy (quotas:write) with the owner. Identity allows at most 32 scopes per client.
export const IDENTITY_ORIGIN = 'https://identity-api-production-fad1.up.railway.app';
export const PLATFORM_CELLS: Readonly<Record<string, { audience: string; scopes: readonly string[] }>> = {
  'platform-commerce': { audience: 'commerce-api', scopes: ['catalog:read', 'catalog:write', 'cart:read', 'cart:write', 'orders:read', 'orders:write', 'promotions:read', 'promotions:write'] },
  'platform-communication': { audience: 'communication-api', scopes: ['messages:read', 'messages:write', 'opt-outs:write'] },
  'platform-data': { audience: 'data-api', scopes: ['cache:read', 'cache:write', 'counters:write', 'documents:read', 'documents:write'] },
  'platform-developer': { audience: 'developer-api', scopes: ['flags:read', 'flags:write'] },
  'platform-logistics': { audience: 'logistics-api', scopes: ['rates:read', 'shipments:read', 'shipments:write', 'labels:write', 'tracking:write'] },
  'platform-media': { audience: 'media-api', scopes: ['files:read', 'files:write'] },
  // Read only: checkouts, refunds and billing changes move money, so they stay out of agent reach.
  'platform-payment': { audience: 'payment-api', scopes: ['payments:read', 'billing:read'] },
  'platform-security': { audience: 'security-api', scopes: ['audit:read', 'references:read', 'references:write'] },
  'platform-workflow': { audience: 'workflow-api', scopes: ['jobs:read', 'jobs:write'] },
};
// Refresh this long before expiry, so a token never runs out during a call.
const TOKEN_REFRESH_MARGIN_SECONDS = 30;
// The assertion, token cache and exchange live in the shared SDK (ServiceTokenClient), one client
// per client id and key. Identity's error body is never read or returned: only that the exchange
// failed and its status.
const platformClients = new Map<string, ServiceTokenClient>();
export function resetPlatformTokens(): void { platformClients.clear(); }

class TokenError extends Error {}

// PKCS#8 ("BEGIN PRIVATE KEY") or PKCS#1 ("BEGIN RSA PRIVATE KEY"); anything else is a configuration error.
async function signingKey(pem: string): Promise<CryptoKey | null> {
  try { return await importRsaPrivateKey(pem); } catch { return null; }
}

async function platformToken(cell: { audience: string; scopes: readonly string[] }, clientId: string, pem: string, key: CryptoKey, fetcher: Fetcher, signal: AbortSignal): Promise<string> {
  const id = `${clientId}|${pem}`;
  let client = platformClients.get(id);
  if (!client) {
    client = new ServiceTokenClient({ identityUrl: IDENTITY_ORIGIN, clientId, privateKey: key, refreshMarginSec: TOKEN_REFRESH_MARGIN_SECONDS, requireExpiresIn: true,
      timeoutMs: UPSTREAM_TIMEOUT_MS });
    platformClients.set(id, client);
  }
  try {
    // This request's fetcher, not the one of the request that made the client.
    return await client.token({ audience: cell.audience, scopes: cell.scopes, signal, fetch: (input, init) => fetcher(input, init) });
  } catch (error) {
    // Refused or malformed answers keep the old token_error status; timeouts and network failures go to failure().
    if (error instanceof IdentityError) {
      if (error.reason === 'too_large') throw new BodyLimitError();
      if (error.reason === 'redirect') throw new TokenError(String(error.httpStatus ?? 0));
      if (error.kind === 'http' || error.kind === 'bad_response') throw new TokenError(String(error.status));
    }
    throw error;
  }
}

// Since 2026-11-03 the cells are reached through the edge gateway (platform-api-gateway SPEC-001):
// a CELLS value may also be exactly GATEWAY_ORIGIN + "/v1/<system>". The gateway host and that
// route shape are fixed here too, so configuration still cannot point the hub anywhere else.
// Rollback: put the direct origin (one of CELL_HOSTS) back in CELLS.
export const GATEWAY_ORIGIN = 'https://gateway.bookchaowalit.com';
const GATEWAY_ROUTE = /^\/v1\/[a-z][a-z0-9-]{1,62}$/;

export function cellBase(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const origin = httpsOrigin(value);
  if (origin && CELL_HOSTS.includes(new URL(origin).hostname)) return origin;
  try {
    const url = new URL(value);
    if (url.origin === GATEWAY_ORIGIN && !url.username && !url.password && !url.search && !url.hash &&
        GATEWAY_ROUTE.test(url.pathname) && value === `${GATEWAY_ORIGIN}${url.pathname}`) return value;
  } catch { /* not a URL */ }
  return null;
}

// What list_cells/describe_cell show: the host, plus the gateway route when there is one.
const cellHost = (base: string) => { const u = new URL(base); return u.pathname === '/' ? u.host : `${u.host}${u.pathname}`; };

// The URL for `path` under a cell base, or null if it would leave that base.
export function cellUrl(base: string, path: string): URL | null {
  const root = new URL(base);
  const prefix = root.pathname === '/' ? '' : root.pathname;
  const target = new URL(`${root.origin}${prefix}${path}`);
  return target.origin === root.origin && target.pathname === `${prefix}${path}` ? target : null;
}

// Cells read this header to tell callers apart (cellkit CHANNELS includes "mcp").
const CELL_CHANNEL = 'mcp';
const CELL_METHODS = ['GET', 'POST', 'PATCH', 'PUT'] as const;
const CELL_BODY_LIMIT = 64 * 1024;
const CELL_RESPONSE_LIMIT = 100 * 1024;
const CELL_READ_LIMIT = 2 * 1024 * 1024;
const OPENAPI_LIMIT = 2 * 1024 * 1024;
const DESCRIBE_LIMIT = 48 * 1024;
const DESCRIBE_TTL_MS = 5 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 15000;
const hubAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
// PUT/PATCH can overwrite records, so clients must not treat call_cell as additive-only.
const callAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

interface Cells { cells: Map<string, string>; rejected: string[]; config: 'ok' | 'missing' | 'invalid' }
function cellsFrom(env: Env): Cells {
  const cells = new Map<string, string>();
  const rejected: string[] = [];
  let raw: unknown = env.CELLS;
  if (raw === undefined || raw === '') return { cells, rejected, config: 'missing' };
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return { cells, rejected, config: 'invalid' }; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { cells, rejected, config: 'invalid' };
  for (const [name, value] of Object.entries(raw)) {
    const base = cellBase(value);
    if (/^[a-z][a-z0-9-]{0,39}$/.test(name) && base) cells.set(name, base);
    else rejected.push(/^[a-z0-9-]{1,40}$/.test(name) ? name : '[invalid-name]');
  }
  return { cells, rejected, config: 'ok' };
}

function readOnly(env: Env): boolean { return /^(1|true|yes)$/i.test(env.MCP_READONLY ?? ''); }

// Callers choose only a /v1/ path below a configured cell: no scheme, host,
// traversal, encoded characters, empty segments or query strings in the path.
export function cellPath(path: string): string | null {
  if (path.length > 512 || !/^\/v1(?:\/[A-Za-z0-9_~.-]+)+\/?$/.test(path)) return null;
  if (path.split('/').some(segment => segment === '.' || segment === '..') || path.includes('..')) return null;
  return path;
}

function contentIsJson(response: Response): boolean {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || Boolean(type?.endsWith('+json'));
}

// A cut-off preview could end in the first characters of a secret; drop them.
function dropSecretPrefix(text: string, secrets: string[]): string {
  for (const secret of secrets) {
    for (let length = Math.min(secret.length - 1, text.length); length >= 4; length--) {
      if (text.endsWith(secret.slice(0, length))) { text = text.slice(0, -length); break; }
    }
  }
  return text;
}

const jsonSize = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
// Keeps responses under CELL_RESPONSE_LIMIT: trims list items (top level or one
// level down) and only falls back to a text preview of already-redacted JSON.
function fitResponse(data: unknown, secrets: string[]): Result {
  if (jsonSize(data) <= CELL_RESPONSE_LIMIT) return { data };
  const trim = (items: unknown[]) => {
    const kept: unknown[] = [];
    let size = 2;
    for (const item of items) {
      size += jsonSize(item) + 1;
      if (size > CELL_RESPONSE_LIMIT * 0.9) break;
      kept.push(item);
    }
    return kept;
  };
  if (Array.isArray(data)) {
    const kept = trim(data);
    return { data: kept, truncated: true, items_returned: kept.length, items_total: data.length };
  }
  if (isObject(data)) {
    const listKey = Object.keys(data).filter(key => Array.isArray(data[key]))
      .sort((left, right) => jsonSize(data[right]) - jsonSize(data[left]))[0];
    if (listKey) {
      const items = data[listKey] as unknown[];
      const kept = trim(items);
      const shortened = { ...data, [listKey]: kept };
      if (jsonSize(shortened) <= CELL_RESPONSE_LIMIT) return { data: shortened, truncated: true, truncated_field: listKey, items_returned: kept.length, items_total: items.length };
    }
  }
  // Budget in UTF-8 bytes; a split trailing character decodes as U+FFFD.
  const head = new TextEncoder().encode(JSON.stringify(data)).subarray(0, CELL_RESPONSE_LIMIT / 2);
  return { truncated: true, preview: dropSecretPrefix(new TextDecoder().decode(head), secrets) };
}

async function withDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try { return await run(controller.signal); } finally { clearTimeout(timeout); }
}

function failure(cell: string, error: unknown, signal?: AbortSignal): Result {
  return { cell, status: error instanceof BodyLimitError ? 'response_too_large' : signal?.aborted ? 'timeout' : 'upstream_error' };
}

type Operation = { method: string; path: string; summary?: string; params?: string[]; body?: string; body_fields?: string[] };
type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clip = (value: unknown, length = 160) => typeof value === 'string' ? value.slice(0, length) : undefined;

function schemaRef(schema: unknown): string | undefined {
  if (!isObject(schema)) return undefined;
  if (typeof schema.$ref === 'string') return schema.$ref.split('/').pop();
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const options = schema[key];
    if (Array.isArray(options)) for (const option of options) { const name = schemaRef(option); if (name) return name; }
  }
  return typeof schema.title === 'string' ? schema.title : typeof schema.type === 'string' ? schema.type : undefined;
}

function fieldsOf(spec: JsonObject, name: string | undefined): string[] | undefined {
  const schemas = isObject(spec.components) && isObject(spec.components.schemas) ? spec.components.schemas : {};
  const schema = name ? schemas[name] : undefined;
  if (!isObject(schema) || !isObject(schema.properties)) return undefined;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(schema.properties).slice(0, 40).map(([field, definition]) =>
    `${field}${required.has(field) ? '' : '?'}:${schemaRef(definition) ?? 'any'}`.slice(0, 80));
}

export function compactOperations(spec: unknown): { operations: Operation[]; omitted: number } {
  const operations: Operation[] = [];
  let omitted = 0;
  if (!isObject(spec) || !isObject(spec.paths)) return { operations, omitted };
  for (const [path, item] of Object.entries(spec.paths)) {
    if (!isObject(item)) continue;
    for (const [method, operation] of Object.entries(item)) {
      if (!['get', 'post', 'patch', 'put', 'delete', 'head', 'options', 'trace'].includes(method) || !isObject(operation)) continue;
      if (!cellPath(path.replace(/\{[A-Za-z0-9_]+\}/g, 'x')) || !(CELL_METHODS as readonly string[]).includes(method.toUpperCase())) { omitted++; continue; }
      const params = (Array.isArray(operation.parameters) ? operation.parameters : [])
        .filter((param): param is JsonObject => isObject(param) && (param.in === 'path' || param.in === 'query') && typeof param.name === 'string')
        .slice(0, 30).map(param => `${param.in}:${String(param.name).slice(0, 60)}${param.required ? '' : '?'}`);
      const content = isObject(operation.requestBody) && isObject(operation.requestBody.content) ? operation.requestBody.content['application/json'] : undefined;
      const body = isObject(content) ? schemaRef(content.schema) : undefined;
      operations.push({ method: method.toUpperCase(), path: path.slice(0, 200), summary: clip(operation.summary),
        ...(params.length ? { params } : {}), ...(body ? { body: body.slice(0, 100), body_fields: fieldsOf(spec, body) } : {}) });
    }
  }
  return { operations, omitted };
}

// Per-isolate cache keyed by the fetch implementation, so tests stay isolated.
const describeCache = new WeakMap<Fetcher, Map<string, { expires: number; result: Result }>>();

async function describeCell(name: string, cells: Cells, fetcher: Fetcher, secrets: string[]): Promise<Result> {
  const origin = cells.cells.get(name);
  if (!origin) return { cell: name, status: 'unknown_cell' };
  let cache = describeCache.get(fetcher);
  if (!cache) { cache = new Map(); describeCache.set(fetcher, cache); }
  const hit = cache.get(origin);
  // Cached per origin; the caller's cell name is set on every hit (aliases may share an origin).
  if (hit && hit.expires > Date.now()) return { ...hit.result, cell: name, cached: true };
  let signal: AbortSignal | undefined;
  try {
    return await withDeadline(async deadline => {
      signal = deadline;
      const response = await fetcher(cellUrl(origin, '/openapi.json')!, { method: 'GET', redirect: 'manual', signal: deadline, headers: { Accept: 'application/json' } });
      if (!response.ok || !contentIsJson(response)) {
        await response.body?.cancel();
        return { cell: name, status: response.ok ? 'invalid_response' : 'http_error', http_status: response.status };
      }
      // Scrub secrets before compaction so clipped summaries cannot keep a partial secret.
      const { operations, omitted } = compactOperations(scrub(JSON.parse(await boundedText(response.body, OPENAPI_LIMIT)), secrets));
      const kept: Operation[] = [];
      let size = 0;
      for (const operation of operations) {
        size += JSON.stringify(operation).length;
        if (size > DESCRIBE_LIMIT) break;
        kept.push(operation);
      }
      const result = redact({ cell: name, status: 'ok', host: cellHost(origin), operations: kept,
        omitted_operations: omitted, truncated: kept.length < operations.length, cached: false }, secrets) as Result;
      cache.set(origin, { expires: Date.now() + DESCRIBE_TTL_MS, result });
      return result;
    });
  } catch (error) { return failure(name, error, signal); }
}

type CallInput = { cell: string; method: string; path: string; query?: Record<string, string | number | boolean>; body?: Record<string, unknown>; idempotency_key?: string; if_match?: string };

async function callCell(input: CallInput, env: Env, cells: Cells, fetcher: Fetcher, secrets: string[]): Promise<Result> {
  const { cell } = input;
  const origin = cells.cells.get(cell);
  if (!origin) return { cell, status: 'unknown_cell' };
  if (!(CELL_METHODS as readonly string[]).includes(input.method)) return { cell, status: 'method_not_allowed' };
  if (readOnly(env) && input.method !== 'GET') return { cell, status: 'read_only' };
  const path = cellPath(input.path);
  if (!path) return { cell, status: 'invalid_path' };
  if (input.method === 'GET' && input.body !== undefined) return { cell, status: 'invalid_request', reason: 'get_has_no_body' };
  const target = cellUrl(origin, path);
  if (!target) return { cell, status: 'invalid_path' };
  for (const [key, value] of Object.entries(input.query ?? {})) target.searchParams.append(key, String(value));
  const body = input.body === undefined ? undefined : JSON.stringify(input.body);
  if (body !== undefined && new TextEncoder().encode(body).byteLength > CELL_BODY_LIMIT) return { cell, status: 'body_too_large' };
  const platform = Object.hasOwn(PLATFORM_CELLS, cell) ? PLATFORM_CELLS[cell] : undefined;
  let key: CryptoKey | null = null;
  if (platform) {
    if (!env.IDENTITY_CLIENT_PRIVATE_KEY_PEM) return { cell, status: 'not_configured', missing: 'IDENTITY_CLIENT_PRIVATE_KEY_PEM' };
    if (!env.IDENTITY_CLIENT_ID || !/^[a-z][a-z0-9-]{2,62}$/.test(env.IDENTITY_CLIENT_ID)) return { cell, status: 'not_configured', missing: 'IDENTITY_CLIENT_ID' };
    key = await signingKey(env.IDENTITY_CLIENT_PRIVATE_KEY_PEM);
    if (!key) return { cell, status: 'not_configured', invalid: 'IDENTITY_CLIENT_PRIVATE_KEY_PEM' };
  } else if (!env.EMPIRE_OWNER_MCP_TOKEN) return { cell, status: 'not_configured', missing: 'EMPIRE_OWNER_MCP_TOKEN' };
  const base = { cell, method: input.method, path };
  let signal: AbortSignal | undefined;
  try {
    return await withDeadline(async deadline => {
      signal = deadline;
      let token = env.EMPIRE_OWNER_MCP_TOKEN!;
      if (platform) {
        try { token = await platformToken(platform, env.IDENTITY_CLIENT_ID!, env.IDENTITY_CLIENT_PRIVATE_KEY_PEM!, key!, fetcher, deadline); }
        catch (error) {
          if (!(error instanceof TokenError) && !(error instanceof SyntaxError)) throw error;
          return { ...base, status: 'token_error', ...(error instanceof TokenError ? { http_status: Number(error.message) } : {}) };
        }
        secrets = [...secrets, token];
      }
      const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}`, 'X-Empire-Channel': CELL_CHANNEL };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (input.idempotency_key) headers['Idempotency-Key'] = input.idempotency_key;
      if (input.if_match) headers['If-Match'] = input.if_match;
      const response = await fetcher(target, { method: input.method, redirect: 'manual', signal: deadline, headers, body });
      const status = response.ok ? 'ok' : 'http_error';
      if (response.status === 204 || response.headers.get('content-length') === '0') {
        await response.body?.cancel();
        return { ...base, status, http_status: response.status, data: null };
      }
      if (!contentIsJson(response)) {
        await response.body?.cancel();
        return { ...base, status: response.ok ? 'invalid_response' : 'http_error', http_status: response.status };
      }
      const text = await boundedText(response.body, CELL_READ_LIMIT);
      // Redact the parsed value first, so any shortened output is built only from redacted data.
      const data = redact(text ? JSON.parse(text) : null, secrets);
      return { ...base, status, http_status: response.status, ...fitResponse(data, secrets) };
    });
  } catch (error) { return { ...base, ...failure(cell, error, signal) }; }
}

function registerCellTools(server: McpServer, env: Env, fetcher: Fetcher, secrets: string[]): void {
  const cells = cellsFrom(env);
  const names = [...cells.cells.keys()].sort();
  const cellName = z.string().max(40).describe(`ชื่อ cell จาก list_cells เช่น ${names.slice(0, 4).join(', ') || 'goals'}`);
  server.registerTool('list_cells', {
    description: 'แสดง Solo Empire cell API ที่ hub เรียกได้ (ชื่อ, host) และสถานะ token โดยไม่เปิดเผยค่า token', inputSchema: {}, annotations: hubAnnotations,
  }, async () => toolResult({ cells: names.map(name => ({ name, host: cellHost(cells.cells.get(name)!) })), config: cells.config,
    rejected: cells.rejected, token_configured: Boolean(env.EMPIRE_OWNER_MCP_TOKEN),
    identity_client_configured: Boolean(env.IDENTITY_CLIENT_ID && env.IDENTITY_CLIENT_PRIVATE_KEY_PEM), read_only: readOnly(env), channel: CELL_CHANNEL,
    allowed_methods: readOnly(env) ? ['GET'] : [...CELL_METHODS] }));
  server.registerTool('describe_cell', {
    description: 'อ่าน /openapi.json ของ cell แล้วคืนรายการ operation แบบย่อ (method, path, summary, params, body schema) ที่ call_cell เรียกได้',
    inputSchema: { cell: cellName }, annotations: hubAnnotations,
  }, async ({ cell }) => toolResult(await describeCell(cell, cells, fetcher, secrets)));
  server.registerTool('call_cell', {
    description: 'เรียก cell API ใต้ /v1/ ด้วย delegated token owner-mcp (GET/POST/PATCH/PUT; ไม่มี DELETE) ใช้ describe_cell ดู operation ก่อน',
    inputSchema: {
      cell: cellName,
      method: z.enum(CELL_METHODS),
      path: z.string().max(512).describe('path ใต้ /v1/ เช่น /v1/goals หรือ /v1/goals/<id>; ไม่มี query string'),
      query: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), z.union([z.string().max(1024), z.number(), z.boolean()])).optional(),
      body: z.record(z.string(), z.unknown()).optional().describe('JSON object สำหรับ POST/PATCH/PUT (ไม่เกิน 64 KiB)'),
      idempotency_key: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/).optional(),
      if_match: z.string().regex(/^[\x21-\x7E]{1,128}$/).optional(),
    },
    annotations: callAnnotations,
  }, async input => toolResult(await callCell(input, env, cells, fetcher, secrets)));
}

// --- Knowledge: read-only tools over platform-knowledge-api ----------------
// The owner's documents (goals, plans, decisions, roles, diary) and the catalog of system docs.
// The hub signs its own 60-second RS256 token (aud knowledge-api, scope knowledge:read) with a
// reader key of its own, which the API lists among its read keys
// (KNOWLEDGE_API_AUTH_EXTRA_PUBLIC_KEY, not the write keys), and these tools send nothing
// but GET to three fixed paths: the hub cannot change or delete a document.
export const KNOWLEDGE_HOSTS: readonly string[] = ['solo-knowledge-api-production.up.railway.app'];
export const KNOWLEDGE_SPACES = ['knowledge-base', 'architecture-docs'] as const;
const KNOWLEDGE_TOKEN_SECONDS = 60;
const KNOWLEDGE_SUBJECT = /^[^\s\x00-\x1f\x7f]{1,512}$/;
// One page of a document's text, in UTF-8 bytes; the rest is read with `offset`.
const KNOWLEDGE_PAGE_BYTES = 64 * 1024;
// The store keeps documents of up to 10 MiB and answers in JSON, so a whole document must fit
// here before it is cut into pages (lists and search keep the 2 MiB cell limit).
// 12 MiB keeps one read (chunks, joined bytes, text and parsed value) well inside the isolate's
// 128 MiB; a document whose JSON form is larger (heavily escaped text) answers response_too_large.
// knowledge_get is refused inside a JSON-RPC batch, so two such reads never run at once.
const KNOWLEDGE_DOCUMENT_READ_LIMIT = 12 * 1024 * 1024;
const knowledgeAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Each signing key has its own name and scope. The reader key only ever signs knowledge:read,
// the inbox key only knowledge:inbox; neither can sign the other's scope (the API refuses it too).
const READER_KEY = { name: 'KNOWLEDGE_READER_PRIVATE_KEY_PEM', scope: 'knowledge:read' } as const;
const INBOX_KEY = { name: 'KNOWLEDGE_INBOX_PRIVATE_KEY_PEM', scope: 'knowledge:inbox' } as const;
type KnowledgeConfig = { origin: string; issuer: string; subject: string; pem: string; scope: string };

function knowledgeConfig(env: Env, role: typeof READER_KEY | typeof INBOX_KEY = READER_KEY): KnowledgeConfig | { missing: string } {
  const origin = httpsOrigin(env.KNOWLEDGE_API_ORIGIN);
  if (!origin || !KNOWLEDGE_HOSTS.includes(new URL(origin).hostname)) return { missing: 'KNOWLEDGE_API_ORIGIN' };
  const issuer = httpsOrigin(env.KNOWLEDGE_TOKEN_ISSUER);
  if (!issuer) return { missing: 'KNOWLEDGE_TOKEN_ISSUER' };
  const subject = env.KNOWLEDGE_OWNER_SUBJECT ?? '';
  if (!KNOWLEDGE_SUBJECT.test(subject)) return { missing: 'KNOWLEDGE_OWNER_SUBJECT' };
  const pem = env[role.name];
  if (!pem) return { missing: role.name };
  return { origin, issuer, subject, pem, scope: role.scope };
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const jsonPart = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));

// Audience and tenant are fixed here, and the scope comes only from the key's role: no tool argument reaches the token.
async function knowledgeToken(config: KnowledgeConfig, key: CryptoKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${jsonPart({ alg: 'RS256', typ: 'JWT' })}.${jsonPart({ iss: config.issuer, aud: 'knowledge-api', sub: config.subject, tenant_id: 'owner',
    scope: config.scope, iat: now, nbf: now, exp: now + KNOWLEDGE_TOKEN_SECONDS, jti: crypto.randomUUID() })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

// A long document comes back one page at a time, so a single call stays small for the model.
// The page ends on a whole character, found by counting UTF-8 bytes per code point: the text is
// never decoded again, so every character of the document (a BOM, U+FFFD) comes back as stored.
// Binary documents (content_base64) are named but not returned: these tools are for text.
export function documentPage(data: unknown, offset: number): Result {
  if (!isObject(data) || !isObject(data.document)) return { data };
  if (typeof data.document.content !== 'string') {
    const { content_base64: _binary, ...meta } = data.document;
    return { data: { ...data, document: meta }, ...(_binary === undefined ? {} : { content_omitted: 'binary' }) };
  }
  const { content, ...meta } = data.document as JsonObject & { content: string };
  // Offsets count UTF-16 code units (JavaScript string positions). One that falls between the two
  // halves of a character moves back to its start, so a page never begins with half a character.
  offset = Math.min(offset, content.length);
  if (offset > 0 && offset < content.length && (content.charCodeAt(offset) & 0xfc00) === 0xdc00 && (content.charCodeAt(offset - 1) & 0xfc00) === 0xd800) offset -= 1;
  let end = offset;
  for (let bytes = 0; end < content.length;) {
    const code = content.codePointAt(end)!;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes + size > KNOWLEDGE_PAGE_BYTES) break;
    bytes += size;
    end += code > 0xffff ? 2 : 1;
  }
  const page = { data: { ...data, document: { ...meta, content: content.slice(offset, end) } }, content_chars_total: content.length, content_offset: offset };
  if (end >= content.length) return page;
  // The next page must come from the same version, or an edit in between would shift the text.
  return { ...page, truncated: true, next_offset: end, ...(typeof meta.version === 'number' ? { next_version: meta.version } : {}) };
}

type KnowledgeQuery = Record<string, string | number | undefined>;
async function knowledgeRead(tool: string, path: string, query: KnowledgeQuery, env: Env, fetcher: Fetcher, secrets: string[],
  shape: (data: unknown) => Result = data => fitResponse(data, secrets), readLimit = CELL_READ_LIMIT): Promise<Result> {
  const config = knowledgeConfig(env);
  if ('missing' in config) return { tool, status: 'not_configured', missing: config.missing };
  const key = await signingKey(config.pem);
  if (!key) return { tool, status: 'not_configured', invalid: 'KNOWLEDGE_READER_PRIVATE_KEY_PEM' };
  const target = new URL(config.origin + path);
  for (const [name, value] of Object.entries(query)) if (value !== undefined && value !== '') target.searchParams.set(name, String(value));
  let signal: AbortSignal | undefined;
  try {
    return await withDeadline(async deadline => {
      signal = deadline;
      const token = await knowledgeToken(config, key);
      const response = await fetcher(target, { method: 'GET', redirect: 'manual', signal: deadline, headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
      if (!response.ok || !contentIsJson(response)) {
        await response.body?.cancel();
        return { tool, status: response.ok ? 'invalid_response' : 'http_error', http_status: response.status };
      }
      // Only secret values are replaced: a document's own words (it may say "token") are left as written.
      return { tool, status: 'ok', ...shape(scrub(JSON.parse(await boundedText(response.body, readLimit)), [...secrets, token])) };
    });
  } catch (error) {
    return { tool, status: error instanceof SyntaxError ? 'invalid_response' : String(failure(tool, error, signal).status) };
  }
}

function registerKnowledgeTools(server: McpServer, env: Env, fetcher: Fetcher, secrets: string[], alone: boolean): void {
  const space = z.enum(KNOWLEDGE_SPACES).default('knowledge-base').describe('knowledge-base = เอกสารส่วนตัวของเจ้าของ (เป้าหมาย แผน การตัดสินใจ บทบาท ไดอารี่); architecture-docs = เอกสารระบบ');
  const filter = (max: number) => z.string().max(max).optional();
  server.registerTool('knowledge_search', {
    description: 'ค้น catalog ของเอกสารระบบ (metadata: ชื่อ ประเภท สถานะ tag) ด้วยคำค้นหรือตัวกรอง; อ่านอย่างเดียว ไม่คืนเนื้อหาเอกสาร',
    inputSchema: { q: filter(120), root_area: filter(80), document_type: filter(80), status: filter(100), tag: filter(60),
      limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().min(0).max(5000).default(0) },
    annotations: knowledgeAnnotations,
  }, async input => toolResult(await knowledgeRead('knowledge_search', '/api/v1/knowledge', input, env, fetcher, secrets)));
  server.registerTool('knowledge_list', {
    description: 'แสดงรายการเอกสารในคลังความรู้ตาม path prefix (เช่น goals/, decisions/, diary/entries/2026/12/); คืน metadata เท่านั้น ใช้ก่อน knowledge_get',
    inputSchema: { space, prefix: z.string().max(500).default(''), limit: z.number().int().min(1).max(200).default(100), offset: z.number().int().min(0).default(0) },
    annotations: knowledgeAnnotations,
  }, async input => toolResult(await knowledgeRead('knowledge_list', '/api/v1/store/documents', input, env, fetcher, secrets)));
  server.registerTool('knowledge_get', {
    description: 'อ่านเนื้อหาเอกสารข้อความหนึ่งฉบับจากคลังความรู้ (อ่านอย่างเดียว); เอกสารยาวคืนทีละหน้า ให้เรียกซ้ำด้วย offset = next_offset และ version = next_version; ไฟล์ binary คืนแค่ metadata',
    inputSchema: { space, path: z.string().min(1).max(500).describe('path จาก knowledge_list เช่น goals/ACTIVE.md'), version: z.number().int().min(1).optional(),
      offset: z.number().int().min(0).default(0).describe('ตำแหน่งที่เริ่มอ่าน (หน่วย UTF-16 ตามที่ next_offset คืนมา)') },
    annotations: knowledgeAnnotations,
  }, async ({ offset, ...query }) => toolResult(alone
    ? await knowledgeRead('knowledge_get', '/api/v1/store/document', query, env, fetcher, secrets, data => documentPage(data, offset), KNOWLEDGE_DOCUMENT_READ_LIMIT)
    // A whole document is held in memory before it is paged: one at a time.
    : { tool: 'knowledge_get', status: 'batch_not_allowed' }));
}

// --- Inbox: append-only notes (platform-knowledge-api POST /api/v1/store/inbox) ---------------
// knowledge_note (MCP) and POST /gpt/note (GPT Action) add one private note to the owner's inbox.
// The API can create that file and nothing else: an inbox token cannot update, delete or read.
const INBOX_PATH = '/api/v1/store/inbox';
const INBOX_CONTENT_BYTES = 64 * 1024;
const INBOX_RESPONSE_LIMIT = 16 * 1024;
const TAG_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const noteShape = {
  title: z.string().min(1).max(200).describe('หัวข้อของโน้ต (1–200 ตัวอักษร)'),
  content: z.string().min(1).describe('เนื้อหาโน้ต เป็นข้อความ (ไม่เกิน 64 KiB)'),
  tags: z.array(z.string().min(1).max(40).regex(TAG_SLUG)).max(10).optional().describe('แท็กไม่เกิน 10 ตัว: ตัวพิมพ์เล็ก a-z 0-9 และขีดคั่น'),
};
const noteSchema = z.object(noteShape).strict();
type NoteInput = z.infer<typeof noteSchema>;
const noteAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

// The rules the schema cannot express: a blank or control-character title, and the 64 KiB UTF-8 limit.
function noteProblem(note: NoteInput): string | null {
  if (!note.title.trim() || /[\x00-\x1f\x7f]/.test(note.title)) return 'title';
  if (new TextEncoder().encode(note.content).byteLength > INBOX_CONTENT_BYTES) return 'content';
  return null;
}

// One create-only POST. The source is fixed by the caller (claude or chatgpt), never by the note.
async function inboxWrite(env: Env, fetcher: Fetcher, source: 'claude' | 'chatgpt', note: NoteInput): Promise<Result> {
  if (readOnly(env)) return { status: 'read_only' };
  const config = knowledgeConfig(env, INBOX_KEY);
  if ('missing' in config) return { status: 'not_configured', missing: config.missing };
  const key = await signingKey(config.pem);
  if (!key) return { status: 'not_configured', invalid: INBOX_KEY.name };
  const problem = noteProblem(note);
  if (problem) return { status: 'invalid_request', reason: `${problem}_invalid` };
  const body = JSON.stringify({ source, title: note.title, content: note.content, ...(note.tags ? { tags: note.tags } : {}) });
  let signal: AbortSignal | undefined;
  try {
    return await withDeadline(async deadline => {
      signal = deadline;
      const token = await knowledgeToken(config, key);
      const response = await fetcher(new URL(config.origin + INBOX_PATH), {
        method: 'POST', redirect: 'manual', signal: deadline, body,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      });
      if (response.status !== 201) {
        await response.body?.cancel();
        return { status: response.ok ? 'invalid_response' : 'http_error', http_status: response.status };
      }
      if (!contentIsJson(response)) {
        await response.body?.cancel();
        return { status: 'invalid_response' };
      }
      const data: unknown = JSON.parse(await boundedText(response.body, INBOX_RESPONSE_LIMIT));
      // Only the three fields the API promises; the rest of the answer is not passed on.
      if (!isObject(data) || typeof data.space !== 'string' || typeof data.path !== 'string' || typeof data.version !== 'number') return { status: 'invalid_response' };
      return { status: 'ok', space: data.space, path: data.path, version: data.version };
    });
  } catch (error) {
    return { status: error instanceof SyntaxError ? 'invalid_response' : String(failure('knowledge_note', error, signal).status) };
  }
}

function registerNoteTool(server: McpServer, env: Env, fetcher: Fetcher, alone: boolean): void {
  server.registerTool('knowledge_note', {
    description: 'บันทึกโน้ตสั้น ๆ ลงกล่องรับของคลังความรู้ (inbox) เป็นไฟล์ใหม่ที่แก้ไขหรือลบไม่ได้ (source = claude); อ่านหรือแก้เอกสารอื่นไม่ได้; เรียกใน batch ไม่ได้',
    inputSchema: noteShape, annotations: noteAnnotations,
  }, async input => {
    // Not in a JSON-RPC batch: a batch could fan one request out into many writes.
    if (!alone) return toolResult({ tool: 'knowledge_note', status: 'batch_not_allowed' });
    return toolResult({ tool: 'knowledge_note', ...(await inboxWrite(env, fetcher, 'claude', input)) });
  });
}

// --- GPT Action (REST under /gpt/*) -----------------------------------------------------------
// A custom GPT's Action speaks OpenAPI with a bearer, not MCP. It gets the same inbox write
// (POST /gpt/note, source chatgpt) and a read-only search over the folders in GPT_READ_PREFIXES
// (GET /gpt/search). Its bearer (GPT_TOKEN_SHA256) opens /gpt/* only; the MCP token opens /mcp only.
const GPT_SEARCH_LIMIT = 20;
const GPT_SEARCH_QUERY = 120;
const GPT_SEARCH_DOCS = 30; // most documents one search reads (memory and subrequests)
const GPT_LIST_LIMIT = 200;
const GPT_DOCUMENT_BYTES = 512 * 1024; // one document read by a search
const GPT_SNIPPET = 240;
const GPT_PREFIX = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,499}\/$/;

export function gptReadPrefixes(env: Env): { entries: { space: string; prefix: string }[]; config: 'ok' | 'missing' | 'invalid' } {
  const raw = env.GPT_READ_PREFIXES?.trim() ?? '';
  if (!raw) return { entries: [], config: 'missing' };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { entries: [], config: 'invalid' }; }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 5) return { entries: [], config: 'invalid' };
  const entries: { space: string; prefix: string }[] = [];
  for (const item of parsed) {
    // A folder ends with "/", so "goals/" never matches "goals-old/"; no "..", "." or "//" segments.
    if (!isObject(item) || Object.keys(item).some(key => key !== 'space' && key !== 'prefix') ||
        typeof item.space !== 'string' || typeof item.prefix !== 'string' ||
        !(KNOWLEDGE_SPACES as readonly string[]).includes(item.space) || !GPT_PREFIX.test(item.prefix) ||
        item.prefix.includes('//') || item.prefix.split('/').some(segment => segment === '..' || segment === '.')) return { entries: [], config: 'invalid' };
    entries.push({ space: item.space, prefix: item.prefix });
  }
  return { entries, config: 'ok' };
}

// The title of a note: its frontmatter title (a JSON string), else the first heading, else the file name.
function titleOf(text: string, path: string): string {
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
  const line = front ? /^title:[ \t]*(.+)$/m.exec(front)?.[1]?.trim() : undefined;
  if (line) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'string') return parsed.slice(0, 200);
    } catch { /* a plain YAML value: used as written */ }
    return line.slice(0, 200);
  }
  const heading = /^# (.+)$/m.exec(text)?.[1];
  return (heading ?? path.split('/').pop() ?? path).trim().slice(0, 200);
}

// Lists each allowed folder (the store filters by prefix on the server), reads at most
// GPT_SEARCH_DOCS documents, and returns only path, title and a short snippet, never a document.
async function gptSearch(q: string, limit: number, env: Env, fetcher: Fetcher, secrets: string[]): Promise<Result> {
  const { entries, config } = gptReadPrefixes(env);
  if (config !== 'ok') return config === 'missing' ? { status: 'not_configured', missing: 'GPT_READ_PREFIXES' } : { status: 'not_configured', invalid: 'GPT_READ_PREFIXES' };
  const needle = q.toLowerCase();
  const results: Result[] = [];
  let examined = 0;
  let skipped = 0;
  let truncated = false;
  scan: for (const { space, prefix } of entries) {
    const listed = await knowledgeRead('gpt_search', '/api/v1/store/documents', { space, prefix, limit: GPT_LIST_LIMIT, offset: 0 }, env, fetcher, secrets, data => ({ data }));
    if (listed.status !== 'ok') return { status: listed.status, ...(listed.http_status === undefined ? {} : { http_status: listed.http_status }), ...(listed.missing === undefined ? {} : { missing: listed.missing }) };
    const documents = isObject(listed.data) && Array.isArray(listed.data.documents) ? listed.data.documents : undefined;
    if (!documents) return { status: 'invalid_response' };
    for (const meta of documents) {
      if (results.length >= limit) break scan;
      const path = isObject(meta) && typeof meta.path === 'string' ? meta.path : '';
      if (!path.startsWith(prefix)) { skipped++; continue; }
      if (examined >= GPT_SEARCH_DOCS) { truncated = true; break scan; }
      examined++;
      const read = await knowledgeRead('gpt_search', '/api/v1/store/document', { space, path }, env, fetcher, secrets, data => ({ data }), GPT_DOCUMENT_BYTES);
      const document = read.status === 'ok' && isObject(read.data) && isObject(read.data.document) ? read.data.document : undefined;
      if (!document || typeof document.content !== 'string') { skipped++; continue; }
      const text = document.content;
      // The snippet and the match come from the body only: the frontmatter (status, received_at) is not text to show.
      const body = text.replace(/^---\n[\s\S]*?\n---\n*/, '');
      const at = body.toLowerCase().indexOf(needle);
      const title = titleOf(text, path);
      if (at < 0 && !title.toLowerCase().includes(needle)) continue;
      const start = at < 0 ? 0 : Math.max(0, at - 80);
      const snippet = body.slice(start, start + GPT_SNIPPET).replace(/\s+/g, ' ').trim();
      results.push({ space, path, title: scrubText(title, secrets), snippet: scrubText(snippet, secrets) });
    }
  }
  return { status: 'ok', query: q, results, examined, skipped, truncated };
}

// Constant-time check of "Authorization: Bearer <token>" against a SHA-256 hex digest.
async function bearerMatches(request: Request, expectedSha256: string | undefined): Promise<boolean> {
  const header = request.headers.get('authorization') ?? '';
  if (!/^Bearer [\x21-\x7E]{16,4096}$/.test(header) || !/^[a-f0-9]{64}$/i.test(expectedSha256 ?? '')) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(header.slice(7)));
  const actual = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const expected = expectedSha256!.toLowerCase();
  let difference = 0;
  for (let index = 0; index < 64; index++) difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  return difference === 0;
}

// The OpenAPI 3.1 document a custom GPT imports. Only the server URL varies (PUBLIC_ORIGIN).
export function gptOpenApi(origin: string): Record<string, unknown> {
  const security = [{ bearerAuth: [] }];
  const error = (description: string) => ({ description, content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } } } });
  return {
    openapi: '3.1.0',
    info: { title: 'Solo Empire notes', version: '1.0.0', description: 'Save a short note to the owner inbox, and search the folders the owner allowed.' },
    servers: [{ url: origin }],
    paths: {
      '/gpt/note': { post: {
        operationId: 'saveNote', summary: 'Save a short note to the owner inbox (a new private file; cannot be edited or deleted here)', security,
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/NoteInput' } } } },
        responses: {
          '200': { description: 'Saved', content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string' }, space: { type: 'string' }, path: { type: 'string' }, version: { type: 'integer' } } } } } },
          '400': error('The note does not match the contract'), '401': error('Missing or wrong bearer'), '503': error('Not configured'),
        },
      } },
      '/gpt/search': { get: {
        operationId: 'searchNotes', summary: 'Search the folders the owner allowed (read only): returns path, title and a short snippet', security,
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: GPT_SEARCH_QUERY }, description: 'Words to find (case-insensitive)' },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: GPT_SEARCH_LIMIT, default: 10 } },
        ],
        responses: {
          '200': { description: 'Matches', content: { 'application/json': { schema: { $ref: '#/components/schemas/SearchResults' } } } },
          '400': error('Bad query or limit'), '401': error('Missing or wrong bearer'), '503': error('Not configured'),
        },
      } },
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: {
        NoteInput: { type: 'object', additionalProperties: false, required: ['title', 'content'], properties: {
          title: { type: 'string', minLength: 1, maxLength: 200, description: 'Short title' },
          content: { type: 'string', minLength: 1, description: 'Note text, up to 64 KiB' },
          tags: { type: 'array', maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 40, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' }, description: 'Optional lower-case tags' },
        } },
        SearchResults: { type: 'object', properties: {
          status: { type: 'string' }, query: { type: 'string' }, examined: { type: 'integer' }, skipped: { type: 'integer' }, truncated: { type: 'boolean' },
          results: { type: 'array', items: { type: 'object', properties: { space: { type: 'string' }, path: { type: 'string' }, title: { type: 'string' }, snippet: { type: 'string' } } } },
        } },
      },
    },
  };
}

const gptStatuses: Record<string, number> = { ok: 200, read_only: 403, not_configured: 503, invalid_request: 400, timeout: 504 };
function gptJson(status: number, payload: unknown): Response {
  return Response.json(payload, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

async function handleGpt(request: Request, env: Env, fetcher: Fetcher): Promise<Response> {
  const url = new URL(request.url);
  const publicOrigin = httpsOrigin(env.PUBLIC_ORIGIN);
  if (!publicOrigin) return jsonError(503, 'not_configured');
  if (url.origin !== publicOrigin || (request.headers.has('host') && request.headers.get('host') !== new URL(publicOrigin).host)) return jsonError(403, 'forbidden');
  const origin = request.headers.get('origin');
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map(value => httpsOrigin(value.trim())).filter(Boolean);
  if (origin !== null && (!httpsOrigin(origin) || !allowed.includes(origin))) return jsonError(403, 'forbidden');
  // The schema is public: it names no secret, only the server URL.
  if (url.pathname === '/gpt/openapi.json') {
    return request.method === 'GET' ? gptJson(200, gptOpenApi(publicOrigin)) : jsonError(405, 'method_not_allowed');
  }
  if (url.pathname !== '/gpt/note' && url.pathname !== '/gpt/search') return jsonError(404, 'not_found');
  if (!/^[a-f0-9]{64}$/i.test(env.GPT_TOKEN_SHA256 ?? '')) return jsonError(503, 'not_configured');
  if (!(await bearerMatches(request, env.GPT_TOKEN_SHA256))) return jsonError(401, 'unauthorized');
  if (url.pathname === '/gpt/note') {
    if (request.method !== 'POST') return jsonError(405, 'method_not_allowed');
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return jsonError(415, 'unsupported_media_type');
    let parsed: unknown;
    try { parsed = JSON.parse(await boundedText(request.body, INPUT_LIMIT)); }
    catch (error) { return jsonError(error instanceof BodyLimitError ? 413 : 400, error instanceof BodyLimitError ? 'body_too_large' : 'invalid_json'); }
    const note = noteSchema.safeParse(parsed);
    if (!note.success) return jsonError(400, 'invalid_body');
    return gptResult(await inboxWrite(env, fetcher, 'chatgpt', note.data));
  }
  if (request.method !== 'GET') return jsonError(405, 'method_not_allowed');
  const queries = url.searchParams.getAll('q');
  const q = (queries[0] ?? '').trim();
  if (queries.length !== 1 || !q || q.length > GPT_SEARCH_QUERY) return jsonError(400, 'invalid_query');
  const limits = url.searchParams.getAll('limit');
  if (limits.length > 1 || (limits.length === 1 && !/^\d{1,2}$/.test(limits[0]))) return jsonError(400, 'invalid_limit');
  const limit = limits.length === 1 ? Number(limits[0]) : 10;
  if (limit < 1 || limit > GPT_SEARCH_LIMIT) return jsonError(400, 'invalid_limit');
  return gptResult(await gptSearch(q, limit, env, fetcher, secretValues(env)));
}

function gptResult(result: Result): Response {
  return gptJson(gptStatuses[String(result.status)] ?? 502, result);
}

// Values the output must never show: every credential the Worker holds.
function secretValues(env: Env): string[] {
  return [env.MCP_TOKEN_SHA256, env.EMPIRE_OWNER_MCP_TOKEN, env.IDENTITY_CLIENT_PRIVATE_KEY_PEM, env.AI_API_SEARCH_TOKEN,
    env.KNOWLEDGE_READER_PRIVATE_KEY_PEM, env.KNOWLEDGE_INBOX_PRIVATE_KEY_PEM, env.AI_API_READ_TOKEN, env.AGENCY_CRM_TOKEN, env.INCOME_CRM_TOKEN]
    .filter((value): value is string => Boolean(value));
}

// ask_ai_answer: the gateway's web-grounded answer (SPEC-006 of platform-ai-gateway-api).
// Body fields other than the question and search options are fixed here: the question is always
// sent as public data, so it must never carry private material.
const ANSWER_PATH = '/api/ai/answer';
const ANSWER_TIMEOUT_MS = 90000;
const ANSWER_HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const answerAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
type AnswerInput = { question: string; max_searches?: number; context_size?: 'low' | 'medium' | 'high'; allowed_domains?: string[] };
// A web question is short. The cap also limits how much text one call could carry out.
const ANSWER_MAX_CHARS = 1000;
// Text that looks like a person's or a record's details rather than a public web question:
// e-mail addresses, phone and ID numbers (9+ digits, spaces/dashes allowed), UUIDs and long
// hex/cuid record ids. The question goes out as public data, so such text is refused, not sent.
const PRIVATE_LOOKING: [string, RegExp][] = [
  ['email', /[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}/],
  ['number', /(?:\+?\d[\s-]?){9,}/],
  ['record_id', /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,}|c[a-z0-9]{24,})\b/i],
];
export function privateLookingParts(question: string): string[] {
  return PRIVATE_LOOKING.filter(([, pattern]) => pattern.test(question)).map(([name]) => name);
}

async function askAiAnswer(input: AnswerInput, env: Env, fetcher: Fetcher, secrets: string[], alone: boolean): Promise<Result> {
  const origin = httpsOrigin(env.AI_API_ORIGIN ?? 'https://api.bookchaowalit.com');
  if (!origin || !env.AI_API_SEARCH_TOKEN) return { service: 'ai', status: 'not_configured' };
  // It spends provider budget, so the read-only switch turns it off with the other writes.
  if (readOnly(env)) return { service: 'ai', status: 'read_only' };
  // Not in a JSON-RPC batch: a batch could read CRM data and send it out in the same request,
  // and could fan one request out into many paid searches.
  if (!alone) return { service: 'ai', status: 'batch_not_allowed' };
  const flagged = privateLookingParts(input.question);
  if (flagged.length) return { service: 'ai', status: 'private_data_suspected', found: flagged };
  const search: Record<string, unknown> = {};
  if (input.max_searches !== undefined) search.max_searches = input.max_searches;
  if (input.context_size !== undefined) search.context_size = input.context_size;
  if (input.allowed_domains !== undefined) search.allowed_domains = input.allowed_domains;
  const body = JSON.stringify({
    route: 'mcp-hub-answer', prompt_version: 'mcp-hub-answer-v1', profile: 'balanced', privacy_class: 'public',
    token_budget: 4096, max_output_tokens: 1500,
    messages: [{ role: 'user', content: input.question }],
    ...(Object.keys(search).length ? { search } : {}),
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ANSWER_TIMEOUT_MS);
  try {
    const response = await fetcher(new URL(origin + ANSWER_PATH), {
      method: 'POST', redirect: 'manual', signal: controller.signal, body,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${env.AI_API_SEARCH_TOKEN}`, 'X-Empire-Channel': CELL_CHANNEL },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { service: 'ai', status: 'http_error', http_status: response.status };
    }
    if (!contentIsJson(response)) {
      await response.body?.cancel();
      return { service: 'ai', status: 'invalid_response' };
    }
    const data = redact(JSON.parse(await boundedText(response.body, OUTPUT_LIMIT)), secrets);
    if (!isObject(data) || typeof data.content !== 'string') return { service: 'ai', status: 'invalid_response' };
    const citations = Array.isArray(data.citations)
      ? data.citations.filter((c): c is JsonObject => isObject(c) && typeof c.url === 'string' && typeof c.title === 'string').map(c => ({ title: c.title, url: c.url }))
      : [];
    return {
      service: 'ai', status: 'ok', answer: data.content, citations,
      searches: typeof data.searches === 'number' ? data.searches : null,
      model: typeof data.model === 'string' ? data.model : null,
      estimated_cost_usd: typeof data.estimated_cost_usd === 'number' ? data.estimated_cost_usd : null,
    };
  } catch (error) {
    return { service: 'ai', status: error instanceof BodyLimitError ? 'response_too_large' : controller.signal.aborted ? 'timeout' : 'upstream_error' };
  } finally { clearTimeout(timeout); }
}

function registerAnswerTool(server: McpServer, env: Env, fetcher: Fetcher, secrets: string[], alone: boolean): void {
  server.registerTool('ask_ai_answer', {
    description: 'ถามคำถามที่ต้องใช้ข้อมูลสดจากเว็บ (ราคา ข่าว เหตุการณ์ล่าสุด เอกสารรุ่นใหม่) ผ่าน Central AI Gateway: ค้นเว็บแล้วตอบ (ภาษาไทยเป็นค่าเริ่ม) พร้อมแหล่งอ้างอิง ใช้เงินครั้งละไม่กี่เซนต์ ส่งได้เฉพาะคำถามที่เป็นข้อมูลสาธารณะ ห้ามใส่ข้อมูลส่วนตัวหรือข้อมูลจาก CRM/cell (อีเมล เบอร์โทร เลขบัตร รหัสรายการ ถูกปฏิเสธ) และเรียกใน batch ไม่ได้',
    inputSchema: {
      question: z.string().trim().min(1).max(ANSWER_MAX_CHARS).describe('คำถาม (ข้อมูลสาธารณะเท่านั้น, ไม่เกิน 1000 ตัวอักษร)'),
      max_searches: z.number().int().min(1).max(5).optional().describe('ค้นเว็บได้สูงสุดกี่ครั้ง (ค่าเริ่ม 3)'),
      context_size: z.enum(['low', 'medium', 'high']).optional().describe('ปริมาณเนื้อหาจากผลค้นที่ให้โมเดลอ่าน (ค่าเริ่ม medium)'),
      allowed_domains: z.array(z.string().regex(ANSWER_HOSTNAME)).max(20).optional().describe('ค้นเฉพาะโดเมนเหล่านี้ เช่น ["goldtraders.or.th"]'),
    },
    annotations: answerAnnotations,
  }, async input => toolResult(await askAiAnswer(input, env, fetcher, secrets, alone)));
}

const errorStatuses = new Set(['not_configured', 'http_error', 'invalid_response', 'response_too_large', 'timeout', 'upstream_error',
  'unknown_cell', 'method_not_allowed', 'read_only', 'invalid_path', 'invalid_request', 'body_too_large', 'token_error',
  'batch_not_allowed', 'private_data_suspected']);
function toolResult(result: Result) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result,
    ...(errorStatuses.has(String(result.status)) ? { isError: true } : {}) };
}

function serverFor(env: Env, fetcher: Fetcher, alone = true): McpServer {
  const server = new McpServer({ name: 'solo-empire-mcp-remote', version: '1.0.0' });
  const configured = services(env);
  const secrets = secretValues(env);
  server.registerTool('list_remote_services', {
    description: 'แสดงบริการ API ที่ตั้งค่าไว้ โดยไม่เปิดเผย token; การตั้งค่าไม่ยืนยันว่าบริการออนไลน์', inputSchema: {}, annotations,
  }, async () => toolResult({ services: configured.map(service => ({ id: service.id, origin: service.origin, origin_configured: Boolean(service.origin), read_token_configured: Boolean(service.token), availability: 'not_checked' })) }));
  server.registerTool('check_remote_services', {
    description: 'ตรวจ HTTP health ของบริการ API ที่ตั้งค่าไว้ และคืนสถานะโดยไม่อ่านเนื้อหาตอบกลับ', inputSchema: {}, annotations,
  }, async () => toolResult({ services: await Promise.all(configured.map(service => upstream(service, false, fetcher, secrets))) }));
  const names = { ai: 'get_ai_status', agency: 'get_agency_workspace', income: 'get_income_workspace' };
  for (const service of configured) server.registerTool(names[service.id], {
    description: `อ่านข้อมูลจากบริการ ${service.id} ผ่าน API ที่อนุญาต`, inputSchema: {}, annotations,
  }, async () => toolResult(await upstream(service, true, fetcher, secrets)));
  registerCellTools(server, env, fetcher, secrets);
  registerKnowledgeTools(server, env, fetcher, secrets, alone);
  registerNoteTool(server, env, fetcher, alone);
  registerAnswerTool(server, env, fetcher, secrets, alone);
  return server;
}

function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
function authConfigured(env: Env): boolean { return /^[a-f0-9]{64}$/i.test(env.MCP_TOKEN_SHA256 ?? ''); }
// /mcp accepts only the MCP token; /gpt/* accepts only the GPT token (see handleGpt).
async function authorized(request: Request, env: Env): Promise<boolean> {
  return bearerMatches(request, env.MCP_TOKEN_SHA256);
}

// A fresh SDK server/transport for every request avoids isolate or laptop state.
export async function handleRequest(request: Request, env: Env, fetcher: Fetcher = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/healthz' && request.method === 'GET') {
    return authConfigured(env) && httpsOrigin(env.PUBLIC_ORIGIN) ? Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } }) : jsonError(503, 'not_configured');
  }
  if (url.pathname.startsWith('/gpt/')) return handleGpt(request, env, fetcher);
  if (url.pathname !== '/mcp') return jsonError(404, 'not_found');
  if (!authConfigured(env)) return jsonError(503, 'not_configured');
  const publicOrigin = httpsOrigin(env.PUBLIC_ORIGIN);
  if (!publicOrigin) return jsonError(503, 'not_configured');
  if (url.origin !== publicOrigin || (request.headers.has('host') && request.headers.get('host') !== new URL(publicOrigin).host)) return jsonError(403, 'forbidden');
  const origin = request.headers.get('origin');
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map(value => httpsOrigin(value.trim())).filter(Boolean);
  if (origin !== null && (!httpsOrigin(origin) || !allowed.includes(origin))) return jsonError(403, 'forbidden');
  if (!(await authorized(request, env))) return jsonError(401, 'unauthorized');
  if (request.method !== 'POST') return jsonError(405, 'method_not_allowed');
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return jsonError(415, 'unsupported_media_type');
  let parsedBody: unknown;
  try { parsedBody = JSON.parse(await boundedText(request.body, INPUT_LIMIT)); }
  catch (error) { return jsonError(error instanceof BodyLimitError ? 413 : 400, error instanceof BodyLimitError ? 'body_too_large' : 'invalid_json'); }
  const server = serverFor(env, fetcher, !(Array.isArray(parsedBody) && parsedBody.length > 1));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody });
    // JSON mode resolves only once all replies exist. Consume before closing.
    const bytes = await response.arrayBuffer();
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(bytes.byteLength ? bytes : null, { status: response.status, headers });
  } catch (error) {
    // Only the error itself is reported (no request, headers or tool arguments); see src/sentry.ts.
    Sentry.captureException(error);
    return jsonError(500, 'internal_error');
  }
  finally { await server.close(); }
}

// Uncaught errors reach Sentry only when the SENTRY_DSN secret is set (errors only; see src/sentry.ts).
export default Sentry.withSentry((env: Env) => sentryOptions(env), {
  fetch: (request: Request, env: Env) => handleRequest(request, env),
});
