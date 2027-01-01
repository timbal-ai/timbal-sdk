import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import { callLocalApi, timbalAuth } from '../elysia';

const token = 't3_proj_sk_test_only';
const service = {
  user_id: 7,
  user_email: 'svc+proj-42@service.timbal.internal',
  credential_scope: { scope: 'projects:42' },
};
const variables = ['TIMBAL_PROJECT_ID', 'TIMBAL_PROJECT_SECRET', 'TIMBAL_BASE_URL'];
const saved = new Map<string, string | undefined>();
let original: typeof global.fetch;
let identity: Record<string, unknown>;
let project: number;
let checks: string[];

beforeEach(() => {
  for (const name of variables) saved.set(name, process.env[name]);
  process.env.TIMBAL_PROJECT_ID = '42';
  process.env.TIMBAL_PROJECT_SECRET = token;
  process.env.TIMBAL_BASE_URL = 'https://platform.test';
  identity = service;
  project = 42;
  checks = [];
  original = global.fetch;
  global.fetch = mock(async (url: string) => {
    checks.push(url);
    return Response.json({ session: identity, project: { id: project } });
  }) as unknown as typeof global.fetch;
});

afterEach(() => {
  global.fetch = original;
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

for (const mode of ['legacy', 'platform'] as const) {
  describe(mode + ' local service calls', () => {
    function app() {
      return new Elysia()
        .use(timbalAuth({ authMode: mode, authConfig: { enabled: true, providers: ['email'] } }))
        .get('/api/jobs', ({ session }) => session.user_email)
        .post('/api/jobs', ({ session, body, request }) => ({
          who: session.user_email,
          body,
          authorization: request.headers.get('authorization'),
        }));
    }

    test('only an in-process dispatch gets the live service identity', async () => {
      const api = app();
      const res = await callLocalApi(api, '/api/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"batch":7}',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        who: service.user_email,
        body: { batch: 7 },
        authorization: null,
      });
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(checks).toEqual(['https://platform.test/me?project_id=42']);
      const external = await api.handle(
        new Request('http://localhost/api/jobs', {
          headers: {
            authorization: 'Bearer ' + token,
            'x-forwarded-for': '127.0.0.1',
            'x-timbal-internal': 'true',
            'x-timbal-callback': 'forged',
          },
        })
      );
      expect(external.status).toBe(401);
      expect(checks).toHaveLength(1);
    });

    test('neither a clone nor reuse of the same request retains authority', async () => {
      const api = app();
      const result = await callLocalApi(
        {
          async handle(req) {
            expect((await api.handle(req.clone())).status).toBe(401);
            const first = await api.handle(req);
            expect((await api.handle(req)).status).toBe(401);
            return first;
          },
        },
        '/api/jobs'
      );
      expect(await result.text()).toBe(service.user_email);
    });

    test('revocation, mismatched project, service or scope fail closed', async () => {
      const api = app();
      project = 43;
      expect((await callLocalApi(api, '/api/jobs')).status).toBe(401);
      project = 42;
      for (identity of [
        { ...service, user_email: 'svc+proj-43@service.timbal.internal' },
        { ...service, credential_scope: { scope: 'projects:43' } },
        { ...service, principal_kind: 'human' },
      ]) {
        expect((await callLocalApi(api, '/api/jobs')).status).toBe(401);
      }
      global.fetch = mock(
        async () => new Response('', { status: 401 })
      ) as unknown as typeof global.fetch;
      expect((await callLocalApi(api, '/api/jobs')).status).toBe(401);
    });

    test('rejects remote targets, login, platform routes and forwarded credentials', async () => {
      const api = app();
      for (const path of [
        'https://outside.test/api/jobs',
        '//outside.test/api/jobs',
        '/api/auth/set-token',
        '/api/__timbal/cron',
      ]) {
        await expect(callLocalApi(api, path)).rejects.toThrow();
      }
      await expect(
        callLocalApi(api, '/api/jobs', { headers: { cookie: 'id=1' } })
      ).rejects.toThrow();
      expect(checks).toEqual([]);
    });
  });
}

test('the public /api mount cannot use a leaked key to run platform operations', async () => {
  const api = new Elysia({ prefix: '/api' }).use(timbalAuth());
  for (const [path, method] of [
    ['cron', 'GET'],
    ['cron/job/trigger', 'POST'],
    ['config/refresh', 'POST'],
  ]) {
    const res = await api.handle(
      new Request('http://localhost/api/__timbal/' + path, {
        method,
        headers: { authorization: 'Bearer ' + token },
      })
    );
    expect(res.status).toBe(401);
  }
});
