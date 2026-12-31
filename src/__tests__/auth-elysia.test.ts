import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test';
import { Elysia } from 'elysia';
import { timbalAuth } from '../elysia';
import { clearProjectAuthConfigCache } from '../auth/config';

describe('timbalAuth Elysia plugin', () => {
  const originalProjectId = process.env.TIMBAL_PROJECT_ID;

  // ── Auth disabled (local dev) ──

  describe('local dev mode (no TIMBAL_PROJECT_ID)', () => {
    beforeEach(() => {
      delete process.env.TIMBAL_PROJECT_ID;
    });

    afterEach(() => {
      if (originalProjectId !== undefined) {
        process.env.TIMBAL_PROJECT_ID = originalProjectId;
      } else {
        delete process.env.TIMBAL_PROJECT_ID;
      }
    });

    test('GET /auth/login returns 200 with HTML', async () => {
      const app = new Elysia().use(timbalAuth());
      const res = await app.handle(new Request('http://localhost/auth/login'));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<!doctype html>');
      expect(html).toContain('Welcome to Timbal');
    });

    test('GET /auth/callback returns 200 with HTML', async () => {
      const app = new Elysia().use(timbalAuth());
      const res = await app.handle(new Request('http://localhost/auth/callback'));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Completing authentication');
    });

    test('POST /auth/callback returns 200 with HTML (magic-link 307 redirect)', async () => {
      const app = new Elysia().use(timbalAuth());
      const res = await app.handle(
        new Request('http://localhost/auth/callback', { method: 'POST' })
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Completing authentication');
    });

    test('GET /auth/invalid-provider returns 400', async () => {
      const app = new Elysia().use(timbalAuth());
      const res = await app.handle(new Request('http://localhost/auth/invalid'));
      expect(res.status).toBe(400);
    });

    test('protected routes are accessible without token in local dev', async () => {
      const app = new Elysia().use(timbalAuth()).get('/test', () => 'ok');
      const res = await app.handle(new Request('http://localhost/test'));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');
    });
  });

  // ── Auth enabled ──

  describe('auth enabled (TIMBAL_PROJECT_ID set)', () => {
    const originalOrgId = process.env.TIMBAL_ORG_ID;

    beforeEach(() => {
      process.env.TIMBAL_PROJECT_ID = '248';
      // Mode infers from linkage now: with only PROJECT_ID set (no ORG_ID),
      // getProject() can't resolve → platform falls back to legacy. Clear
      // ORG_ID so this is deterministic regardless of the dev's ambient env
      // (otherwise the platform fetch would fire and these would hang).
      delete process.env.TIMBAL_ORG_ID;
    });

    afterEach(() => {
      if (originalProjectId !== undefined) {
        process.env.TIMBAL_PROJECT_ID = originalProjectId;
      } else {
        delete process.env.TIMBAL_PROJECT_ID;
      }
      if (originalOrgId !== undefined) process.env.TIMBAL_ORG_ID = originalOrgId;
      else delete process.env.TIMBAL_ORG_ID;
    });

    test('auth routes are public (no 401)', async () => {
      const app = new Elysia().use(timbalAuth());
      const loginRes = await app.handle(new Request('http://localhost/auth/login'));
      expect(loginRes.status).toBe(200);

      const callbackRes = await app.handle(new Request('http://localhost/auth/callback'));
      expect(callbackRes.status).toBe(200);
    });

    test('protected routes return 401 without token', async () => {
      const app = new Elysia().use(timbalAuth()).get('/test', () => 'ok');
      const res = await app.handle(new Request('http://localhost/test'));
      expect(res.status).toBe(401);
    });

    test.each(['legacy', 'platform'] as const)('%s gate ignores app-derived authConfig', async (authMode) => {
      const handler = mock(() => 'private');
      const app = new Elysia()
        .use(timbalAuth({ authMode, authConfig: { enabled: true, providers: [] } }))
        .derive(() => ({ authConfig: { provider: 'unrelated' } }))
        .get('/private', handler);

      const res = await app.handle(new Request('http://localhost/private'));
      expect(res.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test('an app-derived token cannot replace SDK validation', async () => {
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'legacy' }))
        .derive(() => ({ token: 'unrelated' }))
        .get('/private', () => 'private');
      const res = await app.handle(new Request('http://localhost/private'));
      expect(res.status).toBe(401);
    });

    test('POST /auth/logout clears cookie and returns success', async () => {
      const app = new Elysia().use(timbalAuth());
      const res = await app.handle(new Request('http://localhost/auth/logout', { method: 'POST' }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    test('derive context contains session and project for authenticated request', async () => {
      const mockSession = {
        user_id: 1,
        user_name: 'Test User',
        user_email: 'test@example.com',
        user_photo_url: null,
        user_phone: null,
        user_lang: 'en',
        access_level: 'admin',
      };
      const mockProject = {
        id: '248',
        name: 'Test Project',
        description: null,
        has_ui: false,
        role: 'admin',
        default_role: null,
        is_public_template: false,
        template_uses: 0,
        publishable_api_key: 'pk_test',
        auth_enabled: false,
        repository_url: null,
        screenshot_url: null,
        created_at: 0,
        updated_at: 0,
        workforce: [],
      };

      const originalFetch = global.fetch;
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ session: mockSession, project: mockProject }),
        })
      ) as unknown as typeof global.fetch;

      try {
        let capturedSession: unknown;
        let capturedProject: unknown;

        const app = new Elysia().use(timbalAuth()).get('/protected', ({ session, project }) => {
          capturedSession = session;
          capturedProject = project;
          return 'ok';
        });

        const res = await app.handle(
          new Request('http://localhost/protected', {
            headers: { Authorization: 'Bearer test-token' },
          })
        );

        expect(res.status).toBe(200);
        expect((capturedSession as any).user_email).toBe('test@example.com');
        expect((capturedSession as any).user_id).toBe('1');
        expect((capturedProject as any).id).toBe('248');
        expect((capturedProject as any).name).toBe('Test Project');
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('GET /auth/login redirects when already authenticated', async () => {
      const originalFetch = global.fetch;
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              session: { user_id: '1', user_email: 'test@example.com' },
              project: { id: '248', name: 'Test' },
            }),
        })
      ) as unknown as typeof global.fetch;

      try {
        const app = new Elysia().use(timbalAuth());
        const res = await app.handle(
          new Request('http://localhost/auth/login', {
            headers: { Authorization: 'Bearer test-token' },
          })
        );
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/');
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('GET /auth/login redirects to return_to when authenticated', async () => {
      const originalFetch = global.fetch;
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              session: { user_id: '1', user_email: 'test@example.com' },
              project: { id: '248', name: 'Test' },
            }),
        })
      ) as unknown as typeof global.fetch;

      try {
        const app = new Elysia().use(timbalAuth());
        const res = await app.handle(
          new Request('http://localhost/auth/login?return_to=%2Fdashboard', {
            headers: { Authorization: 'Bearer test-token' },
          })
        );
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/dashboard');
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('GET /auth/login redirects via cookie when Bearer is absent', async () => {
      const originalFetch = global.fetch;
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              session: { user_id: '1', user_email: 'test@example.com' },
              project: { id: '248', name: 'Test' },
            }),
        })
      ) as unknown as typeof global.fetch;

      try {
        const app = new Elysia().use(timbalAuth());
        const res = await app.handle(
          new Request('http://localhost/auth/login', {
            headers: {
              cookie: 'timbal_project_access_token=cookie-token',
            },
          })
        );
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/');
      } finally {
        global.fetch = originalFetch;
      }
    });

    test('GET /auth/login still returns HTML when not authenticated', async () => {
      const app = new Elysia().use(timbalAuth());
      const res = await app.handle(new Request('http://localhost/auth/login'));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Welcome to Timbal');
    });

    test('GET /auth/login ignores unsafe return_to and uses afterLoginRedirect', async () => {
      const originalFetch = global.fetch;
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              session: { user_id: '1', user_email: 'test@example.com' },
              project: { id: '248', name: 'Test' },
            }),
        })
      ) as unknown as typeof global.fetch;

      try {
        const app = new Elysia().use(timbalAuth({ afterLoginRedirect: '/app' }));
        const res = await app.handle(
          new Request('http://localhost/auth/login?return_to=%2F%2Fevil.com', {
            headers: { Authorization: 'Bearer test-token' },
          })
        );
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/app');
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  // ── Login page options ──

  describe('loginPage options', () => {
    beforeEach(() => {
      delete process.env.TIMBAL_PROJECT_ID;
    });

    afterEach(() => {
      if (originalProjectId !== undefined) {
        process.env.TIMBAL_PROJECT_ID = originalProjectId;
      }
    });

    test('loginPage: false disables login and callback routes', async () => {
      const app = new Elysia().use(timbalAuth({ loginPage: false }));
      // /auth/login falls through to /:provider which returns 400 for "login"
      const loginRes = await app.handle(new Request('http://localhost/auth/login'));
      expect(loginRes.status).toBe(400);

      // /auth/callback falls through to /:provider which returns 400 for "callback"
      const callbackRes = await app.handle(new Request('http://localhost/auth/callback'));
      expect(callbackRes.status).toBe(400);
    });

    test('loginPage: false still mounts other auth routes', async () => {
      const app = new Elysia().use(timbalAuth({ loginPage: false }));
      const logoutRes = await app.handle(
        new Request('http://localhost/auth/logout', { method: 'POST' })
      );
      expect(logoutRes.status).toBe(200);
    });
  });

  // ── Platform mode: GET /config ──

  describe('platform mode /config', () => {
    const originalOrgId = process.env.TIMBAL_ORG_ID;
    const originalApiKey = process.env.TIMBAL_API_KEY;
    let originalFetch: typeof global.fetch;

    const rawProject = (overrides: Record<string, unknown> = {}) => ({
      id: '248',
      name: 'Test Project',
      description: null,
      has_ui: false,
      role: 'admin',
      default_role: null,
      is_public_template: false,
      template_uses: 0,
      publishable_api_key: 'pk_SECRET',
      auth_enabled: false,
      repository_url: 'git@secret',
      screenshot_url: null,
      created_at: 0,
      updated_at: 0,
      workforce: [],
      ...overrides,
    });

    function mockProjectFetch(overrides: Record<string, unknown> = {}) {
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(rawProject(overrides)),
        })
      ) as unknown as typeof global.fetch;
    }

    beforeEach(() => {
      process.env.TIMBAL_PROJECT_ID = '248';
      process.env.TIMBAL_ORG_ID = '10';
      // The plugin's service client (`new Timbal()`) needs a configured token
      // to reach the (mocked) platform — without one, ApiClient throws
      // AUTH_ERROR before fetch fires and every test here 503s/401s. A fake
      // value keeps the suite hermetic instead of depending on the shell env.
      process.env.TIMBAL_API_KEY = 'test-service-key';
      originalFetch = global.fetch;
      clearProjectAuthConfigCache();
    });

    afterEach(() => {
      global.fetch = originalFetch;
      clearProjectAuthConfigCache();
      if (originalProjectId !== undefined) process.env.TIMBAL_PROJECT_ID = originalProjectId;
      else delete process.env.TIMBAL_PROJECT_ID;
      if (originalOrgId !== undefined) process.env.TIMBAL_ORG_ID = originalOrgId;
      else delete process.env.TIMBAL_ORG_ID;
      if (originalApiKey !== undefined) process.env.TIMBAL_API_KEY = originalApiKey;
      else delete process.env.TIMBAL_API_KEY;
    });

    test.each(['/config', '/config/'])('GET %s is public and returns PublicAppConfig', async path => {
      mockProjectFetch({ auth_enabled: true, auth_providers: ['google', 'email'] });
      const app = new Elysia().use(timbalAuth({ authMode: 'platform' }));
      const res = await app.handle(new Request('http://localhost' + path));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        project: { id: '248', name: 'Test Project' },
        auth: { required: true, providers: ['google', 'email'] },
      });
    });

    test('open project: required=false', async () => {
      mockProjectFetch({ auth_enabled: false, auth_providers: ['google'] });
      const app = new Elysia().use(timbalAuth({ authMode: 'platform' }));
      const res = await app.handle(new Request('http://localhost/config'));
      const body = await res.json();
      expect(body.auth.required).toBe(false);
      expect(body.auth.providers).toEqual(['google']);
    });

    test('/config never leaks secret project fields', async () => {
      mockProjectFetch({ auth_enabled: true });
      const app = new Elysia().use(timbalAuth({ authMode: 'platform' }));
      const res = await app.handle(new Request('http://localhost/config'));
      const text = await res.text();
      expect(text).not.toContain('pk_SECRET');
      expect(text).not.toContain('git@secret');
      expect(text).not.toContain('publishable_api_key');
    });

    test('authConfig override is used without altering project id/name', async () => {
      mockProjectFetch({ auth_enabled: true, auth_providers: ['github'] });
      const app = new Elysia().use(
        timbalAuth({
          authMode: 'platform',
          authConfig: { enabled: false, providers: ['email'] },
        })
      );
      const res = await app.handle(new Request('http://localhost/config'));
      const body = await res.json();
      expect(body.auth).toEqual({ required: false, providers: ['email'] });
      expect(body.project.id).toBe('248');
    });

    test('authConfig override: /config serves it even when the platform is unreachable', async () => {
      // The gate runs on the override without the platform; /config must too —
      // an unreachable platform should not 503 a setup that overrides authConfig.
      global.fetch = mock(() =>
        Promise.reject(new Error('platform down'))
      ) as unknown as typeof global.fetch;

      const app = new Elysia().use(
        timbalAuth({
          authMode: 'platform',
          authConfig: { enabled: true, providers: ['email'] },
        })
      );
      const res = await app.handle(new Request('http://localhost/config'));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.auth).toEqual({ required: true, providers: ['email'] });
      // project id falls back to client config (TIMBAL_PROJECT_ID)
      expect(body.project.id).toBe('248');
    });

    test('custom configRoute path', async () => {
      mockProjectFetch({ auth_enabled: true });
      const app = new Elysia().use(
        timbalAuth({ authMode: 'platform', configRoute: '/app-config' })
      );
      const res = await app.handle(new Request('http://localhost/app-config'));
      expect(res.status).toBe(200);
    });

    test.each([
      ['/settings', '/api/settings/'],
      ['/settings/', '/api/settings'],
    ])('custom config %s allows only the SDK GET at %s', async (configRoute, alias) => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'private');
      const app = new Elysia().group('/api', group =>
        group
          .use(timbalAuth({ authMode: 'platform', configRoute, publicPaths: ['/settings'] }))
          .post(configRoute, handler)
      );

      const url = 'http://localhost' + alias + '?lang=en';
      const res = await app.handle(new Request(url));
      expect(res.status).toBe(200);
      expect((await res.json()).auth.required).toBe(true);
      expect((await app.handle(new Request(url, { method: 'POST' }))).status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test('the mounted config exception is limited to GET, including with redundant publicPaths', async () => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'app handler');
      const app = new Elysia().group('/api', group =>
        group
          .use(timbalAuth({ authMode: 'platform', publicPaths: ['/config', '/api/config'] }))
          .post('/config', handler)
          .get('/config/items', handler)
          .patch('/config/items/:id', handler)
          .get('/configuration', handler)
      );

      expect((await app.handle(new Request('http://localhost/api/config?lang=en'))).status).toBe(200);
      for (const [method, path] of [
        ['POST', '/config'],
        ['GET', '/config/items'],
        ['PATCH', '/config/items/1'],
        ['GET', '/configuration'],
      ] as const) {
        const response = await app.handle(new Request('http://localhost/api' + path, { method }));
        expect(response.status).toBe(401);
      }
      expect(handler).not.toHaveBeenCalled();
    });

    test('a separate app GET at the prefixed path does not inherit the SDK exemption', async () => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'app handler');
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', publicPaths: ['/config'] }))
        .get('/api/config', handler);
      expect((await app.handle(new Request('http://localhost/config'))).status).toBe(200);
      expect((await app.handle(new Request('http://localhost/api/config'))).status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test('a parameterized handler cannot inherit a public config alias', async () => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'private');
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', publicPaths: ['/config'] }))
        .post('/api/:id', handler);

      const res = await app.handle(new Request('http://localhost/api/config/', { method: 'POST' }));
      expect(res.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test('an app replacement for the config handler requires a token', async () => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'app handler');
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/config', handler);
      expect((await app.handle(new Request('http://localhost/config'))).status).toBe(401);
      expect((await app.handle(new Request('http://localhost/config/'))).status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test('strict routing keeps separately registered slash handlers private', async () => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'private');
      const app = new Elysia({ strictPath: true })
        .use(timbalAuth({ authMode: 'platform', publicPaths: ['/config', '/webhook'] }))
        .get('/healthcheck', () => 'ok')
        .post('/webhook', () => 'ok')
        .get('/config/', handler)
        .get('/healthcheck/', handler)
        .post('/webhook/', handler);

      for (const path of ['/config', '/healthcheck', '/webhook']) {
        const method = path === '/webhook' ? 'POST' : 'GET';
        const url = 'http://localhost' + path;
        expect((await app.handle(new Request(url, { method }))).status).toBe(200);
        expect((await app.handle(new Request(url + '/', { method }))).status).toBe(401);
      }
      expect(handler).not.toHaveBeenCalled();
    });

    test('a custom config endpoint protects siblings, descendants and other methods', async () => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'app handler');
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', configRoute: '/settings' }))
        .put('/settings', handler)
        .get('/settings/profile', handler)
        .get('/settings-extra', handler);

      for (const path of ['/settings/profile', '/settings-extra']) {
        expect((await app.handle(new Request('http://localhost' + path))).status).toBe(401);
      }
      const res = await app.handle(new Request('http://localhost/settings', { method: 'PUT' }));
      expect(res.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test('a public subtree cannot expose a config POST via its slash alias', async () => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'private');
      const app = new Elysia().group('/api', group =>
        group
          .use(timbalAuth({ authMode: 'platform', publicPaths: ['/config/'] }))
          .post('/config', handler)
      );

      const res = await app.handle(new Request('http://localhost/api/config/', { method: 'POST' }));
      expect(res.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test.each([
      ['POST', '/docs/config', ''],
      ['GET', '/api-spec', ''],
      ['GET', '/api/docs', '/api'],
    ])('%s %s redirects without executing the handler', async (method, path, prefix) => {
      mockProjectFetch({ auth_enabled: true });
      const handler = mock(() => 'private');
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', configRoute: '/docs/config' }))
        .post('/docs/config', handler)
        .get('/api-spec', handler)
        .get('/api/docs', handler);

      const res = await app.handle(new Request('http://localhost' + path, { method }));
      expect(res.status).toBe(302);
      expect(handler).not.toHaveBeenCalled();
      expect(res.headers.get('Location')).toBe(
        `${prefix}/auth/login?return_to=${encodeURIComponent(path)}`
      );
      expect(await res.text()).toBe('');
    });

    test('disabling the config endpoint leaves application routes gated', async () => {
      mockProjectFetch({ auth_enabled: true });
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', configRoute: false }))
        .get('/config', () => 'app handler');
      expect((await app.handle(new Request('http://localhost/config'))).status).toBe(401);
    });

    test('a config lookup failure does not expose a child route', async () => {
      global.fetch = mock(() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/config/items', () => 'app handler');
      expect((await app.handle(new Request('http://localhost/config/items'))).status).toBe(401);
    });

    test('configRoute: false does not mount /config', async () => {
      const app = new Elysia().use(timbalAuth({ authMode: 'platform', configRoute: false }));
      // Route absent → 404 (the global gate only runs for matched routes, so an
      // unmounted path is 404 rather than a gated 401).
      const res = await app.handle(new Request('http://localhost/config'));
      expect(res.status).toBe(404);
    });

    test('mounts POST /__timbal/config/refresh by default', async () => {
      const app = new Elysia().use(timbalAuth({ authMode: 'platform' }));
      const res = await app.handle(
        new Request('http://localhost/__timbal/config/refresh', { method: 'POST' })
      );
      // Route is mounted and self-authenticating — no bearer → 401, not 404.
      expect(res.status).toBe(401);
    });

    test('configRefresh: false does not mount the refresh endpoint', async () => {
      const app = new Elysia().use(timbalAuth({ authMode: 'platform', configRefresh: false }));
      const res = await app.handle(
        new Request('http://localhost/__timbal/config/refresh', { method: 'POST' })
      );
      expect(res.status).toBe(404);
    });

    test('legacy mode (default) does not mount /config', async () => {
      // local dev (no project id) so the gate is bypassed — a 404 proves the
      // route simply is not mounted, rather than being gated.
      delete process.env.TIMBAL_PROJECT_ID;
      const app = new Elysia().use(timbalAuth());
      const res = await app.handle(new Request('http://localhost/config'));
      expect(res.status).toBe(404);
    });

    test('GET /config returns 503 (not 500) on cold-cache platform failure', async () => {
      // No prior cached value → nothing to fail-soft to. Must degrade like the
      // middleware (retryable 503), not throw an unhandled 500.
      global.fetch = mock(() =>
        Promise.reject(new Error('platform down'))
      ) as unknown as typeof global.fetch;

      const app = new Elysia().use(timbalAuth({ authMode: 'platform' }));
      const res = await app.handle(new Request('http://localhost/config'));
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe('config_unavailable');
      // never leak a fabricated auth payload
      expect(body.auth).toBeUndefined();
    });

    test('GET /config shares the gate cache (no divergence, no second fetch)', async () => {
      // The project flips open→authenticated between fetches. If /config did its
      // own fresh getProject() it would advertise required:true while the gate
      // (warmed as open) still let routes through — the exact divergence we fix.
      let projectFetches = 0;
      global.fetch = mock((input: unknown) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('/me')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                session: { user_id: '1', user_email: 'u@x.com' },
                project: rawProject({ auth_enabled: true }),
              }),
          });
        }
        projectFetches += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          // first fetch open, any later fetch authenticated
          json: () => Promise.resolve(rawProject({ auth_enabled: projectFetches > 1 })),
        });
      }) as unknown as typeof global.fetch;

      const app = new Elysia().use(timbalAuth({ authMode: 'platform' })).get('/api/x', () => 'ok');

      // Warm the cache via a protected route — open project → reachable.
      const gate = await app.handle(new Request('http://localhost/api/x'));
      expect(gate.status).toBe(200);

      // /config must reflect the SAME cached snapshot the gate used.
      const cfg = await app.handle(new Request('http://localhost/config'));
      const body = await cfg.json();
      expect(body.auth.required).toBe(false);
      expect(projectFetches).toBe(1); // /config reused the cache, no refetch
    });
  });

  // ── Platform mode: ingress gate (open vs authenticated) ──

  describe('platform mode gate', () => {
    const originalOrgId = process.env.TIMBAL_ORG_ID;
    let originalFetch: typeof global.fetch;

    beforeEach(() => {
      // Project id set — under legacy this would force auth on every route;
      // the whole point of platform mode is that the config decides instead.
      process.env.TIMBAL_PROJECT_ID = '248';
      process.env.TIMBAL_ORG_ID = '10';
      originalFetch = global.fetch;
      clearProjectAuthConfigCache();
    });

    afterEach(() => {
      global.fetch = originalFetch;
      clearProjectAuthConfigCache();
      if (originalProjectId !== undefined) process.env.TIMBAL_PROJECT_ID = originalProjectId;
      else delete process.env.TIMBAL_PROJECT_ID;
      if (originalOrgId !== undefined) process.env.TIMBAL_ORG_ID = originalOrgId;
      else delete process.env.TIMBAL_ORG_ID;
    });

    const openCfg = { enabled: false, providers: [] as const };
    const authCfg = { enabled: true, providers: ['google'] as const };

    test('open project: protected route is reachable without a token (the bug)', async () => {
      let capturedToken: unknown = 'unset';
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', authConfig: { ...openCfg } }))
        .get('/api/workforce', ({ token }) => {
          capturedToken = token;
          return 'ok';
        });
      const res = await app.handle(new Request('http://localhost/api/workforce'));
      expect(res.status).toBe(200);
      expect(capturedToken).toBeNull(); // service identity, no user token
    });

    test('open project: stray Bearer is ignored (no hybrid scoping)', async () => {
      let capturedToken: unknown = 'unset';
      // No fetch mock — open mode must NOT call getSession at all.
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', authConfig: { ...openCfg } }))
        .get('/api/workforce', ({ token }) => {
          capturedToken = token;
          return 'ok';
        });
      const res = await app.handle(
        new Request('http://localhost/api/workforce', {
          headers: { Authorization: 'Bearer some-token' },
        })
      );
      expect(res.status).toBe(200);
      expect(capturedToken).toBeNull();
    });

    test('authenticated project: protected route 401 without token', async () => {
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', authConfig: { ...authCfg } }))
        .get('/api/workforce', () => 'ok');
      const res = await app.handle(new Request('http://localhost/api/workforce'));
      expect(res.status).toBe(401);
    });

    test.each(['/api/workforce', '/api/config/items'])('authenticated project: valid token scopes %s to the user', async (path) => {
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              session: { user_id: '1', user_email: 'u@x.com' },
              project: { id: '248', name: 'T' },
            }),
        })
      ) as unknown as typeof global.fetch;

      let capturedToken: unknown = 'unset';
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', authConfig: { ...authCfg } }))
        .get(path, ({ token }) => {
          capturedToken = token;
          return 'ok';
        });
      const res = await app.handle(
        new Request('http://localhost' + path, {
          headers: { Authorization: 'Bearer test-token' },
        })
      );
      expect(res.status).toBe(200);
      expect(capturedToken).toBe('test-token');
    });

    test('authenticated project WITHOUT TIMBAL_PROJECT_ID still validates a token (regression: isLocalDev bypass)', async () => {
      // The bug: isLocalDev() (no TIMBAL_PROJECT_ID) short-circuited
      // resolveTokenFromRequest → valid tokens never validated → always 401.
      delete process.env.TIMBAL_PROJECT_ID;
      // Identity-only validation: GET /me with no project_id → bare session.
      global.fetch = mock(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              session: { user_id: '1', user_email: 'u@x.com' },
            }),
        })
      ) as unknown as typeof global.fetch;

      let capturedToken: unknown = 'unset';
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', authConfig: { ...authCfg } }))
        .get('/api/workforce', ({ token }) => {
          capturedToken = token;
          return 'ok';
        });
      const res = await app.handle(
        new Request('http://localhost/api/workforce', {
          headers: { Authorization: 'Bearer u-tok' },
        })
      );
      expect(res.status).toBe(200);
      expect(capturedToken).toBe('u-tok');
    });

    test('authenticated project WITHOUT TIMBAL_PROJECT_ID still 401s with no token', async () => {
      delete process.env.TIMBAL_PROJECT_ID;
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform', authConfig: { ...authCfg } }))
        .get('/api/workforce', () => 'ok');
      const res = await app.handle(new Request('http://localhost/api/workforce'));
      expect(res.status).toBe(401);
    });

    test('config fetch failure falls back to legacy (401 when project id set)', async () => {
      // No authConfig override → real fetch path; reject it.
      global.fetch = mock(() =>
        Promise.reject(new Error('platform down'))
      ) as unknown as typeof global.fetch;

      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/api/workforce', () => 'ok');
      const res = await app.handle(new Request('http://localhost/api/workforce'));
      expect(res.status).toBe(401); // legacy fallback: project id set, no token
    });

    test('publicPaths still bypass the gate in authenticated mode', async () => {
      const app = new Elysia()
        .use(
          timbalAuth({
            authMode: 'platform',
            authConfig: { ...authCfg },
            publicPaths: ['/webhook'],
          })
        )
        .get('/webhook', () => 'ok');
      const res = await app.handle(new Request('http://localhost/webhook'));
      expect(res.status).toBe(200);
    });
  });

  // ── Step 7: route guards + login provider filtering ──

  describe('platform mode route guards', () => {
    const originalOrgId = process.env.TIMBAL_ORG_ID;

    beforeEach(() => {
      process.env.TIMBAL_PROJECT_ID = '248';
      process.env.TIMBAL_ORG_ID = '10';
      clearProjectAuthConfigCache();
    });

    afterEach(() => {
      clearProjectAuthConfigCache();
      if (originalProjectId !== undefined) process.env.TIMBAL_PROJECT_ID = originalProjectId;
      else delete process.env.TIMBAL_PROJECT_ID;
      if (originalOrgId !== undefined) process.env.TIMBAL_ORG_ID = originalOrgId;
      else delete process.env.TIMBAL_ORG_ID;
    });

    const authedGoogleOnly = { enabled: true, providers: ['google'] as const };
    const open = { enabled: false, providers: [] as const };

    test('GET /auth/:provider → 400 when provider disabled', async () => {
      const app = new Elysia().use(
        timbalAuth({ authMode: 'platform', authConfig: { ...authedGoogleOnly } })
      );
      const res = await app.handle(new Request('http://localhost/auth/microsoft'));
      expect(res.status).toBe(400);
    });

    test('GET /auth/:provider → redirect when provider enabled', async () => {
      const app = new Elysia().use(
        timbalAuth({ authMode: 'platform', authConfig: { ...authedGoogleOnly } })
      );
      const res = await app.handle(new Request('http://localhost/auth/google'));
      expect(res.status).toBe(302);
    });

    test('GET /auth/:provider → 400 for every provider in open mode', async () => {
      const app = new Elysia().use(timbalAuth({ authMode: 'platform', authConfig: { ...open } }));
      const res = await app.handle(new Request('http://localhost/auth/google'));
      expect(res.status).toBe(400);
    });

    test('POST /auth/magic-link → 400 when email disabled', async () => {
      const app = new Elysia().use(
        timbalAuth({ authMode: 'platform', authConfig: { ...authedGoogleOnly } })
      );
      const res = await app.handle(
        new Request('http://localhost/auth/magic-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'u@x.com' }),
        })
      );
      expect(res.status).toBe(400);
    });

    test('GET /auth/login → 404 in open mode', async () => {
      const app = new Elysia().use(timbalAuth({ authMode: 'platform', authConfig: { ...open } }));
      const res = await app.handle(new Request('http://localhost/auth/login'));
      expect(res.status).toBe(404);
    });

    test('GET /auth/login → built-in page hides disabled providers', async () => {
      const app = new Elysia().use(
        timbalAuth({
          authMode: 'platform',
          authConfig: { enabled: true, providers: ['email', 'google'] },
        })
      );
      const res = await app.handle(new Request('http://localhost/auth/login'));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('data-provider="google"');
      expect(html).not.toContain('data-provider="microsoft"');
      expect(html).not.toContain('data-provider="github"');
      // email enabled → magic-link form present
      expect(html).toContain('placeholder="name@company.com"');
    });

    test('legacy mode is unaffected: /auth/microsoft still redirects', async () => {
      // Both TIMBAL_PROJECT_ID and TIMBAL_ORG_ID are set here, so mode now
      // infers 'platform'. Pin legacy explicitly to assert legacy behavior.
      const app = new Elysia().use(timbalAuth({ authMode: 'legacy' }));
      const res = await app.handle(new Request('http://localhost/auth/microsoft'));
      expect(res.status).toBe(302);
    });
  });

  // ── Step 8: full matrix, end-to-end through the real platform fetch ──
  //
  // The gate/guard suites above inject `authConfig` to isolate behavior. These
  // drive the actual `getProject()` round trip so the whole pipeline is proven:
  //   platform fetch → auth_enabled/auth_providers → derive → gate → handler
  // A URL-routing fetch mock distinguishes the project fetch from /me session
  // validation, letting us assert when getSession is (not) called.

  describe('platform mode end-to-end (real project fetch)', () => {
    const originalOrgId = process.env.TIMBAL_ORG_ID;
    const originalApiKey = process.env.TIMBAL_API_KEY;
    let originalFetch: typeof global.fetch;
    let meCalls = 0;

    const rawProject = (overrides: Record<string, unknown> = {}) => ({
      id: '248',
      name: 'Test Project',
      description: null,
      has_ui: false,
      role: 'admin',
      default_role: null,
      is_public_template: false,
      template_uses: 0,
      publishable_api_key: 'pk_SECRET',
      auth_enabled: false,
      repository_url: 'git@secret',
      screenshot_url: null,
      created_at: 0,
      updated_at: 0,
      workforce: [],
      ...overrides,
    });

    function mockFetch(projectOverrides: Record<string, unknown> = {}) {
      meCalls = 0;
      global.fetch = mock((input: unknown) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        // /me?project_id=... → token/session validation
        if (url.includes('/me')) {
          meCalls += 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                session: { user_id: '1', user_email: 'u@x.com' },
                project: rawProject(projectOverrides),
              }),
          });
        }
        // orgs/:org/projects/:id → project (auth config source)
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(rawProject(projectOverrides)),
        });
      }) as unknown as typeof global.fetch;
    }

    beforeEach(() => {
      process.env.TIMBAL_PROJECT_ID = '248';
      process.env.TIMBAL_ORG_ID = '10';
      // See the /config describe: the service client needs a token or the
      // project fetch dies with AUTH_ERROR before the mocked fetch is hit.
      process.env.TIMBAL_API_KEY = 'test-service-key';
      originalFetch = global.fetch;
      clearProjectAuthConfigCache();
    });

    afterEach(() => {
      global.fetch = originalFetch;
      clearProjectAuthConfigCache();
      if (originalProjectId !== undefined) process.env.TIMBAL_PROJECT_ID = originalProjectId;
      else delete process.env.TIMBAL_PROJECT_ID;
      if (originalOrgId !== undefined) process.env.TIMBAL_ORG_ID = originalOrgId;
      else delete process.env.TIMBAL_ORG_ID;
      if (originalApiKey !== undefined) process.env.TIMBAL_API_KEY = originalApiKey;
      else delete process.env.TIMBAL_API_KEY;
    });

    test('auth_enabled:true, no token → 401', async () => {
      mockFetch({ auth_enabled: true, auth_providers: ['google'] });
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/api/workforce', () => 'ok');
      const res = await app.handle(new Request('http://localhost/api/workforce'));
      expect(res.status).toBe(401);
    });

    test('auth_enabled:true, valid token → 200, user-scoped', async () => {
      mockFetch({ auth_enabled: true, auth_providers: ['google'] });
      let capturedToken: unknown = 'unset';
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/api/workforce', ({ token }) => {
          capturedToken = token;
          return 'ok';
        });
      const res = await app.handle(
        new Request('http://localhost/api/workforce', {
          headers: { Authorization: 'Bearer test-token' },
        })
      );
      expect(res.status).toBe(200);
      expect(capturedToken).toBe('test-token');
      expect(meCalls).toBeGreaterThan(0); // session was validated
    });

    test('auth_enabled:false, no token → 200, service identity', async () => {
      mockFetch({ auth_enabled: false });
      let capturedToken: unknown = 'unset';
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/api/workforce', ({ token }) => {
          capturedToken = token;
          return 'ok';
        });
      const res = await app.handle(new Request('http://localhost/api/workforce'));
      expect(res.status).toBe(200);
      expect(capturedToken).toBeNull();
    });

    test('open project ignores stray Bearer and never calls getSession', async () => {
      mockFetch({ auth_enabled: false });
      let capturedToken: unknown = 'unset';
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/api/workforce', ({ token }) => {
          capturedToken = token;
          return 'ok';
        });
      const res = await app.handle(
        new Request('http://localhost/api/workforce', {
          headers: { Authorization: 'Bearer leaked' },
        })
      );
      expect(res.status).toBe(200);
      expect(capturedToken).toBeNull();
      expect(meCalls).toBe(0); // open mode short-circuits before session validation
    });

    test('open project: service handler is scoped to TIMBAL_PROJECT_SECRET', async () => {
      // The feature's point: in an open project the handler's `timbal` acts as
      // the project service identity (the secret), not an unauthenticated/blank
      // client.
      const savedSecret = process.env.TIMBAL_PROJECT_SECRET;
      process.env.TIMBAL_PROJECT_SECRET = 't3_proj_sk_service';
      mockFetch({ auth_enabled: false });
      let scopedToken: unknown = 'unset';
      try {
        const app = new Elysia()
          .use(timbalAuth({ authMode: 'platform' }))
          .get('/api/x', ({ timbal }) => {
            scopedToken = (
              timbal as unknown as {
                apiClient: { getConfig: () => { token: string } };
              }
            ).apiClient.getConfig().token;
            return 'ok';
          });
        const res = await app.handle(new Request('http://localhost/api/x'));
        expect(res.status).toBe(200);
        expect(scopedToken).toBe('t3_proj_sk_service');
      } finally {
        if (savedSecret !== undefined) process.env.TIMBAL_PROJECT_SECRET = savedSecret;
        else delete process.env.TIMBAL_PROJECT_SECRET;
      }
    });

    test('user token takes precedence over TIMBAL_PROJECT_SECRET', async () => {
      // CRITICAL invariant: in an authenticated project the per-user token must
      // scope the request — the project service secret is only the fallback
      // identity (used here just to fetch the config), never for the user op.
      const savedSecret = process.env.TIMBAL_PROJECT_SECRET;
      process.env.TIMBAL_PROJECT_SECRET = 't3_proj_sk_service';
      let meAuth: string | null = null;
      let projectAuth: string | null = null;
      global.fetch = mock((input: unknown, init: unknown) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        const headers = (init as { headers?: Headers } | undefined)?.headers;
        const auth = headers?.get?.('authorization') ?? null;
        if (url.includes('/me')) {
          meAuth = auth;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                session: { user_id: '1', user_email: 'u@x.com' },
                project: rawProject({ auth_enabled: true }),
              }),
          });
        }
        projectAuth = auth;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(rawProject({ auth_enabled: true })),
        });
      }) as unknown as typeof global.fetch;

      try {
        const app = new Elysia()
          .use(timbalAuth({ authMode: 'platform' }))
          .get('/api/x', ({ token }) => token ?? 'none');
        const res = await app.handle(
          new Request('http://localhost/api/x', {
            headers: { Authorization: 'Bearer user-token' },
          })
        );
        expect(res.status).toBe(200);
        // User op validated AS THE USER, not the service secret.
        expect(meAuth).toBe('Bearer user-token');
        // Config fetch used the service secret (service identity), as expected.
        expect(projectAuth).toBe('Bearer t3_proj_sk_service');
      } finally {
        if (savedSecret !== undefined) process.env.TIMBAL_PROJECT_SECRET = savedSecret;
        else delete process.env.TIMBAL_PROJECT_SECRET;
      }
    });

    test('config TTL: project fetched once, reused across requests', async () => {
      mockFetch({ auth_enabled: false });
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'platform' }))
        .get('/api/workforce', () => 'ok');
      await app.handle(new Request('http://localhost/api/workforce'));
      await app.handle(new Request('http://localhost/api/workforce'));
      const projectFetches = (global.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls
        .length;
      expect(projectFetches).toBe(1); // second request served from the TTL cache
    });
  });

  // ── Public paths ──

  describe('custom publicPaths', () => {
    beforeEach(() => {
      process.env.TIMBAL_PROJECT_ID = '248';
    });

    afterEach(() => {
      if (originalProjectId !== undefined) {
        process.env.TIMBAL_PROJECT_ID = originalProjectId;
      } else {
        delete process.env.TIMBAL_PROJECT_ID;
      }
    });

    test('custom public paths skip auth', async () => {
      const app = new Elysia()
        .use(timbalAuth({ publicPaths: ['/webhook'] }))
        .get('/webhook', () => 'ok');
      const res = await app.handle(new Request('http://localhost/webhook'));
      expect(res.status).toBe(200);
    });

    test.each(['', '/api'])('public routes accept their slash aliases under "%s"', async prefix => {
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'legacy', publicPaths: ['/webhook'] }))
        .get(prefix + '/healthcheck', () => 'healthy')
        .post(prefix + '/webhook', () => 'received')
        .post(prefix + '/webhook/private', () => 'private');

      const base = 'http://localhost' + prefix;
      const health = await app.handle(new Request(base + '/healthcheck/'));
      expect(health.status).toBe(200);
      expect(await health.text()).toBe('healthy');
      const webhook = await app.handle(new Request(base + '/webhook/?id=1', { method: 'POST' }));
      expect(webhook.status).toBe(200);
      expect(await webhook.text()).toBe('received');
      const child = await app.handle(new Request(base + '/webhook/private/', { method: 'POST' }));
      expect(child.status).toBe(401);
    });

    test('an exact public URL still works when the registered route ends in a slash', async () => {
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'legacy', publicPaths: ['/webhook'] }))
        .post('/webhook/', () => 'received');
      const res = await app.handle(new Request('http://localhost/webhook', { method: 'POST' }));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('received');
    });

    test.each([
      ['/items/:id', '/items/', '/items/one'],
      ['/api/items/:id', '/api/items/', '/items/one'],
      ['/items/item-:id', '/items/item-', '/items/item-one'],
    ])('only the listed item and its alias are public on %s', async (route, prefix, entry) => {
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'legacy', publicPaths: [entry] }))
        .get(route, ({ params }) => params.id);

      const base = 'http://localhost' + prefix;
      for (const suffix of ['one', 'one/?lang=en']) {
        const res = await app.handle(new Request(base + suffix));
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('one');
      }
      for (const suffix of ['two', 'two/']) {
        expect((await app.handle(new Request(base + suffix))).status).toBe(401);
      }
    });

    test('a separately registered parameterized slash route stays private', async () => {
      const handler = mock(() => 'private');
      const app = new Elysia({ strictPath: true })
        .use(timbalAuth({ authMode: 'legacy', publicPaths: ['/items/one'] }))
        .get('/items/:id', () => 'public')
        .get('/items/:id/', handler);

      expect((await app.handle(new Request('http://localhost/items/one'))).status).toBe(200);
      expect((await app.handle(new Request('http://localhost/items/one/'))).status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    test.each(['/items/*', '/:category/*'])('protects the slash variant of %s', async route => {
      const handler = mock(() => 'item');
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'legacy', publicPaths: ['/items/one'] }))
        .get(route, handler);

      expect((await app.handle(new Request('http://localhost/items/one'))).status).toBe(200);
      expect((await app.handle(new Request('http://localhost/items/one/'))).status).toBe(401);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    test('a public subtree allows descendants but protects both spellings of its base', async () => {
      const handler = mock(() => 'private');
      const app = new Elysia()
        .use(timbalAuth({ authMode: 'legacy', publicPaths: ['/channels/'] }))
        .get('/channels', handler)
        .get('/channels/provider', () => 'public');

      for (const path of ['/channels', '/channels/']) {
        expect((await app.handle(new Request('http://localhost' + path))).status).toBe(401);
      }
      expect(handler).not.toHaveBeenCalled();
      const res = await app.handle(new Request('http://localhost/channels/provider'));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('public');
    });

    test('non-public paths still require auth', async () => {
      const app = new Elysia()
        .use(timbalAuth({ publicPaths: ['/webhook'] }))
        .get('/secret', () => 'ok');
      const res = await app.handle(new Request('http://localhost/secret'));
      expect(res.status).toBe(401);
    });
  });
});
