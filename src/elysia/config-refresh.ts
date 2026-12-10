import { Elysia } from 'elysia';
import { Timbal } from '../lib/timbal';
import { refreshPlatformConfig } from '../config/refresh';
import { hasServiceBearer } from './service-auth';

export interface TimbalConfigRefreshOptions {
  /**
   * Timbal client whose service credential authenticates callers and warms
   * the caches. Defaults to a fresh service client (same identity the auth
   * gate and channels plugin hold).
   */
  timbal?: Timbal;
  /** Route path. @default '/__timbal/config/refresh' */
  path?: string;
  /** Warm (refetch) the caches after eviction. @default true */
  warm?: boolean;
}

/**
 * Platform-config invalidation endpoint: `POST /__timbal/config/refresh`.
 *
 * The platform calls it (fire-and-forget) after any project-config mutation
 * the SDK consumes — channel writes, auth mode/provider changes — so those
 * go live immediately instead of on the 60s TTL. On a valid call it evicts
 * every cached platform-config fetch (project payload + runtime channel
 * credentials), optionally warms them, and runs registered refresh hooks
 * (channels re-provisions programmatic webhooks). Responds 202 immediately;
 * the refresh work runs detached.
 *
 * **Auth:** requires `Authorization: Bearer <project service credential>` —
 * the same token the SDK's own `Timbal` client holds. Anything else is 401
 * without evicting (an open cache-bust route is a DoS primitive). The
 * `timbalAuth` ingress gate exempts `/__timbal/` by default (this route
 * authenticates itself with a stronger credential), so no `publicPaths`
 * entry is needed.
 *
 * Prefer letting `timbalAuth()` mount this (default). Use the standalone
 * plugin only when the host skips auth. A transitional `.use(timbalAuth())
 * .use(timbalConfigRefresh())` is safe: the path-scoped plugin `name` lets
 * Elysia dedupe the route, and `refreshPlatformConfig` single-flights the
 * work if two handlers somehow both fire (a call that lands while a refresh
 * runs adds at most one more pass).
 *
 * ```ts
 * new Elysia()
 *   .use(timbalAuth({ publicPaths: [...CHANNELS_PUBLIC_PATHS] })) // mounts refresh
 *   .use(timbalChannels())
 *
 * // or, without auth:
 * new Elysia().use(timbalConfigRefresh())
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function timbalConfigRefresh(options: TimbalConfigRefreshOptions = {}): any {
  const timbal = options.timbal ?? new Timbal();
  const path = options.path ?? '/__timbal/config/refresh';

  // Path-scoped name: same path → same identity → Elysia skips a second
  // `.use(timbalConfigRefresh())` when `timbalAuth` already mounted it.
  return new Elysia({ name: `timbal-config-refresh:${path}` }).post(
    path,
    ({ request }: { request: Request }) => {
      if (!hasServiceBearer(request, timbal)) {
        return new Response('Unauthorized', { status: 401 });
      }

      // 202 now; eviction + warm + hooks run detached. Refresh is
      // best-effort by contract — the TTL is the correctness fallback.
      void refreshPlatformConfig({ timbal, warm: options.warm });
      return new Response(null, { status: 202 });
    },
    { detail: { hide: true } }
  );
}
