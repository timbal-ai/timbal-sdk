import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import { fetchProjectApi, timbalAuth, timbalMcp } from '../elysia';
import { Timbal } from '../lib/timbal';

const projectKey = 't3_proj_sk_test_only';
const cookie = 'timbal_project_access_token';
const service = { user_id: 42, user_email: 'svc+proj-42@service.timbal.internal' };
const human = { user_id: 17, user_email: 'person@example.com' };
const env = [
  'TIMBAL_PROJECT_ID',
  'TIMBAL_PROJECT_SECRET',
  'TIMBAL_BASE_URL',
  'TIMBAL_PROJECT_ENV_ID',
  'TIMBAL_CALLBACK_KEY',
] as const;

describe('interactive sessions and project credentials', () => {
  const saved = new Map<string, string | undefined>();
  let originalFetch: typeof global.fetch;
  let calls: string[];
  let identity: Record<string, unknown>;
  let refreshed: string;

  beforeEach(() => {
    for (const key of env) saved.set(key, process.env[key]);
    process.env.TIMBAL_PROJECT_ID = '42';
    process.env.TIMBAL_PROJECT_SECRET = projectKey;
    process.env.TIMBAL_BASE_URL = 'https://platform.test';
    process.env.TIMBAL_PROJECT_ENV_ID = '58';
    process.env.TIMBAL_CALLBACK_KEY = 'ab'.repeat(32);
    calls = [];
    identity = service;
    refreshed = 'opaque-token';
    originalFetch = global.fetch;
    global.fetch = mock(async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/oauth/token') return Response.json({ access_token: refreshed });
      if (path === '/me') return Response.json({ session: identity, project: { id: 42 } });
      throw new Error('Unexpected request');
    }) as unknown as typeof global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function app(authMode: 'legacy' | 'platform' = 'legacy') {
    return new Elysia()
      .use(timbalAuth({ authMode, authConfig: { enabled: true, providers: ['email'] } }))
      .get('/private', ({ session }: { session: unknown }) => ({ session }));
  }

  function post(path: string, body: Record<string, string>) {
    return new Request('http://localhost/auth/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  const scoped = { ...service, credential_scope: { scope: 'projects:42' } };

  async function signed(path = '/api/tasks?q=a%20b', body = '{"id":7}', method = 'POST') {
    const original = global.fetch;
    let req!: Request;
    try {
      global.fetch = mock(async (input: Request) => {
        req = input;
        return new Response();
      }) as unknown as typeof global.fetch;
      await fetchProjectApi(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : body,
      });
      return req;
    } finally {
      global.fetch = original;
    }
  }

  function callbackApp(mode: 'legacy' | 'platform' = 'legacy') {
    return app(mode).post('/api/tasks', ({ session, body, token }) => ({
      session,
      body,
      service: token === projectKey,
    }));
  }

  test('the Python HTTPX wire format verifies with the original body and query', async () => {
    const now = Date.now;
    try {
      Date.now = () => 1800000000000;
      identity = scoped;
      const req = await signed();
      req.headers.set(
        'x-timbal-callback',
        'v1.1800000000.12121212121212121212121212121212.a3c90e3b7448d23d9eacebd0ebf15cae100e21f9b2c688f3f9d238edcd26d67f.1a0d035f65ad691db30f3ae937616a7343e99ea074cb912d0b2a49a8c2bcc519'
      );
      expect((await callbackApp().handle(req)).status).toBe(200);
    } finally {
      Date.now = now;
    }
  });

  test('no proof from shared IPs or internal headers, wrong env, altered request or expired proof', async () => {
    identity = scoped;
    const api = callbackApp()
      .get('/api/tasks', () => 'no')
      .post('/api/other', () => 'no');
    const req = await signed();
    for (const [path, method, body] of [
      ['/api/tasks?q=c', 'POST', '{"id":7}'],
      ['/api/tasks?q=a%20b', 'POST', '{"id":8}'],
      ['/api/other?q=a%20b', 'POST', '{"id":7}'],
      ['/api/tasks?q=a%20b', 'GET', undefined],
    ] as const) {
      const altered = new Request(new URL(path, req.url).href, {
        method,
        headers: req.headers,
        body,
      });
      expect((await api.handle(altered)).status).toBe(401);
    }
    const spoof = req.clone();
    spoof.headers.set('x-forwarded-for', '127.0.0.1');
    spoof.headers.set('x-timbal-internal', 'true');
    spoof.headers.set('x-timbal-callback', 'bogus');
    expect((await api.handle(spoof)).status).toBe(401);
    process.env.TIMBAL_PROJECT_ENV_ID = '59';
    expect((await api.handle(req.clone())).status).toBe(401);
    process.env.TIMBAL_PROJECT_ENV_ID = '58';
    const now = Date.now;
    try {
      Date.now = () => now() + 61000;
      expect((await api.handle(req.clone())).status).toBe(401);
    } finally {
      Date.now = now;
    }
    process.env.TIMBAL_CALLBACK_KEY = 'cd'.repeat(32);
    expect((await api.handle(req)).status).toBe(401);
    expect(calls).toEqual([]);
  });

  test('signed callbacks still require the matching live service principal and scope', async () => {
    const api = callbackApp();
    for (identity of [
      human,
      service,
      { ...scoped, user_email: 'svc+proj-43@service.timbal.internal' },
      { ...service, credential_scope: { scope: 'projects:43' } },
    ]) {
      expect((await api.handle(await signed())).status).toBe(401);
    }
    expect(calls).toHaveLength(4);
    global.fetch = mock(
      async () => new Response('', { status: 401 })
    ) as unknown as typeof global.fetch;
    expect((await api.handle(await signed())).status).toBe(401);
  });

  test('the server helper refuses another destination, login, and missing runtime provisioning', async () => {
    for (const path of [
      'https://other.example/api/tasks',
      '/api/auth/set-token',
      '/api/__timbal/cron',
    ]) {
      await expect(fetchProjectApi(path)).rejects.toThrow();
    }
    delete process.env.TIMBAL_CALLBACK_KEY;
    await expect(fetchProjectApi('/api/tasks')).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  test('signed bodyless GET and same-process MCP dispatch preserve the verified service', async () => {
    identity = scoped;
    const api = app()
      .use(timbalMcp({ path: '/api/mcp', include: ['T'] }))
      .get('/api/status', ({ session }) => session.user_email, { detail: { tags: ['T'] } });
    const direct = await api.handle(await signed('/api/status', '', 'GET'));
    expect(await direct.text()).toBe(service.user_email);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_api_status' },
    });
    const req = await signed('/api/mcp', body);
    const unsigned = req.clone();
    unsigned.headers.delete('x-timbal-callback');
    const result = await api.handle(req);
    expect(await result.text()).toContain(service.user_email);
    expect((await api.handle(unsigned)).status).toBe(401);
    expect(calls).toEqual(['/me', '/me', '/me']);
  });

  for (const mode of ['legacy', 'platform'] as const) {
    test(
      mode + ' accepts one verified callback without consuming its body or issuing a cookie',
      async () => {
        identity = scoped;
        const api = callbackApp(mode);
        const req = await signed();
        const replay = req.clone();
        const result = await api.handle(req);
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({
          session: { user_email: service.user_email },
          body: { id: 7 },
          service: true,
        });
        expect(result.headers.get('set-cookie')).toBeNull();
        expect((await api.handle(replay)).status).toBe(401);
        expect(calls).toEqual(['/me']);
      }
    );

    test(mode + ' rejects project bearers and cookies before calling the platform', async () => {
      const api = app(mode);
      for (const headers of [
        { Authorization: 'Bearer ' + projectKey },
        { Authorization: 'Bearer t2_proj_sk_other' },
        { Cookie: cookie + '=' + projectKey },
      ] as HeadersInit[]) {
        const res = await api.handle(new Request('http://localhost/private', { headers }));
        expect(res.status).toBe(401);
      }
      expect(calls).toEqual([]);
    });

    test(mode + ' rejects an exchanged token resolved to a service account', async () => {
      const api = app(mode);
      const res = await api.handle(
        new Request('http://localhost/private', {
          headers: { Authorization: 'Bearer opaque-token' },
        })
      );
      expect(res.status).toBe(401);
      expect(calls).toEqual(['/me']);
    });
  }

  test('a rejected service credential never reaches a protected docs handler', async () => {
    let entered = false;
    const api = app().get('/docs', () => {
      entered = true;
      return 'protected';
    });
    const res = await api.handle(
      new Request('http://localhost/docs', {
        headers: { Authorization: 'Bearer ' + projectKey },
      })
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login?return_to=%2Fdocs');
    expect(entered).toBe(false);
  });

  test('an explicitly public handler receives no interactive service session', async () => {
    const api = new Elysia()
      .use(timbalAuth({ authMode: 'legacy', publicPaths: ['/public'] }))
      .get('/public', ({ session, token }) => ({ session, token }));
    const res = await api.handle(
      new Request('http://localhost/public', {
        headers: { Authorization: 'Bearer ' + projectKey },
      })
    );
    expect(await res.json()).toEqual({ session: null, token: null });
    expect(calls).toEqual([]);
  });

  test('a rejected bearer can only fall back to a separately validated user cookie', async () => {
    identity = human;
    const res = await app().handle(
      new Request('http://localhost/private', {
        headers: { Authorization: 'Bearer ' + projectKey, Cookie: cookie + '=user-token' },
      })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).session.user_id).toBe('17');
    expect(calls).toEqual(['/me']);
  });

  test('set-token refuses project keys, service identities and missing identity data', async () => {
    const api = app();
    for (const [token, account] of [
      [projectKey, human],
      ['opaque-token', service],
      ['opaque-token', { ...human, principal_kind: 'service' }],
      ['opaque-token', { user_id: 42 }],
    ] as const) {
      identity = account;
      const res = await api.handle(post('set-token', { access_token: token }));
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    identity = human;
    const res = await api.handle(post('set-token', { access_token: 'user-token' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain(cookie + '=user-token');
  });

  test('refresh never exchanges a project key or issues a service cookie', async () => {
    const api = app();
    const raw = await api.handle(post('refresh', { refresh_token: projectKey }));
    expect(raw.status).toBe(400);
    expect(calls).toEqual([]);
    for (const token of ['opaque-token', projectKey]) {
      refreshed = token;
      const res = await api.handle(post('refresh', { refresh_token: 'refresh-token' }));
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).not.toContain(token);
      expect(await res.text()).not.toContain(token);
    }
    expect(calls).toEqual(['/oauth/token', '/me', '/oauth/token']);
  });

  test('machine-only cron and direct server clients still accept the service key', async () => {
    const res = await app().handle(
      new Request('http://localhost/__timbal/cron', {
        headers: { Authorization: 'Bearer ' + projectKey },
      })
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect((await new Timbal({ token: projectKey }).getSession()).user_id).toBe('42');
  });
});
