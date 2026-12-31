import { Elysia } from 'elysia';
import type { Timbal } from '../lib/timbal';
import type { ProjectAuthConfig, TimbalAuthOptions } from '../auth/types';
import {
  resolveTokenFromRequest,
  isPublicPath,
  isLocalDev,
} from '../auth/core';
import { resolveAuthConfig, resolveAuthMode } from '../auth/config';
import { getPrefix } from '../auth/helpers';
import { sdkConfigHandler } from './config-route';

// Capture the original route before application derives can replace context
// fields. A null value means the request already passed the token gate.
const pendingGate = Symbol('timbal-pending-gate');

const COOKIE_NAME = 'timbal_project_access_token';
/** Not set by this SDK (refresh tokens live in localStorage). Cleared anyway if a host set it. */
const REFRESH_COOKIE_NAME = 'timbal_project_refresh_token';

export function setAuthCookie(
  cookie: Record<string, any>,
  token: string,
) {
  cookie[COOKIE_NAME].set({
    value: token,
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    maxAge: 60 * 60,
    path: '/',
  });
}

function expireCookie(cookie: Record<string, any>, name: string) {
  cookie[name]?.set({
    value: '',
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: 0,
  });
}

export function clearAuthCookie(cookie: Record<string, any>) {
  expireCookie(cookie, COOKIE_NAME);
  expireCookie(cookie, REFRESH_COOKIE_NAME);
}

export function createAuthMiddleware(
  timbal: Timbal,
  options: TimbalAuthOptions = {},
  configPath?: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  const mode = resolveAuthMode(options);

  return new Elysia({ name: 'timbal-auth-middleware' })
    .derive({ as: 'global' }, async ({ cookie, request, path, route }) => {
      const cookieValue = cookie[COOKIE_NAME]?.value as string | undefined;

      // PLATFORM — resolve auth config first. Any failure (config unreachable,
      // missing orgId, etc.) leaves it null → legacy behavior for this request.
      let authConfig: ProjectAuthConfig | null = null;
      if (mode === 'platform') {
        try {
          authConfig = await resolveAuthConfig(timbal, options);
        } catch {
          authConfig = null;
        }
      }

      // OPEN project — no user login. Ignore stray Bearer/cookie tokens and
      // always run as the service identity (prevents accidental hybrid scoping).
      if (authConfig && !authConfig.enabled) {
        return {
          [pendingGate]: null,
          token: null,
          timbal,
          session: null,
          project: null,
          authConfig,
        };
      }

      // LEGACY, platform-fallback (authConfig null), or AUTHENTICATED platform:
      // resolve the user token. In platform-authenticated mode the platform
      // config is authoritative, so we must validate even without
      // TIMBAL_PROJECT_ID — bypass the legacy isLocalDev() short-circuit.
      const enforce = mode === 'platform' && !!authConfig && authConfig.enabled;
      const auth = await resolveTokenFromRequest(timbal, request, cookieValue, {
        skipLocalDevBypass: enforce,
      });
      const scopedTimbal = auth ? timbal.as(auth.token) : timbal;
      return {
        [pendingGate]: auth?.token || (!enforce && isLocalDev()) ? null : { path, route },
        token: auth?.token ?? null,
        timbal: scopedTimbal,
        session: auth?.session ?? null,
        project: auth?.project ?? null,
        authConfig,
      };
    })
    .onBeforeHandle({ as: 'global' }, (ctx) => {
      const gate = ctx[pendingGate];
      if (gate === null) return;

      const { path, route } = gate ?? ctx;
      const { request, set } = ctx;
      const config = configPath
        ? { path: configPath, method: request.method, sdkHandler: sdkConfigHandler in ctx }
        : undefined;
      if (isPublicPath(path, options.publicPaths, config, route)) return;

      const prefix = getPrefix(path);
      const normalized = path.slice(prefix.length);
      if (normalized.startsWith('/docs') || normalized.startsWith('/api-spec')) {
        // Returning a response stops Elysia before the protected handler runs.
        return new Response(null, {
          status: 302,
          headers: { Location: `${prefix}/auth/login?return_to=${encodeURIComponent(path)}` },
        });
      }

      set.status = 401;
      return { error: 'Unauthorized' };
    });
}
