import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import { timbalAuth } from '../elysia';
import { Timbal } from '../lib/timbal';

const projectKey = 't3_proj_sk_test_only';
const cookie = 'timbal_project_access_token';
const service = { user_id: 42, user_email: 'svc+proj-42@service.timbal.internal' };
const human = { user_id: 17, user_email: 'person@example.com' };
const env = ['TIMBAL_PROJECT_ID', 'TIMBAL_PROJECT_SECRET', 'TIMBAL_BASE_URL'] as const;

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

  for (const mode of ['legacy', 'platform'] as const) {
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
      const res = await api.handle(new Request('http://localhost/private', {
        headers: { Authorization: 'Bearer opaque-token' },
      }));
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
    const res = await api.handle(new Request('http://localhost/docs', {
      headers: { Authorization: 'Bearer ' + projectKey },
    }));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login?return_to=%2Fdocs');
    expect(entered).toBe(false);
  });

  test('an explicitly public handler receives no interactive service session', async () => {
    const api = new Elysia()
      .use(timbalAuth({ authMode: 'legacy', publicPaths: ['/public'] }))
      .get('/public', ({ session, token }) => ({ session, token }));
    const res = await api.handle(new Request('http://localhost/public', {
      headers: { Authorization: 'Bearer ' + projectKey },
    }));
    expect(await res.json()).toEqual({ session: null, token: null });
    expect(calls).toEqual([]);
  });

  test('a rejected bearer can only fall back to a separately validated user cookie', async () => {
    identity = human;
    const res = await app().handle(new Request('http://localhost/private', {
      headers: { Authorization: 'Bearer ' + projectKey, Cookie: cookie + '=user-token' },
    }));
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
    const res = await app().handle(new Request('http://localhost/__timbal/cron', {
      headers: { Authorization: 'Bearer ' + projectKey },
    }));
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect((await new Timbal({ token: projectKey }).getSession()).user_id).toBe('42');
  });
});
