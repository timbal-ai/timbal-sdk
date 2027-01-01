import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const HEADER = 'x-timbal-callback';
const TTL = 60;
const MAX_PENDING = 10000;
// Local replay guard. A replica has its own cache, so handlers still need
// idempotency for retries. Never evict a live entry to make space.
const used = new Map<string, number>();
const verified = new WeakMap<Request, string>();
const authenticated = new WeakMap<Request, string>();
const dispatched = new WeakMap<Request, string>();

function runtime() {
  const {
    TIMBAL_PROJECT_ID: project,
    TIMBAL_PROJECT_ENV_ID: env,
    TIMBAL_PROJECT_SECRET: token,
    TIMBAL_CALLBACK_KEY: key,
  } = process.env;
  if (
    !project ||
    !env ||
    !token ||
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    !/^[1-9]\d*$/.test(project) ||
    !/^[1-9]\d*$/.test(env) ||
    key === token
  )
    return;
  return { project, env, token, key: Buffer.from(key, 'hex') };
}

function allowed(url: URL) {
  return url.pathname.startsWith('/api/') && !/^\/api\/(auth|__timbal)(\/|$)/i.test(url.pathname);
}

function mac(ctx: NonNullable<ReturnType<typeof runtime>>, req: Request, fields: string) {
  const url = new URL(req.url);
  const input = [
    'timbal-callback-v1',
    ctx.project,
    ctx.env,
    req.method,
    url.pathname + url.search,
    req.headers.get('content-type') ?? '',
    createHash('sha256').update(ctx.token).digest('hex'),
    fields,
  ].join('\n');
  return createHmac('sha256', ctx.key).update(input).digest();
}

async function bodyHash(req: Request) {
  const hash = createHash('sha256');
  const reader = req.clone().body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
    }
  }
  return hash.digest('hex');
}

/** A server-side call to this environment's own API. Never follow redirects. */
export async function fetchProjectApi(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = runtime();
  if (!ctx) throw new Error('Missing callback credentials');
  const origin = 'https://e' + ctx.env + '.deployments.timbal.ai';
  const url = new URL(path, origin);
  if (url.origin !== origin || url.username || url.password || !allowed(url)) {
    throw new Error('Expected a same-environment /api/ path');
  }
  const req = new Request(url.href, { ...init, redirect: 'error' });
  req.headers.delete('host');
  req.headers.delete('cookie');
  req.headers.set('authorization', 'Bearer ' + ctx.token);
  const fields = [
    Math.floor(Date.now() / 1000),
    randomBytes(16).toString('hex'),
    await bodyHash(req),
  ].join('.');
  req.headers.set(HEADER, 'v1.' + fields + '.' + mac(ctx, req, fields).toString('hex'));
  return fetch(req);
}

// Elysia consumes the body before derive. Validate the MAC before reading any
// bytes, then bind the result to this exact Request, never a forwarded header.
export async function verifyCallback(req: Request): Promise<void> {
  verified.delete(req);
  authenticated.delete(req);
  const proof = req.headers.get(HEADER);
  if (!proof) return;
  const ctx = runtime();
  const match = /^v1\.(\d{10})\.([0-9a-f]{32})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(proof);
  if (
    !ctx ||
    !match ||
    !allowed(new URL(req.url)) ||
    req.headers.get('authorization') !== 'Bearer ' + ctx.token
  )
    return;
  const [, stamp, nonce, digest, signature] = match;
  if (!stamp || !nonce || !digest || !signature) return;
  const age = Math.floor(Date.now() / 1000) - Number(stamp);
  if (
    age < -5 ||
    age >= TTL ||
    !timingSafeEqual(mac(ctx, req, [stamp, nonce, digest].join('.')), Buffer.from(signature, 'hex'))
  )
    return;
  if (used.has(nonce) && (used.get(nonce) ?? 0) > Math.floor(Date.now() / 1000)) return;
  if ((await bodyHash(req)) !== digest) return;
  const now = Math.floor(Date.now() / 1000);
  const expiry = Number(stamp) + TTL;
  for (const [id, until] of used) if (until <= now) used.delete(id);
  if (now >= expiry || used.has(nonce) || used.size >= MAX_PENDING) return;
  used.set(nonce, expiry);
  verified.set(req, ctx.token);
}

export function takeCallback(req: Request, token: string): boolean {
  const result = verified.get(req) ?? dispatched.get(req);
  dispatched.delete(req);
  verified.delete(req);
  return !!result && result === token;
}

// MCP redispatches a registered tool as a new Request within the same process.
// Pass authority only by object identity, after /me validated the parent. The
// tool handler revalidates the credential. No reusable proof goes on the wire.
export function markAuthenticatedCallback(req: Request, token: string) {
  authenticated.set(req, token);
}

export function inheritCallback(parent: Request, child: Request) {
  const token = authenticated.get(parent);
  const target = new URL(child.url);
  if (
    token &&
    target.origin === new URL(parent.url).origin &&
    !/^\/(api\/)?(auth|__timbal)(\/|$)/i.test(target.pathname)
  ) {
    dispatched.set(child, token);
  }
}
